//! Shared worker state and the synchronous operations on it.
//!
//! Everything runs on one current-thread runtime. `Shared` is borrowed only for
//! synchronous stretches; no borrow is ever held across an `.await`.
//!
//! State is grouped by what it is about: the shell process, PTY I/O, connected
//! clients, and the terminal's lifecycle. The lifecycle is two small enums,
//! `Teardown` (why the terminal is being ended, if on purpose) and `Phase` (how
//! far the exit has got), instead of independent flags that had to be kept
//! consistent by hand.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};
use std::os::fd::{AsRawFd, OwnedFd};
use std::rc::{Rc, Weak};
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::time::Duration;

use serde::Serialize;
use serde_json::{json, Value};
use tokio::io::unix::AsyncFd;
use tokio::sync::{mpsc, watch, Notify};

use crate::boot::{Paths, WorkerConfig};
use crate::diag;
use crate::paths::{self, TokenCache};
use crate::procs::{self, TerminalGroups, NO_FOREGROUND_PGID};
use crate::pty::{self, ShellLaunch};
use crate::pump::{Pump, PushAction};
use crate::runs::Runner;
use crate::screen::Screen;
use crate::store::{Event, Retention, Store};
use crate::util::mono_ms;
use crate::wire::{self, OutputNote, Run, RunNote, RpcError, SendParams, SeqNote};

pub type Shared = Rc<RefCell<Worker>>;

/// The daemon's wait/read paths wake on these notes, so the throttle is a floor
/// on how soon new output is seen. 25 ms still caps a flooding terminal at 40
/// notes a second; the daemon batches its registry writes on its own.
pub const SEQ_NOTE_MS: u64 = 25;
const NOTIFY_HIGH_WATER: usize = 64 * 1024;
const NOTIFY_MAX_BUFFERED: usize = 1024 * 1024;
/// Unsent bytes one peer may hold: a single frame onto an empty queue always
/// fits; beyond that a peer that does not read its replies is disconnected.
const MAX_REPLY_BACKLOG: usize = termbridge_common::protocol::MAX_FRAME_BYTES;
const NOTIFY_MAX_SKIPPED: usize = 200;
const HANDOFF_WINDOW_MS: u64 = 500;
const HANDOFF_POLL_MS: u64 = 25;

pub static DEGRADED: AtomicBool = AtomicBool::new(false);
/// Shell pid while it is unreaped (0 afterwards); read by the exit watchdog.
pub static SHELL_PID: AtomicI32 = AtomicI32::new(0);

// ---- lifecycle -----------------------------------------------------------------

/// Why a terminal is being ended on purpose. Any teardown makes the exit
/// report its reason and marks a tracked run INTERRUPTED; a shell that exits
/// with no teardown requested ended on its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Teardown {
    /// `stop` with force from the daemon.
    ForceStop,
    /// The daemon's `shutdown` RPC.
    Shutdown,
    /// SIGTERM to this worker.
    Sigterm,
    /// No daemon reconnected within the grace period, or the state root went away.
    Orphaned,
}

impl Teardown {
    /// `termination_reason` in the exit record.
    pub fn reason(self) -> &'static str {
        match self {
            Teardown::ForceStop => "force_stop",
            Teardown::Shutdown | Teardown::Sigterm | Teardown::Orphaned => "shutdown",
        }
    }
}

/// How far the terminal's exit has got. Only ever moves forward.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// Nothing is finalized; the shell may still be running.
    Live,
    /// finalize_exit is flushing the journal, checkpointing and announcing.
    Finalizing { code: Option<i64> },
    /// Written and announced; the process is about to exit.
    Finalized { code: Option<i64> },
}

pub struct Lifecycle {
    teardown: Option<Teardown>,
    phase: Phase,
    /// A stop_pty in progress. Concurrent stops wait on `kill_done` instead of
    /// signalling again, so one of them always gets to the SIGKILL.
    pub killing: bool,
    pub kill_done: Rc<Notify>,
    pub finalize_wake: Rc<Notify>,
}

impl Lifecycle {
    fn new() -> Self {
        Self { teardown: None, phase: Phase::Live, killing: false, kill_done: Rc::new(Notify::new()), finalize_wake: Rc::new(Notify::new()) }
    }

    /// Record why the terminal is ending. A shutdown RPC never overrides a
    /// teardown already under way (a force stop stays a force stop); SIGTERM, an
    /// orphan exit or a force stop describe what actually ends it, so the latest wins.
    pub fn request(&mut self, teardown: Teardown) {
        if teardown == Teardown::Shutdown && self.teardown.is_some() {
            return;
        }
        self.teardown = Some(teardown);
    }

    pub fn teardown(&self) -> Option<Teardown> {
        self.teardown
    }

    pub fn phase(&self) -> Phase {
        self.phase
    }

    pub fn is_live(&self) -> bool {
        self.phase == Phase::Live
    }

    /// The exit code once finalizing has begun (`exited` on the wire).
    pub fn exited(&self) -> Option<Option<i64>> {
        match self.phase {
            Phase::Live => None,
            Phase::Finalizing { code } | Phase::Finalized { code } => Some(code),
        }
    }

    /// Live → Finalizing. False when an exit is already being finalized.
    pub fn begin_finalize(&mut self, code: Option<i64>) -> bool {
        if self.phase != Phase::Live {
            return false;
        }
        self.phase = Phase::Finalizing { code };
        true
    }

    /// The code of an exit being finalized, once it is known better.
    pub fn update_code(&mut self, code: Option<i64>) {
        if let Phase::Finalizing { .. } = self.phase {
            self.phase = Phase::Finalizing { code };
        }
    }

    /// Finalizing → Finalized, waking whoever waits for the exit to be written.
    pub fn finish(&mut self) {
        if let Phase::Finalizing { code } = self.phase {
            self.phase = Phase::Finalized { code };
        }
        self.finalize_wake.notify_waiters();
    }
}

// ---- shell and PTY -------------------------------------------------------------

