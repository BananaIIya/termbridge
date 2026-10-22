//! Client connections and JSON-RPC dispatch. Every params and result type is
//! in wire.rs, which follows packages/worker-protocol.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use base64::Engine;
use serde::Serialize;
use serde_json::{json, Value};
use termbridge_common::log_line;
use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, watch};

use crate::diag;
use crate::lifecycle;
use crate::paths::tokens_equal;
use crate::procs;
use crate::protocol::{self, compile_user_regex, FrameParser, SNAPSHOT_SCROLLBACK_LINES};
use crate::runs;
use crate::util::{mono_ms, now_ms, CatchUnwind};
use crate::wire::{
    self, ConfigUpdateParams, DiagnosticsResult, Exited, Incoming, InspectParams, InspectResult, KeepAwakeResult, NoParams, PingResult, ReadEvent,
    ReadParams, ReadResult, ResizeParams, ResizeResult, RetentionQuotas, RpcError, Run, RunGetParams, RunGetResult, RunParams, RunResult, Runtime, SearchParams,
    SearchResult, SendParams, SendResult, SetKeepAwakeParams, StopParams, StopResult, ACK,
};
use crate::worker::{groups_json, with_worker_later, Shared, SoftStopBefore, Teardown, Worker, DEGRADED};

const SOFT_STOP_SETTLE_MS: u64 = 1200;
/// Same bound the TypeScript worker put on its regex queue.
const MAX_QUEUED_SEARCHES: usize = 64;
const SEARCH_BUDGET_MS: u64 = 5000;

type WeakWorker = std::rc::Weak<std::cell::RefCell<Worker>>;

/// Removes a client when its reader task ends for any reason, including a
/// panic. A client left in the table counts as a connected daemon forever and
/// would keep an orphaned worker from ever exiting.
struct ClientSlot {
    worker: WeakWorker,
    id: u64,
}

impl Drop for ClientSlot {
    fn drop(&mut self) {
        let id = self.id;
        with_worker_later(&self.worker, move |w| w.clients.remove(id));
    }
}

/// Clears `submitting` however a submit ends; a stuck flag is a permanent RUN_BUSY.
struct SubmitSlot(WeakWorker);

impl Drop for SubmitSlot {
    fn drop(&mut self) {
        with_worker_later(&self.0, |w| w.runs.submitting = false);
    }
}

/// Counts a search from acceptance until its reply.
struct SearchSlot(WeakWorker);

impl Drop for SearchSlot {
    fn drop(&mut self) {
        with_worker_later(&self.0, |w| w.searches = w.searches.saturating_sub(1));
    }
}

/// Run a request handler that replies later. A panic becomes an error reply
/// and marks the worker degraded instead of leaving the caller to time out.
fn spawn_request<F, R>(shared: &Shared, client: u64, id: Value, handler: F)
where
    F: std::future::Future<Output = R> + 'static,
    R: Serialize,
{
    let weak = Rc::downgrade(shared);
    tokio::task::spawn_local(async move {
        let outcome = CatchUnwind(handler).await;
        let Some(shared) = weak.upgrade() else { return };
        let w = shared.borrow();
        match outcome {
            Ok(result) => w.reply(client, &id, result),
            Err(()) => {
                DEGRADED.store(true, std::sync::atomic::Ordering::Relaxed);
                diag::record("worker_error", json!({ "phase": "request_panic", "worker_impl": "rust" }));
                w.reply_error(client, &id, &RpcError::internal("worker handler panicked"));
            }
        }
    });
}

