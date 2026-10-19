//! The client IPC server (formerly apps/daemon/ipc.ts, removed in S2): length-prefixed JSON-RPC 2.0
//! over a private Unix socket, one auth token, per-connection principals.

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io;
use std::os::fd::{AsRawFd, RawFd};
use std::path::Path;
use std::rc::Rc;

use serde_json::{json, Value};
use termbridge_common::diag;
use termbridge_common::protocol::{encode_frame, FrameParser};
use tokio::io::AsyncReadExt;
use tokio::net::unix::OwnedWriteHalf;
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Notify;

use crate::daemon::{AttachEvent, AttachListener, Daemon};
use crate::obj;
use crate::params::{self, flag, optional_number, optional_text, strict_flag, text, to_generation};
use crate::read_format::encode_cursor;
use crate::results::{code, code_of, fail, is_ok, Obj};

const RPC_PARSE: i64 = -32700;
const RPC_INVALID_REQUEST: i64 = -32600;
const RPC_METHOD_NOT_FOUND: i64 = -32601;
const RPC_INTERNAL: i64 = -32603;
const RPC_AUTH: i64 = -32001;
const HIGH_WATER_MARK: usize = 16 * 1024;
const MAX_BUFFERED: usize = 1024 * 1024;
/// Hard ceiling on one connection's unsent replies. One frame may always be
/// queued onto an empty queue (a reply can be up to MAX_FRAME_BYTES); past
/// that, a client that does not read its replies is disconnected.
const MAX_BACKLOG: usize = termbridge_common::protocol::MAX_FRAME_BYTES;
const MAX_SKIPPED: u32 = 200;
const MAX_INFLIGHT: usize = 32;
const CLIENT_SNDBUF: libc::c_int = 256 * 1024;

type DrainCallback = Box<dyn FnOnce()>;

/// The write side of a client connection with Node's stream semantics: a write
/// goes to the kernel at once when nothing is queued, `write` reports whether
/// the queue is under the high-water mark, and drain callbacks run once it empties.
pub struct ConnWriter {
    half: OwnedWriteHalf,
    fd: RawFd,
    queue: RefCell<VecDeque<Vec<u8>>>,
    front_offset: Cell<usize>,
    queued: Cell<usize>,
    destroyed: Cell<bool>,
    ending: Cell<bool>,
    wake: Notify,
    closed: Notify,
    progress: Notify,
    drain: RefCell<Vec<DrainCallback>>,
}

impl ConnWriter {
    fn new(half: OwnedWriteHalf, fd: RawFd) -> Rc<Self> {
        Rc::new(ConnWriter { half, fd, queue: RefCell::new(VecDeque::new()), front_offset: Cell::new(0), queued: Cell::new(0), destroyed: Cell::new(false), ending: Cell::new(false), wake: Notify::new(), closed: Notify::new(), progress: Notify::new(), drain: RefCell::new(Vec::new()) })
    }

    pub fn destroyed(&self) -> bool {
        self.destroyed.get()
    }

    pub fn writable_length(&self) -> usize {
        self.queued.get()
    }

    pub fn write(&self, frame: Vec<u8>) -> bool {
        if self.destroyed.get() || self.ending.get() {
            return false;
        }
        let mut written = 0usize;
        if self.queue.borrow().is_empty() {
            while written < frame.len() {
                match self.half.try_write(&frame[written..]) {
                    Ok(0) => break,
                    Ok(n) => written += n,
                    Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                    Err(_) => {
                        self.destroy();
                        return false;
                    }
                }
            }
        }
        if written < frame.len() {
            let before = self.queued.get();
            let rest = if written == 0 { frame } else { frame[written..].to_vec() };
            if before > 0 && before + rest.len() > MAX_BACKLOG {
                // Every reply goes through here (responses, errors, auth
                // failures, output), so this bounds them all.
                self.destroy();
                return false;
            }
            self.queued.set(before + rest.len());
            self.queue.borrow_mut().push_back(rest);
            self.wake.notify_one();
        }
        self.queued.get() < HIGH_WATER_MARK
    }

    /// Wait until no more than `limit` bytes are queued (or the connection is gone).
    pub async fn below(&self, limit: usize) {
        loop {
            let progress = self.progress.notified();
            tokio::pin!(progress);
            progress.as_mut().enable();
            if self.destroyed.get() || self.queued.get() <= limit {
                return;
            }
            progress.await;
        }
    }

    pub fn once_drain(&self, callback: DrainCallback) {
        self.drain.borrow_mut().push(callback);
    }

    /// Flush what is queued, then close the connection.
    pub fn end(&self) {
        self.ending.set(true);
        self.wake.notify_one();
    }

    pub fn destroy(&self) {
        if self.destroyed.replace(true) {
            return;
        }
        unsafe {
            libc::shutdown(self.fd, libc::SHUT_RDWR);
        }
        self.queue.borrow_mut().clear();
        self.queued.set(0);
        self.drain.borrow_mut().clear();
        self.closed.notify_waiters();
        self.progress.notify_waiters();
        self.wake.notify_one();
    }

