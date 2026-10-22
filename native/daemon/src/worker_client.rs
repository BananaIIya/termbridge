//! The daemon's connection to one worker (formerly apps/daemon/worker-client.ts, removed in S2):
//! authenticated JSON-RPC over the worker socket, notifications, close.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use termbridge_common::diag;
use termbridge_common::protocol::{encode_frame, FrameParser};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot, OwnedSemaphorePermit, Semaphore};
use tokio::task::JoinHandle;

use crate::daemon::auth_token;

type Pending = Rc<RefCell<HashMap<u64, oneshot::Sender<Result<Value, WorkerError>>>>>;

/// Why a worker request failed.
#[derive(Clone, Debug, PartialEq)]
pub enum WorkerError {
    /// The worker answered with a JSON-RPC error: it refused the request or
    /// reports why it could not do it. `code` is the reply's `error.data.code`
    /// (a WORKER_RESULT_CODES value), absent for an auth failure.
    Refused { message: String, code: Option<String> },
    /// No answer: not connected, closed or timed out. Whether the worker
    /// acted on the request is unknown.
    Transport(String),
    /// The daemon's queue to this worker is full, so the request was never
    /// written. Nothing reached the worker; the connection stays healthy.
    QueueFull,
}

const QUEUE_FULL_MESSAGE: &str = "The worker's request queue is full; this request was not sent";

impl WorkerError {
    pub fn message(&self) -> &str {
        match self {
            WorkerError::Refused { message, .. } | WorkerError::Transport(message) => message,
            WorkerError::QueueFull => QUEUE_FULL_MESSAGE,
        }
    }
}

impl From<WorkerError> for String {
    fn from(error: WorkerError) -> String {
        match error {
            WorkerError::Refused { message, .. } | WorkerError::Transport(message) => message,
            WorkerError::QueueFull => QUEUE_FULL_MESSAGE.to_string(),
        }
    }
}

/// Bytes and frames the daemon queues for one worker, the frame being written
/// included. A worker that stops reading its socket can hold no more than this.
const MAX_QUEUED_BYTES: usize = 1024 * 1024;
const MAX_QUEUED_FRAMES: usize = 1024;

struct QueuedFrame {
    bytes: Vec<u8>,
    // Released when the frame is written, dropped with the queue, or dropped
    // by an aborted write.
    _permit: OwnedSemaphorePermit,
}
pub type NotificationHandler = Rc<dyn Fn(&str, Value)>;
pub type CloseHandler = Rc<dyn Fn()>;

/// Owns the reservation in the connection that sent this request. Cleanup
/// also runs when the caller cancels the future before its RPC timeout.
struct PendingRequest {
    id: u64,
    pending: Pending,
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        self.pending.borrow_mut().remove(&self.id);
    }
}

struct Connection {
    writer: mpsc::Sender<QueuedFrame>,
    budget: Arc<Semaphore>,
    pending: Pending,
    tasks: Vec<JoinHandle<()>>,
    serial: u64,
}

impl Connection {
    fn enqueue(&self, bytes: Vec<u8>) -> Result<(), WorkerError> {
        let size = u32::try_from(bytes.len()).ok().filter(|n| *n as usize <= MAX_QUEUED_BYTES).ok_or(WorkerError::QueueFull)?;
        let permit = self.budget.clone().try_acquire_many_owned(size).map_err(|_| WorkerError::QueueFull)?;
        self.writer.try_send(QueuedFrame { bytes, _permit: permit }).map_err(|error| match error {
            mpsc::error::TrySendError::Full(_) => WorkerError::QueueFull,
            mpsc::error::TrySendError::Closed(_) => WorkerError::Transport("worker is not connected".into()),
        })
    }
}

pub struct WorkerClient {
    pipe: PathBuf,
    connection: RefCell<Option<Connection>>,
    next_id: Cell<u64>,
    serials: Cell<u64>,
    pub on_notification: RefCell<Option<NotificationHandler>>,
    pub on_close: RefCell<Option<CloseHandler>>,
}