pub struct Shell {
    pub launch: ShellLaunch,
    /// The PTY master, once the shell is spawned.
    pub master: Option<Rc<AsyncFd<OwnedFd>>>,
    pub pid: i32,
    /// Reaped by waitpid: from here on the pid may belong to another process.
    pub reaped: bool,
    /// What waitpid reported, once reaped.
    pub exit_status: Option<pty::Reaped>,
    /// Processes still in the shell's session when it exited.
    pub session_leftovers: Vec<procs::Identity>,
}

pub struct PtyIo {
    pub write_queue: VecDeque<u8>,
    pub write_wake: Rc<Notify>,
    pub read_resume: Rc<Notify>,
    /// The reader stops while an exit path drains the journal.
    pub reader_hold: bool,
    pub eof: bool,
    pub reader_failed: bool,
    pub eof_wake: Rc<Notify>,
    pub first_output: Rc<Notify>,
    /// False until the initial command line is typed; sends queue until then.
    pub accepts_send: bool,
    pub queued_sends: Vec<SendParams>,
    pub queued_send_bytes: usize,
    pub input_error: Option<String>,
    /// When and how much input this worker last typed, so a Ctrl+C byte is not
    /// written while the shell may still be reading that line (see `send_ctrl_c`).
    pub last_input_at: u64,
    pub last_input_bytes: usize,
}

impl PtyIo {
    fn new() -> Self {
        Self {
            write_queue: VecDeque::new(),
            write_wake: Rc::new(Notify::new()),
            read_resume: Rc::new(Notify::new()),
            reader_hold: false,
            eof: false,
            reader_failed: false,
            eof_wake: Rc::new(Notify::new()),
            first_output: Rc::new(Notify::new()),
            accepts_send: false,
            queued_sends: Vec::new(),
            queued_send_bytes: 0,
            input_error: None,
            last_input_at: 0,
            last_input_bytes: 0,
        }
    }

    /// How long a Ctrl+C byte must wait after the last typed input. The tty
    /// driver flushes unread input on INTR, and zsh's line editor, interrupted
    /// while it is still reading a line, shows no new prompt until the next
    /// keystroke (which it then swallows). A shell reads a line in well under
    /// a millisecond per 100 bytes; this waits for that plus a margin.
    pub fn ctrl_c_settle_ms(&self, now: u64) -> u64 {
        let needed = 25 + (self.last_input_bytes as u64 / 100).min(175);
        needed.saturating_sub(now.saturating_sub(self.last_input_at))
    }

    pub fn pending_input_bytes(&self) -> usize {
        self.write_queue.len() + self.queued_send_bytes
    }

    pub fn output_complete(&self, pending: u64, dropped: u64) -> bool {
        self.eof && !self.reader_failed && pending == 0 && dropped == 0
    }

    fn check_input_capacity(&self, bytes: usize) -> Result<(), InputError> {
        if let Some(error) = &self.input_error {
            return Err(InputError { code: "WORKER_UNREACHABLE", message: format!("PTY input is unavailable: {error}") });
        }
        if self.pending_input_bytes().saturating_add(bytes) > MAX_PENDING_INPUT_BYTES {
            return Err(InputError { code: "RESOURCE_EXHAUSTED", message: format!("PTY input queue is full (limit {MAX_PENDING_INPUT_BYTES} bytes); this input was not accepted") });
        }
        Ok(())
    }

    fn write_input(&mut self, bytes: &[u8], mut write: impl FnMut(&[u8]) -> std::io::Result<usize>) -> Result<(), InputError> {
        self.check_input_capacity(bytes.len())?;
        let mut rest = bytes;
        if self.write_queue.is_empty() {
            while !rest.is_empty() {
                let error = match write(rest) {
                    Ok(0) => std::io::Error::new(std::io::ErrorKind::WriteZero, "PTY write returned zero"),
                    Ok(n) => { rest = &rest[n..]; continue; }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(error) => error,
                };
                let written = bytes.len() - rest.len();
                self.input_error = Some(error.to_string());
                return Err(InputError {
                    code: if written == 0 { "WORKER_UNREACHABLE" } else { "INPUT_UNCONFIRMED" },
                    message: format!("PTY write failed after {written}/{} bytes: {error}; inspect output before retrying", bytes.len()),
                });
            }
        }
        self.write_queue.extend(rest.iter().copied());
        if !rest.is_empty() {
            self.write_wake.notify_one();
        }
        Ok(())
    }

    pub fn fail_queued_input(&mut self, message: &str) {
        if self.pending_input_bytes() > 0 {
            self.input_error = Some(format!("{} accepted input bytes remain unwritten: {message}", self.pending_input_bytes()));
            diag::record("input_failed", json!({ "pending_input_bytes": self.pending_input_bytes(), "error": self.input_error }));
        }
    }
}

/// Includes both pre-start sends and bytes waiting for PTY writability.
const MAX_PENDING_INPUT_BYTES: usize = 1024 * 1024;

#[derive(Debug)]
pub struct InputError {
    pub code: &'static str,
    pub message: String,
}

// ---- clients -------------------------------------------------------------------

pub struct Client {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    pub queued: Rc<Cell<usize>>,
    close: watch::Sender<bool>,
    pub authed: bool,
    pub body: bool,
    skipped: usize,
}

impl Client {
    fn send(&self, frame: Vec<u8>) {
        let before = self.queued.get();
        if before > 0 && before + frame.len() > MAX_REPLY_BACKLOG {
            self.shut();
            return;
        }
        self.queued.set(before + frame.len());
        if self.tx.send(frame).is_err() {
            self.queued.set(0);
        }
    }

    /// writeFrameWithBackpressure(): frames arriving while the peer is behind
    /// are skipped, and a peer that stays behind is disconnected.
    fn send_droppable(&mut self, frame: &[u8]) -> bool {
        if self.queued.get() >= NOTIFY_HIGH_WATER {
            self.skipped += 1;
            return !(self.skipped >= NOTIFY_MAX_SKIPPED || self.queued.get() > NOTIFY_MAX_BUFFERED);
        }
        self.skipped = 0;
        self.send(frame.to_vec());
        true
    }

    fn shut(&self) {
        let _ = self.close.send(true);
    }
}