pub fn register_client(shared: &Shared, stream: UnixStream) {
    // Refuse before registration: a sandboxed token holder must not write,
    // subscribe to output, or count as a daemon for the orphan watch.
    if let Some(reason) = termbridge_common::peer::peer_refusal(std::os::fd::AsRawFd::as_raw_fd(&stream)) {
        // The log line is what a daemon that is itself sandboxed gets to see:
        // it appends this log's tail to the create error ("worker closed").
        if diag::throttle("worker_rejected:sandboxed", 5000) {
            let w = shared.borrow();
            log_line!("worker {} generation {} refused a connection before registration: {reason}", w.id, w.generation);
            diag::record("ipc_rejected", json!({ "stage": "peer_sandboxed", "worker_id": w.id, "generation": w.generation, "worker_impl": "rust" }));
        }
        return;
    }
    // macOS gives a Unix socket 8 KB, less than one output batch: without room
    // in the kernel the notification queue crosses its high-water mark and
    // output frames for an attached daemon are skipped.
    let sndbuf: libc::c_int = 256 * 1024;
    unsafe {
        libc::setsockopt(std::os::fd::AsRawFd::as_raw_fd(&stream), libc::SOL_SOCKET, libc::SO_SNDBUF, &sndbuf as *const libc::c_int as *const libc::c_void, std::mem::size_of::<libc::c_int>() as libc::socklen_t);
    }
    let (mut read_half, write_half) = stream.into_split();
    let (tx, rx) = mpsc::unbounded_channel::<Vec<u8>>();
    let (close_tx, mut close_rx) = watch::channel(false);
    let queued = Rc::new(Cell::new(0usize));
    let id = shared.borrow_mut().clients.register(tx, queued.clone(), close_tx);
    tokio::task::spawn_local(write_frames(write_half, rx, close_rx.clone(), queued));
    let reader_shared = shared.clone();
    let slot = ClientSlot { worker: Rc::downgrade(shared), id };
    tokio::task::spawn_local(async move {
        let _slot = slot;
        let mut parser = FrameParser::default();
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = tokio::select! {
                read = read_half.read(&mut buf) => match read {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                },
                _ = close_rx.changed() => break,
            };
            match parser.push(&buf[..n]) {
                Ok(messages) => {
                    for message in messages {
                        handle_message(&reader_shared, id, message);
                    }
                }
                Err(_) => break,
            }
        }
    });
}

/// A client's writer. Closing is honoured mid-write too: a peer that stopped
/// reading leaves `write_all` pending forever, and a client dropped for
/// backpressure must not keep its socket open until that peer reads again.
async fn write_frames<W: AsyncWrite + Unpin>(mut out: W, mut rx: mpsc::UnboundedReceiver<Vec<u8>>, mut close: watch::Receiver<bool>, queued: Rc<Cell<usize>>) {
    loop {
        let frame = tokio::select! {
            frame = rx.recv() => match frame {
                Some(frame) => frame,
                None => break,
            },
            _ = close.changed() => break,
        };
        let len = frame.len();
        let result = tokio::select! {
            result = out.write_all(&frame) => result,
            _ = close.changed() => break,
        };
        queued.set(queued.get().saturating_sub(len));
        if result.is_err() {
            break;
        }
    }
    queued.set(0);
    let _ = out.shutdown().await;
}

/// A bug in one handler must not silently kill the connection's reader task:
/// the caller gets an error reply, the worker is marked degraded and keeps
/// serving, as the TypeScript worker did for a rejected handler.
fn handle_message(shared: &Shared, client: u64, message: Value) {
    let id = message.get("id").cloned();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| handle_message_inner(shared, client, message)));
    if outcome.is_err() {
        DEGRADED.store(true, std::sync::atomic::Ordering::Relaxed);
        if let (Some(id), Ok(w)) = (id, shared.try_borrow()) {
            w.reply_error(client, &id, &RpcError::internal("worker handler panicked"));
        }
    }
}

fn handle_message_inner(shared: &Shared, client: u64, message: Value) {
    // Anything but an object carries no id to answer, so it is dropped.
    let Ok(incoming) = serde_json::from_value::<Incoming>(message) else { return };
    let mut w = shared.borrow_mut();
    let token = w.token.current();
    let auth_ok = incoming.jsonrpc.as_deref() == Some("2.0")
        && incoming.auth.as_deref().is_some_and(|auth| !token.is_empty() && tokens_equal(auth, &token));
    if !auth_ok {
        if let Some(id) = &incoming.id {
            w.reply_error(client, id, &RpcError::auth());
        }
        return;
    }
    let method = incoming.method.unwrap_or_default();
    if let Some(c) = w.clients.get_mut(client) {
        c.authed = true;
        // Only a subscribe request subscribes; notifications are send and
        // unsubscribe alone (docs/WORKER_PROTOCOL.md).
        if method == "subscribe" && incoming.id.is_some() {
            c.body = true;
        }
        if method == "unsubscribe" {
            c.body = false;
        }
    }
    w.clients.heard_from_daemon();
    let Some(id) = incoming.id else {
        // A notification cannot be answered: malformed input is dropped.
        if method == "send" {
            if let Ok(params) = wire::params::<SendParams>("send", incoming.params) {
                w.apply_send(params);
            }
        }
        return;
    };
    drop(w);
    match dispatch(shared, client, &id, &method, incoming.params) {
        Ok(Some(frame)) => shared.borrow().clients.send(client, frame),
        Ok(None) => {}
        Err(error) => shared.borrow().reply_error(client, &id, &error),
    }
}

