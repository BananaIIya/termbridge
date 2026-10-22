//! Terminals as clients see them (formerly apps/daemon/sessions.ts, removed in S2).

use std::cell::Cell;
use std::collections::{BTreeMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use regex::Regex;
use serde::Deserialize;
use serde_json::{json, Value};
use termbridge_common::protocol::{compile_user_regex, invalid_input_text};

use crate::daemon::{digest, AttachEvent, AttachListener, Daemon, Flight};
use crate::disk;
use crate::leases::{PendingClaim, CLAIM_TTL_MS};
use crate::obj;
use crate::read_format::{cap_screen, decode_cursor, encode_cursor, format_read, Limits, Slice, SliceEvent};
use crate::registry::{Col, TerminalRow};
use crate::results::{self, code, fail, fail_full, fail_with, fields, is_ok, merge, ok, ok_with, recreate_recovery, unmanaged_recoveries, Obj};
use crate::scope::{detect_git_roots, is_path_allowed, managed_terminal_in_scope, normalize_path};
use crate::spawn::SpawnInput;
use crate::state::{self, DETACHED, EXITED, LOST, RUNNING};
use crate::supervisor::StartOutcome;
use crate::util::{clamp_number, now_ms, strip_ansi, utf16_len, utf16_prefix};
use crate::worker_client::WorkerError;

pub const INSPECT_SCROLLBACK_LINES: usize = 50;
const NO_TERMINAL_NAMED: &str = "This project has no TermBridge terminal with that name, and macOS has no readable Codex terminal tab. For short tasks keep using the built-in exec/shell.";
const NO_TERMINAL_IN_PROJECT: &str = "This project has no TermBridge managed terminal yet, and macOS does not capture Codex terminal tabs. For short tasks keep using the built-in shell.";
const MAX_WAIT_MS: u64 = 30_000;
const DEFAULT_READ_BYTES: u64 = 32 * 1024;
const DEFAULT_READ_LINES: u64 = 200;

fn name_pattern() -> Regex {
    Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$").expect("static regex")
}

pub fn is_native_id(id: &str) -> bool {
    id.strip_prefix("native-").is_some_and(|rest| !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_digit()))
}

pub fn clamp_read_bytes(value: Option<f64>) -> u64 {
    clamp_number(value, DEFAULT_READ_BYTES, termbridge_common::contract::MAX_READ_BYTES, 1)
}

pub fn clamp_read_lines(value: Option<f64>) -> u64 {
    clamp_number(value, DEFAULT_READ_LINES, termbridge_common::contract::MAX_READ_LINES, 1)
}

/// The inspect tail for plain folding. A full 8 KiB tail was cut mid-line.
fn recent_tail(recent: &str) -> &str {
    if recent.len() + 4 >= 8 * 1024 { termbridge_common::ansi::from_first_full_line(recent) } else { recent }
}

pub fn clamp_search_hits(value: Option<f64>) -> u64 {
    clamp_number(value, 20, termbridge_common::contract::MAX_SEARCH_HITS, 1)
}

fn native_read_only() -> Value {
    fail_full(
        code::NATIVE_TERMINAL_READ_ONLY,
        "Native terminal capture is not available on macOS. Use terminal_create for a writable managed session.",
        obj! { "source" => "codex_native", "native_read_only" => true },
        Some(Value::Array(vec![recreate_recovery(None, None)])),
        None,
    )
}

#[derive(Deserialize)]
struct InspectReply {
    pid: Option<i64>,
    screen: Value,
    recent_output: Option<String>,
    recent_output_plain: Option<String>,
    latest_seq: i64,
    durable_seq: Option<i64>,
    persistence_state: Option<String>,
    pending_bytes: Option<i64>,
    output_dropped_bytes: Option<i64>,
    output_complete: Option<bool>,
    oldest_seq: i64,
    encoding: String,
    shell: String,
    keep_awake: Option<bool>,
    last_output_at: Option<i64>,
    screen_seq: Option<i64>,
    cache: Option<Value>,
}

#[derive(Deserialize)]
struct ReadEvent {
    seq: u64,
    ts: u64,
    b64: String,
}

#[derive(Deserialize)]
#[allow(non_snake_case)]
struct ReadReply {
    events: Vec<ReadEvent>,
    nextSeq: u64,
    nextOffset: Option<u64>,
    requiredBytes: Option<u64>,
    truncated: bool,
    gap: bool,
    oldestSeq: u64,
    latestSeq: u64,
}

#[derive(Deserialize)]
struct SendReply {
    ok: bool,
    code: Option<String>,
    message: Option<String>,
    #[serde(default)]
    next_seq: u64,
}

pub struct CreateInput {
    pub name: String,
    pub project_root: String,
    pub cwd: Option<String>,
    pub command: Option<String>,
    pub cols: Option<f64>,
    pub rows: Option<f64>,
    pub keep_awake: Option<bool>,
    pub client_id: Option<String>,
    pub env: Option<BTreeMap<String, String>>,
}

/// One terminal.send, kept so a wait whose pattern matches it can be refused:
/// the terminal's echo of that text would satisfy the wait before anything ran.
#[derive(Clone)]
pub struct SentText {
    pub generation: u64,
    /// The output sequence the send's cursor points at; its echo comes at or after it.
    pub seq: u64,
    pub text: String,
}

const RECENT_SENDS_KEPT: usize = 16;
/// terminal.wait reads output in windows of this size and returns the matching one whole.
const WAIT_WINDOW_BYTES: usize = 16 * 1024;
const WAIT_WINDOW_LINES: usize = 400;

pub struct WaitInput {
    pub id: Option<String>,
    pub name: Option<String>,
    pub cursor: Option<String>,
    pub project_root: String,
    pub pattern: Option<String>,
    pub regex: bool,
    pub timeout_ms: Option<f64>,
    pub exit: bool,
}

/// A soft stop the worker did not confirm. A refusal carries the worker's
/// reason (RESOURCE_EXHAUSTED: input queue full; WORKER_UNREACHABLE: the PTY
/// write failed); no answer at all means the Ctrl+C may or may not have
/// reached the shell.
fn stop_failure(error: &WorkerError) -> Value {
    match error {
        WorkerError::Refused { message, code: reason } => fail(&code::or(reason.as_deref(), code::WORKER_UNREACHABLE), message),
        WorkerError::QueueFull => fail(code::RESOURCE_EXHAUSTED, "The worker's request queue is full; Ctrl+C was not sent. Retry stop, or pass force=true."),
        WorkerError::Transport(message) => fail_full(
            code::WORKER_UNREACHABLE,
            &format!("The worker did not answer ({message}); the stop could not be confirmed. Inspect the terminal, then retry stop."),
            obj! { "stop_confirmed" => false },
            Some(json!([{ "action": "retry_stop", "tool": "terminal_stop", "history_recoverable": true }])),
            None,
        ),
    }
}

/// The ReasonCode for a `run` request the worker did not accept. A refusal
/// is definite (nothing was typed): its own code, FEATURE_UNAVAILABLE for a
/// worker without `run`. Only a request with no answer, or a handler that
/// panicked partway, leaves delivery uncertain: INPUT_UNCONFIRMED.
fn run_failure_code(error: &WorkerError) -> String {
    match error {
        WorkerError::Refused { message, .. } if message.starts_with("unknown method") => code::FEATURE_UNAVAILABLE.to_string(),
        WorkerError::Refused { message, .. } if message.contains("handler panicked") => code::INPUT_UNCONFIRMED.to_string(),
        WorkerError::Refused { code: reason, .. } => code::or(reason.as_deref(), code::WORKER_UNREACHABLE),
        WorkerError::Transport(_) => code::INPUT_UNCONFIRMED.to_string(),
        WorkerError::QueueFull => code::RESOURCE_EXHAUSTED.to_string(),
    }
}

/// terminal.wait's report of an OUTPUT_GAP it read through: `gap` and the
/// earliest readable cursor, the same field terminal.read returns.
fn with_gap(gap_cursor: &Option<Value>, mut fields: serde_json::Map<String, Value>) -> serde_json::Map<String, Value> {
    if let Some(oldest) = gap_cursor {
        fields.insert("gap".into(), Value::Bool(true));
        fields.insert("oldest_available_cursor".into(), oldest.clone());
    }
    fields
}

fn clamp_dim(value: Option<f64>, fallback: f64, max: u64, min: u64) -> u64 {
    clamp_number(value.or(Some(fallback)), fallback as u64, max, min)
}

/// Admission for terminal.create: the slot is taken before the cap is checked,
/// so two creates racing for the last place see each other; the loser gives its
/// slot back. The caller releases the slot when the create finishes either way.
pub fn try_reserve_create_slot(slots: &Cell<u64>, active_count: u64, max_total: u64) -> bool {
    slots.set(slots.get() + 1);
    if active_count + slots.get() > max_total {
        slots.set(slots.get() - 1);
        return false;
    }
    true
}

impl Daemon {
    // ---- output tracking ------------------------------------------------------