/// Connected peers. An authenticated client counts as a daemon for the orphan
/// watch; a body-subscribed one also receives every output batch.
pub struct Clients {
    map: HashMap<u64, Client>,
    next_id: u64,
    /// When a daemon was last heard from, or when the last one disconnected.
    pub last_daemon_seen: u64,
}

impl Clients {
    fn new() -> Self {
        Self { map: HashMap::new(), next_id: 1, last_daemon_seen: mono_ms() }
    }

    pub fn register(&mut self, tx: mpsc::UnboundedSender<Vec<u8>>, queued: Rc<Cell<usize>>, close: watch::Sender<bool>) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.map.insert(id, Client { tx, queued, close, authed: false, body: false, skipped: 0 });
        id
    }

    pub fn get_mut(&mut self, id: u64) -> Option<&mut Client> {
        self.map.get_mut(&id)
    }

    pub fn heard_from_daemon(&mut self) {
        self.last_daemon_seen = mono_ms();
    }

    pub fn authed_count(&self) -> usize {
        self.map.values().filter(|c| c.authed).count()
    }

    /// Every outgoing queue is empty.
    pub fn drained(&self) -> bool {
        self.map.values().all(|c| c.queued.get() == 0)
    }

    pub fn send(&self, client: u64, frame: Vec<u8>) {
        if let Some(c) = self.map.get(&client) {
            c.send(frame);
        }
    }

    pub fn remove(&mut self, client: u64) {
        if let Some(c) = self.map.remove(&client) {
            c.shut();
        }
        if self.authed_count() == 0 {
            self.last_daemon_seen = mono_ms();
        }
    }

    pub fn broadcast(&self, frame: &[u8]) {
        for client in self.map.values().filter(|c| c.authed) {
            client.send(frame.to_vec());
        }
    }

    fn broadcast_droppable(&mut self, frame: &[u8], body_only: bool) {
        let mut dead = Vec::new();
        for (id, client) in self.map.iter_mut() {
            let wanted = if body_only { client.body } else { client.authed };
            if wanted && !client.send_droppable(frame) {
                dead.push(*id);
            }
        }
        for id in dead {
            self.remove(id);
        }
    }

    fn any_body(&self) -> bool {
        self.map.values().any(|c| c.body)
    }
}

// ---- timers ----------------------------------------------------------------------

/// Throttles and the one-shot timers behind them.
struct Timers {
    seq_note_last: u64,
    seq_note_pending: bool,
    checkpoint_interval: u64,
    checkpoint_next_due: u64,
    checkpoint_pending: bool,
    pump_pending: bool,
    reported_drop: u64,
}

pub struct SoftStopBefore {
    pub before: Option<TerminalGroups>,
    pub children_before: usize,
    pub active_run: Option<String>,
    pub run_status_before: Option<&'static str>,
    pub had_job: bool,
}

// ---- worker ----------------------------------------------------------------------

pub struct Worker {
    pub weak: Weak<RefCell<Worker>>,
    pub id: String,
    pub generation: u64,
    pub worker_started_at: Option<u64>,
    pub daemon_build_id: String,
    pub paths: Paths,
    /// Replaced by config.update; only the retention quotas apply after startup.
    pub config: WorkerConfig,
    /// How many config.update calls were applied; diagnostics reports it so a
    /// config push can be observed from outside the daemon.
    pub config_updates: u64,
    pub token: TokenCache,
    pub store: Store,
    pub pump: Pump,
    pub screen: Screen,
    pub runs: Runner,
    pub shell: Shell,
    pub io: PtyIo,
    pub clients: Clients,
    pub lifecycle: Lifecycle,
    timers: Timers,
    pub interrupt_epoch: u64,
    pub caffeinate: Option<std::process::Child>,
    /// Searches accepted and not yet answered (queued or running).
    pub searches: usize,
    /// Wakes housekeeping out of its idle sleep when a run, submit or soft
    /// stop starts waiting on the shell's markers.
    pub housekeeping_wake: Rc<Notify>,
}

pub struct WorkerParts {
    pub id: String,
    pub generation: u64,
    pub worker_started_at: Option<u64>,
    pub daemon_build_id: String,
    pub paths: Paths,
    pub config: WorkerConfig,
    pub store: Store,
    pub screen: Screen,
    pub runs: Runner,
    pub launch: ShellLaunch,
}

impl Worker {
    pub fn new(parts: WorkerParts) -> Shared {
        Rc::new_cyclic(|weak| {
            RefCell::new(Worker {
                weak: weak.clone(),
                id: parts.id,
                generation: parts.generation,
                worker_started_at: parts.worker_started_at,
                daemon_build_id: parts.daemon_build_id,
                token: TokenCache::new(parts.paths.token_file.clone()),
                paths: parts.paths,
                timers: Timers {
                    seq_note_last: 0,
                    seq_note_pending: false,
                    checkpoint_interval: parts.config.checkpoint_interval_ms.get(),
                    checkpoint_next_due: 0,
                    checkpoint_pending: false,
                    pump_pending: false,
                    reported_drop: 0,
                },
                config: parts.config,
                config_updates: 0,
                store: parts.store,
                pump: Pump::new(),
                screen: parts.screen,
                runs: parts.runs,
                shell: Shell { launch: parts.launch, master: None, pid: 0, reaped: false, exit_status: None, session_leftovers: Vec::new() },
                io: PtyIo::new(),
                clients: Clients::new(),
                lifecycle: Lifecycle::new(),
                interrupt_epoch: 0,
                caffeinate: None,
                searches: 0,
                housekeeping_wake: Rc::new(Notify::new()),
            })
        })
    }

    pub fn spawned(&self) -> bool {
        self.shell.master.is_some()
    }

    pub fn retention(&self) -> Retention {
        Retention {
            max_disk_bytes: self.config.retention_max_disk_bytes.get() as f64,
            max_age_ms: self.config.retention_max_age_ms.get() as f64,
        }
    }

    // ---- replies -------------------------------------------------------

    pub fn reply(&self, client: u64, id: &Value, result: impl Serialize) {
        self.clients.send(client, wire::result_frame(id, result));
    }