impl Drop for WorkerClient {
    fn drop(&mut self) {
        // A handshake cancelled before the client was published (daemon
        // shutdown during recovery) must not leave its socket and tasks behind.
        self.close();
    }
}

const NOTIFICATIONS: [&str; 4] = ["terminal.output", "terminal.seq", "terminal.run", "terminal.exit"];

impl WorkerClient {
    pub fn new(pipe: &Path) -> Rc<Self> {
        Rc::new(WorkerClient { pipe: pipe.to_path_buf(), connection: RefCell::new(None), next_id: Cell::new(1), serials: Cell::new(0), on_notification: RefCell::new(None), on_close: RefCell::new(None) })
    }

    pub fn is_connected(&self) -> bool {
        self.connection.borrow().as_ref().is_some_and(|c| !c.writer.is_closed())
    }

    pub async fn connect(self: &Rc<Self>, timeout_ms: u64) -> Result<(), String> {
        if self.is_connected() {
            return Ok(());
        }
        let stream = match tokio::time::timeout(Duration::from_millis(timeout_ms), UnixStream::connect(&self.pipe)).await {
            Err(_) => return Err("worker connect timeout".into()),
            Ok(Err(error)) => return Err(error.to_string()),
            Ok(Ok(stream)) => stream,
        };
        let (mut read, mut write) = stream.into_split();
        let (tx, mut rx) = mpsc::channel::<QueuedFrame>(MAX_QUEUED_FRAMES);
        let budget = Arc::new(Semaphore::new(MAX_QUEUED_BYTES));
        let pending: Pending = Rc::new(RefCell::new(HashMap::new()));
        let serial = self.serials.get() + 1;
        self.serials.set(serial);
        let writer_task = tokio::task::spawn_local(async move {
            while let Some(frame) = rx.recv().await {
                if write.write_all(&frame.bytes).await.is_err() {
                    break;
                }
            }
            let _ = write.shutdown().await;
        });
        let weak = Rc::downgrade(self);
        let reader_pending = pending.clone();
        let reader_task = tokio::task::spawn_local(async move {
            let mut parser = FrameParser::default();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = match read.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let Ok(messages) = parser.push(&buf[..n]) else { break };
                for message in messages {
                    let id = message.get("id").and_then(Value::as_u64);
                    if let Some(id) = id {
                        if let Some(sender) = reader_pending.borrow_mut().remove(&id) {
                            let outcome = match message.get("error") {
                                Some(error) => Err(WorkerError::Refused {
                                    message: error.get("message").and_then(Value::as_str).unwrap_or("worker error").to_string(),
                                    code: error.get("data").and_then(|data| data.get("code")).and_then(Value::as_str).map(str::to_string),
                                }),
                                None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                            };
                            let _ = sender.send(outcome);
                            continue;
                        }
                    }
                    let Some(method) = message.get("method").and_then(Value::as_str) else { continue };
                    let Some(client) = weak.upgrade() else { return };
                    client.dispatch_notification(method, message.get("params").cloned().unwrap_or(Value::Null));
                }
            }
            for (_, sender) in reader_pending.borrow_mut().drain() {
                let _ = sender.send(Err(WorkerError::Transport("worker closed".into())));
            }
            if let Some(client) = weak.upgrade() {
                let current = client.connection.borrow().as_ref().is_some_and(|c| c.serial == serial);
                if current {
                    if let Some(connection) = client.connection.borrow_mut().take() {
                        for task in connection.tasks {
                            task.abort();
                        }
                    }
                    // Cloned out first: the handler may close this client.
                    let handler = client.on_close.borrow().clone();
                    if let Some(handler) = handler {
                        handler();
                    }
                }
            }
        });
        // Closing aborts both halves, so the worker sees the socket go away at once.
        *self.connection.borrow_mut() = Some(Connection { writer: tx, budget, pending, tasks: vec![writer_task, reader_task], serial });
        Ok(())
    }

    fn dispatch_notification(&self, method: &str, params: Value) {
        let handler = self.on_notification.borrow().clone();
        let Some(handler) = handler else { return };
        if !NOTIFICATIONS.contains(&method) {
            diag::record_throttled(&format!("worker_protocol:{method}:notification"), 30_000, "worker_protocol", json!({ "method": method, "direction": "notification", "issues": "unknown notification method" }));
            return;
        }
        if let Err(issues) = check_notification(method, &params) {
            diag::record_throttled(&format!("worker_protocol:{method}:notification"), 30_000, "worker_protocol", json!({ "method": method, "direction": "notification", "issues": issues }));
            return;
        }
        handler(method, params);
    }

    /// A raw request: the result value, or the worker's error message.
    pub async fn request(self: &Rc<Self>, method: &str, params: Value, timeout_ms: u64) -> Result<Value, String> {
        self.request_detailed(method, params, timeout_ms).await.map_err(String::from)
    }

    /// A raw request whose failure says whether the worker answered (and
    /// with which `error.data.code`) or never did.
    pub async fn request_detailed(self: &Rc<Self>, method: &str, params: Value, timeout_ms: u64) -> Result<Value, WorkerError> {
        if !self.is_connected() {
            self.connect(4000).await.map_err(WorkerError::Transport)?;
        }
        let id = self.next_id.get();
        self.next_id.set(id + 1);
        let (sender, receiver) = oneshot::channel();
        let _request = {
            let connection = self.connection.borrow();
            let Some(connection) = connection.as_ref() else { return Err(WorkerError::Transport("worker is not connected".into())) };
            connection.pending.borrow_mut().insert(id, sender);
            let request = PendingRequest { id, pending: connection.pending.clone() };
            let frame = encode_frame(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params, "auth": auth_token() }));
            connection.enqueue(frame)?;
            request
        };
        match tokio::time::timeout(Duration::from_millis(timeout_ms), receiver).await {
            Err(_) => Err(WorkerError::Transport("worker RPC timeout".into())),
            Ok(Err(_)) => Err(WorkerError::Transport("worker closed".into())),
            Ok(Ok(outcome)) => outcome,
        }
    }

    /// A contract call: the result checked against the method's shape.
    pub async fn call<T: DeserializeOwned>(self: &Rc<Self>, method: &str, params: Value, timeout_ms: u64) -> Result<T, String> {
        self.call_detailed(method, params, timeout_ms).await.map_err(String::from)
    }

    /// `call`, keeping whether the request was refused, never sent or never
    /// answered. A reply that breaks the contract counts as no answer: the
    /// worker got the request and its outcome is unknown.
    pub async fn call_detailed<T: DeserializeOwned>(self: &Rc<Self>, method: &str, params: Value, timeout_ms: u64) -> Result<T, WorkerError> {
        let raw = self.request_detailed(method, params, timeout_ms).await?;
        serde_json::from_value::<T>(raw).map_err(|error| {
            let issues = error.to_string();
            diag::record_throttled(&format!("worker_protocol:{method}:result"), 30_000, "worker_protocol", json!({ "method": method, "direction": "result", "issues": issues }));
            WorkerError::Transport(format!("worker protocol violation in {method} result: {issues}"))
        })
    }

    /// Fire-and-forget control message (`unsubscribe`). Terminal input always
    /// goes through an acknowledged `send` request.
    pub fn notify(&self, method: &str, params: Value) -> Result<(), WorkerError> {
        let connection = self.connection.borrow();
        let Some(connection) = connection.as_ref() else { return Err(WorkerError::Transport("worker is not connected".into())) };
        connection.enqueue(encode_frame(&json!({ "jsonrpc": "2.0", "method": method, "params": params, "auth": auth_token() })))
    }

    pub fn close(&self) {
        *self.on_close.borrow_mut() = None;
        *self.on_notification.borrow_mut() = None;
        if let Some(connection) = self.connection.borrow_mut().take() {
            for (_, sender) in connection.pending.borrow_mut().drain() {
                let _ = sender.send(Err(WorkerError::Transport("worker closed".into())));
            }
            for task in connection.tasks {
                task.abort();
            }
        }
    }
}

