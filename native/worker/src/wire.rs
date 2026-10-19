//! The daemon ↔ worker contract in Rust types: `methods`, `notifications` and
//! `disk` in packages/worker-protocol, which is the source of truth. Field names
//! and nullability follow it exactly; tests/integration/worker-contract.test.ts
//! holds this worker to the strict schemas.
//!
//! Params are deserialized strictly (a string where a number belongs is
//! INVALID_PARAMS, never coerced) but unknown fields are ignored, so a newer
//! daemon's optional additions do not break an older worker.

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::protocol::encode_frame;

pub use termbridge_common::wire::{Positive, Run, RunStatus};

pub use crate::contract::{IPC_PROTOCOL_VERSION, PRODUCT_VERSION, WORKER_PROTOCOL_VERSION};
pub const CAPABILITIES: &[&str] = &["config.update"];
/// The source hash stamped in by build.rs.
pub const WORKER_BUILD_ID: &str = env!("TERMBRIDGE_BUILD_ID");

pub const RPC_METHOD_NOT_FOUND: i64 = -32601;
pub const RPC_INVALID_PARAMS: i64 = -32602;
pub const RPC_INTERNAL: i64 = -32603;
pub const RPC_AUTH: i64 = -32001;

// ---- envelopes -----------------------------------------------------------------

/// An incoming frame. Every field is optional so a malformed message still
/// yields the id to answer with.
#[derive(Deserialize)]
pub struct Incoming {
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: Option<String>,
    pub params: Option<Value>,
    pub auth: Option<String>,
}

#[derive(Debug)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    /// ReasonCode in `error.data.code`; absent on auth failures.
    pub reason: Option<&'static str>,
}

impl RpcError {
    pub fn auth() -> Self {
        Self { code: RPC_AUTH, message: "worker auth failed".into(), reason: None }
    }

    pub fn method_not_found(method: &str) -> Self {
        // The daemon maps "unknown method" to FEATURE_UNAVAILABLE for runs.
        Self { code: RPC_METHOD_NOT_FOUND, message: format!("unknown method {method}"), reason: Some("INVALID_ARGUMENT") }
    }

    pub fn invalid_params(method: &str, detail: impl std::fmt::Display) -> Self {
        Self { code: RPC_INVALID_PARAMS, message: format!("invalid params for {method}: {detail}"), reason: Some("INVALID_ARGUMENT") }
    }

    /// A handler failure with a known reason code (WORKER_RESULT_CODES).
    pub fn failed(message: impl Into<String>, reason: &'static str) -> Self {
        Self { code: RPC_INTERNAL, message: message.into(), reason: Some(reason) }
    }

    /// A handler failure. Resource exhaustion is its own reason so the daemon
    /// can report RESOURCE_EXHAUSTED rather than a bad argument.
    pub fn internal(message: impl Into<String>) -> Self {
        let message = message.into();
        let lower = message.to_ascii_lowercase();
        let exhausted = ["emfile", "enfile", "enospc", "enomem", "too many open files"].iter().any(|needle| lower.contains(needle));
        Self { code: RPC_INTERNAL, message, reason: Some(if exhausted { "RESOURCE_EXHAUSTED" } else { "INVALID_ARGUMENT" }) }
    }
}

#[derive(Serialize)]
struct Response<'a, R> {
    jsonrpc: &'static str,
    id: &'a Value,
    result: R,
}

#[derive(Serialize)]
struct ErrorBody<'a> {
    code: i64,
    message: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<ReasonData>,
}

#[derive(Serialize)]
struct ReasonData {
    code: &'static str,
}

#[derive(Serialize)]
struct ErrorResponse<'a> {
    jsonrpc: &'static str,
    id: &'a Value,
    error: ErrorBody<'a>,
}

#[derive(Serialize)]
struct Notification<'a, P> {
    jsonrpc: &'static str,
    method: &'a str,
    params: P,
}

pub fn result_frame<R: Serialize>(id: &Value, result: R) -> Vec<u8> {
    encode_frame(&Response { jsonrpc: "2.0", id, result })
}