    pub fn reply_error(&self, client: u64, id: &Value, error: &RpcError) {
        self.clients.send(client, wire::error_frame(id, error));
    }

    pub fn broadcast_runs(&mut self, changed: Vec<Run>) {
        for run in changed {
            let frame = wire::notification_frame("terminal.run", RunNote { id: &self.id, generation: self.generation, run: &run });
            self.clients.broadcast(&frame);
        }
    }

    // ---- output path ---------------------------------------------------

    pub fn on_pty_text(&mut self, text: &str) {
        let (_pause, action) = self.pump.push(text);
        if self.pump.dropped_bytes() > self.timers.reported_drop {
            self.timers.reported_drop = self.pump.dropped_bytes();
            diag::record_throttled(
                &format!("output_dropped:{}:{}", self.id, self.generation),
                60_000,
                "output_dropped",
                json!({
                    "id": self.id,
                    "generation": self.generation,
                    "dropped_bytes": self.pump.dropped_bytes(),
                    "pending_bytes": self.pump.pending_bytes(),
                    "degraded": self.pump.degraded()
                }),
            );
        }
        match action {
            PushAction::FlushNow => self.drain(false),
            PushAction::Schedule(ms) => self.schedule_pump(ms),
            PushAction::None => {}
        }
    }

    pub fn drain(&mut self, force: bool) {
        if !self.pump.may_flush(force) {
            return;
        }
        let retention = self.retention();
        while !self.pump.closed {
            let Some(batch) = self.pump.next_batch() else { break };
            let len = batch.len();
            match self.store.append(batch, Some(retention)) {
                Ok(event) => {
                    let resume = self.pump.committed(len);
                    self.after_durable(&event);
                    if resume {
                        self.io.read_resume.notify_one();
                    }
                }
                Err(error) => {
                    let delay = self.pump.failed(error.to_string());
                    self.schedule_pump(delay);
                    break;
                }
            }
        }
    }