    async fn run(self: Rc<Self>) {
        loop {
            if self.destroyed.get() {
                return;
            }
            if self.queue.borrow().is_empty() {
                if self.ending.get() {
                    unsafe {
                        libc::shutdown(self.fd, libc::SHUT_WR);
                    }
                    return;
                }
                self.wake.notified().await;
                continue;
            }
            tokio::select! {
                ready = self.half.writable() => if ready.is_err() { self.destroy(); return; },
                _ = self.closed.notified() => return,
            }
            let result = {
                let queue = self.queue.borrow();
                let Some(front) = queue.front() else { continue };
                self.half.try_write(&front[self.front_offset.get()..])
            };
            match result {
                Ok(n) => {
                    self.queued.set(self.queued.get().saturating_sub(n));
                    self.progress.notify_waiters();
                    let offset = self.front_offset.get() + n;
                    let finished = self.queue.borrow().front().is_some_and(|f| offset >= f.len());
                    if finished {
                        self.queue.borrow_mut().pop_front();
                        self.front_offset.set(0);
                    } else {
                        self.front_offset.set(offset);
                    }
                    if self.queue.borrow().is_empty() {
                        let callbacks: Vec<DrainCallback> = self.drain.borrow_mut().drain(..).collect();
                        for callback in callbacks {
                            callback();
                        }
                    }
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {}
                Err(_) => {
                    self.destroy();
                    return;
                }
            }
        }
    }
}

/// SequencedOutputWriter: output frames skipped while the client is slow are
/// reported as one gap once the socket drains, and a seq that jumps ahead (the
/// worker skipped notifications while this daemon was behind) is a gap as well.
struct SequencedOutput {
    writer: Rc<ConnWriter>,
    paused: Cell<bool>,
    skipped: Cell<u32>,
    gap: Cell<Option<(u64, u64)>>,
    last_seq: Cell<Option<u64>>,
    on_gap: RefCell<Option<Box<dyn Fn(u64, u64)>>>,
}

impl SequencedOutput {
    fn write(self: &Rc<Self>, frame: Vec<u8>, seq: Option<u64>) {
        if self.writer.destroyed() {
            return;
        }
        if self.writer.writable_length() > MAX_BUFFERED {
            self.writer.destroy();
            return;
        }
        if let Some(seq) = seq {
            let missing = self.last_seq.get().filter(|last| seq > last + 1).map(|last| (last + 1, seq - 1));
            self.last_seq.set(Some(self.last_seq.get().map_or(seq, |last| last.max(seq))));
            match (missing, self.paused.get()) {
                (Some((from, to)), true) => {
                    let merged = self.gap.get().map_or((from, to), |(f, t)| (f.min(from), t.max(to)));
                    self.gap.set(Some(merged));
                }
                (Some((from, to)), false) => {
                    if let Some(on_gap) = self.on_gap.borrow().as_ref() {
                        on_gap(from, to);
                    }
                }
                _ => {}
            }
        }
        if let (true, Some(seq)) = (self.paused.get(), seq) {
            self.skipped.set(self.skipped.get() + 1);
            let from = self.gap.get().map(|(from, _)| from).unwrap_or(seq);
            self.gap.set(Some((from, seq)));
            if self.skipped.get() >= MAX_SKIPPED {
                self.writer.destroy();
            }
            return;
        }
        let accepted = self.writer.write(frame);
        if !accepted && !self.paused.get() && !self.writer.destroyed() {
            self.paused.set(true);
            let this = self.clone();
            self.writer.once_drain(Box::new(move || {
                this.paused.set(false);
                this.skipped.set(0);
                if let Some((from, to)) = this.gap.take() {
                    if let Some(on_gap) = this.on_gap.borrow().as_ref() {
                        on_gap(from, to);
                    }
                }
            }));
        }
    }
}

struct Connection {
    client_id: String,
    /// Why every request on this connection is refused (a sandboxed peer), if it is.
    peer_refusal: Option<String>,
    project_root: RefCell<Option<String>>,
    aborted: Cell<bool>,
    inflight: Cell<usize>,
    attach_lock: tokio::sync::Mutex<()>,
    attached: RefCell<Option<(String, u64)>>,
    writer: Rc<ConnWriter>,
}

fn response(id: &Value, result: Value) -> Vec<u8> {
    let mut map = Obj::new();
    map.insert("jsonrpc".into(), Value::from("2.0"));
    map.insert("id".into(), id.clone());
    map.insert("result".into(), result);
    encode_frame(&Value::Object(map))
}

fn error_response(id: &Value, rpc_code: i64, message: &str, data_code: Option<&str>) -> Vec<u8> {
    let mut error = obj! { "code" => rpc_code, "message" => message };
    if let Some(data_code) = data_code {
        error.insert("data".into(), json!({ "code": data_code }));
    }
    let mut map = Obj::new();
    map.insert("jsonrpc".into(), Value::from("2.0"));
    map.insert("id".into(), id.clone());
    map.insert("error".into(), Value::Object(error));
    encode_frame(&Value::Object(map))
}

fn notification(method: &str, params: Obj) -> Vec<u8> {
    encode_frame(&json!({ "jsonrpc": "2.0", "method": method, "params": Value::Object(params) }))
}

/// Only a refused connection proves a stale Unix socket (instance-lock.ts).
pub async fn remove_stale_socket(pipe: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let Ok(before) = std::fs::symlink_metadata(pipe) else { return false };
    if !before.file_type().is_socket_like() {
        return false;
    }
    let refused = match tokio::time::timeout(std::time::Duration::from_millis(500), UnixStream::connect(pipe)).await {
        Ok(Err(error)) => error.raw_os_error() == Some(libc::ECONNREFUSED),
        _ => false,
    };
    if !refused {
        return false;
    }
    match std::fs::symlink_metadata(pipe) {
        Ok(after) if after.file_type().is_socket_like() && after.ino() == before.ino() && after.dev() == before.dev() => std::fs::remove_file(pipe).is_ok(),
        _ => false,
    }
}

trait SocketLike {
    fn is_socket_like(&self) -> bool;
}

impl SocketLike for std::fs::FileType {
    fn is_socket_like(&self) -> bool {
        use std::os::unix::fs::FileTypeExt;
        self.is_socket()
    }
}

impl Daemon {
    pub fn listen(self: &Rc<Self>, pipe: &Path) -> io::Result<UnixListener> {
        crate::layout::prepare_socket_directory(pipe).map_err(io::Error::other)?;
        let listener = UnixListener::bind(pipe)?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(pipe, std::fs::Permissions::from_mode(0o600))?;
        Ok(listener)
    }