pub fn error_frame(id: &Value, error: &RpcError) -> Vec<u8> {
    encode_frame(&ErrorResponse {
        jsonrpc: "2.0",
        id,
        error: ErrorBody { code: error.code, message: &error.message, data: error.reason.map(|code| ReasonData { code }) },
    })
}

pub fn notification_frame<P: Serialize>(method: &str, params: P) -> Vec<u8> {
    encode_frame(&Notification { jsonrpc: "2.0", method, params })
}

/// Params for `method`. Absent params are `{}`; anything but an object is refused
/// (serde would otherwise accept a JSON array for a struct).
pub fn params<P: DeserializeOwned>(method: &str, params: Option<Value>) -> Result<P, RpcError> {
    let value = match params {
        None | Some(Value::Null) => Value::Object(Default::default()),
        Some(value @ Value::Object(_)) => value,
        Some(_) => return Err(RpcError::invalid_params(method, "params must be an object")),
    };
    serde_json::from_value(value).map_err(|error| RpcError::invalid_params(method, error))
}

// ---- shared shapes ---------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Cursor {
    pub x: usize,
    pub y: usize,
}

/// `screen`: inspect's snapshot and the checkpoint file.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Snapshot {
    pub cols: usize,
    pub rows: usize,
    pub cursor: Cursor,
    pub alt_screen: bool,
    pub visible: Vec<String>,
    pub scrollback: Vec<String>,
    pub version: u64,
    /// Always 0 here: this screen model parses synchronously and never drops input.
    pub dropped_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct CommandIntegration {
    pub ready: bool,
    pub cwd: Option<String>,
    pub active_run_id: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct Exited {
    pub code: Option<i64>,
}

/// `terminalExit`: the `terminal.exit` notification and the exit file.
#[derive(Clone, Debug, Serialize)]
pub struct TerminalExit {
    pub id: String,
    pub generation: u64,
    pub exit_code: Option<i64>,
    pub exit_signal: Option<i32>,
    pub termination_reason: &'static str,
    pub output_complete: bool,
    /// Unread/unhanded output has unknown size; unpersisted_bytes is a lower bound.
    pub output_unread: bool,
    pub unpersisted_bytes: u64,
}

#[derive(Serialize)]
pub struct Runtime {
    pub product_version: &'static str,
    pub protocol_version: u32,
    pub build_id: String,
    pub node: &'static str,
    pub platform: &'static str,
    pub arch: String,
    pub loaded_at: u64,
    pub worker_impl: &'static str,
    pub worker_build_id: &'static str,
    pub worker_protocol_version: u32,
}

/// `meta` in the disk schemas: `<workers_dir>/<id>.json`, read by the daemon to re-adopt.
#[derive(Serialize)]
pub struct WorkerMeta<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub pid: u32,
    #[serde(rename = "startedAt")]
    pub started_at: Option<u64>,
    pub pipe: String,
    #[serde(rename = "ptyPid")]
    pub pty_pid: i32,
    #[serde(rename = "ptyStartedAt")]
    pub pty_started_at: Option<u64>,
    pub encoding: &'static str,
    #[serde(rename = "shellKind")]
    pub shell_kind: &'a str,
}

// ---- params ----------------------------------------------------------------------

#[derive(Deserialize)]
pub struct NoParams {}

#[derive(Deserialize)]
pub struct InspectParams {
    pub scrollback_lines: Option<u64>,
    /// The contract's "wait for the screen to catch up with durable output".
    /// Nothing to wait for here: the screen parses each record in the same step
    /// that makes it durable (Worker::after_durable), so an inspect never sees a
    /// durable seq ahead of the screen. The contract test holds both workers to it.
    #[allow(dead_code)]
    pub wait_for_screen: Option<bool>,
    pub include_recent_ansi: Option<bool>,
}

#[derive(Deserialize)]
pub struct RunParams {
    pub run: Run,
}

#[derive(Deserialize)]
pub struct RunGetParams {
    pub run_id: String,
}