    fn schedule_pump(&mut self, ms: u64) {
        if self.timers.pump_pending || self.pump.closed {
            return;
        }
        self.timers.pump_pending = true;
        let weak = self.weak.clone();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(ms)).await;
            if let Some(shared) = weak.upgrade() {
                let mut w = shared.borrow_mut();
                w.timers.pump_pending = false;
                w.pump.clear_retry();
                w.drain(false);
            }
        });
    }

    fn after_durable(&mut self, event: &Event) {
        let seq = self.store.durable_seq;
        let mut changed = Vec::new();
        self.runs.observe_durable(&event.bytes, seq, &mut changed);
        self.broadcast_runs(changed);
        self.screen.write(&event.bytes, seq);
        let replies = self.screen.take_replies();
        if !replies.is_empty() {
            self.answer_queries(&replies);
        }
        self.schedule_checkpoint();
        if self.clients.any_body() {
            let data = String::from_utf8_lossy(&event.bytes);
            let frame = wire::notification_frame("terminal.output", OutputNote { id: &self.id, generation: self.generation, data: &data, seq });
            self.clients.broadcast_droppable(&frame, true);
        }
        self.note_seq();
    }

    fn emit_seq_note(&mut self) {
        self.timers.seq_note_last = mono_ms();
        let frame = wire::notification_frame("terminal.seq", SeqNote { id: &self.id, generation: self.generation, seq: self.store.durable_seq });
        self.clients.broadcast_droppable(&frame, false);
    }

    fn note_seq(&mut self) {
        if self.clients.authed_count() == 0 {
            return;
        }
        let elapsed = mono_ms().saturating_sub(self.timers.seq_note_last);
        if elapsed >= SEQ_NOTE_MS {
            self.emit_seq_note();
            return;
        }
        if self.timers.seq_note_pending {
            return;
        }
        self.timers.seq_note_pending = true;
        let weak = self.weak.clone();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(SEQ_NOTE_MS - elapsed)).await;
            if let Some(shared) = weak.upgrade() {
                let mut w = shared.borrow_mut();
                if !w.timers.seq_note_pending {
                    return;
                }
                w.timers.seq_note_pending = false;
                if w.clients.authed_count() > 0 {
                    w.emit_seq_note();
                }
            }
        });
    }

    /// The exit path reports the true final seq, bypassing the throttle.
    pub fn flush_seq_note(&mut self) {
        self.timers.seq_note_pending = false;
        if self.clients.authed_count() > 0 && self.store.durable_seq > 0 {
            self.emit_seq_note();
        }
    }

    pub fn write_checkpoint(&mut self) {
        let snapshot = self.screen.snapshot();
        let file = self.paths.checkpoint_file.clone();
        if paths::ensure_parent_dir(&file).is_err() {
            return;
        }
        if let Ok(mut json) = serde_json::to_vec(&snapshot) {
            json.push(b'\n');
            let _ = paths::atomic_write(&file, &json, false);
        }
    }

    fn schedule_checkpoint(&mut self) {
        if self.timers.checkpoint_pending || !self.lifecycle.is_live() {
            return;
        }
        let wait = self.timers.checkpoint_next_due.saturating_sub(mono_ms());
        self.timers.checkpoint_pending = true;
        let weak = self.weak.clone();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            if let Some(shared) = weak.upgrade() {
                let mut w = shared.borrow_mut();
                if !w.timers.checkpoint_pending {
                    return;
                }
                w.timers.checkpoint_pending = false;
                if w.lifecycle.is_live() {
                    w.timers.checkpoint_next_due = mono_ms() + w.timers.checkpoint_interval;
                    w.write_checkpoint();
                }
            }
        });
    }

    pub fn cancel_checkpoint_timer(&mut self) {
        self.timers.checkpoint_pending = false;
    }

    // ---- input path ----------------------------------------------------

    pub fn pty_write(&mut self, bytes: &[u8]) -> Result<(), InputError> {
        let Some(master) = self.shell.master.clone() else { return Err(InputError { code: "WORKER_UNREACHABLE", message: "worker PTY is not ready".into() }) };
        if bytes != b"\x03" {
            self.io.last_input_at = mono_ms();
            self.io.last_input_bytes = bytes.len();
        }
        self.io.write_input(bytes, |rest| pty::write_nonblocking(master.get_ref().as_raw_fd(), rest))
    }

    /// Type the terminal's answers to queries in the output (cursor position,
    /// device attributes, ...). TUIs wait for these: crossterm stalls for about
    /// two seconds on an unanswered cursor-position query. They go through the
    /// same queue and bounds as other input, behind anything already queued,
    /// and do not count as typed input for the Ctrl+C settle window.
    fn answer_queries(&mut self, replies: &[u8]) {
        if !self.lifecycle.is_live() || self.shell.reaped {
            return;
        }
        let Some(master) = self.shell.master.clone() else { return };
        if let Err(error) = self.io.write_input(replies, |rest| pty::write_nonblocking(master.get_ref().as_raw_fd(), rest)) {
            diag::record_throttled(
                &format!("query_reply_dropped:{}:{}", self.id, self.generation),
                60_000,
                "query_reply_dropped",
                json!({ "id": self.id, "generation": self.generation, "bytes": replies.len(), "code": error.code, "error": error.message }),
            );
        }
    }

    pub fn send_submit(&mut self, text: &str) -> Result<(), InputError> {
        if text.ends_with('\r') || text.ends_with('\n') {
            self.pty_write(text.as_bytes())
        } else {
            let mut line = String::with_capacity(text.len() + 1);
            line.push_str(text);
            line.push('\r');
            self.pty_write(line.as_bytes())
        }
    }

    /// Signalling a group bypasses the tty driver, which is what echoes "^C".
    pub fn echo_interrupt(&mut self) {
        self.on_pty_text("^C");
    }

    pub fn cancel_pending_interrupt(&mut self) {
        self.interrupt_epoch += 1;
    }

    pub fn apply_send(&mut self, params: SendParams) -> (bool, Option<&'static str>, String) {
        if self.lifecycle.exited().is_some() {
            return (false, Some("TERMINAL_EXITED"), "Worker shell has exited".into());
        }
        if let Some(invalid) = crate::protocol::invalid_input_text(&params.text, params.submit) {
            return (false, Some("INVALID_ARGUMENT"), invalid);
        }
        let bytes = params.text.len() + usize::from(params.submit && !params.text.ends_with(['\r', '\n']));
        if let Err(error) = self.io.check_input_capacity(bytes) {
            return (false, Some(error.code), error.message);
        }
        if !self.io.accepts_send {
            // Leave room for the bootstrap line that releases these sends, and
            // bound per-message allocation overhead for very small inputs.
            if self.io.queued_sends.len() >= 1024 || self.io.pending_input_bytes() + bytes > MAX_PENDING_INPUT_BYTES - 4096 {
                return (false, Some("RESOURCE_EXHAUSTED"), "Shell startup input queue is full; this input was not accepted".into());
            }
            self.io.queued_send_bytes += bytes;
            self.io.queued_sends.push(params);
            return (true, None, "Input queued until the shell is ready".into());
        }
        if !self.spawned() {
            return (false, Some("INVALID_ARGUMENT"), "worker PTY is not ready".into());
        }
        self.cancel_pending_interrupt();
        let mut changed = Vec::new();
        self.runs.input(&mut changed);
        self.broadcast_runs(changed);
        let result = if params.submit { self.send_submit(&params.text) } else { self.pty_write(params.text.as_bytes()) };
        match result {
            Ok(()) => (true, None, if self.io.write_queue.is_empty() { "Input written" } else { "Input queued for PTY; execution is not confirmed" }.into()),
            Err(error) => (false, Some(error.code), error.message),
        }
    }

    pub fn flush_queued_sends(&mut self) {
        self.io.accepts_send = true;
        for params in std::mem::take(&mut self.io.queued_sends) {
            self.io.queued_send_bytes -= params.text.len() + usize::from(params.submit && !params.text.ends_with(['\r', '\n']));
            let (ok, _, message) = self.apply_send(params);
            if !ok {
                self.io.input_error = Some(message.clone());
                diag::record("input_failed", json!({ "id": self.id, "generation": self.generation, "error": message }));
            }
        }
    }

    // ---- keep awake ----------------------------------------------------

    pub fn keep_awake_active(&mut self) -> bool {
        let alive = match self.caffeinate.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        };
        if !alive {
            self.caffeinate = None;
        }
        alive
    }

    /// `caffeinate -w <worker>` releases itself if this worker dies first, so a
    /// crash can never pin the machine awake.
    pub fn set_keep_awake(&mut self, enabled: bool) -> bool {
        if enabled {
            if !self.keep_awake_active() {
                use std::os::unix::process::CommandExt;
                let mut command = std::process::Command::new("/usr/bin/caffeinate");
                command
                    .args(["-i", "-w", &std::process::id().to_string()])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null());
                unsafe {
                    command.pre_exec(|| {
                        libc::setsid();
                        Ok(())
                    });
                }
                self.caffeinate = command.spawn().ok();
            }
        } else if let Some(mut child) = self.caffeinate.take() {
            // Our own unreaped child, so the pid cannot have been recycled.
            let _ = procs::signal(child.id() as i32, libc::SIGTERM);
            if !matches!(child.try_wait(), Ok(Some(_))) {
                tokio::task::spawn_local(async move {
                    for _ in 0..40 {
                        if matches!(child.try_wait(), Ok(Some(_)) | Err(_)) {
                            return;
                        }
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                });
            }
        }
        self.keep_awake_active()
    }

    // ---- soft stop -----------------------------------------------------

    /// The saved status of a tracked run, for diagnostics.
    pub fn saved_status(&self, run_id: &str) -> Option<&'static str> {
        self.runs.saved(run_id).map(|run| run.status.as_str())
    }

    pub fn begin_soft_stop(&mut self) -> Option<SoftStopBefore> {
        if !diag::enabled() || self.shell.reaped {
            return None;
        }
        let before = procs::terminal_groups(self.shell.pid);
        let children_before = procs::child_pids(self.shell.pid).len();
        let active_run = self.runs.active_run_id();
        let run_status_before = active_run.as_ref().and_then(|run| self.saved_status(run));
        Some(SoftStopBefore { before, children_before, active_run, run_status_before, had_job: procs::has_foreground_job(before, children_before) })
    }

    pub fn interrupt_context(&self) -> Value {
        let run = self.runs.active_run_id();
        json!({
            "worker_id": self.id,
            "generation": self.generation,
            "run_id": run,
            "run_status": run.as_ref().and_then(|r| self.saved_status(r)),
        })
    }

    fn fire_interrupt(&mut self, initial: Option<TerminalGroups>, groups: TerminalGroups, how: &str, started: u64, signalled: &Rc<Cell<bool>>) {
        if procs::signal(-groups.foreground, libc::SIGINT) {
            signalled.set(true);
            self.echo_interrupt();
        }
        let mut row = json!({
            "outcome": "deferred_fired",
            "how": how,
            "waited_ms": mono_ms().saturating_sub(started),
            "shell_pid": self.shell.pid,
            "before": groups_json(initial),
            "after": groups_json(Some(groups)),
        });
        merge(&mut row, self.interrupt_context());
        diag::record("soft_stop", row);
    }

    /// Ctrl+C the way a real terminal delivers it. A job already holding the
    /// terminal is signalled directly; otherwise the byte is written and a short
    /// watch catches a job that takes the foreground just after. Returns whether
    /// a deferred watch is pending, or why the byte cannot be delivered (input
    /// queue full, PTY write failed): a stop that did nothing must say so.
    pub fn send_ctrl_c(&mut self, signalled: &Rc<Cell<bool>>) -> Result<bool, InputError> {
        let shell = self.shell.pid;
        if !self.shell.reaped {
            if let Some(groups) = procs::terminal_groups(shell) {
                if groups.foreground != groups.own && groups.foreground != NO_FOREGROUND_PGID && procs::signal(-groups.foreground, libc::SIGINT) {
                    signalled.set(true);
                    self.echo_interrupt();
                    return Ok(false);
                }
            }
        }
        let settle = self.io.ctrl_c_settle_ms(mono_ms());
        if settle == 0 {
            return self.write_ctrl_c(signalled);
        }
        // The byte is written after the reply; refuse now what would fail then.
        self.io.check_input_capacity(1)?;
        // The shell may still be reading what we just typed: let it finish
        // first, unless other input arrives meanwhile and makes this stale.
        self.interrupt_epoch += 1;
        let epoch = self.interrupt_epoch;
        let weak = self.weak.clone();
        let signalled = signalled.clone();
        tokio::task::spawn_local(async move {
            tokio::time::sleep(Duration::from_millis(settle)).await;
            let Some(shared) = weak.upgrade() else { return };
            let mut w = shared.borrow_mut();
            if w.interrupt_epoch == epoch && !w.shell.reaped {
                if let Err(error) = w.write_ctrl_c(&signalled) {
                    let mut row = json!({ "outcome": "write_failed", "code": error.code, "error": error.message });
                    merge(&mut row, w.interrupt_context());
                    diag::record("soft_stop", row);
                }
            }
        });
        Ok(true)
    }

    fn write_ctrl_c(&mut self, signalled: &Rc<Cell<bool>>) -> Result<bool, InputError> {
        let shell = self.shell.pid;
        self.pty_write(b"\x03")?;
        if self.shell.reaped {
            return Ok(false);
        }
        let started = mono_ms();
        let initial = procs::terminal_groups(shell);
        if let Some(groups) = initial {
            if groups.foreground != groups.own && groups.foreground != NO_FOREGROUND_PGID {
                self.fire_interrupt(initial, groups, "already_foreground", started, signalled);
                return Ok(false);
            }
        }
        self.interrupt_epoch += 1;
        let epoch = self.interrupt_epoch;
        let weak = self.weak.clone();
        let signalled = signalled.clone();
        tokio::task::spawn_local(async move {
            let deadline = started + HANDOFF_WINDOW_MS;
            let mut shell_group = initial.map(|g| g.own);
            let mut last = initial;
            loop {
                tokio::time::sleep(Duration::from_millis(HANDOFF_POLL_MS)).await;
                let Some(shared) = weak.upgrade() else { return };
                let mut w = shared.borrow_mut();
                // Anything else reaching the terminal makes this interrupt stale.
                if w.interrupt_epoch != epoch || w.shell.reaped {
                    return;
                }
                if let Some(groups) = procs::terminal_groups(shell) {
                    last = Some(groups);
                    if shell_group.is_some_and(|own| own != groups.own) {
                        return;
                    }
                    shell_group.get_or_insert(groups.own);
                    if groups.foreground != groups.own && groups.foreground != NO_FOREGROUND_PGID {
                        w.fire_interrupt(initial, groups, "handoff", started, &signalled);
                        return;
                    }
                }
                if mono_ms() >= deadline {
                    let mut row = json!({
                        "outcome": "deferred_expired",
                        "waited_ms": mono_ms().saturating_sub(started),
                        "shell_pid": shell,
                        "before": groups_json(initial),
                        "after": groups_json(last),
                    });
                    merge(&mut row, w.interrupt_context());
                    diag::record("soft_stop", row);
                    return;
                }
            }
        });
        Ok(true)
    }

    // ---- reaping -------------------------------------------------------

    /// The shell's reaped status, reaping it now if it has exited.
    pub fn shell_status(&mut self) -> Option<pty::Reaped> {
        self.shell.exit_status.or_else(|| self.try_reap_shell())
    }

    pub fn try_reap_shell(&mut self) -> Option<pty::Reaped> {
        if self.shell.reaped || self.shell.pid <= 0 {
            return None;
        }
        // Enumerate the session while the zombie still pins its id; after the
        // reap the same number could belong to someone else's session.
        if pty::has_exited(self.shell.pid) {
            self.shell.session_leftovers = procs::session_members(self.shell.pid);
        }
        let status = pty::try_reap(self.shell.pid)?;
        self.shell.reaped = true;
        self.shell.exit_status = Some(status);
        SHELL_PID.store(0, Ordering::SeqCst);
        Some(status)
    }
}