    pub fn serve(self: &Rc<Self>, listener: UnixListener, pipe: &Path) {
        self.listening.set(true);
        *self.pipe.borrow_mut() = Some(pipe.to_path_buf());
        let daemon = self.clone();
        let task = tokio::task::spawn_local(async move {
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => {
                        let daemon = daemon.clone();
                        tokio::task::spawn_local(async move { daemon.on_connection(stream).await });
                    }
                    Err(error) => {
                        let transient = matches!(error.raw_os_error(), Some(libc::EMFILE | libc::ENFILE | libc::ENOBUFS | libc::ENOMEM | libc::ECONNABORTED));
                        if !transient {
                            crate::log(&format!("ipc accept failed {error}"));
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                    }
                }
            }
        });
        *self.accept_task.borrow_mut() = Some(task);
    }

    pub fn close_ipc(&self) {
        self.close_features();
        if let Some(task) = self.accept_task.borrow_mut().take() {
            task.abort();
        }
        self.listening.set(false);
        let writers: Vec<Rc<ConnWriter>> = self.connections.borrow_mut().drain(..).collect();
        for writer in writers {
            writer.destroy();
        }
    }

    async fn on_connection(self: Rc<Self>, stream: UnixStream) {
        let fd = stream.as_raw_fd();
        // A Unix socket on macOS buffers 8 KB, less than one burst of output
        // frames relayed from a worker; the 16 KB high-water mark then skips
        // frames a client that keeps up would have read.
        let sndbuf: libc::c_int = CLIENT_SNDBUF;
        unsafe { libc::setsockopt(fd, libc::SOL_SOCKET, libc::SO_SNDBUF, &sndbuf as *const libc::c_int as *const libc::c_void, std::mem::size_of::<libc::c_int>() as libc::socklen_t) };
        let (mut reader, write_half) = stream.into_split();
        let writer = ConnWriter::new(write_half, fd);
        self.connections.borrow_mut().push(writer.clone());
        let writer_task = tokio::task::spawn_local(writer.clone().run());
        let peer_refusal = peer_refusal(fd);
        if peer_refusal.is_some() {
            diag::record_throttled("ipc_rejected:sandboxed", 5000, "ipc_rejected", json!({ "stage": "peer_sandboxed" }));
        }
        let conn = Rc::new(Connection {
            peer_refusal,
            client_id: format!("cli-{}", termbridge_common::paths::random_uuid()),
            project_root: RefCell::new(None),
            aborted: Cell::new(false),
            inflight: Cell::new(0),
            attach_lock: tokio::sync::Mutex::new(()),
            attached: RefCell::new(None),
            writer: writer.clone(),
        });
        let mut parser = FrameParser::default();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            // Backpressure: while this client leaves its replies unread, stop
            // reading its requests, so it cannot make the daemon queue more.
            if writer.writable_length() > MAX_BUFFERED {
                writer.below(MAX_BUFFERED).await;
                if writer.destroyed() {
                    break;
                }
            }
            let read = tokio::select! {
                read = reader.read(&mut buf) => read,
                _ = writer.closed.notified() => break,
            };
            let n = match read {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            match parser.push(&buf[..n]) {
                Ok(messages) => {
                    for message in messages {
                        let daemon = self.clone();
                        let conn = conn.clone();
                        tokio::task::spawn_local(async move { daemon.handle(conn, message).await });
                    }
                }
                Err(error) => {
                    diag::record_throttled("ipc_rejected:parse", 5000, "ipc_rejected", json!({ "stage": "parse" }));
                    writer.write(error_response(&Value::Null, RPC_PARSE, &error, None));
                    writer.end();
                    let _ = writer_task.await;
                    writer.destroy();
                    self.cleanup_connection(&conn);
                    return;
                }
            }
        }
        writer.destroy();
        writer_task.abort();
        self.cleanup_connection(&conn);
    }

