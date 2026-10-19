//! Tool results as clients receive them (ToolResult in packages/protocol): an
//! object whose first keys are `ok`, `code` and `message`, then `recoveries`
//! and `scope` when present, then the method's own fields. Key order and
//! omitted-when-undefined fields follow JSON.stringify of the TypeScript daemon.

use serde_json::{Map, Value};

pub type Obj = Map<String, Value>;

/// Build an object in insertion order: `obj! { "a" => 1, "b" => x }`.
#[macro_export]
macro_rules! obj {
    () => { serde_json::Map::<String, serde_json::Value>::new() };
    ($($key:expr => $value:expr),+ $(,)?) => {{
        let mut map = serde_json::Map::<String, serde_json::Value>::new();
        $( map.insert(($key).to_string(), serde_json::json!($value)); )+
        map
    }};
}

/// ReasonCode values (packages/protocol).
#[allow(dead_code)]
pub mod code {
    pub const OK: &str = "OK";
    pub const NO_OUTPUT_YET: &str = "NO_OUTPUT_YET";
    pub const NO_MANAGED_TERMINAL: &str = "NO_MANAGED_TERMINAL";
    pub const NATIVE_TERMINAL_READ_ONLY: &str = "NATIVE_TERMINAL_READ_ONLY";
    pub const STALE_REGISTRY: &str = "STALE_REGISTRY";
    pub const WORKER_UNREACHABLE: &str = "WORKER_UNREACHABLE";
    pub const SEARCH_FAILED: &str = "SEARCH_FAILED";
    pub const READ_LIMIT_TOO_SMALL: &str = "READ_LIMIT_TOO_SMALL";
    pub const INPUT_UNCONFIRMED: &str = "INPUT_UNCONFIRMED";
    pub const RUN_BUSY: &str = "RUN_BUSY";
    pub const RUN_NOT_READY: &str = "RUN_NOT_READY";
    pub const OPERATION_CONFLICT: &str = "OPERATION_CONFLICT";
    pub const FEATURE_UNAVAILABLE: &str = "FEATURE_UNAVAILABLE";
    pub const EVENT_GAP: &str = "EVENT_GAP";
    pub const TASK_FAILED: &str = "TASK_FAILED";
    pub const OUTPUT_GAP: &str = "OUTPUT_GAP";
    pub const GENERATION_MISMATCH: &str = "GENERATION_MISMATCH";
    pub const CONTROL_CONFLICT: &str = "CONTROL_CONFLICT";
    pub const TERMINAL_EXITED: &str = "TERMINAL_EXITED";
    pub const DAEMON_NOT_INDEPENDENT: &str = "DAEMON_NOT_INDEPENDENT";
    pub const MULTIPLE_TERMINALS: &str = "MULTIPLE_TERMINALS";
    pub const NAME_IN_USE: &str = "NAME_IN_USE";
    pub const TERMINAL_LIMIT: &str = "TERMINAL_LIMIT";
    pub const UNSUPPORTED_SHELL: &str = "UNSUPPORTED_SHELL";
    pub const INVALID_CURSOR: &str = "INVALID_CURSOR";
    pub const INVALID_NAME: &str = "INVALID_NAME";
    pub const NOT_FOUND: &str = "NOT_FOUND";
    pub const AUTH_FAILED: &str = "AUTH_FAILED";
    pub const AUTH_SCOPE_DENIED: &str = "AUTH_SCOPE_DENIED";
    pub const PATH_NOT_ALLOWED: &str = "PATH_NOT_ALLOWED";
    pub const DAEMON_UNAVAILABLE: &str = "DAEMON_UNAVAILABLE";
    pub const PROTOCOL_MISMATCH: &str = "PROTOCOL_MISMATCH";
    pub const RESOURCE_EXHAUSTED: &str = "RESOURCE_EXHAUSTED";
    pub const WAIT_TIMEOUT: &str = "WAIT_TIMEOUT";
    pub const CLAIM_INVALID: &str = "CLAIM_INVALID";
    pub const CLAIM_EXPIRED: &str = "CLAIM_EXPIRED";
    pub const CLAIM_CONSUMED: &str = "CLAIM_CONSUMED";
    pub const INVALID_ARGUMENT: &str = "INVALID_ARGUMENT";
    pub const DAEMON_INTERNAL_ERROR: &str = "DAEMON_INTERNAL_ERROR";
    pub const CONFIG_INVALID: &str = "CONFIG_INVALID";