/// Run `f` against the worker from a Drop impl. Drops can run while a borrow is
/// still live further up (unwinding), so fall back to the next loop turn rather
/// than panicking inside a destructor.
pub fn with_worker_later(weak: &Weak<RefCell<Worker>>, f: impl FnOnce(&mut Worker) + 'static) {
    let Some(shared) = weak.upgrade() else { return };
    if let Ok(mut w) = shared.try_borrow_mut() {
        f(&mut w);
        return;
    }
    let weak = weak.clone();
    tokio::task::spawn_local(async move {
        if let Some(shared) = weak.upgrade() {
            f(&mut shared.borrow_mut());
        }
    });
}

/// One hangup round: SIGHUP (and SIGCONT, so a stopped job acts on it) to
/// every target that is still the same process. Returns the ones still alive.
pub fn hang_up(targets: &[procs::Identity]) -> Vec<procs::Identity> {
    for target in targets {
        if target.still_same() && procs::signal(target.pid, libc::SIGHUP) {
            procs::signal(target.pid, libc::SIGCONT);
        }
    }
    targets.iter().copied().filter(procs::Identity::still_same).collect()
}

pub fn groups_json(groups: Option<TerminalGroups>) -> Value {
    match groups {
        Some(g) => json!({ "own": g.own, "foreground": g.foreground }),
        None => Value::Null,
    }
}