    fn cleanup_connection(self: &Rc<Self>, conn: &Rc<Connection>) {
        if conn.aborted.replace(true) {
            return;
        }
        self.connections.borrow_mut().retain(|w| !Rc::ptr_eq(w, &conn.writer));
        self.release_client(&conn.client_id);
        if let Some((id, key)) = conn.attached.borrow_mut().take() {
            self.detach(&id, key, Some(&conn.client_id));
        }
    }

    fn audit_denied(self: &Rc<Self>, client_id: &str, method: &str, params: &Value, result_code: &str) {
        let terminal_id = params.get("id").and_then(Value::as_str);
        let action = method.strip_prefix("terminal.").unwrap_or(method);
        self.audit(Some(client_id), terminal_id, action, None, Some(result_code));
    }

    async fn handle(self: Rc<Self>, conn: Rc<Connection>, message: Value) {
        if conn.writer.destroyed() {
            return;
        }
        let id = message.get("id").cloned();
        let method = match message.get("method") {
            Some(Value::String(m)) if !m.is_empty() => Some(m.clone()),
            Some(other) if params::truthy(other) => Some(params::js_string(other)),
            _ => None,
        };
        let valid = message.is_object() && message.get("jsonrpc").and_then(Value::as_str) == Some("2.0") && method.is_some();
        let Some(method) = method.filter(|_| valid) else {
            diag::record_throttled("ipc_rejected:invalid_request", 5000, "ipc_rejected", json!({ "stage": "invalid_request" }));
            conn.writer.write(error_response(&Value::Null, RPC_INVALID_REQUEST, "Invalid JSON-RPC request", None));
            return;
        };
        let params = match message.get("params") {
            None | Some(Value::Null) => Value::Object(Obj::new()),
            Some(value) => value.clone(),
        };
        if let Some(refusal) = &conn.peer_refusal {
            self.audit_denied(&conn.client_id, &method, &params, code::AUTH_FAILED);
            if let Some(id) = &id {
                conn.writer.write(error_response(id, RPC_AUTH, refusal, Some(code::AUTH_FAILED)));
            }
            return;
        }
        let authed = authorized(message.get("auth").and_then(Value::as_str), &crate::daemon::auth_token());
        if !authed {
            diag::record_throttled(&format!("ipc_rejected:auth:{method}"), 5000, "ipc_rejected", json!({ "stage": "auth", "method": method }));
            self.audit_denied(&conn.client_id, &method, &params, code::AUTH_FAILED);
            if let Some(id) = &id {
                conn.writer.write(error_response(id, RPC_AUTH, "Authentication failed", Some(code::AUTH_FAILED)));
            }
            return;
        }
        let is_notification = id.is_none();
        if conn.inflight.get() + 1 > MAX_INFLIGHT {
            diag::record_throttled("ipc_rejected:in_flight", 5000, "ipc_rejected", json!({ "stage": "in_flight", "method": method }));
            if let Some(id) = &id {
                conn.writer.write(error_response(id, RPC_INTERNAL, "too many in-flight requests", Some(code::RESOURCE_EXHAUSTED)));
            }
            return;
        }
        conn.inflight.set(conn.inflight.get() + 1);
        let started = std::time::Instant::now();
        let serialized = method == "terminal.attach" || method == "terminal.detach";
        let outcome = if serialized {
            let _guard = conn.attach_lock.lock().await;
            self.dispatch_checked(&conn, &method, &params, is_notification).await
        } else {
            self.dispatch_checked(&conn, &method, &params, is_notification).await
        };
        let elapsed_ms = started.elapsed().as_millis() as u64;
        match &outcome {
            Ok(result) => record_request(&method, result.get("ok") != Some(&Value::Bool(false)), code_of(result), elapsed_ms),
            Err((rpc_code, error)) => {
                // The text may hold paths: daemon.log only, never diagnostics.jsonl.
                crate::log(&format!("ipc {method} failed (rpc {rpc_code}): {error}"));
                record_request(&method, false, "DAEMON_INTERNAL_ERROR", elapsed_ms);
            }
        }
        match outcome {
            Ok(result) => {
                if result.get("ok") == Some(&Value::Bool(false)) {
                    let result_code = code_of(&result);
                    if [code::AUTH_FAILED, code::AUTH_SCOPE_DENIED, code::CONTROL_CONFLICT, code::PATH_NOT_ALLOWED].contains(&result_code) {
                        self.audit_denied(&conn.client_id, &method, &params, result_code);
                    }
                }
                if let Some(id) = &id {
                    conn.writer.write(response(id, result));
                }
            }
            Err((rpc_code, error)) => {
                if let Some(id) = &id {
                    conn.writer.write(error_response(id, rpc_code, &error, Some(failure_code(rpc_code, &error))));
                }
            }
        }
        conn.inflight.set(conn.inflight.get().saturating_sub(1));
        if conn.writer.destroyed() {
            self.release_client(&conn.client_id);
        }
    }