fn runtime(w: &Worker) -> Runtime {
    static LOADED: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    Runtime {
        product_version: wire::PRODUCT_VERSION,
        protocol_version: wire::IPC_PROTOCOL_VERSION,
        // The spawning daemon's build: a worker started by an older daemon build
        // still shows up as a mixed build after a rebuild.
        build_id: w.daemon_build_id.clone(),
        node: concat!("rust-worker ", env!("CARGO_PKG_VERSION")),
        platform: "darwin",
        arch: std::env::consts::ARCH.replace("aarch64", "arm64").replace("x86_64", "x64"),
        loaded_at: *LOADED.get_or_init(now_ms),
        worker_impl: "rust",
        worker_build_id: wire::WORKER_BUILD_ID,
        worker_protocol_version: wire::WORKER_PROTOCOL_VERSION,
    }
}

/// The reply frame for a result.
fn now<R: Serialize>(id: &Value, result: R) -> Result<Option<Vec<u8>>, RpcError> {
    Ok(Some(wire::result_frame(id, result)))
}

/// Ok(Some) replies now; Ok(None) means a spawned task replies later.
fn dispatch(shared: &Shared, client: u64, id: &Value, method: &str, raw: Option<Value>) -> Result<Option<Vec<u8>>, RpcError> {
    match method {
        "ping" => {
            let _: NoParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            let keep_awake = w.keep_awake_active();
            now(id, PingResult {
                ok: true,
                pid: std::process::id(),
                worker_started_at: w.worker_started_at,
                generation: w.generation,
                pty_pid: w.spawned().then_some(w.shell.pid),
                durable_seq: w.store.durable_seq,
                keep_awake,
                command_runs: true,
                degraded: DEGRADED.load(std::sync::atomic::Ordering::Relaxed),
                exited: w.lifecycle.exited().map(|code| Exited { code }),
                protocol_version: wire::WORKER_PROTOCOL_VERSION,
                worker_impl: "rust",
                worker_build_id: wire::WORKER_BUILD_ID,
                capabilities: wire::CAPABILITIES,
            })
        }
        "inspect" => {
            let params: InspectParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            if !w.spawned() {
                return Err(RpcError::internal("worker PTY is not ready"));
            }
            w.drain(false);
            let mut screen = w.screen.snapshot();
            if let Some(limit) = params.scrollback_lines {
                let limit = (limit as usize).min(SNAPSHOT_SCROLLBACK_LINES);
                let full = screen.scrollback.len();
                if limit < full {
                    screen.scrollback.drain(..full - limit);
                }
            }
            let recent = w.store.recent_text(8 * 1024);
            let cols = screen.cols;
            let durable = w.store.durable_seq;
            let screen_seq = screen.version;
            let mut changed = Vec::new();
            let command_integration = w.runs.snapshot(&mut changed);
            w.broadcast_runs(changed);
            let pending = w.pump.pending_bytes();
            let dropped = w.pump.dropped_bytes();
            let persistence_state = if pending > 0 && w.pump.degraded() { "degraded" } else { w.store.persistence_state() };
            let keep_awake = w.keep_awake_active();
            now(id, InspectResult {
                ok: true,
                pid: w.shell.pid,
                worker_pid: std::process::id(),
                generation: w.generation,
                latest_seq: durable,
                durable_seq: durable,
                persistence_state,
                pending_bytes: pending,
                output_dropped_bytes: dropped,
                output_complete: if w.lifecycle.is_live() { dropped == 0 && pending == 0 } else { w.io.output_complete(pending as u64, dropped) },
                oldest_seq: w.store.oldest_seq,
                encoding: "utf-8",
                shell: w.shell.launch.kind.clone(),
                screen,
                screen_seq,
                dropped_bytes: 0,
                screen_stale: screen_seq < durable,
                // A full 8 KiB tail was cut mid-line, at an unknown column.
                recent_output_plain: termbridge_common::ansi::to_plain(if recent.len() + 4 >= 8 * 1024 { termbridge_common::ansi::from_first_full_line(&recent) } else { &recent }, Some(cols), w.store.echo_nonce()),
                recent_output: (params.include_recent_ansi != Some(false)).then_some(recent),
                command_integration,
                last_output_at: w.store.last_event_ts(),
                keep_awake,
                exited: w.lifecycle.exited().map(|code| Exited { code }),
            })
        }
        "run" => {
            let RunParams { run } = wire::params(method, raw)?;
            let valid = {
                let w = shared.borrow();
                // A run's end fence is `<nonce>;<run_id>`: these two ids would
                // read as the echo markers (termbridge_common::ansi).
                runs::valid_run_id(&run.run_id) && !matches!(run.run_id.as_str(), "echo" | "echo-end") && run.terminal_id == w.id && run.generation.get() == w.generation && run.command.len() <= 65536
            };
            if !valid {
                return now(id, RunResult::refused("INVALID_ARGUMENT", "Invalid command run"));
            }
            let task_shared = shared.clone();
            spawn_request(shared, client, id.clone(), async move { submit_run(&task_shared, run).await });
            Ok(None)
        }
        "run.get" => {
            let params: RunGetParams = wire::params(method, raw)?;
            let w = shared.borrow();
            now(id, RunGetResult { ok: true, run: w.runs.saved(&params.run_id) })
        }
        "diagnostics" => {
            let _: NoParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            let mut changed = Vec::new();
            let command_integration = w.runs.snapshot(&mut changed);
            w.broadcast_runs(changed);
            let persistence_state = if w.pump.degraded() { "degraded" } else { w.store.persistence_state() };
            now(id, DiagnosticsResult {
                ok: true,
                runtime: runtime(&w),
                worker_pid: std::process::id(),
                pending_bytes: w.pump.pending_bytes(),
                output_dropped_bytes: w.pump.dropped_bytes(),
                pending_input_bytes: w.io.pending_input_bytes(),
                input_error: w.io.input_error.clone(),
                persistence_state,
                command_integration,
                latest_seq: w.store.durable_seq,
                memory_bytes: procs::resident_bytes(std::process::id() as i32),
                config_updates: w.config_updates,
                retention: RetentionQuotas { max_disk_bytes: w.config.retention_max_disk_bytes.get(), max_age_ms: w.config.retention_max_age_ms.get() },
            })
        }
        "set_keep_awake" => {
            let params: SetKeepAwakeParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            now(id, KeepAwakeResult { ok: true, keep_awake: w.set_keep_awake(params.keep_awake) })
        }
        "config.update" => {
            // Only the retention quotas apply to a running worker: the next prune
            // reads them. The rest were spawn-time and stay as they were.
            let params: ConfigUpdateParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            w.config = params.config;
            w.config_updates += 1;
            now(id, ACK)
        }
        "read" => {
            let params: ReadParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            w.drain(false);
            let max_bytes = params.max_bytes.map_or(32 * 1024, |n| n.get()).min(protocol::MAX_READ_BYTES);
            let max_lines = params.max_lines.map_or(200, |n| n.get()).min(protocol::MAX_READ_LINES);
            let slice = w.store.read(params.from_seq.unwrap_or(1), params.from_offset.unwrap_or(0), max_bytes, max_lines);
            let engine = base64::engine::general_purpose::STANDARD;
            now(id, ReadResult {
                ok: true,
                events: slice.events.iter().map(|e| ReadEvent { seq: e.seq, ts: e.ts, b64: engine.encode(&e.bytes) }).collect(),
                next_seq: slice.next_seq,
                next_offset: slice.next_offset,
                required_bytes: slice.required_bytes,
                truncated: slice.truncated,
                gap: slice.gap,
                oldest_seq: slice.oldest_seq,
                latest_seq: slice.latest_seq,
            })
        }
        "send" => {
            let params: SendParams = wire::params(method, raw)?;
            let next_seq = shared.borrow().store.latest_seq.saturating_add(1).max(1);
            let (ok, code, message) = shared.borrow_mut().apply_send(params);
            now(id, SendResult { ok, code: code.unwrap_or(if ok { "OK" } else { "TERMINAL_EXITED" }), message, next_seq })
        }
        "resize" => {
            let params: ResizeParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            let Some(master) = w.shell.master.clone() else { return Err(RpcError::internal("worker PTY is not ready")) };
            let cols = params.cols.get().clamp(20, 400) as u16;
            let rows = params.rows.get().clamp(5, 120) as u16;
            if let Err(error) = crate::pty::resize(master.get_ref(), cols, rows) {
                if error.raw_os_error() == Some(libc::EBADF) {
                    return Err(RpcError::internal(format!("ioctl(2) failed, {error}")));
                }
            }
            w.screen.resize(cols as usize, rows as usize);
            now(id, ResizeResult { ok: true, cols, rows })
        }
        "search" => {
            let params: SearchParams = wire::params(method, raw)?;
            let deadline = std::time::Instant::now() + Duration::from_millis(SEARCH_BUDGET_MS);
            let view = {
                let mut w = shared.borrow_mut();
                if w.searches >= MAX_QUEUED_SEARCHES {
                    return now(id, SearchResult::failed("Too many queued search queries"));
                }
                w.drain(false);
                w.store.view()
            };
            let max_hits = params.max_hits.map_or(20, |n| n.get()).min(protocol::MAX_SEARCH_HITS) as usize;
            let compiled = if params.regex {
                match compile_user_regex(&params.query) {
                    Ok(re) => Some(re),
                    Err(message) => return now(id, SearchResult::failed(message)),
                }
            } else {
                None
            };
            shared.borrow_mut().searches += 1;
            let slot = SearchSlot(Rc::downgrade(shared));
            let SearchParams { query, from_seq, .. } = params;
            spawn_request(shared, client, id.clone(), async move {
                let _slot = slot;
                let outcome = tokio::task::spawn_blocking(move || view.search(&query, compiled.as_ref(), from_seq, max_hits, deadline)).await;
                match outcome {
                    Ok(Ok(hits)) => SearchResult::Hits { ok: true, hits: hits.into_iter().map(|h| wire::Hit { seq: h.seq, ts: h.ts, text: h.text }).collect() },
                    Ok(Err(message)) => SearchResult::failed(message),
                    Err(_) => SearchResult::failed("Search failed"),
                }
            });
            Ok(None)
        }
        "stop" => {
            let params: StopParams = wire::params(method, raw)?;
            let mut w = shared.borrow_mut();
            w.cancel_pending_interrupt();
            if !params.force {
                let mut changed = Vec::new();
                w.runs.note_soft_stop(&mut changed);
                w.broadcast_runs(changed);
                w.housekeeping_wake.notify_one();
                if w.spawned() && !w.shell.reaped {
                    let before = w.begin_soft_stop();
                    let signalled = Rc::new(Cell::new(false));
                    let deferred = match w.send_ctrl_c(&signalled) {
                        Ok(deferred) => deferred,
                        Err(error) => return Err(RpcError::failed(format!("Stop was not delivered: {}", error.message), error.code)),
                    };
                    if let Some(before) = before {
                        schedule_soft_stop_record(w.weak.clone(), before, deferred, signalled);
                    }
                }
                return now(id, StopResult { ok: true, message: "Stop requested" });
            }
            w.lifecycle.request(Teardown::ForceStop);
            drop(w);
            // Reply without waiting for the kill: a hung-up shell exits within
            // milliseconds and this worker right after it, which would lose the reply.
            lifecycle::supervise("force_stop", lifecycle::stop_pty(shared.clone(), 1500));
            now(id, StopResult { ok: true, message: "Stop requested" })
        }
        "shutdown" => {
            let _: NoParams = wire::params(method, raw)?;
            let id = id.clone();
            lifecycle::supervise("shutdown", lifecycle::shutdown(shared.clone(), move |shared: &Shared| {
                shared.borrow().reply(client, &id, ACK);
            }));
            Ok(None)
        }
        "subscribe" | "unsubscribe" => {
            let _: NoParams = wire::params(method, raw)?;
            now(id, ACK)
        }
        other => Err(RpcError::method_not_found(other)),
    }
}