#[derive(Deserialize)]
pub struct SetKeepAwakeParams {
    pub keep_awake: bool,
}

#[derive(Deserialize)]
pub struct ReadParams {
    pub from_seq: Option<u64>,
    pub from_offset: Option<u64>,
    pub max_bytes: Option<Positive>,
    pub max_lines: Option<Positive>,
}

#[derive(Clone, Deserialize)]
pub struct SendParams {
    pub text: String,
    #[serde(default)]
    pub submit: bool,
}

#[derive(Deserialize)]
pub struct ResizeParams {
    pub cols: Positive,
    pub rows: Positive,
}

#[derive(Deserialize)]
pub struct SearchParams {
    pub query: String,
    #[serde(default)]
    pub regex: bool,
    pub max_hits: Option<Positive>,
    pub from_seq: Option<u64>,
}

#[derive(Deserialize)]
pub struct StopParams {
    #[serde(default)]
    pub force: bool,
}

#[derive(Deserialize)]
pub struct ConfigUpdateParams {
    pub config: crate::boot::WorkerConfig,
}

// ---- results ---------------------------------------------------------------------

#[derive(Serialize)]
pub struct Ack {
    pub ok: bool,
}

pub const ACK: Ack = Ack { ok: true };

#[derive(Serialize)]
pub struct PingResult {
    pub ok: bool,
    pub pid: u32,
    pub worker_started_at: Option<u64>,
    pub generation: u64,
    #[serde(rename = "ptyPid", skip_serializing_if = "Option::is_none")]
    pub pty_pid: Option<i32>,
    pub durable_seq: u64,
    pub keep_awake: bool,
    pub command_runs: bool,
    pub degraded: bool,
    pub exited: Option<Exited>,
    pub protocol_version: u32,
    pub worker_impl: &'static str,
    pub worker_build_id: &'static str,
    pub capabilities: &'static [&'static str],
}

#[derive(Serialize)]
pub struct InspectResult {
    pub ok: bool,
    pub pid: i32,
    pub worker_pid: u32,
    pub generation: u64,
    pub latest_seq: u64,
    pub durable_seq: u64,
    pub persistence_state: &'static str,
    pub pending_bytes: usize,
    pub output_dropped_bytes: u64,
    pub output_complete: bool,
    pub oldest_seq: u64,
    pub encoding: &'static str,
    pub shell: String,
    pub screen: Snapshot,
    pub screen_seq: u64,
    pub dropped_bytes: u64,
    pub screen_stale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recent_output: Option<String>,
    pub recent_output_plain: String,
    pub command_integration: CommandIntegration,
    pub last_output_at: Option<u64>,
    pub keep_awake: bool,
    pub exited: Option<Exited>,
}

/// `run`'s reply. `run` is omitted, null (delivery unconfirmed and nothing saved) or a run.
#[derive(Serialize)]
pub struct RunResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run: Option<Option<Run>>,
}

impl RunResult {
    pub fn accepted(run: Option<Run>) -> Self {
        Self { ok: true, code: None, message: None, run: Some(run) }
    }

    pub fn refused(code: &'static str, message: impl Into<String>) -> Self {
        Self { ok: false, code: Some(code), message: Some(message.into()), run: None }
    }
}

#[derive(Serialize)]
pub struct RunGetResult {
    pub ok: bool,
    pub run: Option<Run>,
}

#[derive(Serialize)]
pub struct DiagnosticsResult {
    pub ok: bool,
    pub runtime: Runtime,
    pub worker_pid: u32,
    pub pending_bytes: usize,
    pub output_dropped_bytes: u64,
    pub pending_input_bytes: usize,
    pub input_error: Option<String>,
    pub persistence_state: &'static str,
    pub command_integration: CommandIntegration,
    pub latest_seq: u64,
    pub memory_bytes: Option<u64>,
    pub config_updates: u64,
    /// The retention quotas currently in force (the hot half of the config).
    pub retention: RetentionQuotas,
}