    async fn dispatch_checked(self: &Rc<Self>, conn: &Rc<Connection>, method: &str, params: &Value, is_notification: bool) -> Result<Value, (i64, String)> {
        if conn.writer.destroyed() || conn.aborted.get() {
            return Ok(fail(code::WORKER_UNREACHABLE, "Connection closed"));
        }
        let Some(spec) = params::method_spec(method) else { return Err((RPC_METHOD_NOT_FOUND, format!("Method not found: {method}"))) };
        let raw_project = params.get("project_root").filter(|v| !v.is_null()).or_else(|| params.get("projectRoot"));
        let has_project = raw_project.and_then(Value::as_str).is_some_and(|p| !p.trim().is_empty());
        if spec.write && !has_project && conn.project_root.borrow().is_none() {
            return Ok(fail(code::INVALID_ARGUMENT, "project_root is required"));
        }
        if let Err(issues) = params::check(method, &spec, params) {
            return Ok(fail(code::INVALID_ARGUMENT, &format!("invalid params for {method}: {issues}")));
        }
        if has_project {
            *conn.project_root.borrow_mut() = raw_project.and_then(Value::as_str).map(str::to_string);
        }
        let project = conn.project_root.borrow().clone().unwrap_or_else(|| crate::daemon::startup_cwd().display().to_string());
        // Scope checks below look up the project's git roots synchronously;
        // resolve them here, off the event loop, so a hanging git cannot stall
        // every other connection.
        if method != "ping" {
            crate::scope::git_roots(&project).await;
        }
        let empty = Obj::new();
        let map = params.as_object().unwrap_or(&empty);
        self.dispatch(conn, method, map, &project, is_notification).await.map_err(|error| (RPC_INTERNAL, error))
    }