async fn submit_run(shared: &Shared, run: Run) -> RunResult {
    {
        let mut w = shared.borrow_mut();
        if let Some(reply) = w.runs.precheck(&run) {
            return reply;
        }
        w.runs.submitting = true;
        w.housekeeping_wake.notify_one();
    }
    let _slot = SubmitSlot(Rc::downgrade(shared));
    let deadline = mono_ms() + 4000;
    loop {
        let ready = {
            let mut w = shared.borrow_mut();
            let mut changed = Vec::new();
            w.runs.poll(&mut changed);
            w.broadcast_runs(changed);
            w.runs.is_idle() || w.runs.is_closed()
        };
        if ready || mono_ms() >= deadline {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let mut w = shared.borrow_mut();
    let result = (|| {
        if !w.runs.is_idle() || w.runs.is_closed() {
            return RunResult::refused(
                "RUN_NOT_READY",
                "Shell integration has not confirmed an idle prompt. Finish the foreground command or incomplete input before running.",
            );
        }
        let mut changed = Vec::new();
        let line = match w.runs.reserve(&run, &mut changed) {
            Ok(line) => line,
            Err(reply) => {
                w.broadcast_runs(changed);
                return reply;
            }
        };
        w.broadcast_runs(changed);
        w.cancel_pending_interrupt();
        if let Err(error) = w.send_submit(&line) {
            let mut changed = Vec::new();
            let reply = w.runs.delivery_failed(&error.message, &mut changed);
            w.broadcast_runs(changed);
            return reply;
        }
        RunResult::accepted(w.runs.active().cloned())
    })();
    w.runs.submitting = false;
    result
}

/// Record what a soft stop actually did, once the shell has had time to react.
fn schedule_soft_stop_record(weak: WeakWorker, before: SoftStopBefore, deferred: bool, signalled: Rc<Cell<bool>>) {
    tokio::task::spawn_local(async move {
        tokio::time::sleep(Duration::from_millis(SOFT_STOP_SETTLE_MS)).await;
        let Some(shared) = weak.upgrade() else { return };
        let w = shared.borrow();
        let shell = w.shell.pid;
        let after = if w.shell.reaped { None } else { procs::terminal_groups(shell) };
        let children = if w.shell.reaped { Vec::new() } else { procs::child_pids(shell) };
        let holds = procs::has_foreground_job(after, children.len());
        let outcome = match after {
            None => "shell_gone",
            Some(_) if !before.had_job => "shell_idle",
            Some(g) if !holds && g.foreground == g.own => "interrupted",
            Some(_) if !holds => "no_foreground_group",
            Some(_) => "job_survived",
        };
        let child_states: Vec<String> = children
            .iter()
            .take(8)
            .map(|pid| format!("{} {}", procs::pgid_of(*pid).unwrap_or(0), procs::state_letter(*pid)))
            .collect();
        let run = before.active_run.as_ref().map(|run_id| {
            json!({ "run_id": run_id, "status_before": before.run_status_before, "status_after": w.saved_status(run_id) })
        });
        let before_json = before.before.map(|g| json!({ "own": g.own, "foreground": g.foreground, "children": before.children_before }));
        let mut after_json = groups_json(after);
        if after_json.is_null() {
            after_json = json!({ "own": Value::Null, "foreground": Value::Null });
        }
        after_json["children"] = Value::from(children.len());
        diag::record(
            "soft_stop",
            json!({
                "id": w.id,
                "generation": w.generation,
                "outcome": outcome,
                "deferred": deferred,
                "signalled": signalled.get(),
                "shell_pid": shell,
                "before": before_json,
                "after": after_json,
                "child_states": child_states,
                "run": run,
            }),
        );
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_closed_client_ends_its_writer_even_while_the_peer_is_not_reading() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(async {
            let (ours, peer) = UnixStream::pair().unwrap();
            let (_read_half, write_half) = ours.into_split();
            let (tx, rx) = mpsc::unbounded_channel();
            let (close_tx, close_rx) = watch::channel(false);
            let queued = Rc::new(Cell::new(0usize));
            // Far more than a socket buffer holds: with the peer not reading,
            // write_all stays pending.
            tx.send(vec![0u8; 8 * 1024 * 1024]).unwrap();
            let writer = write_frames(write_half, rx, close_rx, queued.clone());
            tokio::pin!(writer);
            assert!(tokio::time::timeout(Duration::from_millis(100), &mut writer).await.is_err(), "the write should be pending");
            close_tx.send(true).unwrap();
            tokio::time::timeout(Duration::from_millis(1000), &mut writer).await.expect("the writer must end once the client is closed");
            assert_eq!(queued.get(), 0);
            drop(peer);
        });
    }
}