fn positive(value: &Value) -> bool {
    value.as_u64().is_some_and(|n| n > 0)
}

fn count(value: &Value) -> bool {
    value.as_u64().is_some()
}

/// The loose notification schemas: required fields with the right types.
fn check_notification(method: &str, params: &Value) -> Result<(), String> {
    let field = |name: &str| params.get(name).unwrap_or(&Value::Null);
    let mut issues = Vec::new();
    if !params.is_object() {
        return Err("(root): expected object".into());
    }
    if !field("id").is_string() {
        issues.push("id: expected string");
    }
    if !positive(field("generation")) {
        issues.push("generation: expected positive integer");
    }
    match method {
        "terminal.output" => {
            if !field("data").is_string() {
                issues.push("data: expected string");
            }
            if !count(field("seq")) {
                issues.push("seq: expected nonnegative integer");
            }
        }
        "terminal.seq" => {
            if !count(field("seq")) {
                issues.push("seq: expected nonnegative integer");
            }
        }
        "terminal.run" => {
            if !field("run").is_object() {
                issues.push("run: expected object");
            }
        }
        "terminal.exit" => {
            let code = field("exit_code");
            if !(code.is_null() || code.as_i64().is_some()) {
                issues.push("exit_code: expected integer or null");
            }
            let signal = field("exit_signal");
            if !(signal.is_null() || positive(signal)) {
                issues.push("exit_signal: expected positive integer or null");
            }
            if !field("termination_reason").as_str().is_some_and(|r| crate::disk::TERMINATION_REASONS.contains(&r)) {
                issues.push("termination_reason: invalid option");
            }
            if !field("output_complete").is_boolean() {
                issues.push("output_complete: expected boolean");
            }
            if !count(field("unpersisted_bytes")) {
                issues.push("unpersisted_bytes: expected nonnegative integer");
            }
        }
        _ => {}
    }
    if issues.is_empty() { Ok(()) } else { Err(issues.join("; ")) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::UnixListener;

    fn block_on<T>(future: impl std::future::Future<Output = T>) -> T {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, future)
    }

    #[test]
    fn cancelled_and_timed_out_requests_release_their_pending_entries() {
        let home = crate::layout::init_test_home();
        block_on(async move {
            let client = WorkerClient::new(&home.join("unused.sock"));
            let (writer, mut frames) = mpsc::channel(MAX_QUEUED_FRAMES);
            let pending: Pending = Rc::new(RefCell::new(HashMap::new()));
            *client.connection.borrow_mut() = Some(Connection { writer, budget: Arc::new(Semaphore::new(MAX_QUEUED_BYTES)), pending: pending.clone(), tasks: Vec::new(), serial: 1 });
            let mut request = Box::pin(client.request("ping", json!({}), 60_000));
            std::future::poll_fn(|cx| {
                assert!(std::future::Future::poll(request.as_mut(), cx).is_pending());
                std::task::Poll::Ready(())
            })
            .await;
            assert_eq!(pending.borrow().len(), 1);
            assert!(frames.try_recv().is_ok(), "the request must be sent before cancellation");
            drop(request);
            assert!(pending.borrow().is_empty(), "cancelled callers must not retain pending responses");

            assert_eq!(client.request("ping", json!({}), 0).await.unwrap_err(), "worker RPC timeout");
            assert!(pending.borrow().is_empty(), "timeouts use the same cleanup path");
            client.close();
        });
    }

    #[test]
    fn a_full_queue_refuses_without_sending_and_recovers_after_drain() {
        let home = crate::layout::init_test_home();
        block_on(async move {
            let client = WorkerClient::new(&home.join("unused.sock"));
            let (writer, mut frames) = mpsc::channel(MAX_QUEUED_FRAMES);
            let budget = Arc::new(Semaphore::new(MAX_QUEUED_BYTES));
            let pending: Pending = Rc::new(RefCell::new(HashMap::new()));
            *client.connection.borrow_mut() = Some(Connection { writer, budget: budget.clone(), pending: pending.clone(), tasks: Vec::new(), serial: 1 });
            client.connection.borrow().as_ref().unwrap().enqueue(vec![0; MAX_QUEUED_BYTES]).unwrap();
            // The frame being written still holds its share of the budget.
            let writing = frames.recv().await.unwrap();
            assert_eq!(client.notify("unsubscribe", json!({})), Err(WorkerError::QueueFull));
            assert_eq!(client.request_detailed("send", json!({ "text": "not sent" }), 1000).await, Err(WorkerError::QueueFull));
            assert!(pending.borrow().is_empty(), "a refused request must not keep a response waiter");
            assert!(client.is_connected(), "a full queue is not a broken connection");
            assert!(frames.try_recv().is_err(), "neither refused message was queued");
            drop(writing);
            client.notify("unsubscribe", json!({})).unwrap();
            drop(frames.recv().await.unwrap());
            assert_eq!(budget.available_permits(), MAX_QUEUED_BYTES);

            // The byte budget alone would still allow unbounded tiny frames.
            for _ in 0..MAX_QUEUED_FRAMES {
                client.connection.borrow().as_ref().unwrap().enqueue(vec![0]).unwrap();
            }
            assert_eq!(client.notify("unsubscribe", json!({})), Err(WorkerError::QueueFull));
            client.close();
            drop(frames);
            assert_eq!(budget.available_permits(), MAX_QUEUED_BYTES, "close releases every reservation");
        });
    }

    #[test]
    fn local_saturation_does_not_count_as_a_missed_worker_heartbeat() {
        use crate::daemon::{Daemon, LiveWorker};
        use crate::registry::Registry;
        let home = crate::layout::init_test_home();
        let registry = Rc::new(Registry::open(&home.join("heartbeat-capacity.db")).unwrap());
        let daemon = Daemon::new(registry.clone());
        block_on(async {
            let client = WorkerClient::new(&home.join("unused.sock"));
            let (writer, mut frames) = mpsc::channel(MAX_QUEUED_FRAMES);
            let pending: Pending = Rc::new(RefCell::new(HashMap::new()));
            *client.connection.borrow_mut() = Some(Connection { writer, budget: Arc::new(Semaphore::new(MAX_QUEUED_BYTES)), pending: pending.clone(), tasks: Vec::new(), serial: 1 });
            let live = Rc::new(LiveWorker {
                id: "heartbeat-capacity".into(),
                generation: 1,
                client: client.clone(),
                worker_pid: std::process::id() as i64,
                worker_started_at: None,
                encoding: "utf-8".into(),
                shell_kind: "zsh".into(),
                heartbeat_misses: Cell::new(0),
                body_subscribed: Cell::new(false),
                protocol_version: u64::from(termbridge_common::contract::WORKER_PROTOCOL_VERSION),
                capabilities: Vec::new(),
                worker_build_id: None,
                config_pushed: RefCell::new(None),
            });
            daemon.live.borrow_mut().insert(live.id.clone(), live.clone());
            for _ in 0..3 {
                // A burst fills the queue at heartbeat time, then drains.
                client.connection.borrow().as_ref().unwrap().enqueue(vec![0; MAX_QUEUED_BYTES]).unwrap();
                let writing = frames.recv().await.unwrap();
                daemon.beat().await;
                assert_eq!(live.heartbeat_misses.get(), 0, "a ping that was never sent is not a missed answer");
                assert!(daemon.live(&live.id).is_some_and(|current| Rc::ptr_eq(&current, &live)));
                assert!(client.is_connected());
                assert!(pending.borrow().is_empty());
                drop(writing);
            }
            // A ping that is sent and not answered still counts.
            daemon.beat().await;
            assert_eq!(live.heartbeat_misses.get(), 1);
            drop(frames.recv().await.unwrap());
            let answer = async {
                let frame = frames.recv().await.unwrap();
                let request = FrameParser::default().push(&frame.bytes).unwrap().remove(0);
                assert_eq!(request["method"], "ping");
                pending.borrow_mut().remove(&request["id"].as_u64().unwrap()).unwrap().send(Ok(json!({}))).unwrap();
            };
            tokio::join!(daemon.beat(), answer);
            assert_eq!(live.heartbeat_misses.get(), 0);
            daemon.disconnect_all();
        });
        registry.close();
    }

    #[test]
    fn dropping_an_unpublished_client_closes_its_socket() {
        use tokio::io::AsyncReadExt;
        let home = crate::layout::init_test_home();
        block_on(async move {
            let pipe = home.join("drop-close.sock");
            let _ = std::fs::remove_file(&pipe);
            let listener = UnixListener::bind(&pipe).unwrap();
            let client = WorkerClient::new(&pipe);
            client.connect(1000).await.unwrap();
            let (mut stream, _) = listener.accept().await.unwrap();
            drop(client);
            let mut buf = [0u8; 16];
            let read = tokio::time::timeout(Duration::from_secs(1), stream.read(&mut buf)).await.expect("the socket must close when the client is dropped");
            assert_eq!(read.unwrap(), 0);
            let _ = std::fs::remove_file(&pipe);
        });
    }

    /// A worker that answers every request with `reply` and then pushes `notes`.
    async fn fake_worker(listener: UnixListener, reply: Value, notes: Vec<Value>) {
        let (mut stream, _) = listener.accept().await.unwrap();
        let mut parser = FrameParser::default();
        let mut buf = vec![0u8; 4096];
        loop {
            let n = stream.read(&mut buf).await.unwrap();
            if n == 0 {
                return;
            }
            for message in parser.push(&buf[..n]).unwrap() {
                let id = message["id"].clone();
                stream.write_all(&encode_frame(&json!({ "jsonrpc": "2.0", "id": id, "result": reply }))).await.unwrap();
                for note in &notes {
                    stream.write_all(&encode_frame(note)).await.unwrap();
                }
            }
        }
    }

    #[test]
    fn a_reply_that_breaks_the_contract_fails_the_call_and_names_the_field() {
        let home = crate::layout::init_test_home();
        block_on(async move {
            let pipe = home.join("w.sock");
            let listener = UnixListener::bind(&pipe).unwrap();
            tokio::task::spawn_local(fake_worker(listener, json!({ "pid": "not-a-pid", "generation": 1 }), Vec::new()));
            let client = WorkerClient::new(&pipe);
            let raw = client.request("ping", json!({}), 2000).await.unwrap();
            assert_eq!(raw["pid"], "not-a-pid", "the raw request hands back whatever the worker said");
            let error = match client.call::<crate::spawn::PingReply>("ping", json!({}), 2000).await {
                Ok(reply) => panic!("a string pid must not deserialize: pid={}", reply.pid),
                Err(error) => error,
            };
            assert!(error.starts_with("worker protocol violation in ping result:"), "{error}");
            assert!(error.contains("pid"), "the field is named: {error}");
            client.close();
        });
    }

    #[test]
    fn notifications_that_break_the_contract_are_dropped_and_valid_ones_delivered() {
        let home = crate::layout::init_test_home();
        block_on(async move {
            let pipe = home.join("n.sock");
            let listener = UnixListener::bind(&pipe).unwrap();
            let notes = vec![
                json!({ "jsonrpc": "2.0", "method": "terminal.output", "params": { "id": "t", "generation": 1, "data": 42, "seq": 1 } }),
                json!({ "jsonrpc": "2.0", "method": "terminal.bogus", "params": { "id": "t", "generation": 1 } }),
                json!({ "jsonrpc": "2.0", "method": "terminal.exit", "params": { "id": "t", "generation": 1, "exit_code": 0, "exit_signal": null, "termination_reason": "exit", "output_complete": true, "unpersisted_bytes": 0 } }),
                json!({ "jsonrpc": "2.0", "method": "terminal.output", "params": { "id": "t", "generation": 1, "data": "ok", "seq": 2 } }),
            ];
            tokio::task::spawn_local(fake_worker(listener, json!({ "ok": true }), notes));
            let client = WorkerClient::new(&pipe);
            let seen = Rc::new(RefCell::new(Vec::<(String, Value)>::new()));
            let sink = seen.clone();
            *client.on_notification.borrow_mut() = Some(Rc::new(move |method, params| sink.borrow_mut().push((method.to_string(), params))));
            client.request("subscribe", json!({}), 2000).await.unwrap();
            let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
            while seen.borrow().len() < 2 && tokio::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            let delivered: Vec<String> = seen.borrow().iter().map(|(m, p)| format!("{m}:{}", p["seq"].as_u64().map(|s| s.to_string()).unwrap_or_default())).collect();
            assert_eq!(delivered, ["terminal.exit:", "terminal.output:2"], "only well-formed, known notifications reach the handler");
            client.close();
        });
    }

    #[test]
    fn a_worker_error_keeps_its_data_code_and_a_lost_connection_is_transport() {
        let home = crate::layout::init_test_home();
        block_on(async move {
            let pipe = home.join("e.sock");
            let listener = UnixListener::bind(&pipe).unwrap();
            tokio::task::spawn_local(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut parser = FrameParser::default();
                let mut buf = vec![0u8; 4096];
                let n = stream.read(&mut buf).await.unwrap();
                for message in parser.push(&buf[..n]).unwrap() {
                    let error = json!({ "code": -32603, "message": "Stop was not delivered: input queue full", "data": { "code": "RESOURCE_EXHAUSTED" } });
                    stream.write_all(&encode_frame(&json!({ "jsonrpc": "2.0", "id": message["id"], "error": error }))).await.unwrap();
                }
                // Read the next request, then hang up without answering it.
                let _ = stream.read(&mut buf).await;
            });
            let client = WorkerClient::new(&pipe);
            let refused = client.request_detailed("stop", json!({ "force": false }), 2000).await.unwrap_err();
            assert_eq!(refused, WorkerError::Refused { message: "Stop was not delivered: input queue full".into(), code: Some("RESOURCE_EXHAUSTED".into()) });
            let lost = client.request_detailed("stop", json!({ "force": false }), 2000).await.unwrap_err();
            assert_eq!(lost, WorkerError::Transport("worker closed".into()));
            client.close();
        });
    }

    #[test]
    fn notification_checks_name_every_offending_field() {
        let issues = check_notification("terminal.output", &json!({ "id": 5, "generation": 0, "data": 1 })).unwrap_err();
        for expected in ["id: expected string", "generation: expected positive integer", "data: expected string", "seq: expected nonnegative integer"] {
            assert!(issues.contains(expected), "{issues}");
        }
        assert_eq!(check_notification("terminal.seq", &json!([])).unwrap_err(), "(root): expected object");
        assert!(check_notification("terminal.exit", &json!({ "id": "t", "generation": 1, "exit_code": null, "exit_signal": 9, "termination_reason": "signal", "output_complete": false, "unpersisted_bytes": 12 })).is_ok());
        assert!(check_notification("terminal.exit", &json!({ "id": "t", "generation": 1, "exit_code": 0, "exit_signal": null, "termination_reason": "crashed", "output_complete": true, "unpersisted_bytes": 0 })).unwrap_err().contains("termination_reason"));
    }
}