    async fn dispatch(self: &Rc<Self>, conn: &Rc<Connection>, method: &str, p: &Obj, project: &str, is_notification: bool) -> Result<Value, String> {
        let client = Some(conn.client_id.as_str());
        let generation = || to_generation(p.get("generation")).unwrap_or(0);
        Ok(match method {
            "terminal.run" => self.run(project, p, client).await,
            "terminal.wait_run" => {
                let timeout = match p.get("timeout_ms") {
                    None | Some(Value::Null) => 5000.0,
                    Some(value) => params::js_number_of(value),
                };
                self.wait_run(project, &text(p.get("run_id")), timeout).await
            }
            "terminal.runs" => self.list_runs(project, p),
            "terminal.events" => self.events(project, p).await,
            "terminal.history" => self.history(project, &text(p.get("id"))),
            "terminal.history_read" => self.history_read(project, p, false).await,
            "terminal.history_search" => self.history_read(project, p, true).await,
            "terminal.diagnostics" => self.diagnostics(project, strict_flag(p.get("bundle"))).await,
            "tasks.plan" => self.task_plan(project, p).await,
            "tasks.start" => self.start_tasks(project, p).await,
            "tasks.status" => self.task_status(project, optional_text(p.get("group_id")).as_deref()),
            "tasks.stop" => self.stop_tasks(project, &text(p.get("group_id"))).await,
            "ping" => {
                let mut pong = obj! { "ok" => true, "pong" => true, "protocol" => termbridge_common::contract::IPC_PROTOCOL_VERSION };
                if std::env::var_os("TERMBRIDGE_CACHE_STATS").is_some_and(|v| !v.is_empty()) {
                    pong.insert("cache".into(), json!({}));
                }
                Value::Object(pong)
            }
            "health" => self.health().await,
            "terminal.create" => self
                .create(crate::sessions::CreateInput {
                    name: text(p.get("name")),
                    project_root: project.to_string(),
                    cwd: optional_text(p.get("cwd")),
                    command: optional_text(p.get("command")),
                    cols: optional_number(p.get("cols")),
                    rows: optional_number(p.get("rows")),
                    keep_awake: p.get("keep_awake").map(|v| *v == Value::Bool(true)),
                    client_id: client.map(str::to_string),
                    env: None,
                })
                .await?,
            "terminal.list" => self.list(project, crate::params::flag(p.get("all"))),
            "terminal.prune" => self.prune(project, crate::params::flag(p.get("all")), crate::params::flag(p.get("keep_logs")), client).await,
            "terminal.inspect" => self.inspect(optional_text(p.get("id")).as_deref(), optional_text(p.get("name")).as_deref(), project).await,
            "terminal.read" => {
                let format = match p.get("format") {
                    None | Some(Value::Null) => "plain".to_string(),
                    Some(value) => params::js_string(value),
                };
                self.read(&text(p.get("cursor")), Some(project), optional_number(p.get("max_bytes")), optional_number(p.get("max_lines")), None, &format).await
            }
            "terminal.send" => {
                let id = text(p.get("id"));
                let body = text(p.get("text"));
                let submit = flag(p.get("submit"));
                if !is_notification {
                    self.send(&id, generation(), &body, submit, client, Some(project)).await
                } else {
                    // Keystrokes from a person attached to this terminal are never
                    // refused by another client's write lease.
                    let attached_here = conn.attached.borrow().as_ref().is_some_and(|(attached, _)| *attached == id);
                    let sent = self.send_quiet(&id, generation(), &body, submit, client, Some(project), attached_here);
                    if !is_ok(&sent) {
                        let mut note = obj! { "id" => id, "code" => sent["code"].clone(), "message" => sent["message"].clone() };
                        for key in ["holder", "until"] {
                            if let Some(value) = sent.get(key) {
                                note.insert(key.into(), value.clone());
                            }
                        }
                        conn.writer.write(notification("terminal.input_rejected", note));
                    }
                    Value::Null
                }
            }
            "terminal.stop" => self.stop(&text(p.get("id")), generation(), flag(p.get("force")), client, Some(project)).await?,
            "terminal.delete" => self.delete(&text(p.get("id")), Some(generation()), flag(p.get("keep_logs")), client, Some(project)).await?,
            "terminal.resize" => {
                let number = |key: &str| p.get(key).map(params::js_number_of).unwrap_or(f64::NAN);
                let id = text(p.get("id"));
                let attached_here = conn.attached.borrow().as_ref().is_some_and(|(attached, _)| *attached == id);
                self.resize(&id, generation(), number("cols"), number("rows"), client, Some(project), attached_here).await
            }
            "terminal.detach" => {
                let attached = conn.attached.borrow_mut().take();
                match attached {
                    None => Value::Object(obj! { "ok" => true, "code" => code::OK, "message" => "Not attached" }),
                    Some((id, key)) => self.detach(&id, key, client),
                }
            }
            "terminal.attach" => self.attach_connection(conn, p, project).await,
            "terminal.wait" => {
                self.wait(crate::sessions::WaitInput {
                    id: optional_text(p.get("id")),
                    name: optional_text(p.get("name")),
                    cursor: optional_text(p.get("cursor")),
                    project_root: project.to_string(),
                    pattern: optional_text(p.get("pattern")),
                    regex: flag(p.get("regex")),
                    timeout_ms: optional_number(p.get("timeout_ms")),
                    exit: flag(p.get("exit")),
                })
                .await
            }
            "terminal.search" => self.search(optional_text(p.get("id")).as_deref(), optional_text(p.get("name")).as_deref(), project, &text(p.get("query")), flag(p.get("regex")), optional_number(p.get("max_hits"))).await,
            "terminal.claim_prepare" => self.prepare_claim(&text(p.get("name")), project, optional_text(p.get("cwd")).as_deref(), optional_text(p.get("command")).as_deref(), optional_number(p.get("cols")), optional_number(p.get("rows")), client),
            "terminal.claim_complete" => self.complete_claim(&text(p.get("token")), optional_text(p.get("command")).as_deref(), optional_text(p.get("cwd")).as_deref(), optional_number(p.get("cols")), optional_number(p.get("rows")), client).await?,
            "terminal.lease" => {
                if flag(p.get("release")) {
                    self.release_lease(&text(p.get("id")), client, Some(project))
                } else {
                    self.acquire_lease(&text(p.get("id")), generation(), client, optional_number(p.get("ttl_ms")), Some(project))
                }
            }
            "ui.status" => self.ui_status(p, project).await,
            "daemon.shutdown" => {
                let kill_workers = flag(p.get("kill_workers"));
                let requested = self.shutdown_requested.borrow().clone();
                if let Some(request) = requested {
                    tokio::task::spawn_local(async move {
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        request(kill_workers);
                    });
                }
                Value::Object(obj! { "ok" => true, "code" => code::OK, "message" => "Daemon shutting down" })
            }
            "audit.list" => {
                let limit = match p.get("limit") {
                    None | Some(Value::Null) => 50.0,
                    Some(value) => params::js_number_of(value),
                };
                Value::Object(obj! { "ok" => true, "code" => code::OK, "message" => "ok", "events" => self.registry.list_audit(if limit.is_finite() { limit.floor() as i64 } else { 0 }) })
            }
            "terminal.doctor" => self.doctor(project).await,
            other => return Err(format!("Method not found: {other}")),
        })
    }

    async fn attach_connection(self: &Rc<Self>, conn: &Rc<Connection>, p: &Obj, project: &str) -> Value {
        let client = Some(conn.client_id.as_str());
        let existing = conn.attached.borrow_mut().take();
        if let Some((id, key)) = existing {
            self.detach(&id, key, client);
        }
        let id = text(p.get("id"));
        let generation = to_generation(p.get("generation"));
        let output = Rc::new(SequencedOutput { writer: conn.writer.clone(), paused: Cell::new(false), skipped: Cell::new(0), gap: Cell::new(None), last_seq: Cell::new(None), on_gap: RefCell::new(None) });
        {
            let gap_output = Rc::downgrade(&output);
            let gap_id = id.clone();
            *output.on_gap.borrow_mut() = Some(Box::new(move |from, to| {
                let Some(output) = gap_output.upgrade() else { return };
                let note = obj! { "id" => gap_id, "from_seq" => from, "to_seq" => to, "next_cursor" => encode_cursor(&gap_id, generation.unwrap_or(1), from, 0) };
                output.write(notification("terminal.gap", note), None);
            }));
        }
        let listener_output = output.clone();
        let listener_id = id.clone();
        let listener: AttachListener = Rc::new(move |event: AttachEvent| match event {
            AttachEvent::Output { data, seq } => {
                let note = obj! { "id" => listener_id, "data" => data, "seq" => seq };
                listener_output.write(notification("terminal.output", note), Some(seq));
            }
            AttachEvent::Exit { exit_code, details } => {
                let mut note = obj! { "id" => listener_id, "exit_code" => exit_code };
                if let Some(details) = details {
                    note.insert("exit_signal".into(), json!(details.exit_signal));
                    note.insert("termination_reason".into(), json!(details.termination_reason));
                    note.insert("output_complete".into(), json!(details.output_complete));
                    note.insert("unpersisted_bytes".into(), json!(details.unpersisted_bytes));
                }
                listener_output.write(notification("terminal.exit", note), None);
            }
        });
        let aborted_conn = conn.clone();
        let aborted = move || aborted_conn.aborted.get() || aborted_conn.writer.destroyed();
        let (result, key) = self.attach(&id, generation, listener, client, Some(project), &aborted).await;
        if let Some(key) = key.filter(|_| is_ok(&result)) {
            if conn.writer.destroyed() || conn.aborted.get() {
                self.detach(&id, key, client);
            } else {
                *conn.attached.borrow_mut() = Some((id, key));
            }
        }
        result
    }