#[derive(Serialize)]
pub struct RetentionQuotas {
    pub max_disk_bytes: u64,
    pub max_age_ms: u64,
}

#[derive(Serialize)]
pub struct KeepAwakeResult {
    pub ok: bool,
    pub keep_awake: bool,
}

#[derive(Serialize)]
pub struct ReadEvent {
    pub seq: u64,
    pub ts: u64,
    pub b64: String,
}

#[derive(Serialize)]
pub struct ReadResult {
    pub ok: bool,
    pub events: Vec<ReadEvent>,
    #[serde(rename = "nextSeq")]
    pub next_seq: u64,
    #[serde(rename = "nextOffset")]
    pub next_offset: u64,
    #[serde(rename = "requiredBytes", skip_serializing_if = "Option::is_none")]
    pub required_bytes: Option<u64>,
    pub truncated: bool,
    pub gap: bool,
    #[serde(rename = "oldestSeq")]
    pub oldest_seq: u64,
    #[serde(rename = "latestSeq")]
    pub latest_seq: u64,
}

#[derive(Serialize)]
pub struct SendResult {
    pub ok: bool,
    pub code: &'static str,
    pub message: String,
    /// First output seq that did not exist before this write. The daemon turns
    /// it into the cursor `terminal_wait` should start from.
    pub next_seq: u64,
}

#[derive(Serialize)]
pub struct ResizeResult {
    pub ok: bool,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Serialize)]
pub struct Hit {
    pub seq: u64,
    pub ts: u64,
    pub text: String,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum SearchResult {
    Hits { ok: bool, hits: Vec<Hit> },
    Failed { ok: bool, code: &'static str, message: String },
}

impl SearchResult {
    pub fn failed(message: impl Into<String>) -> Self {
        SearchResult::Failed { ok: false, code: "SEARCH_FAILED", message: message.into() }
    }
}

#[derive(Serialize)]
pub struct StopResult {
    pub ok: bool,
    pub message: &'static str,
}

// ---- notifications ---------------------------------------------------------------

#[derive(Serialize)]
pub struct OutputNote<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub data: &'a str,
    pub seq: u64,
}

#[derive(Serialize)]
pub struct SeqNote<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub seq: u64,
}

#[derive(Serialize)]
pub struct RunNote<'a> {
    pub id: &'a str,
    pub generation: u64,
    pub run: &'a Run,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_not_coerced() {
        let error = params::<ReadParams>("read", Some(serde_json::json!({ "from_seq": "abc" }))).err().expect("a string seq is refused");
        assert_eq!(error.code, RPC_INVALID_PARAMS);
        assert!(params::<ReadParams>("read", Some(serde_json::json!([1, 2]))).is_err());
        assert!(params::<ResizeParams>("resize", Some(serde_json::json!({ "cols": 0, "rows": 5 }))).is_err());
        let read: ReadParams = params("read", Some(serde_json::json!({ "from_seq": 3, "newer_daemon_field": 1 }))).unwrap();
        assert_eq!(read.from_seq, Some(3));
        let _: NoParams = params("ping", None).unwrap();
    }

    #[test]
    fn a_run_round_trips_with_nulls_kept() {
        let json = serde_json::json!({
            "run_id": "r1", "operation_id": "o", "terminal_id": "t", "generation": 1, "command": "true",
            "status": "QUEUED", "created_at": 5, "started_at": null, "ended_at": null, "cwd_start": null,
            "cwd_end": null, "exit_code": null, "reason": null, "start_seq": 1, "end_seq": null
        });
        let run: Run = serde_json::from_value(json.clone()).unwrap();
        assert_eq!(serde_json::to_value(&run).unwrap(), json);
        let reply = serde_json::to_value(RunResult { run: Some(None), ..RunResult::refused("INPUT_UNCONFIRMED", "x") }).unwrap();
        assert_eq!(reply["run"], Value::Null);
        assert!(serde_json::to_value(RunResult::refused("RUN_BUSY", "x")).unwrap().get("run").is_none());
    }
}