pub fn merge(target: &mut Value, extra: Value) {
    if let (Value::Object(target), Value::Object(extra)) = (target, extra) {
        for (key, value) in extra {
            target.insert(key, value);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_failures_report_zero_or_partial_delivery() {
        for errno in [libc::EIO, libc::EBADF] {
            let mut io = PtyIo::new();
            let error = io.write_input(b"command", |_| Err(std::io::Error::from_raw_os_error(errno))).unwrap_err();
            assert_eq!(error.code, "WORKER_UNREACHABLE");
            assert!(error.message.contains("0/7 bytes"));
        }
        let mut io = PtyIo::new();
        let mut calls = 0;
        let error = io.write_input(b"command", |_| {
            calls += 1;
            match calls {
                1 => Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
                2 => Ok(3),
                _ => Err(std::io::Error::from_raw_os_error(libc::EIO)),
            }
        }).unwrap_err();
        assert_eq!(error.code, "INPUT_UNCONFIRMED");
        assert!(error.message.contains("3/7 bytes"));
        assert_eq!(io.write_input(b"retry", |_| panic!("failed PTY must refuse new input")).unwrap_err().code, "WORKER_UNREACHABLE");
        assert!(PtyIo::new().write_input(b"x", |_| Ok(0)).is_err());
    }

    #[test]
    fn backpressure_bounds_all_pending_input_and_preserves_order() {
        let mut io = PtyIo::new();
        io.queued_send_bytes = MAX_PENDING_INPUT_BYTES / 2;
        let chunk = vec![b'a'; 65536];
        for _ in 0..8 {
            io.write_input(&chunk, |_| Err(std::io::Error::from(std::io::ErrorKind::WouldBlock))).unwrap();
        }
        assert_eq!(io.pending_input_bytes(), MAX_PENDING_INPUT_BYTES);
        assert_eq!(io.write_input(b"x", |_| panic!("must reject before writing")).unwrap_err().code, "RESOURCE_EXHAUSTED");
        assert_eq!(io.write_queue.len(), MAX_PENDING_INPUT_BYTES / 2);
        io.write_queue.drain(..65536);
        io.write_input(b"tail", |_| panic!("must enqueue behind prior accepted input")).unwrap();
        assert!(io.write_queue.iter().rev().take(4).copied().eq(b"liat".iter().copied()));
        assert!(io.check_input_capacity(MAX_PENDING_INPUT_BYTES).is_err());
    }

    #[test]
    fn empty_pump_does_not_prove_reader_completion() {
        let mut io = PtyIo::new();
        assert!(!io.output_complete(0, 0), "reader can still hold an unhanded final batch");
        io.eof = true;
        assert!(io.output_complete(0, 0));
        assert!(!io.output_complete(1, 0));
        assert!(!io.output_complete(0, 1));
        io.reader_failed = true;
        assert!(!io.output_complete(0, 0));
    }

    /// A Ctrl+C byte right behind a typed line reaches zsh while it is still
    /// reading that line; the tty flushes the rest and zsh shows no prompt until
    /// the next keystroke. The byte therefore waits out a short settle window.
    #[test]
    fn ctrl_c_waits_for_the_shell_to_finish_reading_what_was_just_typed() {
        let mut io = PtyIo::new();
        assert_eq!(io.ctrl_c_settle_ms(10_000), 0, "nothing typed: no wait");
        io.last_input_at = 10_000;
        io.last_input_bytes = 180;
        assert_eq!(io.ctrl_c_settle_ms(10_000), 26);
        assert_eq!(io.ctrl_c_settle_ms(10_020), 6);
        assert_eq!(io.ctrl_c_settle_ms(10_030), 0);
        io.last_input_bytes = 64 * 1024;
        assert_eq!(io.ctrl_c_settle_ms(10_000), 200, "long pastes wait longer, capped");
        io.last_input_at = 20_000;
        assert_eq!(io.ctrl_c_settle_ms(10_000), 200, "a clock oddity never waits longer than the cap");
    }

    /// A worker with its state under a fresh temporary directory and no shell.
    fn test_worker() -> (Shared, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("tb-rust-worker-{}", paths::random_hex(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let at = |name: &str| dir.join(name);
        let paths: Paths = serde_json::from_value(json!({
            "state_root": dir, "watch_state_root": false, "socket": at("w.sock"), "token_file": at("token"),
            "diagnostics_file": at("diagnostics.jsonl"), "workers_dir": at("workers"), "meta_file": at("meta.json"),
            "log_dir": at("log"), "exit_file": at("log/exit.json"), "checkpoint_file": at("checkpoint.json"), "run_dir": at("run")
        })).unwrap();
        let config: WorkerConfig = serde_json::from_value(json!({
            "max_memory_bytes": 1 << 20, "max_segment_bytes": 1 << 20, "retention_max_disk_bytes": 1 << 24,
            "retention_max_age_ms": 1 << 30, "scrollback_lines": 1000, "checkpoint_interval_ms": 1000, "allowed_shells": ["zsh"]
        })).unwrap();
        let worker = Worker::new(WorkerParts {
            id: "t".into(),
            generation: 1,
            worker_started_at: None,
            daemon_build_id: String::new(),
            store: Store::open(&paths.log_dir, 1 << 20, 1 << 20).unwrap(),
            screen: Screen::new(80, 24, 1000),
            runs: Runner::new("t", 1, "zsh", &paths.run_dir).unwrap(),
            launch: ShellLaunch { executable: "/bin/zsh".into(), args: Vec::new(), kind: "zsh".into() },
            paths,
            config,
        });
        (worker, dir)
    }

    /// A PTY master whose writes fail: the write end of a pipe nobody reads.
    fn broken_master() -> Rc<AsyncFd<OwnedFd>> {
        use std::os::fd::FromRawFd;
        let mut fds = [0; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        unsafe { libc::close(fds[0]) };
        unsafe { libc::fcntl(fds[1], libc::F_SETFL, libc::O_NONBLOCK) };
        // SAFETY: the OwnedFd owns the pipe's write end and keeps it open
        // until the AsyncFd drops it.
        Rc::new(unsafe { AsyncFd::register_with_interest(OwnedFd::from_raw_fd(fds[1]), tokio::io::Interest::WRITABLE) }.unwrap())
    }

    /// A soft stop whose Ctrl+C cannot be delivered reports why, instead of
    /// claiming the stop was requested.
    #[test]
    fn an_undeliverable_ctrl_c_is_an_error() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, async {
            let signalled = Rc::new(Cell::new(false));
            // The shell is marked reaped so no process group is looked up or signalled.
            let (worker, dir) = test_worker();
            {
                let mut w = worker.borrow_mut();
                w.shell.master = Some(broken_master());
                w.shell.reaped = true;
                let error = w.send_ctrl_c(&signalled).unwrap_err();
                assert_eq!(error.code, "WORKER_UNREACHABLE", "{}", error.message);
            }
            let (worker, dir2) = test_worker();
            {
                let mut w = worker.borrow_mut();
                w.shell.master = Some(broken_master());
                w.shell.reaped = true;
                w.io.queued_send_bytes = MAX_PENDING_INPUT_BYTES;
                assert_eq!(w.send_ctrl_c(&signalled).unwrap_err().code, "RESOURCE_EXHAUSTED", "a full input queue");
                w.io.queued_send_bytes = 0;
                // Input was just typed: the byte would be written after the
                // reply, so a PTY already known to fail is refused up front.
                w.io.last_input_at = mono_ms();
                w.io.last_input_bytes = 100;
                w.io.input_error = Some("EIO".into());
                assert_eq!(w.send_ctrl_c(&signalled).unwrap_err().code, "WORKER_UNREACHABLE", "a deferred write");
            }
            assert!(!signalled.get());
            let _ = std::fs::remove_dir_all(dir);
            let _ = std::fs::remove_dir_all(dir2);
        });
    }

    /// A shutdown finalizes with no status of its own. Whether stop_pty
    /// already reaped the shell (and on_shell_exit is still waiting for the
    /// PTY to drain) or the shell is a zombie waiting to be reaped, the exit
    /// it reports is the shell's.
    #[test]
    fn a_shutdown_exit_reports_the_shells_own_status() {
        let (worker, dir) = test_worker();
        let mut w = worker.borrow_mut();
        // Reaped below through waitpid, as the worker reaps its shell.
        #[allow(clippy::zombie_processes)]
        let child = std::process::Command::new("/bin/sh").args(["-c", "exit 7"]).spawn().unwrap();
        w.shell.pid = child.id() as i32;
        while !pty::has_exited(w.shell.pid) {
            std::thread::sleep(Duration::from_millis(5));
        }
        let status = w.shell_status();
        assert!(matches!(status, Some(pty::Reaped::Exited(7))), "{status:?}");
        assert!(w.shell.reaped);
        assert_eq!(crate::lifecycle::known_exit_status(None, 0, w.shell_status()), (Some(7), 0), "reaped earlier, still known");
        drop(w);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_shutdown_request_never_overrides_a_teardown_under_way() {
        let mut lifecycle = Lifecycle::new();
        lifecycle.request(Teardown::Shutdown);
        assert_eq!(lifecycle.teardown().map(Teardown::reason), Some("shutdown"));
        lifecycle.request(Teardown::ForceStop);
        lifecycle.request(Teardown::Shutdown);
        assert_eq!(lifecycle.teardown(), Some(Teardown::ForceStop));
        lifecycle.request(Teardown::Sigterm);
        assert_eq!(lifecycle.teardown().map(Teardown::reason), Some("shutdown"));
    }

    #[test]
    fn a_finalizing_exit_can_learn_its_code() {
        let mut lifecycle = Lifecycle::new();
        lifecycle.update_code(Some(5));
        assert_eq!(lifecycle.exited(), None, "nothing to update before finalizing");
        assert!(lifecycle.begin_finalize(None));
        lifecycle.update_code(Some(7));
        assert_eq!(lifecycle.exited(), Some(Some(7)));
        lifecycle.finish();
        lifecycle.update_code(None);
        assert_eq!(lifecycle.phase(), Phase::Finalized { code: Some(7) }, "a written exit is final");
    }

    #[test]
    fn the_exit_phase_only_moves_forward() {
        let mut lifecycle = Lifecycle::new();
        assert_eq!(lifecycle.exited(), None);
        assert!(lifecycle.begin_finalize(Some(3)));
        assert!(!lifecycle.begin_finalize(None), "a second exit path must not finalize again");
        assert_eq!(lifecycle.exited(), Some(Some(3)));
        lifecycle.finish();
        assert_eq!(lifecycle.phase(), Phase::Finalized { code: Some(3) });
        assert!(!lifecycle.begin_finalize(None));
    }
}