    async fn ui_status(self: &Rc<Self>, p: &Obj, project: &str) -> Value {
        let key = crate::scope::normalize_path(project).key;
        let ids: std::collections::HashSet<String> = self.registry.history_terminals(&key).into_iter().filter_map(|row| row.get("id").and_then(Value::as_str).map(str::to_string)).collect();
        let workers: Vec<Value> = self.worker_health().into_iter().filter(|w| w["id"].as_str().is_some_and(|id| ids.contains(id))).collect();
        let diagnostics = self.diagnostics(project, false).await;
        let (events, next_cursor, gap) = match p.get("cursor").and_then(Value::as_str) {
            Some(cursor) => {
                let page = self.events(project, &obj! { "cursor" => cursor, "timeout_ms" => 0, "limit" => 100 }).await;
                (page.get("events").cloned().unwrap_or_else(|| json!([])), page.get("next_cursor").cloned(), page.get("gap").cloned().unwrap_or(Value::Bool(false)))
            }
            None => (json!([]), diagnostics.get("event_cursor").cloned(), Value::Bool(false)),
        };
        let mut map = crate::results::fields(diagnostics);
        map.insert("workers".into(), Value::Array(workers));
        let live: Vec<String> = self.live_ids().into_iter().filter(|id| ids.contains(id)).collect();
        map.insert("daemon".into(), json!({ "live_terminals": live }));
        map.insert("events".into(), events);
        match next_cursor {
            Some(cursor) => {
                map.insert("next_cursor".into(), cursor);
            }
            None => {
                map.remove("next_cursor");
            }
        }
        map.insert("gap".into(), gap);
        Value::Object(map)
    }

    pub async fn health(self: &Rc<Self>) -> Value {
        let pid = std::process::id();
        let independent = crate::procs::independence_report().await;
        let is_independent = independent["independent"].as_bool().unwrap_or(false);
        let listening = self.listening.get();
        let (db_present, registry_writable) = self.registry_file_state();
        let workers = self.worker_health();
        let unreachable = workers.iter().filter(|w| w["ok"] != Value::Bool(true)).count();
        let lost = self.registry.list_all().iter().filter(|row| row.status == crate::state::LOST).count();
        let ok = is_independent && listening && db_present && registry_writable && unreachable == 0 && lost == 0;
        let now = crate::util::now_ms();
        Value::Object(obj! {
            "ok" => ok,
            "product" => "termbridged",
            "version" => termbridge_common::contract::PRODUCT_VERSION,
            "runtime" => crate::daemon::runtime(),
            "protocol" => termbridge_common::contract::IPC_PROTOCOL_VERSION,
            "pid" => pid,
            "ppid" => unsafe { libc::getppid() },
            "started_at" => self.started_at,
            "uptime_ms" => now.saturating_sub(self.started_at),
            "independent" => is_independent,
            "independence_reason" => independent["reason"].clone(),
            "in_job" => false,
            "live_terminals" => self.live_ids(),
            "workers" => workers,
            "workers_unreachable" => unreachable,
            "lost_terminals" => lost,
            "registry_writable" => registry_writable,
            "ipc_listening" => listening,
            "config" => self.config().daemon_json()
        })
    }
}

/// An empty token (auth.token unreadable or not created) authorizes nobody,
/// even a client that sends an empty string.
fn authorized(auth: Option<&str>, token: &str) -> bool {
    !token.is_empty() && auth.is_some_and(|auth| termbridge_common::paths::tokens_equal(auth, token))
}

#[cfg(target_os = "macos")]
extern "C" {
    /// libsystem_sandbox (part of libSystem): nonzero when `pid` runs under a
    /// sandbox profile, for a NULL operation and SANDBOX_FILTER_NONE.
    fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, filter: libc::c_int, ...) -> libc::c_int;
}

/// The pid at the other end of a connected Unix socket.
#[cfg(target_os = "macos")]
fn peer_pid(fd: RawFd) -> Option<libc::pid_t> {
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc = unsafe { libc::getsockopt(fd, libc::SOL_LOCAL, libc::LOCAL_PEERPID, &mut pid as *mut libc::pid_t as *mut libc::c_void, &mut len) };
    (rc == 0 && pid > 0).then_some(pid)
}

