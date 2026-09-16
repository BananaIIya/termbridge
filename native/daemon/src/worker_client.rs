//! The daemon's connection to one worker (apps/daemon/worker-client.ts):
//! authenticated JSON-RPC over the worker socket, notifications, close.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use termbridge_common::diag;
use termbridge_common::protocol::{encode_frame, FrameParser};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;

use crate::daemon::auth_token;

type Pending = Rc<RefCell<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;
pub type NotificationHandler = Rc<dyn Fn(&str, Value)>;
pub type CloseHandler = Rc<dyn Fn()>;

struct Connection {
    writer: mpsc::UnboundedSender<Vec<u8>>,
    pending: Pending,
    tasks: Vec<JoinHandle<()>>,
    serial: u64,
}

pub struct WorkerClient {
    pipe: PathBuf,
    connection: RefCell<Option<Connection>>,
    next_id: Cell<u64>,
    serials: Cell<u64>,
    pub on_notification: RefCell<Option<NotificationHandler>>,
    pub on_close: RefCell<Option<CloseHandler>>,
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
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let pending: Pending = Rc::new(RefCell::new(HashMap::new()));
        let serial = self.serials.get() + 1;
        self.serials.set(serial);
        let writer_task = tokio::task::spawn_local(async move {
            while let Some(frame) = rx.recv().await {
                if write.write_all(&frame).await.is_err() {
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
                                Some(error) => Err(error.get("message").and_then(Value::as_str).unwrap_or("worker error").to_string()),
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
                let _ = sender.send(Err("worker closed".into()));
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
        *self.connection.borrow_mut() = Some(Connection { writer: tx, pending, tasks: vec![writer_task, reader_task], serial });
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
        if !self.is_connected() {
            self.connect(4000).await?;
        }
        let id = self.next_id.get();
        self.next_id.set(id + 1);
        let (sender, receiver) = oneshot::channel();
        {
            let connection = self.connection.borrow();
            let Some(connection) = connection.as_ref() else { return Err("worker is not connected".into()) };
            connection.pending.borrow_mut().insert(id, sender);
            let frame = encode_frame(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params, "auth": auth_token() }));
            if connection.writer.send(frame).is_err() {
                connection.pending.borrow_mut().remove(&id);
                return Err("worker is not connected".into());
            }
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), receiver).await {
            Err(_) => {
                if let Some(connection) = self.connection.borrow().as_ref() {
                    connection.pending.borrow_mut().remove(&id);
                }
                Err("worker RPC timeout".into())
            }
            Ok(Err(_)) => Err("worker closed".into()),
            Ok(Ok(outcome)) => outcome,
        }
    }

    /// A contract call: the result checked against the method's shape.
    pub async fn call<T: DeserializeOwned>(self: &Rc<Self>, method: &str, params: Value, timeout_ms: u64) -> Result<T, String> {
        let raw = self.request(method, params, timeout_ms).await?;
        serde_json::from_value::<T>(raw).map_err(|error| {
            let issues = error.to_string();
            diag::record_throttled(&format!("worker_protocol:{method}:result"), 30_000, "worker_protocol", json!({ "method": method, "direction": "result", "issues": issues }));
            format!("worker protocol violation in {method} result: {issues}")
        })
    }

    /// Fire-and-forget: `send` and `unsubscribe`.
    pub fn notify(&self, method: &str, params: Value) {
        if let Some(connection) = self.connection.borrow().as_ref() {
            let _ = connection.writer.send(encode_frame(&json!({ "jsonrpc": "2.0", "method": method, "params": params, "auth": auth_token() })));
        }
    }

    pub fn close(&self) {
        *self.on_close.borrow_mut() = None;
        *self.on_notification.borrow_mut() = None;
        if let Some(connection) = self.connection.borrow_mut().take() {
            for (_, sender) in connection.pending.borrow_mut().drain() {
                let _ = sender.send(Err("worker closed".into()));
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
            if !field("termination_reason").as_str().is_some_and(|r| ["exit", "signal", "force_stop", "shutdown", "worker_lost", "unknown"].contains(&r)) {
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