    pub const ALL: &[&str] = &[
        OK, NO_OUTPUT_YET, NO_MANAGED_TERMINAL, NATIVE_TERMINAL_READ_ONLY, STALE_REGISTRY, WORKER_UNREACHABLE, SEARCH_FAILED,
        READ_LIMIT_TOO_SMALL, INPUT_UNCONFIRMED, RUN_BUSY, RUN_NOT_READY, OPERATION_CONFLICT, FEATURE_UNAVAILABLE, EVENT_GAP,
        TASK_FAILED, OUTPUT_GAP, GENERATION_MISMATCH, CONTROL_CONFLICT, TERMINAL_EXITED, DAEMON_NOT_INDEPENDENT, MULTIPLE_TERMINALS,
        NAME_IN_USE, TERMINAL_LIMIT, UNSUPPORTED_SHELL, INVALID_CURSOR, INVALID_NAME, NOT_FOUND, AUTH_FAILED, AUTH_SCOPE_DENIED,
        PATH_NOT_ALLOWED, DAEMON_UNAVAILABLE, PROTOCOL_MISMATCH, RESOURCE_EXHAUSTED, WAIT_TIMEOUT, CLAIM_INVALID, CLAIM_EXPIRED,
        CLAIM_CONSUMED, INVALID_ARGUMENT, DAEMON_INTERNAL_ERROR, CONFIG_INVALID, "CODEX_BIN_NOT_FOUND", "CODEX_APP_SERVER_UNAVAILABLE", "CODEX_APP_SERVER_TIMEOUT",
        "CODEX_PROTOCOL_ERROR", "CODEX_THREAD_NOT_FOUND", "CODEX_THREAD_OUT_OF_SCOPE", "CODEX_THREAD_METADATA_INSUFFICIENT",
    ];

    /// A code from a peer as a ReasonCode, or `fallback` (reasonCodeOr).
    pub fn or(value: Option<&str>, fallback: &'static str) -> String {
        match value {
            Some(value) if ALL.contains(&value) => value.to_string(),
            _ => fallback.to_string(),
        }
    }
}

/// okResult(extra, message).
pub fn ok_with(extra: Obj, message: &str) -> Value {
    let mut map = Obj::new();
    map.insert("ok".into(), Value::Bool(true));
    map.insert("code".into(), Value::from(code::OK));
    map.insert("message".into(), Value::from(message));
    merge(&mut map, extra);
    Value::Object(map)
}

pub fn ok(extra: Obj) -> Value {
    ok_with(extra, "ok")
}

/// failResult(code, message, extra, recoveries, scope).
pub fn fail_full(code: &str, message: &str, extra: Obj, recoveries: Option<Value>, scope: Option<Value>) -> Value {
    let mut map = Obj::new();
    map.insert("ok".into(), Value::Bool(false));
    map.insert("code".into(), Value::from(code));
    map.insert("message".into(), Value::from(message));
    if let Some(recoveries) = recoveries {
        map.insert("recoveries".into(), recoveries);
    }
    if let Some(scope) = scope {
        map.insert("scope".into(), scope);
    }
    merge(&mut map, extra);
    Value::Object(map)
}

pub fn fail(code: &str, message: &str) -> Value {
    fail_full(code, message, Obj::new(), None, None)
}

pub fn fail_with(code: &str, message: &str, extra: Obj) -> Value {
    fail_full(code, message, extra, None, None)
}

/// `{ ...target, ...extra }`: later keys replace earlier values in place.
pub fn merge(target: &mut Obj, extra: Obj) {
    for (key, value) in extra {
        target.insert(key, value);
    }
}

pub fn is_ok(value: &Value) -> bool {
    value.get("ok").and_then(Value::as_bool).unwrap_or(false)
}

pub fn code_of(value: &Value) -> &str {
    value.get("code").and_then(Value::as_str).unwrap_or("")
}

pub fn message_of(value: &Value) -> &str {
    value.get("message").and_then(Value::as_str).unwrap_or("")
}

/// The fields of a result object (for spreading into another).
pub fn fields(value: Value) -> Obj {
    match value {
        Value::Object(map) => map,
        _ => Obj::new(),
    }
}

pub fn recreate_recovery(command: Option<&str>, name: Option<&str>) -> Value {
    let mut map = obj! { "action" => "create", "tool" => "terminal_create", "history_recoverable" => false };
    if let Some(command) = command.filter(|c| !c.is_empty()) {
        map.insert("suggested_command".into(), Value::from(command));
    }
    if let Some(name) = name {
        map.insert("suggested_name".into(), Value::from(name));
    }
    Value::Object(map)
}

pub fn claim_recovery(name: Option<&str>) -> Value {
    let mut map = obj! { "action" => "claim", "tool" => "terminal_claim_prepare", "history_recoverable" => false };
    if let Some(name) = name {
        map.insert("suggested_name".into(), Value::from(name));
    }
    Value::Object(map)
}

pub fn unmanaged_recoveries(command: Option<&str>, name: Option<&str>) -> Value {
    Value::Array(vec![
        recreate_recovery(command, name),
        claim_recovery(name),
        Value::Object(obj! { "action" => "use_builtin", "tool" => "exec", "history_recoverable" => false }),
    ])
}