#[cfg(target_os = "macos")]
fn process_sandboxed(pid: libc::pid_t) -> bool {
    unsafe { sandbox_check(pid, std::ptr::null(), 0) != 0 }
}

/// Codex runs model-issued commands under a seatbelt sandbox that can still
/// read auth.token and, with network access, connect to this socket; such a
/// command would drive terminals without the MCP approval prompts. So a
/// sandboxed peer is refused whatever token it presents. TermBridge's own MCP
/// server and CLI run unsandboxed (Codex starts MCP servers outside the
/// sandbox). A peer whose pid cannot be read is refused too.
fn peer_refusal(fd: RawFd) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let Some(pid) = peer_pid(fd) else { return Some("Authentication failed: cannot identify the connecting process".into()) };
        if process_sandboxed(pid) {
            return Some("Sandboxed processes can't drive TermBridge: this connection comes from a sandboxed process (such as a command Codex runs in its sandbox). Use the TermBridge MCP tools instead.".into());
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = fd;
        None
    }
}

/// The ReasonCode sent with a request that failed inside the daemon. Argument
/// problems never get here (they are ok:false results), so a fault must not
/// read as INVALID_ARGUMENT: that sends a model off to rewrite correct
/// parameters. Running out of files, memory or disk is RESOURCE_EXHAUSTED.
fn failure_code(rpc_code: i64, error: &str) -> &'static str {
    if rpc_code == RPC_METHOD_NOT_FOUND {
        return code::FEATURE_UNAVAILABLE;
    }
    let lowered = error.to_lowercase();
    let exhausted = ["emfile", "enfile", "enospc", "enomem", "too many open files", "no space left", "disk is full"].iter().any(|needle| lowered.contains(needle));
    if exhausted { code::RESOURCE_EXHAUSTED } else { code::DAEMON_INTERNAL_ERROR }
}

/// Results a client sees all the time; not worth a record outside verbose mode.
const ROUTINE_CODES: [&str; 3] = [code::NO_OUTPUT_YET, code::WAIT_TIMEOUT, code::NO_MANAGED_TERMINAL];
/// Methods that block on purpose (long polls, interactive attach).
const WAITING_METHODS: [&str; 6] = ["terminal.wait", "terminal.wait_run", "terminal.events", "terminal.attach", "tasks.stop", "daemon.shutdown"];
const SLOW_MS: u64 = 2000;

/// One record per request in verbose mode; otherwise only failures that are
/// not routine and requests that took unusually long, throttled per method
/// and code. Method, outcome code and duration only: never parameters.
fn record_request(method: &str, ok: bool, result_code: &str, elapsed_ms: u64) {
    let slow = elapsed_ms >= SLOW_MS && !WAITING_METHODS.contains(&method);
    let data = json!({ "method": method, "ok": ok, "code": result_code, "ms": elapsed_ms, "slow": slow });
    if diag::verbose() {
        diag::record("ipc_request", data);
    } else if slow || (!ok && !ROUTINE_CODES.contains(&result_code)) {
        diag::record_throttled(&format!("ipc_request:{method}:{result_code}:{slow}"), 10_000, "ipc_request", data);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn daemon_faults_are_not_reported_as_bad_arguments() {
        assert_eq!(failure_code(RPC_INTERNAL, "Processes stopped but the exit state could not be persisted"), code::DAEMON_INTERNAL_ERROR);
        assert_eq!(failure_code(RPC_INTERNAL, "open: Too many open files (os error 24)"), code::RESOURCE_EXHAUSTED);
        assert_eq!(failure_code(RPC_INTERNAL, "database or disk is full"), code::RESOURCE_EXHAUSTED);
        assert_eq!(failure_code(RPC_METHOD_NOT_FOUND, "Method not found: x"), code::FEATURE_UNAVAILABLE);
    }

    #[test]
    fn an_empty_token_authorizes_nobody() {
        assert!(!authorized(Some(""), ""), "an unreadable auth.token must not accept an empty auth");
        assert!(!authorized(None, ""));
        assert!(!authorized(Some("x"), "secret"));
        assert!(authorized(Some("secret"), "secret"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_peer_is_identified_and_refused() {
        // Our own end of a socket pair: an unsandboxed peer is accepted.
        let (left, _right) = std::os::unix::net::UnixStream::pair().unwrap();
        assert_eq!(peer_pid(left.as_raw_fd()), Some(std::process::id() as libc::pid_t));
        assert_eq!(peer_refusal(left.as_raw_fd()), None);
        // sandbox-exec applies the profile, then execs the command in place.
        let mut child = std::process::Command::new("/usr/bin/sandbox-exec").args(["-p", "(version 1)(allow default)", "/bin/sleep", "30"]).spawn().unwrap();
        let pid = child.id() as libc::pid_t;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut sandboxed = false;
        while !sandboxed && std::time::Instant::now() < deadline {
            sandboxed = process_sandboxed(pid);
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(sandboxed, "sandbox_check did not report the sandbox-exec child as sandboxed");
        assert!(!process_sandboxed(std::process::id() as libc::pid_t));
    }
}