    pub fn note_output(self: &Rc<Self>, id: &str, seq: i64) {
        let now = now_ms();
        let due = self.event_output_at.borrow().get(id).is_none_or(|at| now.saturating_sub(*at) >= 1000);
        if seq > 0 && due {
            self.event_output_at.borrow_mut().insert(id.to_string(), now);
            self.registry.activity().terminal_event(id, "output.ready", json!({ "latest_seq": seq }), None);
        }
        self.wake_output_waiters(id);
        let mut pending = self.pending_seq.borrow_mut();
        if let Some(current) = pending.get_mut(id) {
            *current = (*current).max(seq);
            return;
        }
        pending.insert(id.to_string(), seq);
        drop(pending);
        let daemon = self.clone();
        let flush_id = id.to_string();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            daemon.flush_seq(&flush_id);
        });
    }

    pub fn flush_seq(&self, id: &str) {
        let Some(seq) = self.pending_seq.borrow_mut().remove(id) else { return };
        self.registry.update(id, &[Col::Int("last_output_at", Some(now_ms() as i64)), Col::Int("latest_seq", Some(seq))]);
    }

    pub fn flush_seq_updates(&self) {
        let ids: Vec<String> = self.pending_seq.borrow().keys().cloned().collect();
        for id in ids {
            self.flush_seq(&id);
        }
    }

    pub fn wake_output_waiters(&self, id: &str) {
        if let Some(notify) = self.output_waiters.borrow().get(id) {
            notify.notify_waiters();
        }
    }

    pub fn wake_run_waiters(&self, run_id: &str) {
        if let Some(notify) = self.run_waiters.borrow().get(run_id) {
            notify.notify_waiters();
        }
    }

    /// Subscribes before reading the watermark, so output in between is not missed.
    async fn wait_for_output(&self, id: &str, from_seq: u64, ms: u64) {
        let notify = self.output_waiters.borrow_mut().entry(id.to_string()).or_insert_with(|| Rc::new(tokio::sync::Notify::new())).clone();
        let notified = notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        let row = self.registry.get(id);
        let pending = self.pending_seq.borrow().get(id).copied().unwrap_or(0);
        let seq = row.as_ref().map(|r| r.latest_seq).unwrap_or(0).max(pending);
        if row.is_some() && (seq as u64) < from_seq {
            let _ = tokio::time::timeout(Duration::from_millis(ms), notified).await;
        }
        if Rc::strong_count(&notify) <= 2 {
            self.output_waiters.borrow_mut().remove(id);
        }
    }

    // ---- attach listeners -------------------------------------------------------

    pub fn listener_count(&self, id: &str) -> usize {
        self.attach_listeners.borrow().get(id).map(Vec::len).unwrap_or(0)
    }

    pub fn emit_attach(&self, id: &str, event: AttachEvent) {
        let listeners: Vec<AttachListener> = self.attach_listeners.borrow().get(id).map(|v| v.iter().map(|(_, l)| l.clone()).collect()).unwrap_or_default();
        for listener in listeners {
            listener(event.clone());
        }
    }

    fn add_listener(self: &Rc<Self>, id: &str, listener: AttachListener) -> u64 {
        let key = self.listener_ids.get() + 1;
        self.listener_ids.set(key);
        let first = {
            let mut listeners = self.attach_listeners.borrow_mut();
            let entry = listeners.entry(id.to_string()).or_default();
            entry.push((key, listener));
            entry.len() == 1
        };
        if first {
            let daemon = self.clone();
            let sub_id = id.to_string();
            tokio::task::spawn_local(async move { daemon.ensure_body_subscribed(&sub_id).await });
        }
        key
    }

    fn remove_listener(&self, id: &str, key: u64) -> bool {
        let (had, empty) = {
            let mut listeners = self.attach_listeners.borrow_mut();
            let Some(entry) = listeners.get_mut(id) else { return false };
            let before = entry.len();
            entry.retain(|(k, _)| *k != key);
            let had = entry.len() != before;
            let empty = entry.is_empty();
            if empty {
                listeners.remove(id);
            }
            (had, empty)
        };
        if empty {
            self.maybe_unsubscribe_body(id);
        }
        had
    }

    fn attach_count(&self, id: &str) -> usize {
        if self.has_live(id) { self.listener_count(id) } else { 0 }
    }

    // ---- scope ----------------------------------------------------------------------

    fn scope_denied(&self, id: &str, project_root: &str, source: &str) -> Value {
        let project = normalize_path(project_root);
        fail_full(code::AUTH_SCOPE_DENIED, "Terminal is outside this project scope", obj! { "terminal_id" => id }, None, Some(json!({ "project_root": project.display, "project_root_key": project.key, "source": source })))
    }

    fn deny_if_managed_out_of_scope(&self, row: &TerminalRow, project_root: &str) -> Option<Value> {
        let project = normalize_path(project_root);
        let git = detect_git_roots(&project.display);
        if managed_terminal_in_scope(&row.project_root_key, row.git_common_dir.as_deref(), &project.key, git.git_common_dir.as_deref()) {
            return None;
        }
        Some(self.scope_denied(&row.id, project_root, "termbridge_registry"))
    }

    fn deny_if_known_id_out_of_scope(&self, id: &str, project_root: Option<&str>) -> Option<Value> {
        let project_root = project_root?;
        if is_native_id(id) {
            return None;
        }
        match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => self.deny_if_managed_out_of_scope(&row, project_root),
            _ => Some(fail(code::NOT_FOUND, "Unknown terminal")),
        }
    }

    fn reject_if_out_of_scope(&self, id: &str, project_root: Option<&str>) -> Option<Value> {
        let project_root = project_root?;
        if is_native_id(id) {
            // No native console capture on this platform: no such tab exists.
            return Some(fail(code::NOT_FOUND, "Unknown native terminal id"));
        }
        match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => self.deny_if_managed_out_of_scope(&row, project_root),
            _ => Some(fail(code::NOT_FOUND, "Unknown terminal id")),
        }
    }

    fn resolve_id(&self, id: Option<&str>, name: Option<&str>, project_root: &str) -> Result<String, Value> {
        if let Some(id) = id.filter(|i| !i.is_empty()) {
            if let Some(denied) = self.reject_if_out_of_scope(id, Some(project_root)) {
                return Err(denied);
            }
            return Ok(id.to_string());
        }
        let project = normalize_path(project_root);
        let scope = json!({ "project_root": project.display, "project_root_key": project.key, "source": "termbridge_registry" });
        if let Some(name) = name.filter(|n| !n.is_empty()) {
            if let Some(row) = self.registry.find_by_name(&project.key, name) {
                return Ok(row.id);
            }
            return Err(fail_full(
                code::NO_MANAGED_TERMINAL,
                NO_TERMINAL_NAMED,
                obj! { "native_terminals" => Vec::<Value>::new() },
                Some(unmanaged_recoveries(None, Some(name))),
                Some(scope),
            ));
        }
        let rows = self.registry.list_by_project(&project.key);
        if rows.len() == 1 {
            return Ok(rows[0].id.clone());
        }
        if rows.len() > 1 {
            let terminals: Vec<Value> = rows.iter().map(|row| self.to_summary(row, self.has_live(&row.id))).collect();
            return Err(fail_with(code::MULTIPLE_TERMINALS, "Multiple terminals exist; pass id or name", obj! { "terminals" => terminals, "native_terminals" => Vec::<Value>::new() }));
        }
        Err(fail_full(
            code::NO_MANAGED_TERMINAL,
            NO_TERMINAL_IN_PROJECT,
            obj! { "terminals" => Vec::<Value>::new(), "native_terminals" => Vec::<Value>::new() },
            Some(unmanaged_recoveries(None, None)),
            Some(scope),
        ))
    }

    pub fn to_summary(&self, row: &TerminalRow, reachable: bool) -> Value {
        let connectivity = if reachable {
            "CONNECTED"
        } else if self.reconnect_in_flight.borrow().contains_key(&row.id) {
            "RECONNECTING"
        } else {
            "UNREACHABLE"
        };
        Value::Object(obj! {
            "id" => row.id,
            "name" => row.name,
            "project_root" => row.project_root,
            "worktree_root" => row.worktree_root,
            "git_common_dir" => row.git_common_dir,
            "status" => row.status,
            "generation" => row.generation,
            "pid" => row.pid,
            "worker_pid" => row.worker_pid,
            "cwd" => row.cwd,
            "created_at" => row.created_at,
            "last_output_at" => row.last_output_at,
            "latest_seq" => row.latest_seq,
            "reachable" => reachable,
            "exit_code" => row.exit_code,
            "exit_signal" => row.exit_signal,
            "termination_reason" => row.termination_reason,
            "output_complete" => row.output_complete.map(|v| v != 0),
            "unpersisted_bytes" => row.unpersisted_bytes,
            "connectivity" => connectivity
        })
    }

    // ---- list / inspect / read ------------------------------------------------

    pub fn list(&self, project_root: &str, all: bool) -> Value {
        if all {
            let terminals: Vec<Value> = self.registry.list_all().iter().map(|row| self.to_summary(row, self.has_live(&row.id))).collect();
            return ok(obj! { "terminals" => terminals, "native_terminals" => Vec::<Value>::new(), "other_worktrees" => Vec::<Value>::new() });
        }
        let project = normalize_path(project_root);
        let git = detect_git_roots(&project.display);
        let rows = self.registry.list_by_project(&project.key);
        let others: Vec<Value> = match &git.git_common_dir {
            Some(common) => self.registry.list_by_git_common_dir(common, &project.key).iter().map(|row| self.to_summary(row, self.has_live(&row.id))).collect(),
            None => Vec::new(),
        };
        if rows.is_empty() {
            return fail_full(
                code::NO_MANAGED_TERMINAL,
                NO_TERMINAL_IN_PROJECT,
                obj! { "terminals" => Vec::<Value>::new(), "native_terminals" => Vec::<Value>::new(), "other_worktrees" => others },
                Some(unmanaged_recoveries(None, None)),
                Some(json!({ "project_root": project.display, "project_root_key": project.key, "source": "termbridge_registry" })),
            );
        }
        let terminals: Vec<Value> = rows.iter().map(|row| self.to_summary(row, self.has_live(&row.id))).collect();
        ok(obj! { "terminals" => terminals, "native_terminals" => Vec::<Value>::new(), "other_worktrees" => others })
    }

    pub async fn inspect(self: &Rc<Self>, id: Option<&str>, name: Option<&str>, project_root: &str) -> Value {
        let resolved = match self.resolve_id(id, name, project_root) {
            Ok(id) => id,
            Err(result) => return result,
        };
        if is_native_id(&resolved) {
            return fail(code::NOT_FOUND, "Native terminal capture is not available on macOS");
        }
        let Some(row) = self.registry.get(&resolved) else { return fail(code::NOT_FOUND, "Unknown terminal") };
        if (row.status == RUNNING || row.status == DETACHED) && !self.has_live(&row.id) && !self.reconnect(&row).await {
            self.handle_connection_lost(&row.id, None).await;
        }
        let live = self.live(&row.id);
        let mut screen: Option<Value> = None;
        let mut recent = String::new();
        let mut recent_plain: Option<String> = None;
        let mut latest_seq = row.latest_seq;
        let mut durable_seq = row.latest_seq;
        let mut persistence = "healthy".to_string();
        let mut pending_bytes = 0i64;
        let mut output_dropped = 0i64;
        let mut output_complete: Option<bool> = None;
        let mut oldest_seq = row.oldest_seq;
        let mut encoding = live.as_ref().map(|l| l.encoding.clone()).unwrap_or_else(|| "utf-8".into());
        let mut shell = live.as_ref().map(|l| l.shell_kind.clone()).unwrap_or_else(|| row.shell.clone());
        let mut keep_awake = false;
        let mut used_worker = false;
        let mut worker_cache: Option<Value> = None;
        if let Some(live) = &live {
            match live.client.call_detailed::<InspectReply>("inspect", json!({ "scrollback_lines": INSPECT_SCROLLBACK_LINES, "include_recent_ansi": false }), 4000).await {
                Ok(remote) => {
                    screen = Some(remote.screen);
                    recent = remote.recent_output.unwrap_or_default();
                    recent_plain = remote.recent_output_plain;
                    latest_seq = remote.latest_seq;
                    durable_seq = remote.durable_seq.unwrap_or(remote.latest_seq);
                    persistence = remote.persistence_state.unwrap_or_else(|| "healthy".into());
                    pending_bytes = remote.pending_bytes.unwrap_or(0);
                    output_dropped = remote.output_dropped_bytes.unwrap_or(0);
                    output_complete = remote.output_complete;
                    oldest_seq = remote.oldest_seq;
                    encoding = remote.encoding;
                    shell = remote.shell;
                    keep_awake = remote.keep_awake == Some(true);
                    let grew = latest_seq > row.latest_seq;
                    let output_at = remote.last_output_at.or(if grew { Some(now_ms() as i64) } else { None });
                    let mut patch = vec![Col::Int("latest_seq", Some(latest_seq)), Col::Int("oldest_seq", Some(oldest_seq)), Col::Int("pid", remote.pid.or(row.pid))];
                    if let Some(at) = output_at {
                        patch.push(Col::Int("last_output_at", Some(at.max(row.created_at))));
                    }
                    self.registry.update(&row.id, &patch);
                    used_worker = true;
                    worker_cache = remote.cache;
                }
                // Our own queue is full: answer from the checkpoint and keep the
                // connection, which is busy, not lost.
                Err(WorkerError::QueueFull) => {}
                Err(_) => {
                    let daemon = self.clone();
                    let lost_id = row.id.clone();
                    let client = live.client.clone();
                    tokio::task::spawn_local(async move { daemon.handle_connection_lost(&lost_id, Some(&client)).await });
                }
            }
        }
        if !used_worker {
            screen = disk::read_screen_checkpoint(&row.id, row.generation);
            let retained = crate::journal::read(crate::layout::log_dir_for(&row.id, row.generation), |store, _| Ok((store.recent_text(8 * 1024), store.latest_seq as i64, store.oldest_seq as i64))).await;
            let retained = match retained {
                Ok(retained) => retained,
                Err(error) => return fail(code::WORKER_UNREACHABLE, &error),
            };
            (recent, latest_seq, oldest_seq) = retained.unwrap_or_else(|| (String::new(), row.latest_seq, row.oldest_seq));
            durable_seq = latest_seq;
        }
        let generation = row.generation;
        let screen_dropped = screen.as_ref().and_then(|s| s["dropped_bytes"].as_i64()).unwrap_or(0);
        let cursor = encode_cursor(&row.id, generation, (latest_seq.max(0) as u64) + 1, 0);
        let fresh = self.registry.get(&row.id).unwrap_or_else(|| row.clone());
        let reachable = used_worker && self.has_live(&row.id);
        let screen = screen.map(|s| cap_screen(s, INSPECT_SCROLLBACK_LINES));
        let screen_version = screen.as_ref().and_then(|s| s["version"].as_i64()).unwrap_or(0);
        let recent_plain = recent_plain.unwrap_or_else(|| termbridge_common::ansi::to_plain(recent_tail(&recent), screen.as_ref().and_then(|s| s["cols"].as_u64()).map(|cols| cols as usize), termbridge_common::store::read_echo_nonce(&crate::layout::log_dir_for(&row.id, generation)).as_deref()));
        let mut payload = obj! {
            "terminal" => self.to_summary(&fresh, reachable),
            "screen" => screen.clone().unwrap_or(Value::Null),
            "screen_seq" => screen_version,
            "screen_stale" => screen_version < durable_seq || screen_dropped > 0,
            "recent_output_plain" => recent_plain,
            "generation" => generation,
            "latest_seq" => latest_seq,
            "durable_seq" => durable_seq,
            "persistence_state" => persistence,
            "pending_bytes" => pending_bytes,
            "output_dropped_bytes" => output_dropped,
            "output_complete" => match fresh.output_complete { Some(v) => Value::Bool(v != 0), None => output_complete.map(Value::Bool).unwrap_or(Value::Null) },
            "unpersisted_bytes" => fresh.unpersisted_bytes,
            "exit_code" => fresh.exit_code,
            "exit_signal" => fresh.exit_signal,
            "termination_reason" => fresh.termination_reason,
            "oldest_seq" => oldest_seq,
            // next_cursor continues after this snapshot; history_cursor starts at
            // the oldest retained output, for reading back what came before.
            "next_cursor" => cursor,
            "history_cursor" => encode_cursor(&row.id, generation, oldest_seq.max(1) as u64, 0),
            "encoding" => encoding,
            "shell" => shell,
            "keep_awake" => keep_awake,
            "last_command" => self.registry.last_command(&row.id, Some(generation)),
            "lease" => self.leases.borrow().info(&row.id)
        };
        if let Some(cache) = worker_cache {
            payload.insert("worker_cache".into(), cache);
        }
        if latest_seq == 0 && fresh.status == RUNNING && reachable {
            let mut payload = payload;
            payload.insert("recent_output_plain".into(), Value::from(""));
            return fail_with(code::NO_OUTPUT_YET, "Terminal is running but has not produced output yet", payload);
        }
        let last = self.registry.last_command(&row.id, Some(generation));
        if fresh.status == EXITED {
            return fail_full(code::TERMINAL_EXITED, "Process has exited. Tail output is still readable.", payload, Some(Value::Array(vec![recreate_recovery(last.as_deref(), Some(&row.name))])), None);
        }
        if fresh.status == LOST {
            return fail_full(code::STALE_REGISTRY, "PTY is gone. Retained logs are still readable; recreate in a managed terminal to continue.", payload, Some(Value::Array(vec![recreate_recovery(last.as_deref(), Some(&row.name))])), None);
        }
        if !reachable {
            return fail_with(code::WORKER_UNREACHABLE, "Worker is temporarily unreachable; retained logs are still readable and the terminal is kept for re-attach.", payload);
        }
        ok(payload)
    }

    pub async fn read(self: &Rc<Self>, cursor: &str, project_root: Option<&str>, max_bytes: Option<f64>, max_lines: Option<f64>, timeout_ms: Option<u64>, format: &str) -> Value {
        let Some(parsed) = decode_cursor(cursor) else { return fail(code::INVALID_CURSOR, "Cursor must look like tb1:<id>:<generation>:<seq>") };
        if let Some(denied) = self.reject_if_out_of_scope(&parsed.terminal_id, project_root) {
            return denied;
        }
        if is_native_id(&parsed.terminal_id) {
            return fail(code::NOT_FOUND, "Native terminal capture is not available on macOS");
        }
        let row = match self.registry.get(&parsed.terminal_id) {
            Some(row) if row.status != state::DELETED => row,
            _ => return fail(code::NOT_FOUND, "Unknown terminal id in cursor"),
        };
        if parsed.generation != row.generation {
            return fail_with(code::GENERATION_MISMATCH, "Cursor belongs to an older process generation", obj! { "generation" => row.generation, "next_cursor" => encode_cursor(&row.id, row.generation, (row.latest_seq + 1).max(1) as u64, 0) });
        }
        let max_bytes = clamp_read_bytes(max_bytes.or(Some(DEFAULT_READ_BYTES as f64)));
        let max_lines = clamp_read_lines(max_lines.or(Some(DEFAULT_READ_LINES as f64)));
        let cols = disk::read_screen_checkpoint(&row.id, row.generation).and_then(|snap| snap["cols"].as_u64()).map(|cols| cols as usize);
        let echo_nonce = termbridge_common::store::read_echo_nonce(&crate::layout::log_dir_for(&row.id, row.generation));
        let prefix = if format == "plain" { self.line_prefix(&row, parsed.next_seq, parsed.byte_offset, echo_nonce.as_deref()).await } else { String::new() };
        let limits = Limits { max_bytes, max_lines, from_seq: parsed.next_seq, from_offset: parsed.byte_offset, ansi_state: parsed.ansi_state, cols, prefix, echo_nonce };
        let checkpoint = || disk::read_screen_checkpoint(&row.id, row.generation);
        let slice = match self.raw_slice(&row, row.generation, parsed.next_seq, parsed.byte_offset, max_bytes, max_lines, timeout_ms).await {
            Ok(slice) => slice,
            Err(result) => return result,
        };
        format_read(&row.id, row.generation, format, slice, &limits, checkpoint)
    }

    /// Plain text of the line that the output at (`next_seq`, `byte_offset`)
    /// continues, read from up to 16 KiB just before it. A plain page folds
    /// from that column. Empty when the lookback is not contiguous.
    async fn line_prefix(&self, row: &TerminalRow, next_seq: u64, byte_offset: u64, echo_nonce: Option<&str>) -> String {
        if next_seq <= 1 && byte_offset == 0 {
            return String::new();
        }
        let back = next_seq.saturating_sub(8).max(1);
        let Ok(slice) = self.raw_slice(row, row.generation, back, 0, 16 * 1024, 64, Some(2000)).await else { return String::new() };
        let mut bytes: Vec<u8> = Vec::new();
        let mut reached = false;
        for event in &slice.events {
            if event.seq < next_seq {
                bytes.extend_from_slice(&event.bytes);
                reached = event.seq + 1 == next_seq && byte_offset == 0;
            } else {
                if event.seq == next_seq {
                    bytes.extend_from_slice(&event.bytes[..(byte_offset as usize).min(event.bytes.len())]);
                    reached = true;
                }
                break;
            }
        }
        if !reached {
            return String::new();
        }
        termbridge_common::ansi::line_prefix(&String::from_utf8_lossy(&bytes), echo_nonce)
    }

    /// One page of journal events for `generation`: from the live worker when
    /// it still runs that generation, otherwise from the retained log.
    pub async fn raw_slice(&self, row: &TerminalRow, generation: u64, next_seq: u64, byte_offset: u64, max_bytes: u64, max_lines: u64, timeout_ms: Option<u64>) -> Result<Slice, Value> {
        if generation == row.generation {
            if let Some(live) = self.live(&row.id) {
                let mut params = obj! { "from_seq" => next_seq, "max_bytes" => max_bytes, "max_lines" => max_lines };
                if byte_offset > 0 {
                    params.insert("from_offset".into(), Value::from(byte_offset));
                }
                if let Ok(remote) = live.client.call::<ReadReply>("read", Value::Object(params), timeout_ms.unwrap_or(20_000)).await {
                    return Ok(Slice {
                        events: remote.events.into_iter().map(|e| SliceEvent { seq: e.seq, ts: e.ts, bytes: base64_decode(&e.b64) }).collect(),
                        next_seq: remote.nextSeq,
                        next_offset: remote.nextOffset,
                        required_bytes: remote.requiredBytes,
                        truncated: remote.truncated,
                        gap: remote.gap,
                        oldest_seq: remote.oldestSeq,
                        latest_seq: remote.latestSeq,
                    });
                }
            }
        }
        let slice = crate::journal::read(crate::layout::log_dir_for(&row.id, generation), move |store, _| Ok(store.read(next_seq, byte_offset, max_bytes, max_lines))).await.map_err(|error| fail(code::WORKER_UNREACHABLE, &error))?;
        let Some(slice) = slice else {
            if row.status == LOST {
                return Err(fail(code::STALE_REGISTRY, "Terminal record exists but no retained output is available"));
            }
            return Err(fail(code::WORKER_UNREACHABLE, "Cannot read: PTY is not attached and no log exists"));
        };
        Ok(Slice {
            events: slice.events.into_iter().map(|e| SliceEvent { seq: e.seq, ts: e.ts, bytes: e.bytes.to_vec() }).collect(),
            next_seq: slice.next_seq,
            next_offset: Some(slice.next_offset),
            required_bytes: slice.required_bytes,
            truncated: slice.truncated,
            gap: slice.gap,
            oldest_seq: slice.oldest_seq,
            latest_seq: slice.latest_seq,
        })
    }

    // ---- writes ------------------------------------------------------------------

    fn assert_write(self: &Rc<Self>, id: &str, generation: u64, client_id: Option<&str>, skip_lease: bool) -> Value {
        let row = match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => row,
            _ => return fail(code::NOT_FOUND, "Unknown terminal"),
        };
        if generation != row.generation {
            return fail(code::GENERATION_MISMATCH, "Write targeted an old generation");
        }
        if row.status == EXITED {
            let last = self.registry.last_command(id, Some(row.generation));
            return fail_full(code::TERMINAL_EXITED, "Process has exited. Recreate the terminal before sending input.", Obj::new(), Some(Value::Array(vec![recreate_recovery(last.as_deref(), Some(&row.name))])), None);
        }
        if row.status == LOST {
            let last = self.registry.last_command(id, Some(row.generation));
            return fail_full(code::STALE_REGISTRY, "PTY is gone. Recreate in a managed terminal to continue.", Obj::new(), Some(Value::Array(vec![recreate_recovery(last.as_deref(), Some(&row.name))])), None);
        }
        if !self.has_live(id) {
            return fail(code::WORKER_UNREACHABLE, "Cannot write: worker is not attached");
        }
        if skip_lease {
            return ok(Obj::new());
        }
        self.leases.borrow().check_write(id, client_id)
    }

    /// The terminal's newest output sequence, including output not yet flushed
    /// to the registry, so "the current end" really is the current end.
    fn current_latest_seq(&self, row: &TerminalRow) -> i64 {
        let pending = self.pending_seq.borrow().get(&row.id).copied().unwrap_or(0);
        row.latest_seq.max(pending)
    }

    /// A cursor after everything this generation has printed so far.
    fn end_cursor(&self, row: &TerminalRow) -> String {
        encode_cursor(&row.id, row.generation, (self.current_latest_seq(row) + 1).max(1) as u64, 0)
    }

    fn remember_send(&self, id: &str, generation: u64, seq: u64, text: &str) {
        let mut all = self.recent_sends.borrow_mut();
        let sends = all.entry(id.to_string()).or_default();
        sends.retain(|sent| sent.generation == generation);
        if sends.len() >= RECENT_SENDS_KEPT {
            sends.pop_front();
        }
        sends.push_back(SentText { generation, seq, text: text.to_string() });
    }

    /// The text of a terminal.send whose echo lies at or after `from_seq` and that
    /// `matches` accepts, if any.
    fn send_matching_after(&self, id: &str, generation: u64, from_seq: u64, matches: &dyn Fn(&str) -> bool) -> Option<String> {
        self.recent_sends.borrow().get(id)?.iter().rev().find(|sent| sent.generation == generation && sent.seq >= from_seq && matches(&sent.text)).map(|sent| sent.text.clone())
    }

    /// Input for a terminal, always as an acknowledged worker request, also
    /// when the client sent it as a notification (attach keystrokes): the
    /// worker's refusal (a full PTY queue, an exited shell) then reaches the
    /// client instead of the input vanishing. `attached_here`: the sender is
    /// attached to this terminal, and a person at the keyboard is never locked
    /// out by another client's write lease.
    pub async fn send(self: &Rc<Self>, id: &str, generation: u64, text: &str, submit: bool, client_id: Option<&str>, project_root: Option<&str>, attached_here: bool) -> Value {
        if let Some(denied) = self.reject_if_out_of_scope(id, project_root) {
            return denied;
        }
        let gate = self.assert_write(id, generation, client_id, attached_here);
        if !is_ok(&gate) {
            return gate;
        }
        if let Some(invalid) = invalid_input_text(text, submit) {
            return fail(code::INVALID_ARGUMENT, &invalid);
        }
        let Some(live) = self.live(id) else { return fail(code::WORKER_UNREACHABLE, "worker is not attached") };
        let message = match live.client.call_detailed::<SendReply>("send", json!({ "text": text, "submit": submit }), 20_000).await {
            Err(WorkerError::QueueFull) => return fail(code::RESOURCE_EXHAUSTED, "The worker is not reading input fast enough; this input was not sent. Inspect the terminal, then retry."),
            // A refusal is definite: nothing was typed. A handler that
            // panicked partway may have typed some of it.
            Err(WorkerError::Refused { message, code: reason }) if !message.contains("handler panicked") => return fail(&code::or(reason.as_deref(), code::WORKER_UNREACHABLE), &message),
            Err(_) => {
                let daemon = self.clone();
                let lost_id = id.to_string();
                let client = live.client.clone();
                tokio::task::spawn_local(async move { daemon.handle_connection_lost(&lost_id, Some(&client)).await });
                return fail(code::INPUT_UNCONFIRMED, "Input may have executed; acknowledgement was lost. Inspect output before retrying.");
            }
            Ok(reply) if !reply.ok => {
                return fail(&code::or(reply.code.as_deref(), code::WORKER_UNREACHABLE), reply.message.as_deref().filter(|m| !m.is_empty()).unwrap_or("Worker rejected input"));
            }
            Ok(reply) => reply,
        };
        self.audit(client_id, Some(id), "send", Some(digest(text)), Some(code::OK));
        if message.next_seq >= 1 {
            self.remember_send(id, generation, message.next_seq, text);
        }
        let mut extra = Obj::new();
        if message.next_seq >= 1 {
            extra.insert("cursor".into(), Value::from(encode_cursor(id, generation, message.next_seq, 0)));
        }
        ok_with(extra, message.message.as_deref().filter(|text| !text.is_empty()).unwrap_or("Input accepted"))
    }

    /// `attach_key`: the resizing connection is attached to this terminal
    /// (its listener key). Its size is undone when it detaches, see
    /// `release_attach_size`.
    pub async fn resize(self: &Rc<Self>, id: &str, generation: u64, cols: f64, rows: f64, client_id: Option<&str>, project_root: Option<&str>, attach_key: Option<u64>) -> Value {
        if let Some(denied) = self.reject_if_out_of_scope(id, project_root) {
            return denied;
        }
        let gate = self.assert_write(id, generation, client_id, attach_key.is_some());
        if !is_ok(&gate) {
            return gate;
        }
        let Some(live) = self.live(id) else { return fail(code::WORKER_UNREACHABLE, "worker is not attached") };
        let cols = if cols.is_nan() { f64::NAN } else { cols.floor().clamp(20.0, 400.0) };
        let rows = if rows.is_nan() { f64::NAN } else { rows.floor().clamp(5.0, 120.0) };
        match live.client.request_detailed("resize", json!({ "cols": crate::util::json_number(cols), "rows": crate::util::json_number(rows) }), 20_000).await {
            Err(WorkerError::QueueFull) => return fail(code::RESOURCE_EXHAUSTED, WorkerError::QueueFull.message()),
            Err(error) => return fail(code::WORKER_UNREACHABLE, error.message()),
            Ok(_) => {}
        }
        let (cols, rows) = (cols as i64, rows as i64);
        self.note_resize(id, live.generation, attach_key, (cols.max(0) as u64, rows.max(0) as u64));
        self.audit(client_id, Some(id), "resize", Some(format!("{cols}x{rows}")), Some(code::OK));
        ok_with(obj! { "cols" => cols, "rows" => rows }, "Resized")
    }

    /// Attach a listener. Returns the result and, when attached, the listener key.
    pub async fn attach(self: &Rc<Self>, id: &str, generation: Option<u64>, listener: AttachListener, client_id: Option<&str>, project_root: Option<&str>, aborted: &dyn Fn() -> bool) -> (Value, Option<u64>) {
        if let Some(denied) = self.reject_if_out_of_scope(id, project_root) {
            return (denied, None);
        }
        let row = match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => row,
            _ => return (fail(code::NOT_FOUND, "Unknown terminal"), None),
        };
        if generation.is_some_and(|g| g != row.generation) {
            return (fail(code::GENERATION_MISMATCH, "Attach targeted an old generation"), None);
        }
        if !self.has_live(&row.id) {
            self.reconnect(&row).await;
        }
        if aborted() {
            return (fail(code::WORKER_UNREACHABLE, "Attach cancelled"), None);
        }
        let Some(live) = self.live(id) else {
            let code = if row.status == LOST { code::STALE_REGISTRY } else { code::WORKER_UNREACHABLE };
            return (fail_full(code, "Cannot attach: worker is not live. Recreate the command in a managed terminal.", Obj::new(), Some(json!([{ "action": "create", "tool": "terminal_create", "history_recoverable": false, "suggested_name": row.name }])), None), None);
        };
        let key = self.add_listener(id, listener);
        self.states.mark_attached(id);
        self.audit(client_id, Some(id), "attach", None, Some(code::OK));
        self.ensure_body_subscribed(id).await;
        let remote = live.client.call_detailed::<InspectReply>("inspect", json!({ "wait_for_screen": true, "scrollback_lines": 0, "include_recent_ansi": false }), 20_000).await;
        match remote {
            Ok(remote) => {
                if aborted() {
                    self.detach(id, key, client_id);
                    return (fail(code::WORKER_UNREACHABLE, "Attach cancelled"), None);
                }
                let next = remote.screen_seq.unwrap_or(remote.latest_seq).max(0) as u64 + 1;
                let config = self.config();
                let found = (
                    remote.screen["cols"].as_u64().unwrap_or(config.terminal.default_cols as u64),
                    remote.screen["rows"].as_u64().unwrap_or(config.terminal.default_rows as u64),
                );
                self.attach_baselines.borrow_mut().insert(key, found);
                let result = ok_with(obj! { "cursor" => encode_cursor(&row.id, row.generation, next, 0), "screen" => cap_screen(remote.screen, 0), "attach_count" => self.attach_count(id) }, "Attached");
                (result, Some(key))
            }
            Err(WorkerError::QueueFull) => {
                self.detach(id, key, client_id);
                (fail(code::RESOURCE_EXHAUSTED, "The worker is busy and its request queue is full; attach did not complete. Retry in a moment."), None)
            }
            Err(error) => {
                self.detach(id, key, client_id);
                if !aborted() {
                    self.handle_connection_lost(id, Some(&live.client)).await;
                }
                (fail(code::WORKER_UNREACHABLE, error.message()), None)
            }
        }
    }

    pub fn detach(self: &Rc<Self>, id: &str, key: u64, client_id: Option<&str>) -> Value {
        if let Some(client) = client_id {
            self.leases.borrow_mut().release_for(id, client);
        }
        let had = self.remove_listener(id, key);
        if had && self.has_live(id) && self.attach_count(id) == 0 {
            self.states.mark_detached(id);
        }
        self.attach_baselines.borrow_mut().remove(&key);
        self.release_attach_size(id, key);
        self.audit(client_id, Some(id), "detach", None, Some(code::OK));
        ok_with(obj! { "attach_count" => self.attach_count(id) }, "Detached")
    }

    /// Remember who changed a terminal's size. An attached client's resize
    /// is temporary: the first one records the size that client found on
    /// attaching (none of the others had resized it then), to restore once
    /// the last resizing client leaves. A resize from a client that is not
    /// attached is deliberate and becomes the size to restore.
    fn note_resize(self: &Rc<Self>, id: &str, generation: u64, attach_key: Option<u64>, size: (u64, u64)) {
        let Some(key) = attach_key else {
            if let Some(entry) = self.attach_resizes.borrow_mut().get_mut(id).filter(|e| e.generation == generation) {
                entry.restore = size;
            }
            return;
        };
        {
            let mut resizes = self.attach_resizes.borrow_mut();
            if resizes.get(id).is_some_and(|e| e.generation != generation) {
                resizes.remove(id);
            }
            match resizes.get_mut(id) {
                Some(entry) => {
                    entry.resizers.insert(key);
                }
                None => {
                    let config = self.config();
                    let baseline = self.attach_baselines.borrow().get(&key).copied().unwrap_or((config.terminal.default_cols as u64, config.terminal.default_rows as u64));
                    resizes.insert(id.to_string(), crate::daemon::AttachResize { generation, restore: baseline, resizers: [key].into_iter().collect() });
                }
            }
        }
        // Detached while the resize was in flight: nobody is left to undo it.
        let attached = self.attach_listeners.borrow().get(id).is_some_and(|l| l.iter().any(|(k, _)| *k == key));
        if !attached {
            self.release_attach_size(id, key);
        }
    }

    /// The attached client `key` left. When it was the last one that resized
    /// the terminal, put back the size from before the first such resize.
    fn release_attach_size(self: &Rc<Self>, id: &str, key: u64) {
        let (generation, (cols, rows)) = {
            let mut resizes = self.attach_resizes.borrow_mut();
            let Some(entry) = resizes.get_mut(id) else { return };
            if !entry.resizers.remove(&key) || !entry.resizers.is_empty() {
                return;
            }
            let Some(entry) = resizes.remove(id) else { return };
            (entry.generation, entry.restore)
        };
        let Some(live) = self.live(id).filter(|live| live.generation == generation) else { return };
        let id = id.to_string();
        let daemon = self.clone();
        tokio::task::spawn_local(async move {
            let restored = live.client.request("resize", json!({ "cols": cols, "rows": rows }), 20_000).await;
            daemon.audit(None, Some(&id), "resize", Some(format!("{cols}x{rows}")), Some(if restored.is_ok() { code::OK } else { code::WORKER_UNREACHABLE }));
        });
    }

    pub async fn stop(self: &Rc<Self>, id: &str, generation: u64, force: bool, client_id: Option<&str>, project_root: Option<&str>) -> Result<Value, String> {
        self.states.synchronized(id, self.stop_unlocked(id, generation, force, client_id, project_root)).await
    }

    async fn stop_unlocked(self: &Rc<Self>, id: &str, generation: u64, force: bool, client_id: Option<&str>, project_root: Option<&str>) -> Result<Value, String> {
        if let Some(denied) = self.reject_if_out_of_scope(id, project_root) {
            return Ok(denied);
        }
        let gate = self.assert_write(id, generation, client_id, force);
        if !is_ok(&gate) && ![code::WORKER_UNREACHABLE, code::TERMINAL_EXITED, code::STALE_REGISTRY].contains(&results::code_of(&gate)) {
            return Ok(gate);
        }
        if force {
            // Cooperation is optional for an explicit force stop. A timed-out
            // RPC must still reach identity-checked process-tree escalation.
            if let Some(live) = self.live(id) {
                if live.generation != generation {
                    return Ok(fail(code::GENERATION_MISMATCH, "Stop targeted a different worker generation"));
                }
                let _ = live.client.request("stop", json!({ "force": true }), 1000).await;
            }
            self.shutdown_worker(id, Some(generation)).await?;
            let completion = disk::read_terminal_exit(id, generation);
            let details = completion.as_ref().map(|exit| exit.details()).unwrap_or_else(|| state::ExitDetails {
                termination_reason: Some("force_stop".into()),
                ..Default::default()
            });
            self.states.mark_exited(id, generation, completion.as_ref().and_then(|exit| exit.exit_code), "force_stop", Some(&details));
            self.leases.borrow_mut().delete(id);
            self.audit(client_id, Some(id), "stop", None, Some(code::OK));
            let stopped = self.registry.get(id);
            if stopped.as_ref().is_none_or(|row| row.generation != generation || row.status != EXITED) {
                return Err("Processes stopped but the exit state could not be persisted; retry stop".into());
            }
            return Ok(ok_with(obj! { "exit_code" => stopped.as_ref().and_then(|r| r.exit_code), "force" => true, "status" => stopped.map(|r| r.status).unwrap_or_else(|| EXITED.into()) }, "Killed the worker and PTY."));
        }
        let mut live = self.live(id);
        if live.is_none() {
            if let Some(row) = self.registry.get(id).filter(|r| r.status == RUNNING || r.status == DETACHED) {
                self.reconnect(&row).await;
                live = self.live(id);
            }
        }
        let Some(live) = live else {
            let row = self.registry.get(id);
            if let Some(row) = row.as_ref().filter(|row| self.worker_alive(id, Some(row.generation))) {
                return Ok(fail_full(
                    code::WORKER_UNREACHABLE,
                    "Worker is temporarily unreachable; stop could not be confirmed and the terminal was kept. Retry stop in a moment.",
                    obj! { "stop_confirmed" => false, "terminal" => self.to_summary(row, false) },
                    Some(json!([{ "action": "retry_stop", "tool": "terminal_stop", "history_recoverable": true }])),
                    None,
                ));
            }
            // The worker is gone. Settle the row from what it left behind: its
            // exit record (EXITED with the real code and reason) or, with none,
            // LOST. The reply then states the status the registry now holds.
            if row.is_some() {
                self.reap_gone_worker(id, true).await;
            }
            self.leases.borrow_mut().delete(id);
            self.audit(client_id, Some(id), "stop", None, Some(code::OK));
            let settled = self.registry.get(id);
            let status = settled.as_ref().map(|r| r.status.clone()).unwrap_or_else(|| LOST.into());
            let message = if status == EXITED { "Terminal was not live; its worker had already exited" } else { "Terminal was not live; its worker is gone and the terminal is LOST" };
            return Ok(ok_with(
                obj! {
                    "exit_code" => settled.as_ref().and_then(|r| r.exit_code),
                    "exit_signal" => settled.as_ref().and_then(|r| r.exit_signal),
                    "termination_reason" => settled.as_ref().and_then(|r| r.termination_reason.clone()),
                    "status" => status
                },
                message,
            ));
        };
        if let Err(error) = live.client.request_detailed("stop", json!({ "force": force }), 20_000).await {
            let result = stop_failure(&error);
            self.audit(client_id, Some(id), "stop", None, Some(results::code_of(&result)));
            return Ok(result);
        }
        self.audit(client_id, Some(id), "stop", None, Some(code::OK));
        let row = self.registry.get(id);
        Ok(ok_with(
            obj! { "exit_code" => row.as_ref().and_then(|r| r.exit_code), "force" => false, "status" => row.map(|r| r.status).unwrap_or_else(|| RUNNING.into()) },
            "Sent Ctrl+C to the foreground job. The shell is still running. Pass force=true to kill the worker.",
        ))
    }

    pub async fn delete(self: &Rc<Self>, id: &str, generation: Option<u64>, keep_logs: bool, client_id: Option<&str>, project_root: Option<&str>) -> Result<Value, String> {
        self.states.synchronized(id, self.delete_unlocked(id, generation, keep_logs, client_id, project_root)).await
    }

    async fn delete_unlocked(self: &Rc<Self>, id: &str, generation: Option<u64>, keep_logs: bool, client_id: Option<&str>, project_root: Option<&str>) -> Result<Value, String> {
        if let Some(denied) = self.reject_if_out_of_scope(id, project_root) {
            return Ok(denied);
        }
        let row = match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => row,
            _ => return Ok(fail(code::NOT_FOUND, "Unknown terminal")),
        };
        let Some(generation) = generation.filter(|g| *g >= 1) else { return Ok(fail(code::INVALID_ARGUMENT, "delete generation must be a positive integer")) };
        if row.generation != generation {
            return Ok(fail(code::GENERATION_MISMATCH, "Delete targeted an old generation"));
        }
        let shutdown = self.shutdown_worker(id, Some(generation)).await?;
        // Record the deletion before removing anything: files are only
        // removed once the registry says DELETED, never the other way round.
        match self.states.mark_deleted(id, !keep_logs) {
            Ok(true) => {}
            Ok(false) => return Ok(fail(code::NOT_FOUND, "Unknown terminal")),
            Err(error) => {
                termbridge_common::diag::record("terminal_delete", json!({ "id": id, "generation": generation, "outcome": "state_write_failed", "error": error.to_string() }));
                return Ok(fail(code::RESOURCE_EXHAUSTED, "Delete could not be recorded; the terminal record, commands and logs were kept"));
            }
        }
        self.forget_terminal_state(id);
        let mut logs_retained = keep_logs;
        if !keep_logs {
            logs_retained = !disk::remove_terminal_files(id, row.generation);
            if !logs_retained {
                disk::forget_screen_checkpoint(id);
            }
        }
        self.audit(client_id, Some(id), "delete", if logs_retained { Some("keep_logs".into()) } else { None }, Some(code::OK));
        let mut extra = obj! { "logs_retained" => logs_retained };
        merge(&mut extra, fields(shutdown));
        Ok(ok_with(extra, if logs_retained { "Terminal deleted; logs retained on disk" } else { "Terminal deleted" }))
    }

    /// Remove LOST registry rows. `all` covers every project; otherwise only this project.
    /// `keep_logs` leaves their output on disk for terminal_history.
    pub async fn prune(self: &Rc<Self>, project: &str, all: bool, keep_logs: bool, client_id: Option<&str>) -> Value {
        let project_norm = normalize_path(project);
        let git = detect_git_roots(&project_norm.display);
        let lost: Vec<TerminalRow> = self
            .registry
            .list_all()
            .into_iter()
            .filter(|row| row.status == LOST)
            .filter(|row| all || managed_terminal_in_scope(&row.project_root_key, row.git_common_dir.as_deref(), &project_norm.key, git.git_common_dir.as_deref()))
            .collect();
        let mut removed = Vec::new();
        let mut failed = Vec::new();
        for row in lost {
            // delete's scope check resolves git for the row's own project; with
            // `all` that may be a directory this daemon never saw, so resolve
            // it off the event loop first instead of blocking it there.
            crate::scope::git_roots(&row.project_root).await;
            match self.delete(&row.id, Some(row.generation), keep_logs, client_id, Some(&row.project_root)).await {
                Ok(result) if is_ok(&result) => {
                    removed.push(json!({ "id": row.id, "name": row.name, "generation": row.generation, "project_root": row.project_root }));
                }
                Ok(result) => failed.push(json!({ "id": row.id, "name": row.name, "message": results::message_of(&result) })),
                Err(error) => failed.push(json!({ "id": row.id, "name": row.name, "message": error })),
            }
        }
        ok(obj! { "removed" => removed, "failed" => failed })
    }

    fn forget_terminal_state(&self, id: &str) {
        self.reconnect_stats.borrow_mut().remove(id);
        self.recent_sends.borrow_mut().remove(id);
        self.event_output_at.borrow_mut().remove(id);
        self.wake_output_waiters(id);
        self.leases.borrow_mut().delete(id);
        self.flush_seq(id);
        let listeners: Vec<AttachListener> = self.attach_listeners.borrow_mut().remove(id).map(|v| v.into_iter().map(|(_, l)| l).collect()).unwrap_or_default();
        for listener in listeners {
            listener(AttachEvent::Exit { exit_code: None, details: None });
        }
    }

    pub fn acquire_lease(self: &Rc<Self>, id: &str, generation: u64, client_id: Option<&str>, ttl_ms: Option<f64>, project_root: Option<&str>) -> Value {
        if let Some(denied) = self.deny_if_known_id_out_of_scope(id, project_root) {
            return denied;
        }
        if is_native_id(id) {
            return native_read_only();
        }
        let row = match self.registry.get(id) {
            Some(row) if row.status != state::DELETED => row,
            _ => return fail(code::NOT_FOUND, "Unknown terminal"),
        };
        if generation != row.generation {
            return fail(code::GENERATION_MISMATCH, "Lease targeted an old generation");
        }
        if row.status == EXITED {
            return fail(code::TERMINAL_EXITED, "Process has exited. Recreate the terminal before taking a write lease.");
        }
        if row.status == LOST {
            return fail(code::STALE_REGISTRY, "PTY is gone. Recreate in a managed terminal to continue.");
        }
        let client = client_id.filter(|c| !c.is_empty()).unwrap_or("anon");
        let result = self.leases.borrow_mut().acquire(id, client, ttl_ms);
        if is_ok(&result) {
            self.audit(Some(client), Some(id), "lease", None, Some(code::OK));
        }
        result
    }

    pub fn release_lease(&self, id: &str, client_id: Option<&str>, project_root: Option<&str>) -> Value {
        if let Some(denied) = self.deny_if_known_id_out_of_scope(id, project_root) {
            return denied;
        }
        if is_native_id(id) {
            return native_read_only();
        }
        self.leases.borrow_mut().release(id, client_id)
    }

    pub fn release_client(&self, client_id: &str) {
        self.leases.borrow_mut().release_client(client_id);
    }

    // ---- wait / search -----------------------------------------------------------

    pub async fn wait(self: &Rc<Self>, input: WaitInput) -> Value {
        let mut input = input;
        let resolved = match (&input.cursor, &input.id) {
            (Some(cursor), _) => decode_cursor(cursor),
            (None, Some(id)) => {
                let row = self.registry.get(id);
                Some(crate::read_format::Cursor {
                    terminal_id: id.clone(),
                    generation: row.as_ref().map(|r| r.generation).unwrap_or(1),
                    next_seq: row.as_ref().map(|r| self.current_latest_seq(r) + 1).unwrap_or(1).max(1) as u64,
                    byte_offset: 0,
                    ansi_state: 0,
                })
            }
            (None, None) => None,
        };
        if let Some(resolved) = &resolved {
            if let Some(denied) = self.reject_if_out_of_scope(&resolved.terminal_id, Some(&input.project_root)) {
                return denied;
            }
        }
        let resolved = match resolved {
            Some(r) => r,
            None => {
                if input.cursor.is_some() {
                    // A cursor that does not decode resolves like an absent one.
                }
                let found = match self.resolve_id(input.id.as_deref(), input.name.as_deref(), &input.project_root) {
                    Ok(id) => id,
                    Err(result) => return result,
                };
                if is_native_id(&found) {
                    return fail(code::NOT_FOUND, "Native terminal capture is not available on macOS");
                }
                let Some(row) = self.registry.get(&found) else { return fail(code::NOT_FOUND, "Unknown terminal") };
                input.id = Some(row.id.clone());
                input.cursor = Some(encode_cursor(&row.id, row.generation, (self.current_latest_seq(&row) + 1).max(1) as u64, 0));
                return Box::pin(self.wait(input)).await;
            }
        };
        if is_native_id(&resolved.terminal_id) {
            return fail(code::NOT_FOUND, "Native terminal capture is not available on macOS");
        }
        let Some(row) = self.registry.get(&resolved.terminal_id) else { return fail(code::NOT_FOUND, "Unknown terminal") };
        if resolved.generation != row.generation {
            return fail_with(code::GENERATION_MISMATCH, "Cursor belongs to an older process generation", obj! { "generation" => row.generation, "next_cursor" => encode_cursor(&row.id, row.generation, (row.latest_seq + 1).max(1) as u64, 0) });
        }
        let timeout = input.timeout_ms.filter(|t| !t.is_nan()).unwrap_or(5000.0).min(MAX_WAIT_MS as f64).max(200.0) as u64;
        // Byte range of the first match, so the reply can name the matching line.
        type Finder = Box<dyn Fn(&str) -> Option<(usize, usize)>>;
        let finder: Option<Finder> = match input.pattern.clone() {
            Some(pattern) if input.regex => match compile_user_regex(&pattern) {
                Ok(re) => Some(Box::new(move |text: &str| re.find(text).map(|m| (m.start(), m.end())))),
                Err(error) => return fail(code::INVALID_ARGUMENT, &error),
            },
            Some(pattern) => Some(Box::new(move |text: &str| text.find(pattern.as_str()).map(|start| (start, start + pattern.len())))),
            None => None,
        };
        if let Some(find) = &finder {
            // The terminal echoes what terminal.send typed, so a pattern that the
            // sent text itself contains matches that echo before anything runs.
            if let Some(sent) = self.send_matching_after(&row.id, row.generation, resolved.next_seq, &|text: &str| find(text).is_some()) {
                return fail_with(
                    code::INVALID_ARGUMENT,
                    "The pattern also matches text sent to this terminal after the cursor, so the terminal's echo of that input would satisfy the wait before anything ran. Wait for text only the program prints: for a shell command use terminal_run; for an agent CLI ask it to reply with a marker that is not in your message (for example, ask for the word DONE followed by the number 42, and wait for DONE42).",
                    obj! { "sent_text" => utf16_prefix(&sent, 200), "pattern" => input.pattern.clone() },
                );
            }
        }
        let overlap = match &input.pattern {
            Some(pattern) => (utf16_len(pattern) * 4).clamp(256, 4096),
            None => 256,
        };
        let start_cursor = crate::read_format::encode_cursor_with_state(&row.id, row.generation, resolved.next_seq, resolved.byte_offset, resolved.ansi_state);
        // Output read and passed over before the window that is returned.
        let mut skipped = false;
        // Set when a read found the cursor older than retained output: what
        // lay in between is gone, and the caller must hear so (gap=true and
        // the earliest readable point), never a silent truncated:false.
        let mut gap_cursor: Option<Value> = None;
        let mut tail = String::new();
        let mut from_seq = resolved.next_seq;
        let mut from_offset = resolved.byte_offset;
        let mut ansi_state = resolved.ansi_state;
        let deadline = Instant::now() + Duration::from_millis(timeout);
        while Instant::now() < deadline {
            let cursor = crate::read_format::encode_cursor_with_state(&row.id, row.generation, from_seq, from_offset, ansi_state);
            let remaining = deadline.saturating_duration_since(Instant::now()).as_millis().max(1) as u64;
            // A window small enough to return whole, so the text around a match
            // is never cut off.
            let read = Box::pin(self.read(&cursor, Some(&input.project_root), Some(WAIT_WINDOW_BYTES as f64), Some(WAIT_WINDOW_LINES as f64), Some(remaining), "plain")).await;
            let next = read["next_cursor"].as_str().and_then(decode_cursor);
            let advanced = next.as_ref().is_some_and(|n| n.next_seq > from_seq || (n.next_seq == from_seq && n.byte_offset > from_offset));
            if let Some(next) = &next {
                from_seq = next.next_seq;
                from_offset = next.byte_offset;
                ansi_state = next.ansi_state;
            }
            let read_ok = is_ok(&read);
            if !read_ok && results::code_of(&read) != code::OUTPUT_GAP {
                return read;
            }
            if !read_ok {
                gap_cursor = Some(read["oldest_available_cursor"].clone()).filter(|c| c.is_string());
            }
            if read_ok {
                if let Some(content) = read["content"].as_str().filter(|c| !c.is_empty()) {
                    let combined = format!("{tail}{content}");
                    let found = match &finder {
                        None => Some(None),
                        Some(find) => find(&combined).map(Some),
                    };
                    if let Some(range) = found {
                        // A match that started in the carried-over tail keeps it.
                        let straddles = range.is_some_and(|(start, _)| start < tail.len());
                        let window = if straddles { combined.as_str() } else { content };
                        let shift = if straddles { 0 } else { tail.len() };
                        let mut result = obj! {
                            "matched" => true,
                            "reason" => if finder.is_some() { "pattern" } else { "output" },
                            "content" => strip_ansi(window),
                            "next_cursor" => read["next_cursor"].clone(),
                            "truncated" => skipped || gap_cursor.is_some()
                        };
                        if let Some((start, end)) = range {
                            let (start, end) = (start - shift, end - shift);
                            let line_start = window[..start].rfind('\n').map(|i| i + 1).unwrap_or(0);
                            let line_end = window[end..].find('\n').map(|i| end + i).unwrap_or(window.len());
                            result.insert("match_line".into(), Value::from(strip_ansi(&window[line_start..line_end])));
                        }
                        if let Some(oldest) = &gap_cursor {
                            // Part of what followed the wait's cursor is no longer
                            // retained; the rest is readable from the oldest point.
                            result.insert("gap".into(), Value::Bool(true));
                            result.insert("oldest_available_cursor".into(), oldest.clone());
                            result.insert("earlier_cursor".into(), oldest.clone());
                        } else if skipped {
                            // Output between the wait's cursor and this window was
                            // passed over; terminal_read from here returns it.
                            result.insert("earlier_cursor".into(), Value::from(start_cursor));
                        }
                        return ok(result);
                    }
                    skipped = true;
                    tail = crate::util::utf16_suffix(&combined, overlap).to_string();
                }
            }
            if advanced && (read["truncated"].as_bool() == Some(true) || results::code_of(&read) == code::OUTPUT_GAP) {
                continue;
            }
            let latest = self.registry.get(&row.id);
            if input.exit {
                // LOST ends the process as surely as EXITED; waiting on it would
                // only time out, on every call.
                if let Some(latest) = latest.filter(|l| l.status == EXITED || l.status == LOST) {
                    return ok(with_gap(&gap_cursor, obj! {
                        "matched" => true,
                        "reason" => if latest.status == LOST { "lost" } else { "exit" },
                        "status" => latest.status,
                        "exit_code" => latest.exit_code,
                        "exit_signal" => latest.exit_signal,
                        "termination_reason" => latest.termination_reason,
                        "output_complete" => latest.output_complete.map(|v| v != 0),
                        "unpersisted_bytes" => latest.unpersisted_bytes,
                        "next_cursor" => encode_cursor(&row.id, row.generation, from_seq, from_offset)
                    }));
                }
            }
            let wait = deadline.saturating_duration_since(Instant::now()).as_millis().min(400) as u64;
            self.wait_for_output(&row.id, from_seq, wait).await;
        }
        fail_with(code::WAIT_TIMEOUT, "Timed out waiting for terminal event", with_gap(&gap_cursor, obj! { "next_cursor" => encode_cursor(&row.id, row.generation, from_seq, from_offset) }))
    }

    pub async fn search(self: &Rc<Self>, id: Option<&str>, name: Option<&str>, project_root: &str, query: &str, regex: bool, max_hits: Option<f64>) -> Value {
        if query.is_empty() || utf16_len(query) > 4096 {
            return fail(code::INVALID_ARGUMENT, "Search requires a query up to 4096 characters");
        }
        let resolved = match self.resolve_id(id, name, project_root) {
            Ok(id) => id,
            Err(result) => return result,
        };
        if is_native_id(&resolved) {
            return fail(code::NOT_FOUND, "Native terminal capture is not available on macOS");
        }
        let Some(row) = self.registry.get(&resolved) else { return fail(code::NOT_FOUND, "Unknown terminal") };
        let compiled = if regex {
            match compile_user_regex(query) {
                Ok(re) => Some(re),
                Err(error) => return fail(code::INVALID_ARGUMENT, &error),
            }
        } else {
            None
        };
        let max_hits = clamp_search_hits(max_hits);
        if let Some(live) = self.live(&row.id) {
            if let Ok(remote) = live.client.request("search", json!({ "query": query, "regex": regex, "max_hits": max_hits }), 20_000).await {
                if remote["ok"] == Value::Bool(false) {
                    return fail(code::SEARCH_FAILED, remote["message"].as_str().filter(|m| !m.is_empty()).unwrap_or("Search failed"));
                }
                let hits = remote["hits"].as_array().cloned().unwrap_or_default();
                let message = if hits.is_empty() { "No matches" } else { "Matches found" };
                return ok_with(obj! { "hits" => hits.clone(), "count" => hits.len() }, message);
            }
        }
        match crate::journal::search(crate::layout::log_dir_for(&row.id, row.generation), query.to_string(), compiled, max_hits as usize).await {
            Ok(Some(hits)) => {
                let message = if hits.is_empty() { "No matches" } else { "Matches found" };
                ok_with(obj! { "hits" => hits.clone(), "count" => hits.len() }, message)
            }
            Ok(None) => fail(code::NOT_FOUND, "No retained output to search"),
            Err(error) => fail(code::SEARCH_FAILED, &error),
        }
    }

    // ---- claims ---------------------------------------------------------------------

    pub fn prepare_claim(self: &Rc<Self>, name: &str, project_root: &str, cwd: Option<&str>, command: Option<&str>, cols: Option<f64>, rows: Option<f64>, client_id: Option<&str>) -> Value {
        if !name_pattern().is_match(name) {
            return fail(code::INVALID_NAME, "Terminal name must be alphanumeric with . _ -");
        }
        if command.is_some_and(has_unsafe_display_char) {
            return fail(code::INVALID_ARGUMENT, "claim command must not contain control characters or bidirectional formatting characters");
        }
        let config = match self.config_checked() {
            Ok(config) => config,
            Err(refusal) => return refusal,
        };
        let project = normalize_path(project_root);
        if !is_path_allowed(&project.display, &config.security.allowed_roots) {
            return fail(code::PATH_NOT_ALLOWED, "project_root is outside allowed_roots");
        }
        if let Some(denied) = self.reject_if_shell_disallowed(&config) {
            return denied;
        }
        if let Some(existing) = self.registry.find_by_name(&project.key, name) {
            if (existing.status == RUNNING || existing.status == DETACHED) && self.has_live(&existing.id) {
                return fail_with(code::NAME_IN_USE, "A managed terminal with this name is already running. Use inspect instead.", obj! { "terminal" => self.to_summary(&existing, true), "history_recoverable" => false });
            }
        }
        let token = termbridge_common::paths::random_hex(24);
        let now = now_ms();
        let claim = PendingClaim {
            token: token.clone(),
            name: name.to_string(),
            project_root: project.display.clone(),
            cwd: cwd.map(|c| normalize_path(c).display),
            command: command.map(str::to_string),
            cols,
            rows,
            created_at: now,
            expires_at: now + CLAIM_TTL_MS,
            client_id: client_id.map(str::to_string),
            consumed: false,
            in_flight: false,
        };
        let expires_at = claim.expires_at;
        self.claims.borrow_mut().add(claim);
        let command = claim_paste_command(&token, command);
        self.audit(client_id, None, "claim_prepare", Some(digest(&format!("{name}:{}", project.key))), Some(code::OK));
        ok_with(
            obj! {
                "name" => name,
                "token" => token,
                "expires_at" => expires_at,
                "expires_in_ms" => CLAIM_TTL_MS,
                "command" => command.clone(),
                "history_recoverable" => false,
                "recoveries" => json!([{ "action": "paste_and_run", "tool": "terminal_claim_prepare", "history_recoverable": false, "suggested_command": command, "suggested_name": name }])
            },
            "Paste the command into the visible native terminal. Output from before that point will not be imported.",
        )
    }

    pub async fn complete_claim(self: &Rc<Self>, token: &str, pasted_command: Option<&str>, cwd: Option<&str>, cols: Option<f64>, rows: Option<f64>, client_id: Option<&str>) -> Result<Value, String> {
        self.claims.borrow_mut().sweep();
        let Some(pending) = self.claims.borrow().get(token) else { return Ok(fail(code::CLAIM_INVALID, "Unknown claim token. Call terminal_claim_prepare again.")) };
        if pending.consumed {
            return Ok(fail(code::CLAIM_CONSUMED, "This claim token was already used."));
        }
        if pending.expires_at <= now_ms() {
            self.claims.borrow_mut().delete(token);
            return Ok(fail(code::CLAIM_EXPIRED, "Claim token expired. Call terminal_claim_prepare again."));
        }
        if pending.in_flight {
            return Ok(fail(code::CLAIM_CONSUMED, "This claim token is already being completed."));
        }
        // The command a claim starts is spelled out in the line the person pastes,
        // so a token alone can never start something they did not see.
        if pending.command.as_deref().filter(|c| !c.is_empty()) != pasted_command.filter(|c| !c.is_empty()) {
            return Ok(fail(code::CLAIM_INVALID, "The pasted claim line does not match the command this claim was prepared with. Call terminal_claim_prepare again."));
        }
        self.claims.borrow_mut().update(token, |c| c.in_flight = true);
        let effective_client = client_id.filter(|c| !c.is_empty()).map(str::to_string).or(pending.client_id.clone());
        let created = self
            .create(CreateInput {
                name: pending.name.clone(),
                project_root: pending.project_root.clone(),
                cwd: cwd.filter(|c| !c.is_empty()).map(str::to_string).or(pending.cwd.clone()),
                command: pending.command.clone(),
                cols: cols.or(pending.cols),
                rows: rows.or(pending.rows),
                keep_awake: None,
                client_id: effective_client.clone(),
                env: None,
            })
            .await;
        self.claims.borrow_mut().update(token, |c| c.in_flight = false);
        let created = created?;
        self.audit(effective_client.as_deref(), created["terminal"]["id"].as_str(), "claim_complete", Some(digest(&pending.name)), Some(results::code_of(&created)));
        let mut map = fields(created.clone());
        if !is_ok(&created) {
            map.insert("history_recoverable".into(), Value::Bool(false));
            return Ok(Value::Object(map));
        }
        self.claims.borrow_mut().update(token, |c| c.consumed = true);
        map.insert("claimed".into(), Value::Bool(true));
        map.insert("history_recoverable".into(), Value::Bool(false));
        map.insert("message".into(), Value::from("Nested shell claimed. Output from before this point was not imported."));
        Ok(Value::Object(map))
    }

    // ---- create / respawn -----------------------------------------------------------

    fn reject_if_shell_disallowed(&self, config: &crate::config::Config) -> Option<Value> {
        let env: BTreeMap<std::ffi::OsString, std::ffi::OsString> = std::env::vars_os().collect();
        match termbridge_common::shell::resolve_shell(&env) {
            Ok(launch) if config.security.allowed_shells.contains(&launch.kind) => None,
            Ok(launch) => Some(fail(code::UNSUPPORTED_SHELL, &format!("Shell {} is not in security.allowed_shells", launch.kind))),
            Err(error) => Some(fail(code::UNSUPPORTED_SHELL, &error)),
        }
    }

    pub async fn create(self: &Rc<Self>, input: CreateInput) -> Result<Value, String> {
        let project = normalize_path(&input.project_root);
        let key = format!("{}\0{}", project.key, input.name);
        let inflight = self.creates.borrow().get(&key).cloned();
        if let Some(flight) = inflight {
            let result = flight.wait().await;
            if !is_ok(&result) {
                return Ok(result);
            }
            // The other caller's create ran (with its command, not this one's):
            // like any reuse, the cursor is the terminal's current end.
            let mut reused = obj! { "terminal" => result["terminal"].clone(), "reused" => true };
            if let Some(row) = result["terminal"]["id"].as_str().and_then(|id| self.registry.get(id)) {
                reused.insert("cursor".into(), Value::from(self.end_cursor(&row)));
            }
            return Ok(ok_with(reused, "Reusing in-flight create"));
        }
        let flight = Flight::new();
        self.creates.borrow_mut().insert(key.clone(), flight.clone());
        let existing = self.registry.find_by_name(&project.key, &input.name);
        let outcome = match existing {
            Some(existing) => self.states.synchronized(&existing.id, self.create_unlocked(input, project.clone())).await,
            None => self.create_unlocked(input, project.clone()).await,
        };
        let current = self.creates.borrow().get(&key).is_some_and(|f| Rc::ptr_eq(f, &flight));
        if current {
            self.creates.borrow_mut().remove(&key);
        }
        let shared = match &outcome {
            Ok(value) => value.clone(),
            Err(error) => fail(code::WORKER_UNREACHABLE, error),
        };
        flight.finish(shared);
        outcome
    }

    async fn reuse_live(self: &Rc<Self>, row: &TerminalRow, keep_awake: Option<bool>) -> Option<Value> {
        if !self.has_live(&row.id) {
            return None;
        }
        if let Some(keep_awake) = keep_awake {
            let live = self.live(&row.id)?;
            match live.client.request_detailed("set_keep_awake", json!({ "keep_awake": keep_awake }), 20_000).await {
                Err(WorkerError::QueueFull) => return Some(fail(code::RESOURCE_EXHAUSTED, "The worker's request queue is full; keep_awake was not changed. Retry in a moment.")),
                Err(_) => self.handle_connection_lost(&row.id, Some(&live.client)).await,
                Ok(_) => {}
            }
        }
        if !self.has_live(&row.id) {
            return None;
        }
        let fresh = self.registry.get(&row.id).unwrap_or_else(|| row.clone());
        Some(ok_with(obj! { "terminal" => self.to_summary(&fresh, true), "reused" => true, "cursor" => self.end_cursor(&fresh) }, "Reusing running terminal with the same name"))
    }

    async fn create_unlocked(self: &Rc<Self>, input: CreateInput, project: crate::scope::NormalizedPath) -> Result<Value, String> {
        if !name_pattern().is_match(&input.name) {
            return Ok(fail(code::INVALID_NAME, "Terminal name must be alphanumeric with . _ -"));
        }
        let config = match self.config_checked() {
            Ok(config) => config,
            Err(refusal) => return Ok(refusal),
        };
        if !is_path_allowed(&project.display, &config.security.allowed_roots) {
            return Ok(fail(code::PATH_NOT_ALLOWED, "project_root is outside allowed_roots"));
        }
        let cwd = normalize_path(input.cwd.as_deref().filter(|c| !c.is_empty()).unwrap_or(&project.display));
        if !is_path_allowed(&cwd.display, &config.security.allowed_roots) {
            return Ok(fail(code::PATH_NOT_ALLOWED, "cwd is outside allowed_roots"));
        }
        if let Some(denied) = self.reject_if_shell_disallowed(&config) {
            return Ok(denied);
        }
        let existing = self.registry.find_by_name(&project.key, &input.name);
        let git = match &existing {
            Some(existing) if existing.project_root_key == project.key => crate::scope::GitRoots { worktree_root: existing.worktree_root.clone(), git_common_dir: existing.git_common_dir.clone() },
            _ => crate::scope::git_roots(&cwd.display).await,
        };
        if let Some(existing) = existing.as_ref().filter(|e| e.status == RUNNING || e.status == DETACHED) {
            if !self.has_live(&existing.id) {
                self.reconnect(existing).await;
            }
            if let Some(reused) = self.reuse_live(existing, input.keep_awake).await {
                return Ok(reused);
            }
            if self.worker_alive(&existing.id, Some(existing.generation)) {
                self.states.mark_connection_lost(&existing.id);
                let fresh = self.registry.get(&existing.id).unwrap_or_else(|| existing.clone());
                return Ok(fail_with(code::WORKER_UNREACHABLE, "The existing worker is still alive; retry when its connection recovers. It has not been restarted.", obj! { "terminal" => self.to_summary(&fresh, false), "reused" => true }));
            }
        }
        let active = self.registry.list_active();
        let replaces_active = existing.as_ref().is_some_and(|e| active.iter().any(|row| row.id == e.id));
        let active_count = active.len() as u64 - u64::from(replaces_active);
        let max_total = config.terminal.max_total as u64;
        if !try_reserve_create_slot(&self.create_slots, active_count, max_total) {
            return Ok(fail_full(
                code::TERMINAL_LIMIT,
                &format!("Active terminal limit reached ({max_total}). Stop or delete a terminal before creating another."),
                Obj::new(),
                Some(json!([{ "action": "list", "tool": "terminal_list", "history_recoverable": false }, { "action": "delete", "tool": "terminal_delete", "history_recoverable": false }])),
                None,
            ));
        }
        let result = self.create_reserved(&input, &project, &cwd, git, existing, &config).await;
        self.create_slots.set(self.create_slots.get() - 1);
        result
    }

    async fn create_reserved(self: &Rc<Self>, input: &CreateInput, project: &crate::scope::NormalizedPath, cwd: &crate::scope::NormalizedPath, git: crate::scope::GitRoots, existing: Option<TerminalRow>, config: &crate::config::Config) -> Result<Value, String> {
        let cols = clamp_dim(input.cols, config.terminal.default_cols, 400, 20);
        let rows = clamp_dim(input.rows, config.terminal.default_rows, 120, 5);
        if let Some(existing) = existing.filter(|e| e.status != state::DELETED) {
            self.shutdown_worker(&existing.id, None).await?;
            return self.respawn(existing, &cwd.display, input, cols, rows).await;
        }
        let id = termbridge_common::paths::random_uuid();
        let created_at = now_ms() as i64;
        let started = self
            .start_worker(SpawnInput { id: id.clone(), generation: 1, cwd: cwd.display.clone(), cols, rows, command: input.command.clone(), keep_awake: input.keep_awake, env: input.env.clone() })
            .await?;
        let meta = match started {
            StartOutcome::Started(meta) => meta,
            StartOutcome::Failed(error) => return Ok(fail(code::WORKER_UNREACHABLE, &error)),
        };
        let row = TerminalRow {
            id: id.clone(),
            project_root: project.display.clone(),
            project_root_key: project.key.clone(),
            worktree_root: git.worktree_root,
            git_common_dir: git.git_common_dir,
            name: input.name.clone(),
            shell: meta.shell_kind.clone(),
            cwd: cwd.display.clone(),
            status: RUNNING.into(),
            generation: 1,
            pid: meta.pty_pid.map(|p| p as i64),
            pid_started_at: meta.pty_started_at.map(|s| s as i64),
            worker_pid: Some(meta.pid as i64),
            worker_started_at: meta.started_at.map(|s| s as i64),
            created_at,
            last_output_at: None,
            exit_code: None,
            exit_signal: None,
            termination_reason: None,
            output_complete: None,
            unpersisted_bytes: None,
            latest_seq: 0,
            oldest_seq: 1,
        };
        if let Err(error) = self.states.mark_created(&row, input.command.as_deref()) {
            let _ = self.shutdown_worker(&id, None).await;
            crate::procs::kill_terminal(&[(meta.pty_pid.map(|p| p as i64), meta.pty_started_at.map(|s| s as i64))], &[(Some(meta.pid as i64), meta.started_at.map(|s| s as i64))]).await;
            if !crate::registry::is_unique_violation(&error) {
                // Only a real name collision is NAME_IN_USE; anything else is a
                // registry failure (disk full, locked, I/O) the caller cannot fix
                // by choosing another name.
                return Err(format!("The terminal could not be recorded in the registry ({error}); its worker was stopped"));
            }
            if let Some(again) = self.registry.find_by_name(&project.key, &input.name) {
                if !self.has_live(&again.id) {
                    self.reconnect(&again).await;
                }
                if let Some(reused) = self.reuse_live(&again, input.keep_awake).await {
                    return Ok(reused);
                }
            }
            return Ok(fail(code::NAME_IN_USE, "A managed terminal with this name already exists"));
        }
        if let Err(error) = self.adopt_started(&id, 1, &meta).await {
            return Ok(self.started_but_unreachable(&id, &error, input.client_id.as_deref(), "create"));
        }
        self.audit(input.client_id.as_deref(), Some(&id), "create", None, Some(code::OK));
        Ok(ok_with(obj! { "terminal" => self.to_summary(&row, true), "reused" => false, "cursor" => encode_cursor(&id, 1, 1, 0) }, "Terminal created"))
    }

    /// The worker runs and its row is recorded, but the first connection
    /// failed: the terminal exists (DETACHED, readopted in the background), so
    /// the reply names it rather than reporting a create that never happened.
    fn started_but_unreachable(self: &Rc<Self>, id: &str, error: &str, client_id: Option<&str>, action: &str) -> Value {
        self.states.mark_connection_lost(id);
        self.audit(client_id, Some(id), action, None, Some(code::WORKER_UNREACHABLE));
        let fresh = self.registry.get(id);
        let terminal = fresh.as_ref().map(|row| self.to_summary(row, false)).unwrap_or(Value::Null);
        fail_full(
            code::WORKER_UNREACHABLE,
            &format!("The terminal was started, but the daemon could not connect to its worker yet ({error}). It is kept and re-adopted in the background; inspect it before creating it again."),
            obj! { "terminal" => terminal, "reused" => false },
            Some(json!([{ "action": "inspect", "tool": "terminal_inspect", "history_recoverable": true }])),
            None,
        )
    }

    async fn respawn(self: &Rc<Self>, existing: TerminalRow, cwd: &str, input: &CreateInput, cols: u64, rows: u64) -> Result<Value, String> {
        let config = match self.config_checked() {
            Ok(config) => config,
            Err(refusal) => return Ok(refusal),
        };
        if let Some(denied) = self.reject_if_shell_disallowed(&config) {
            return Ok(denied);
        }
        // Skip a generation whose files already exist: a respawn the daemon
        // died during (its worker is reaped as unregistered) leaves the next
        // generation's log and exit record behind, and a new worker must not
        // append to them or be settled by that exit record.
        let mut generation = existing.generation + 1;
        while crate::layout::log_dir_for(&existing.id, generation).exists() || crate::layout::exit_file_path(&existing.id, generation).exists() {
            generation += 1;
        }
        let started = self
            .start_worker(SpawnInput { id: existing.id.clone(), generation, cwd: cwd.to_string(), cols, rows, command: input.command.clone(), keep_awake: input.keep_awake, env: input.env.clone() })
            .await?;
        let meta = match started {
            StartOutcome::Started(meta) => meta,
            StartOutcome::Failed(error) => return Ok(fail(code::WORKER_UNREACHABLE, &error)),
        };
        let patch = [
            Col::Text("shell", Some(meta.shell_kind.clone())),
            Col::Int("pid", meta.pty_pid.map(|p| p as i64)),
            Col::Int("pid_started_at", meta.pty_started_at.map(|s| s as i64)),
            Col::Int("worker_pid", Some(meta.pid as i64)),
            Col::Int("worker_started_at", meta.started_at.map(|s| s as i64)),
            Col::Text("cwd", Some(cwd.to_string())),
            Col::Int("exit_code", None),
            Col::Int("exit_signal", None),
            Col::Text("termination_reason", None),
            Col::Int("output_complete", None),
            Col::Int("unpersisted_bytes", None),
            Col::Int("latest_seq", Some(0)),
            Col::Int("oldest_seq", Some(1)),
        ];
        let applied = match self.states.mark_respawned(&existing.id, generation, &patch, input.command.as_deref()) {
            Ok(applied) => applied,
            Err(error) => {
                crate::procs::kill_terminal(&[(meta.pty_pid.map(|p| p as i64), meta.pty_started_at.map(|s| s as i64))], &[(Some(meta.pid as i64), meta.started_at.map(|s| s as i64))]).await;
                return Err(error.to_string());
            }
        };
        if !applied {
            crate::procs::kill_terminal(&[(meta.pty_pid.map(|p| p as i64), meta.pty_started_at.map(|s| s as i64))], &[(Some(meta.pid as i64), meta.started_at.map(|s| s as i64))]).await;
            return Ok(fail(code::NOT_FOUND, "Terminal was deleted while it was being recreated"));
        }
        let row = self.registry.get(&existing.id).ok_or("terminal row vanished")?;
        if let Err(error) = self.adopt_started(&existing.id, generation, &meta).await {
            return Ok(self.started_but_unreachable(&existing.id, &error, input.client_id.as_deref(), "respawn"));
        }
        self.audit(input.client_id.as_deref(), Some(&existing.id), "respawn", None, Some(code::OK));
        Ok(ok_with(obj! { "terminal" => self.to_summary(&row, true), "reused" => false, "cursor" => encode_cursor(&existing.id, generation, 1, 0) }, "Terminal recreated with a new generation"))
    }

    pub async fn run_command(self: &Rc<Self>, id: &str, generation: u64, project_root: &str, client_id: Option<&str>, run: &Value) -> Value {
        if let Some(denied) = self.reject_if_out_of_scope(id, Some(project_root)) {
            return denied;
        }
        if let Some(row) = self.registry.get(id) {
            if !self.has_live(id) {
                self.reconnect(&row).await;
            }
        }
        let gate = self.assert_write(id, generation, client_id, false);
        if !is_ok(&gate) {
            return gate;
        }
        let Some(live) = self.live(id) else { return fail(code::WORKER_UNREACHABLE, "Cannot write: worker is not attached") };
        match live.client.request_detailed("run", json!({ "run": run }), 10_000).await {
            Ok(result) => {
                let run = result.get("run").filter(|r| !r.is_null()).cloned();
                if result["ok"] == Value::Bool(true) {
                    let mut extra = Obj::new();
                    if let Some(run) = run {
                        extra.insert("run".into(), run);
                    }
                    ok_with(extra, "Command accepted")
                } else {
                    let mut extra = Obj::new();
                    if let Some(run) = run {
                        extra.insert("run".into(), run);
                    }
                    fail_with(&code::or(result["code"].as_str(), code::FEATURE_UNAVAILABLE), result["message"].as_str().unwrap_or("Command runs are unavailable"), extra)
                }
            }
            Err(error) => fail(&run_failure_code(&error), error.message()),
        }
    }

    pub async fn sweep_logs(self: &Rc<Self>) -> disk::SweepResult {
        self.registry.prune_audit();
        // An unusable config.json must not sweep history with the default
        // retention (2 days / 200 MB) the file may have been raising.
        let config = match crate::config::load() {
            Ok(config) => config,
            Err(error) => {
                crate::log(&format!("retention sweep skipped: {error}"));
                return disk::SweepResult::default();
            }
        };
        let mut protect = self.owned_log_dirs();
        // Freeze the candidate set before yielding. New generations must never
        // enter a sweep with an ownership snapshot from before their creation.
        let dirs = disk::list_log_dirs();
        for row in self.registry.list_all().iter().filter(|row| [RUNNING, DETACHED].contains(&row.status.as_str())) {
            protect.insert(crate::layout::log_dir_for(&row.id, row.generation));
        }
        for dir in &dirs {
            if dir.parent().and_then(|parent| parent.file_name()).is_some_and(|id| self.spawning.borrow().contains(id.to_string_lossy().as_ref())) {
                protect.insert(dir.clone());
            }
        }
        let result = crate::journal::blocking(move |_| Ok(disk::sweep_retention(config.retention.max_disk_mb_total * 1024.0 * 1024.0, config.retention.max_age_days * 24.0 * 60.0 * 60.0 * 1000.0, &dirs, &protect))).await.unwrap_or_else(|error| {
            crate::log(&format!("retention sweep: {error}"));
            disk::SweepResult::default()
        });
        let max_age_ms = config.retention.max_age_days * 24.0 * 60.0 * 60.0 * 1000.0;
        self.forget_expired_records(max_age_ms);
        let mut ids: HashSet<String> = self.registry.all_ids().into_iter().collect();
        ids.extend(self.spawning.borrow().iter().cloned());
        disk::sweep_screen_checkpoints(&ids);
        result
    }

    /// Bound what retention leaves behind once output has aged out: DELETED
    /// terminal rows (with their generation and run rows) whose output is
    /// gone from disk, worker stderr logs of terminals that are neither
    /// running nor have retained output, and finished task groups. All
    /// untouched for the log retention age. A DELETED terminal whose logs are
    /// still on disk keeps its rows: terminal_history reads them.
    fn forget_expired_records(self: &Rc<Self>, max_age_ms: f64) -> (usize, usize, usize) {
        if !max_age_ms.is_finite() || max_age_ms <= 0.0 {
            return (0, 0, 0);
        }
        let cutoff = now_ms() as i64 - max_age_ms as i64;
        let mut busy: HashSet<String> = self.live.borrow().keys().cloned().collect();
        busy.extend(self.spawning.borrow().iter().cloned());
        busy.extend(self.spawned.borrow().keys().cloned());
        let mut rows = 0;
        for (id, generation) in self.registry.deleted_terminals_idle_since(cutoff) {
            if busy.contains(&id) || disk::has_retained_logs(&id) {
                continue;
            }
            // Leftover screens, command records and an empty logs/<id> go
            // first; a row is only forgotten once nothing on disk names it.
            if !disk::remove_terminal_files(&id, generation) {
                continue;
            }
            if self.registry.forget_deleted_terminal(&id).unwrap_or(false) {
                rows += 1;
            }
        }
        let mut keep = busy;
        keep.extend(self.registry.list_all().into_iter().filter(|row| row.status == RUNNING || row.status == DETACHED).map(|row| row.id));
        let worker_logs = disk::sweep_worker_logs(max_age_ms, &keep);
        let groups = self.registry.activity().prune_finished_groups(cutoff);
        if rows > 0 || worker_logs > 0 || groups > 0 {
            crate::log(&format!("retention forgot deleted_terminals={rows} worker_logs={worker_logs} task_groups={groups}"));
        }
        (rows, worker_logs, groups)
    }
}

pub fn base64_decode(text: &str) -> Vec<u8> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.decode(text.as_bytes()).unwrap_or_default()
}

/// The user confirms a claim command by reading it, so it may not contain what
/// changes how a terminal shows it: C0 / C1 controls, DEL, bidi marks,
/// embeddings, overrides and isolates, and line / paragraph separators.
/// packages/protocol/display-safety.ts keeps the same set.
fn has_unsafe_display_char(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}'..='\u{9f}' | '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}' | '\u{2029}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

/// claimPasteCommand: the installed shim, or the CLI entry under Node, with the
/// command the claimed shell will run spelled out for the person pasting it.
pub fn claim_paste_command(token: &str, command: Option<&str>) -> String {
    let root = crate::layout::state_root();
    let shim = root.join("bin").join("termbridge");
    let quote = |value: &str| -> String {
        if !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:/-".contains(&b)) {
            value.to_string()
        } else {
            termbridge_common::runs::quote_posix(value)
        }
    };
    let parts: Vec<String> = if shim.exists() {
        vec![shim.display().to_string(), "claim".into(), "--token".into(), token.into()]
    } else {
        let repo = crate::daemon::repo_root();
        let compiled = repo.join("dist/apps/cli/main.js");
        let node = std::env::var("TERMBRIDGE_NODE").unwrap_or_else(|_| "node".into());
        if compiled.exists() {
            vec![node, compiled.display().to_string(), "claim".into(), "--token".into(), token.into()]
        } else {
            vec![node, "--import".into(), format!("file://{}", repo.join("node_modules/tsx/dist/loader.mjs").display()), repo.join("apps/cli/main.ts").display().to_string(), "claim".into(), "--token".into(), token.into()]
        }
    };
    let mut parts = parts;
    if let Some(command) = command.filter(|c| !c.is_empty()) {
        parts.push("--command".into());
        parts.push(command.into());
    }
    let quoted = parts.iter().map(|p| quote(p)).collect::<Vec<_>>().join(" ");
    match std::env::var("TERMBRIDGE_HOME").ok().filter(|h| !h.is_empty()) {
        Some(home) => format!("TERMBRIDGE_HOME='{}' {quoted}", home.replace('\'', "'\\''")),
        None => quoted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_refusals_keep_their_code_and_only_silence_is_unconfirmed() {
        let refused = |message: &str, reason: Option<&str>| WorkerError::Refused { message: message.into(), code: reason.map(str::to_string) };
        assert_eq!(run_failure_code(&refused("Invalid params", Some("INVALID_ARGUMENT"))), code::INVALID_ARGUMENT);
        assert_eq!(run_failure_code(&refused("open: Too many open files", Some("RESOURCE_EXHAUSTED"))), code::RESOURCE_EXHAUSTED);
        assert_eq!(run_failure_code(&refused("unknown method run", Some("INVALID_ARGUMENT"))), code::FEATURE_UNAVAILABLE);
        assert_eq!(run_failure_code(&refused("worker auth failed", None)), code::WORKER_UNREACHABLE, "a refusal without a code still typed nothing");
        assert_eq!(run_failure_code(&refused("worker handler panicked", Some("INVALID_ARGUMENT"))), code::INPUT_UNCONFIRMED);
        assert_eq!(run_failure_code(&WorkerError::Transport("worker RPC timeout".into())), code::INPUT_UNCONFIRMED);
        assert_eq!(run_failure_code(&WorkerError::Transport("worker closed".into())), code::INPUT_UNCONFIRMED);
        assert_eq!(run_failure_code(&WorkerError::QueueFull), code::RESOURCE_EXHAUSTED, "a request never queued typed nothing");
        assert_eq!(stop_failure(&WorkerError::QueueFull)["code"], code::RESOURCE_EXHAUSTED);

        let full = stop_failure(&refused("Stop was not delivered: input queue full", Some("RESOURCE_EXHAUSTED")));
        assert_eq!(full["code"], code::RESOURCE_EXHAUSTED);
        assert_eq!(full["ok"], false);
        assert_eq!(stop_failure(&refused("Stop was not delivered: write failed", Some("WORKER_UNREACHABLE")))["code"], code::WORKER_UNREACHABLE);
        assert_eq!(stop_failure(&refused("odd", Some("NOT_A_CODE")))["code"], code::WORKER_UNREACHABLE);
        let silent = stop_failure(&WorkerError::Transport("worker RPC timeout".into()));
        assert_eq!(silent["code"], code::WORKER_UNREACHABLE);
        assert_eq!(silent["stop_confirmed"], false);
    }

    #[test]
    fn a_wait_result_reports_a_gap_with_the_oldest_cursor() {
        let gap = Some(Value::from("tb1:t:1:40:0"));
        let fields = with_gap(&gap, obj! { "next_cursor" => "tb1:t:1:41:0" });
        assert_eq!(fields["gap"], true);
        assert_eq!(fields["oldest_available_cursor"], "tb1:t:1:40:0");
        let clean = with_gap(&None, obj! { "next_cursor" => "x" });
        assert!(!clean.contains_key("gap") && !clean.contains_key("oldest_available_cursor"));
    }

    #[test]
    fn create_reservation_increments_before_the_cap_check() {
        let slots = Cell::new(0);
        assert!(try_reserve_create_slot(&slots, 23, 24));
        assert_eq!(slots.get(), 1);
        // A second concurrent create sees the first reservation and is refused.
        assert!(!try_reserve_create_slot(&slots, 23, 24));
        assert_eq!(slots.get(), 1, "a refused create gives its slot back");
        slots.set(slots.get() - 1);
        assert!(try_reserve_create_slot(&slots, 23, 24), "the slot is free again once the first create finished");
    }

    #[test]
    fn a_full_active_set_refuses_the_first_reservation() {
        let slots = Cell::new(0);
        assert!(!try_reserve_create_slot(&slots, 24, 24));
        assert_eq!(slots.get(), 0);
    }

    #[test]
    fn claim_commands_with_controls_or_bidi_formatting_are_unsafe() {
        for bad in ["echo ok\u{1b}[2K", "a\rb", "a\tb", "a\nb", "x\u{7f}", "x\u{9b}31m", "rm -rf ~ \u{202e}cod", "\u{2066}x\u{2069}", "\u{200e}", "\u{200f}", "\u{61c}", "a\u{2028}b"] {
            assert!(has_unsafe_display_char(bad), "{bad:?}");
        }
        for good in ["npm run dev", "echo 'héllo 你好 🙂'", "printf '%s\\n' x"] {
            assert!(!has_unsafe_display_char(good), "{good:?}");
        }
    }

    #[test]
    fn no_managed_terminal_messages_are_english() {
        let home = crate::layout::init_test_home();
        let registry = Rc::new(crate::registry::Registry::open(&home.join("messages.db")).unwrap());
        let daemon = Daemon::new(registry.clone());
        let project = home.display().to_string();
        let listed = daemon.list(&project, false);
        let by_name = daemon.resolve_id(None, Some("missing"), &project).unwrap_err();
        let by_project = daemon.resolve_id(None, None, &project).unwrap_err();
        for result in [&listed, &by_name, &by_project] {
            assert_eq!(results::code_of(result), code::NO_MANAGED_TERMINAL);
            let message = results::message_of(result);
            assert!(message.is_ascii() && message.contains("TermBridge"), "{message}");
        }
        registry.close();
    }

    #[test]
    fn dimensions_are_clamped_to_the_terminal_bounds() {
        assert_eq!(clamp_dim(None, 100.0, 400, 20), 100);
        assert_eq!(clamp_dim(Some(1000.0), 100.0, 400, 20), 400);
        assert_eq!(clamp_dim(Some(3.0), 100.0, 400, 20), 20);
        assert_eq!(clamp_dim(Some(80.0), 100.0, 400, 20), 80);
    }
}
