//! Worker processes and the daemon's connections to them
//! (formerly apps/daemon/worker-supervisor.ts, removed in S2).

use std::path::Path;
use std::rc::{Rc, Weak};
use std::time::Duration;

use serde_json::{json, Value};
use termbridge_common::diag;

use crate::daemon::{ConnectionStats, Daemon, Flight, LiveWorker};
use crate::disk::{self, WorkerMeta};
use crate::procs::{self, matches_start};
use crate::registry::{Col, TerminalRow};
use crate::spawn::{self, check_protocol, PingReply, SpawnInput};
use crate::state::{self, ExitDetails};
use crate::worker_client::{WorkerClient, WorkerError};

const HEARTBEAT_MS: u64 = 3000;
const HEARTBEAT_CONCURRENCY: usize = 4;
const READOPT_BATCH: usize = 8;
/// How long a new worker gets to write its metadata and answer a ping.
const HANDSHAKE_TIMEOUT_MS: u64 = if cfg!(test) { 1500 } else { 20_000 };
const HEARTBEAT_MISS_LIMIT: u32 = 3;
/// Background readopt waits HEARTBEAT_MS, then doubles up to this cap.
const READOPT_MAX_DELAY_MS: u64 = 5 * 60_000;
/// Consecutive failures (about six minutes of retries) before readopt stops
/// treating the terminal as RUNNING.
const READOPT_GIVE_UP_AFTER: u32 = 8;
/// Refusals that prove the worker the metadata names is gone. The others
/// (generation_mismatch, pipe_mismatch) are raised after `worker_alive` has just
/// confirmed a live worker, for example when the socket directory now resolves
/// elsewhere than when the worker started; reaping on them would kill a live shell.
const WORKER_GONE_REFUSALS: [&str; 3] = ["no_meta", "pid_gone", "identity_mismatch"];

#[cfg(test)]
thread_local! {
    /// Tests share one state tree: a sweep only considers metadata whose id
    /// starts with this prefix, so it never kills another test's processes.
    static ORPHAN_SCOPE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

fn readopt_delay_ms(failures: u32) -> u64 {
    let doublings = failures.saturating_sub(1).min(20);
    (HEARTBEAT_MS << doublings).min(READOPT_MAX_DELAY_MS)
}

/// Owns a terminal's entry in `reconnect_in_flight`. Dropping it (finished or
/// cancelled, for example by a shutdown during startup recovery) removes the
/// entry and releases every waiter, which would otherwise wait forever.
struct FlightGuard<'a> {
    daemon: &'a Daemon,
    id: &'a str,
    flight: Rc<Flight<bool>>,
    result: bool,
}

impl<'a> FlightGuard<'a> {
    fn register(daemon: &'a Daemon, id: &'a str) -> Self {
        let flight = Flight::new();
        daemon.reconnect_in_flight.borrow_mut().insert(id.to_string(), flight.clone());
        FlightGuard { daemon, id, flight, result: false }
    }
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        let mut flights = self.daemon.reconnect_in_flight.borrow_mut();
        if flights.get(self.id).is_some_and(|f| Rc::ptr_eq(f, &self.flight)) {
            flights.remove(self.id);
        }
        drop(flights);
        self.flight.finish(self.result);
    }
}

pub enum StartOutcome {
    Started(WorkerMeta),
    Failed(String),
}

fn classify_error(message: &str) -> Value {
    // The coarse class, plus the concrete cause for the local diagnostics log.
    let lower = message.to_lowercase();
    let kind = if lower.contains("timeout") || lower.contains("timed out") {
        "timeout"
    } else if lower.contains("exited") {
        "exited"
    } else if lower.contains("protocol") {
        "protocol"
    } else {
        "error"
    };
    json!({ "name": "Error", "code": kind, "message": message })
}

/// Both handshake pings must come from the worker the metadata names: a pid or
/// generation that changes between them means another process took the socket.
fn check_identity(identity: &PingReply, generation: u64, pid: u64) -> Result<(), String> {
    if identity.generation != generation {
        return Err(format!("worker generation mismatch: expected {generation}, found {}", identity.generation));
    }
    if identity.pid != pid {
        return Err(format!("worker pid mismatch during handshake: expected {pid}, found {}", identity.pid));
    }
    Ok(())
}

impl Daemon {
    pub fn start_heartbeat(self: &Rc<Self>) {
        let weak = Rc::downgrade(self);
        tokio::task::spawn_local(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(HEARTBEAT_MS));
            interval.tick().await;
            loop {
                interval.tick().await;
                let Some(daemon) = weak.upgrade() else { return };
                if daemon.disposing.get() {
                    return;
                }
                daemon.beat().await;
            }
        });
    }

    /// Counters for the terminal's current generation; a respawned generation
    /// never inherits the previous one's failures or backoff.
    pub fn connection_diagnostics(&self, id: &str) -> ConnectionStats {
        let stats = self.reconnect_stats.borrow().get(id).cloned().unwrap_or_default();
        match self.registry.get(id) {
            Some(row) if stats.generation != row.generation => ConnectionStats { generation: row.generation, ..Default::default() },
            _ => stats,
        }
    }

    /// The row is still this terminal's current, active generation. A delete or
    /// respawn can finish while a reconnect awaits I/O.
    fn is_current(&self, row: &TerminalRow) -> bool {
        self.registry.get(&row.id).is_some_and(|current| current.generation == row.generation && matches!(current.status.as_str(), state::RUNNING | state::DETACHED))
    }

    pub async fn recover(self: &Rc<Self>) -> usize {
        disk::sweep_stale_worker_boots(5 * 60_000);
        self.sweep_orphans().await;
        let mut recovered = 0;
        for row in self.registry.list_active() {
            if self.disposing.get() {
                break;
            }
            if self.reconnect(&row).await {
                recovered += 1;
                continue;
            }
            let id = row.id.clone();
            self.states
                .synchronized(&id, async {
                    if self.has_live(&id) {
                        return;
                    }
                    // This row's generation only: metadata for a newer one is a
                    // respawn this daemon never recorded (it died in between),
                    // and reaping kills that unregistered worker too.
                    if self.worker_alive(&id, Some(row.generation)) {
                        self.states.mark_connection_lost(&id);
                    } else {
                        self.reap_gone_worker(&id, true).await;
                    }
                })
                .await;
        }
        recovered
    }

    /// Spawn and handshake. Err propagates a spawn that could not happen at all.
    pub async fn start_worker(self: &Rc<Self>, input: SpawnInput) -> Result<StartOutcome, String> {
        // The shutdown barrier: once disposing is set, nothing new starts, and
        // everything that did start is in `spawned` for `cancel_spawns`.
        if self.disposing.get() {
            return Err("Daemon is shutting down".into());
        }
        // The boot file carries allowed_shells and retention: never the defaults
        // standing in for a config.json that does not parse.
        let config = crate::config::load()?;
        self.spawning.borrow_mut().insert(input.id.clone());
        let started_at = std::time::Instant::now();
        let outcome = async {
            let spawned = match spawn::spawn_worker(&input, &config) {
                Ok(spawned) => spawned,
                Err(error) => {
                    crate::log(&format!("worker spawn failed for {}: {error}", input.id));
                    diag::record("worker_spawn", json!({ "id": input.id, "generation": input.generation, "outcome": "spawn_failed", "reason": classify_error(&error) }));
                    return Err(error);
                }
            };
            // The identity is captured while the child is still ours and
            // unreaped, so its pid cannot belong to anything else yet.
            let identity = spawned.pid.map(i64::from).map(|pid| (pid, procs::start_time(pid)));
            if let Some(identity) = identity {
                self.spawned.borrow_mut().insert(input.id.clone(), identity);
            }
            match spawn::wait_for_worker(&input.id, HANDSHAKE_TIMEOUT_MS, input.generation, &spawned).await {
                Ok(meta) => {
                    diag::record("worker_spawn", json!({ "id": input.id, "generation": input.generation, "outcome": "started", "ms": started_at.elapsed().as_millis() as u64 }));
                    Ok(StartOutcome::Started(meta))
                }
                Err(error) => {
                    // The worker may never have written its metadata, or wrote it
                    // and is wedged: either way only the identity captured at
                    // spawn names it reliably. Its shell, if it got that far,
                    // comes from metadata that names this very process.
                    let meta = identity.and_then(|(pid, _)| disk::read_worker_meta(&input.id).filter(|meta| meta.pid as i64 == pid && meta.generation == input.generation));
                    let pty = meta.as_ref().map(|m| (m.pty_pid.map(|p| p as i64), m.pty_started_at.map(|s| s as i64))).unwrap_or((None, None));
                    let worker = identity.map(|(pid, started)| {
                        // No start time at spawn (it was unreadable): read it now
                        // only if the child has not been reaped, which keeps the pid ours.
                        let started = started.or_else(|| if spawned.exited.get().is_none() { procs::start_time(pid) } else { None });
                        (Some(pid), started)
                    });
                    let left = procs::kill_terminal(&[pty], &worker.into_iter().collect::<Vec<_>>()).await;
                    if meta.is_some() {
                        disk::remove_worker_meta(&input.id);
                    }
                    disk::discard_worker_boot(&input.id);
                    if !left.is_empty() {
                        crate::log(&format!("worker spawn for {} failed and {} process(es) could not be confirmed gone", input.id, left.len()));
                    }
                    diag::record("worker_spawn", json!({ "id": input.id, "generation": input.generation, "outcome": "failed", "reason": classify_error(&error) }));
                    Ok(StartOutcome::Failed(error))
                }
            }
        }
        .await;
        self.spawning.borrow_mut().remove(&input.id);
        self.spawned.borrow_mut().remove(&input.id);
        outcome
    }

    /// Shutdown: kill every worker still between spawn and handshake. Its
    /// create already failed for the caller, so nothing may run afterwards.
    pub async fn cancel_spawns(self: &Rc<Self>) -> usize {
        let pending: Vec<(String, (i64, Option<i64>))> = self.spawned.borrow().iter().map(|(id, v)| (id.clone(), *v)).collect();
        let mut survivors = 0;
        for (id, (pid, started_at)) in pending {
            let meta = disk::read_worker_meta(&id).filter(|meta| meta.pid as i64 == pid);
            let pty = meta.as_ref().map(|m| (m.pty_pid.map(|p| p as i64), m.pty_started_at.map(|s| s as i64))).unwrap_or((None, None));
            let left = procs::kill_terminal(&[pty], &[(Some(pid), started_at)]).await;
            survivors += left.len();
            if meta.is_some() {
                disk::remove_worker_meta(&id);
            }
            disk::discard_worker_boot(&id);
            diag::record("worker_spawn", json!({ "id": id, "outcome": "cancelled_by_shutdown", "left_running": left.len() }));
        }
        survivors
    }

    /// Pid and start time: a pid reused by another process does not count.
    /// With a generation, only that generation's worker counts: callers pass
    /// the row's, so metadata left by a respawn that was never recorded does
    /// not keep a row whose own worker is dead DETACHED forever.
    pub fn worker_alive(&self, id: &str, generation: Option<u64>) -> bool {
        if let Some(live) = self.live(id).filter(|l| generation.is_none_or(|g| l.generation == g)) {
            return matches_start(live.worker_pid, live.worker_started_at);
        }
        if let Some(meta) = disk::read_worker_meta(id).filter(|m| generation.is_none_or(|g| m.generation == g)) {
            if matches_start(meta.pid as i64, meta.started_at.map(|s| s as i64)) {
                return true;
            }
        }
        match self.registry.get(id) {
            Some(row) if generation.is_none_or(|g| row.generation == g) => row.worker_pid.is_some_and(|pid| matches_start(pid, row.worker_started_at)),
            _ => false,
        }
    }

    pub fn worker_health(&self) -> Vec<Value> {
        self.live
            .borrow()
            .values()
            .map(|live| json!({ "id": live.id, "worker_pid": live.worker_pid, "ok": matches_start(live.worker_pid, live.worker_started_at) }))
            .collect()
    }

    /// Log directories a live worker owns.
    pub fn owned_log_dirs(&self) -> std::collections::HashSet<std::path::PathBuf> {
        disk::list_worker_metas()
            .into_iter()
            .filter(|meta| matches_start(meta.pid as i64, meta.started_at.map(|s| s as i64)))
            .map(|meta| crate::layout::log_dir_for(&meta.id, meta.generation))
            .collect()
    }

    pub async fn reconnect(self: &Rc<Self>, row: &TerminalRow) -> bool {
        if self.disposing.get() || !self.is_current(row) {
            return false;
        }
        let existing = self.reconnect_in_flight.borrow().get(&row.id).cloned();
        if let Some(flight) = existing {
            return flight.wait().await;
        }
        let mut guard = FlightGuard::register(self, &row.id);
        guard.result = self.reconnect_worker(row).await;
        guard.result
    }

    /// Only background readopt counts failures: a client polling inspect or
    /// attach must not push a terminal toward READOPT_GIVE_UP_AFTER.
    fn note_readopt_failure(&self, row: &TerminalRow) {
        if !self.is_current(row) {
            return;
        }
        let now = termbridge_common::util::now_ms();
        if let Some(stats) = self.reconnect_stats.borrow_mut().get_mut(&row.id).filter(|stats| stats.generation == row.generation) {
            stats.consecutive_failures = stats.consecutive_failures.saturating_add(1);
            stats.retry_at = now + readopt_delay_ms(stats.consecutive_failures);
        }
    }

    fn refuse(&self, row: &TerminalRow, reason: &'static str, attempts: u64) -> bool {
        if let Some(stats) = self.reconnect_stats.borrow_mut().get_mut(&row.id) {
            stats.last_refusal = Some(reason);
        }
        diag::record_throttled(&format!("reconnect:{}:{reason}", row.id), 30_000, "reconnect", json!({ "id": row.id, "generation": row.generation, "outcome": "refused", "reason": reason, "attempts": attempts }));
        false
    }

    async fn reconnect_worker(self: &Rc<Self>, row: &TerminalRow) -> bool {
        let attempts = {
            let mut stats = self.reconnect_stats.borrow_mut();
            let entry = stats.entry(row.id.clone()).or_default();
            if entry.generation != row.generation {
                *entry = ConnectionStats { generation: row.generation, ..Default::default() };
            }
            entry.attempts += 1;
            entry.attempts
        };
        let Some(meta) = disk::read_worker_meta(&row.id) else { return self.refuse(row, "no_meta", attempts) };
        if meta.generation != row.generation {
            return self.refuse(row, "generation_mismatch", attempts);
        }
        if crate::layout::worker_pipe_name(&row.id, row.generation).ok().map(|p| p.display().to_string()) != Some(meta.pipe.clone()) {
            return self.refuse(row, "pipe_mismatch", attempts);
        }
        if !procs::exists(meta.pid as i64) {
            return self.refuse(row, "pid_gone", attempts);
        }
        if !matches_start(meta.pid as i64, meta.started_at.map(|s| s as i64)) {
            return self.refuse(row, "identity_mismatch", attempts);
        }
        match self.adopt(row.id.clone(), row.generation, &meta).await {
            Ok(()) => {
                let worker_started_at = self.live(&row.id).and_then(|live| live.worker_started_at).or(meta.started_at.map(|s| s as i64));
                self.states.mark_readopted(&row.id, &[Col::Int("worker_pid", Some(meta.pid as i64)), Col::Int("worker_started_at", worker_started_at), Col::Int("pid", meta.pty_pid.map(|p| p as i64))]);
                if let Some(stats) = self.reconnect_stats.borrow_mut().get_mut(&row.id) {
                    stats.last_connected_at = Some(termbridge_common::util::now_ms());
                    stats.consecutive_failures = 0;
                    stats.last_refusal = None;
                    stats.retry_at = 0;
                }
                diag::record("reconnect", json!({ "id": row.id, "generation": row.generation, "outcome": "readopted", "attempts": attempts }));
                true
            }
            Err(error) => {
                if let Some(stats) = self.reconnect_stats.borrow_mut().get_mut(&row.id) {
                    stats.last_error = Some(error.clone());
                    stats.last_error_at = Some(termbridge_common::util::now_ms());
                    stats.last_refusal = None;
                }
                diag::record_throttled(&format!("reconnect:{}:failed", row.id), 30_000, "reconnect", json!({ "id": row.id, "generation": row.generation, "outcome": "failed", "reason": classify_error(&error), "attempts": attempts }));
                false
            }
        }
    }

    /// Adopt the worker a create or respawn just started, as the terminal's
    /// reconnect flight. Once its row is RUNNING, background readopt, inspect
    /// or attach may try to reconnect it too; they wait for this flight instead
    /// of opening a second connection whose publication would close this one
    /// mid-handshake and fail the create. Registered before the first await,
    /// so it is in place the moment the row becomes visible.
    pub async fn adopt_started(self: &Rc<Self>, id: &str, generation: u64, meta: &WorkerMeta) -> Result<(), String> {
        let mut guard = FlightGuard::register(self, id);
        let result = self.adopt(id.to_string(), generation, meta).await;
        guard.result = result.is_ok();
        result
    }

    /// Connect, authenticate and handshake, then publish the worker as live.
    pub async fn adopt(self: &Rc<Self>, id: String, generation: u64, meta: &WorkerMeta) -> Result<(), String> {
        let client = WorkerClient::new(Path::new(&meta.pipe));
        let result = self.adopt_inner(&id, generation, meta, &client).await;
        if result.is_err() {
            let published = self.live(&id).is_some_and(|live| Rc::ptr_eq(&live.client, &client));
            if published {
                self.forget_live(&id);
            } else {
                client.close();
            }
        }
        result
    }

    async fn adopt_inner(self: &Rc<Self>, id: &str, generation: u64, meta: &WorkerMeta, client: &Rc<WorkerClient>) -> Result<(), String> {
        // Register before connect: a drop between connect and this assignment
        // used to miss handle_connection_lost, leaving a dead client published.
        // Both handlers no-op until `live` contains this client.
        let weak: Weak<Daemon> = Rc::downgrade(self);
        let client_weak = Rc::downgrade(client);
        let note_id = id.to_string();
        *client.on_notification.borrow_mut() = Some(Rc::new(move |method: &str, params: Value| {
            let (Some(daemon), Some(client)) = (weak.upgrade(), client_weak.upgrade()) else { return };
            daemon.on_worker_notification(&note_id, &client, method, params);
        }));
        let weak: Weak<Daemon> = Rc::downgrade(self);
        let client_weak = Rc::downgrade(client);
        let close_id = id.to_string();
        *client.on_close.borrow_mut() = Some(Rc::new(move || {
            let (Some(daemon), Some(client)) = (weak.upgrade(), client_weak.upgrade()) else { return };
            if daemon.live(&close_id).is_some_and(|live| Rc::ptr_eq(&live.client, &client)) {
                let daemon = daemon.clone();
                let id = close_id.clone();
                tokio::task::spawn_local(async move { daemon.handle_connection_lost(&id, Some(&client)).await });
            }
        }));
        client.connect(3000).await?;
        let identity: PingReply = client.call("ping", json!({}), 2500).await?;
        check_identity(&identity, generation, meta.pid)?;
        let protocol = check_protocol(&identity)?;
        // Shutdown began during the handshake: publishing now would hand the
        // shutdown path a worker it already decided to keep or kill.
        if self.disposing.get() {
            return Err("Daemon is shutting down".into());
        }
        // The worker just answered on its own socket with this pid, so the
        // live process is the worker: when its metadata has no start time,
        // take it from the process, or later kills could never confirm it.
        let worker_started_at = meta.started_at.map(|s| s as i64).or_else(|| procs::start_time(meta.pid as i64));
        if let Some(previous) = self.live(id) {
            // A reconnect of an older generation that finishes after a respawn
            // must not replace the new worker's connection.
            if previous.generation > generation {
                return Err(format!("worker generation {generation} is older than the live generation {}", previous.generation));
            }
            previous.client.close();
        }
        self.live.borrow_mut().insert(
            id.to_string(),
            Rc::new(LiveWorker {
                id: id.to_string(),
                generation,
                client: client.clone(),
                worker_pid: meta.pid as i64,
                worker_started_at,
                encoding: meta.encoding.clone(),
                shell_kind: meta.shell_kind.clone(),
                heartbeat_misses: std::cell::Cell::new(0),
                body_subscribed: std::cell::Cell::new(false),
                protocol_version: protocol.version,
                capabilities: protocol.capabilities,
                worker_build_id: protocol.build_id,
                config_pushed: std::cell::RefCell::new(None),
            }),
        );
        if self.listener_count(id) > 0 {
            let daemon = self.clone();
            let sub_id = id.to_string();
            tokio::task::spawn_local(async move { daemon.ensure_body_subscribed(&sub_id).await });
        }
        let watermark: PingReply = client.call("ping", json!({}), 2500).await?;
        check_identity(&watermark, generation, meta.pid)?;
        if let Some(seq) = watermark.durable_seq.filter(|s| *s > 0) {
            self.note_output(id, seq as i64);
        }
        let daemon = self.clone();
        let push_id = id.to_string();
        tokio::task::spawn_local(async move { daemon.push_worker_config(&push_id).await });
        Ok(())
    }

    fn on_worker_notification(self: &Rc<Self>, id: &str, client: &Rc<WorkerClient>, method: &str, params: Value) {
        let Some(live) = self.live(id).filter(|live| Rc::ptr_eq(&live.client, client)) else { return };
        if params["generation"].as_u64() != Some(live.generation) {
            return;
        }
        match method {
            "terminal.output" => {
                let seq = params["seq"].as_u64().unwrap_or(0);
                let data = params["data"].as_str().unwrap_or("").to_string();
                self.emit_attach(id, crate::daemon::AttachEvent::Output { data, seq });
                self.note_output(id, seq as i64);
            }
            "terminal.seq" => self.note_output(id, params["seq"].as_i64().unwrap_or(0)),
            "terminal.run" => {
                let run = &params["run"];
                if run["terminal_id"].as_str() == Some(id) && run["generation"].as_u64() == Some(live.generation) {
                    self.registry.activity().update_run(run);
                    self.wake_run_waiters(run["run_id"].as_str().unwrap_or(""));
                }
            }
            "terminal.exit" => {
                self.flush_seq(id);
                let exit_code = params["exit_code"].as_i64();
                let details = ExitDetails {
                    exit_signal: params["exit_signal"].as_i64(),
                    termination_reason: params["termination_reason"].as_str().map(str::to_string),
                    output_complete: params["output_complete"].as_bool(),
                    unpersisted_bytes: params["unpersisted_bytes"].as_i64(),
                };
                self.states.mark_exited(id, live.generation, exit_code, "worker_exit", Some(&details));
                self.emit_attach(id, crate::daemon::AttachEvent::Exit { exit_code, details: Some(details) });
                self.forget_live(id);
            }
            _ => {}
        }
    }

    /// `failed` is the connection whose RPC failed or that closed; None when
    /// the caller found no connection at all. Only that connection is dropped:
    /// by the time this runs (it waits for the terminal's lock) a reconnect may
    /// have published a newer, healthy one, and one slow RPC on the old client
    /// must not close it.
    pub async fn handle_connection_lost(self: &Rc<Self>, id: &str, failed: Option<&Rc<WorkerClient>>) {
        self.states
            .synchronized(id, async {
                if let Some(live) = self.live(id) {
                    if !failed.is_some_and(|failed| Rc::ptr_eq(&live.client, failed)) {
                        return;
                    }
                }
                self.forget_live(id);
                let Some(row) = self.registry.get(id) else { return };
                if row.status == state::EXITED || row.status == state::DELETED {
                    return;
                }
                if self.worker_alive(id, Some(row.generation)) {
                    if self.reconnect(&row).await {
                        return;
                    }
                    self.states.mark_connection_lost(id);
                    return;
                }
                self.reap_gone_worker(id, true).await;
            })
            .await;
    }

    pub async fn handle_worker_gone(self: &Rc<Self>, id: &str, lost: bool) {
        self.states.synchronized(id, self.reap_gone_worker(id, lost)).await;
    }

    /// Caller holds the terminal's lock. Also kills the worker the metadata
    /// names when that is a newer generation than the row's: a respawn whose
    /// row update never happened, so nothing else would ever stop it.
    pub async fn reap_gone_worker(self: &Rc<Self>, id: &str, lost: bool) {
        let row = self.registry.get(id);
        let meta = disk::read_worker_meta(id);
        self.forget_live(id);
        let mut ptys = Vec::new();
        let mut workers = Vec::new();
        if let Some(row) = &row {
            ptys.push((row.pid, row.pid_started_at));
        }
        if let Some(meta) = &meta {
            ptys.push((meta.pty_pid.map(|p| p as i64), meta.pty_started_at.map(|s| s as i64)));
            workers.push((Some(meta.pid as i64), meta.started_at.map(|s| s as i64)));
        }
        procs::kill_terminal(&ptys, &workers).await;
        disk::remove_worker_meta(id);
        let Some(row) = row else { return };
        if !lost || row.status == state::EXITED || row.status == state::DELETED {
            return;
        }
        let completion = disk::read_terminal_exit(id, row.generation);
        match &completion {
            Some(exit) => {
                self.states.mark_exited(id, row.generation, exit.exit_code, "worker_exit", Some(&exit.details()));
            }
            None => {
                self.states.mark_lost(id);
            }
        }
        diag::record(
            "worker_lost",
            json!({
                "id": id,
                "generation": row.generation,
                "outcome": if completion.is_some() { "exited_late" } else { "lost" },
                "status_before": row.status,
                "had_meta": meta.is_some(),
                "exit_code": completion.as_ref().and_then(|c| c.exit_code),
                "termination_reason": completion.as_ref().map(|c| c.termination_reason.clone()),
                "output_complete": completion.as_ref().map(|c| c.output_complete)
            }),
        );
    }

    pub async fn shutdown_worker(self: &Rc<Self>, id: &str, expected_generation: Option<u64>) -> Result<Value, String> {
        let live = self.live(id);
        let meta = disk::read_worker_meta(id);
        let row = self.registry.get(id);
        if let Some(expected) = expected_generation {
            if row.as_ref().map(|r| r.generation) != Some(expected) || live.as_ref().is_some_and(|live| live.generation != expected) || meta.as_ref().is_some_and(|meta| meta.generation != expected) {
                return Err("Shutdown targeted an old generation".into());
            }
        }
        if let Some(live) = &live {
            let _ = live.client.request("shutdown", json!({}), 2000).await;
        }
        // Keep each PID paired with its own identity; never combine an old
        // metadata timestamp with a different live/registry process.
        let (pid, started_at) = if let Some(live) = &live {
            (Some(live.worker_pid), live.worker_started_at)
        } else if let Some(meta) = &meta {
            (Some(meta.pid as i64), meta.started_at.map(|s| s as i64))
        } else {
            (row.as_ref().and_then(|r| r.worker_pid), row.as_ref().and_then(|r| r.worker_started_at))
        };
        // The same fail-closed identity kill_terminal signals by: a pid whose
        // start time is unknown cannot be confirmed as ours, so it is neither
        // killed nor waited for (waiting would only end in "could not confirm
        // process exit" and leave the terminal undeletable).
        let still_owned = |candidate: Option<i64>, identity: Option<i64>| -> bool { candidate.is_some_and(|pid| procs::matches_start_strict(pid, identity)) };
        // The worker replies, stops its shell (up to 1.5 s) and then finalizes
        // (up to 3 s on a slow disk); killing it sooner loses that output.
        if let (Some(_), Some(pid)) = (&live, pid) {
            let deadline = std::time::Instant::now() + Duration::from_millis(5000);
            while procs::exists(pid) && std::time::Instant::now() < deadline {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        let targets = [
            (pid, started_at, false),
            (row.as_ref().and_then(|r| r.worker_pid), row.as_ref().and_then(|r| r.worker_started_at), false),
            (meta.as_ref().map(|m| m.pid as i64), meta.as_ref().and_then(|m| m.started_at.map(|s| s as i64)), false),
            (row.as_ref().and_then(|r| r.pid), row.as_ref().and_then(|r| r.pid_started_at), true),
            (meta.as_ref().and_then(|m| m.pty_pid.map(|p| p as i64)), meta.as_ref().and_then(|m| m.pty_started_at.map(|s| s as i64)), true),
        ];
        let any_owned = || targets.iter().any(|(p, t, _)| still_owned(*p, *t));
        let forced = any_owned();
        // PTY shells (and their sessions) before workers: a suspended worker
        // still pins its shell's session, so reparented jobs can be found.
        let ptys: Vec<_> = targets.iter().filter(|(_, _, pty)| *pty).map(|(p, t, _)| (*p, *t)).collect();
        let workers: Vec<_> = targets.iter().filter(|(_, _, pty)| !*pty).map(|(p, t, _)| (*p, *t)).collect();
        let mut survivors = procs::kill_terminal(&ptys, &workers).await;
        let deadline = std::time::Instant::now() + Duration::from_millis(1500);
        while std::time::Instant::now() < deadline && (any_owned() || !survivors.is_empty()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
            survivors.retain(|s| s.still_same());
        }
        if any_owned() || !survivors.is_empty() {
            return Err("Shutdown could not confirm process exit; terminal metadata and logs were preserved".into());
        }
        let completion = row.as_ref().and_then(|r| disk::read_terminal_exit(id, r.generation));
        let output_complete = if forced { Value::Null } else { completion.map(|c| Value::Bool(c.output_complete)).unwrap_or(Value::Null) };
        diag::record("worker_shutdown", json!({ "id": id, "generation": row.as_ref().map(|r| r.generation), "forced": forced, "output_complete": output_complete }));
        self.forget_live(id);
        disk::remove_worker_meta(id);
        Ok(json!({ "shutdown_forced": forced, "output_complete": output_complete }))
    }

    pub async fn ensure_body_subscribed(self: &Rc<Self>, id: &str) {
        let Some(live) = self.live(id) else { return };
        if live.body_subscribed.get() || !self.subscribe_in_flight.borrow_mut().insert(id.to_string()) {
            return;
        }
        let result = live.client.request("subscribe", json!({}), 20_000).await;
        self.subscribe_in_flight.borrow_mut().remove(id);
        let current = self.live(id).is_some_and(|l| Rc::ptr_eq(&l, &live));
        match result {
            Ok(_) if current => {
                // Subscribed either way; an unsubscribe that cannot be queued
                // now is retried by the next heartbeat.
                live.body_subscribed.set(true);
                if self.listener_count(id) == 0 {
                    self.maybe_unsubscribe_body(id);
                }
            }
            Err(_) if current => live.body_subscribed.set(false),
            _ => {}
        }
    }

    pub fn maybe_unsubscribe_body(&self, id: &str) {
        let Some(live) = self.live(id) else { return };
        if !live.body_subscribed.get() || self.listener_count(id) > 0 {
            return;
        }
        if live.client.notify("unsubscribe", json!({})).is_ok() {
            live.body_subscribed.set(false);
        }
    }

    /// Drop the connection (not the worker).
    pub fn forget_live(&self, id: &str) {
        self.wake_output_waiters(id);
        if let Some(live) = self.live.borrow_mut().remove(id) {
            live.client.close();
        }
        self.subscribe_in_flight.borrow_mut().remove(id);
        self.flush_seq(id);
    }

    pub fn disconnect_all(&self) {
        self.flush_seq_updates();
        for id in self.live_ids() {
            self.forget_live(&id);
        }
    }

    /// Returns the terminals whose processes could not be confirmed gone.
    pub async fn kill_all_workers(self: &Rc<Self>) -> Vec<String> {
        let mut failed = Vec::new();
        for id in self.live_ids() {
            if self.shutdown_worker(&id, None).await.is_err() {
                failed.push(id);
            }
        }
        for row in self.registry.list_active() {
            if self.shutdown_worker(&row.id, None).await.is_err() && !failed.contains(&row.id) {
                failed.push(row.id);
            }
        }
        failed
    }

    pub async fn read_worker_details(self: &Rc<Self>, id: &str, timeout_ms: u64) -> Option<Value> {
        let live = self.live(id)?;
        live.client.request("diagnostics", json!({}), timeout_ms).await.ok()
    }

    pub async fn beat(self: &Rc<Self>) {
        if self.beating.get() || self.disposing.get() {
            return;
        }
        self.beating.set(true);
        let lives: Vec<Rc<LiveWorker>> = self.live.borrow().values().cloned().collect();
        for chunk in lives.chunks(HEARTBEAT_CONCURRENCY) {
            if self.disposing.get() {
                break;
            }
            // Promise.all over the chunk: one slow worker does not delay the others.
            let beats: Vec<_> = chunk
                .iter()
                .map(|live| {
                    let daemon = self.clone();
                    let live = live.clone();
                    tokio::task::spawn_local(async move { daemon.beat_one(live).await })
                })
                .collect();
            for beat in beats {
                let _ = beat.await;
            }
        }
        if !self.disposing.get() {
            self.readopt_pending(termbridge_common::util::now_ms()).await;
        }
        self.beating.set(false);
    }

    async fn beat_one(self: &Rc<Self>, live: Rc<LiveWorker>) {
        if !matches_start(live.worker_pid, live.worker_started_at) {
            self.handle_beat_failure(&live, true);
            return;
        }
        match live.client.request_detailed("ping", json!({}), 1500).await {
            Ok(_) => live.heartbeat_misses.set(0),
            // The daemon's own queue to the worker is full: no ping was sent,
            // so this says nothing about the worker. Try again next beat.
            Err(WorkerError::QueueFull) => return,
            Err(_) => {
                let misses = live.heartbeat_misses.get() + 1;
                live.heartbeat_misses.set(misses);
                if misses >= HEARTBEAT_MISS_LIMIT {
                    self.handle_beat_failure(&live, false);
                }
                return;
            }
        }
        self.push_worker_config(&live.id).await;
        // Retry a subscription change that could not be queued under load.
        if self.listener_count(&live.id) > 0 {
            self.ensure_body_subscribed(&live.id).await;
        } else {
            self.maybe_unsubscribe_body(&live.id);
        }
    }

    /// Handle a dead or unresponsive worker off the heartbeat. The handler
    /// takes the terminal's lock, and a stop --force or delete can hold that
    /// for seconds; awaiting it here would hold up every other worker's
    /// heartbeat and the readopt pass behind it.
    fn handle_beat_failure(self: &Rc<Self>, live: &Rc<LiveWorker>, gone: bool) {
        if !self.beat_failures_in_flight.borrow_mut().insert(live.id.clone()) {
            return;
        }
        let daemon = self.clone();
        let live = live.clone();
        tokio::task::spawn_local(async move {
            if gone {
                daemon.handle_worker_gone(&live.id, true).await;
            } else {
                daemon.handle_connection_lost(&live.id, Some(&live.client)).await;
            }
            daemon.beat_failures_in_flight.borrow_mut().remove(&live.id);
        });
    }

    pub async fn push_worker_config(self: &Rc<Self>, id: &str) {
        if self.disposing.get() {
            return;
        }
        let Some(live) = self.live(id) else { return };
        if !live.capabilities.iter().any(|c| c == "config.update") {
            return;
        }
        // Never push the defaults over a worker's retention because config.json
        // stopped parsing; the worker keeps what it was last given.
        let Ok(config) = crate::config::load().map(|config| config.worker_config()) else { return };
        let Ok(serialized) = serde_json::to_string(&config) else { return };
        if live.config_pushed.borrow().as_deref() == Some(serialized.as_str()) {
            return;
        }
        if live.client.request("config.update", json!({ "config": config }), 1500).await.is_ok() && self.live(id).is_some_and(|l| Rc::ptr_eq(&l, &live)) {
            *live.config_pushed.borrow_mut() = Some(serialized);
        }
    }

    async fn readopt_pending(self: &Rc<Self>, now: u64) {
        // A terminal still backing off must not take a batch slot from one that is due.
        let candidates: Vec<TerminalRow> = self
            .registry
            .list_active()
            .into_iter()
            .filter(|row| !self.has_live(&row.id) && !self.spawning.borrow().contains(&row.id) && self.connection_diagnostics(&row.id).retry_at <= now)
            .take(READOPT_BATCH)
            .collect();
        for row in candidates {
            if self.has_live(&row.id) {
                continue;
            }
            if !self.worker_alive(&row.id, Some(row.generation)) {
                self.handle_worker_gone(&row.id, true).await;
                continue;
            }
            if !self.reconnect(&row).await {
                self.note_readopt_failure(&row);
                self.give_up_readopt(&row).await;
            }
        }
    }

    /// After READOPT_GIVE_UP_AFTER failures the terminal stops reading as RUNNING:
    /// a refusal that proves the worker gone makes it LOST, and anything else
    /// (a live worker that will not answer, or metadata naming another generation
    /// or socket) leaves it DETACHED, retried at the capped delay. Reaping kills
    /// the shell, so it needs proof; DETACHED never touches a process.
    async fn give_up_readopt(self: &Rc<Self>, row: &TerminalRow) {
        if self.connection_diagnostics(&row.id).consecutive_failures < READOPT_GIVE_UP_AFTER {
            return;
        }
        let id = row.id.clone();
        let outcome = self
            .states
            .synchronized(&id, async {
                if self.has_live(&id) {
                    return None;
                }
                let refusal = self.connection_diagnostics(&id).last_refusal;
                // The registry's own pid and start time outrank the metadata.
                let registry_proves_alive = self.registry.get(&id).is_some_and(|row| row.worker_pid.is_some_and(|pid| procs::matches_start_strict(pid, row.worker_started_at)));
                if refusal.is_some_and(|r| WORKER_GONE_REFUSALS.contains(&r)) && !registry_proves_alive {
                    // LOST, or EXITED when the worker left an exit record behind.
                    self.reap_gone_worker(&id, true).await;
                    return self.registry.get(&id).map(|row| row.status);
                }
                self.states.mark_connection_lost(&id).then(|| state::DETACHED.to_string())
            })
            .await;
        if let Some(outcome) = outcome {
            let stats = self.connection_diagnostics(&row.id);
            diag::record("reconnect", json!({ "id": row.id, "generation": row.generation, "outcome": "abandoned", "status_after": outcome, "refusal": stats.last_refusal, "failures": stats.consecutive_failures, "attempts": stats.attempts }));
        }
    }

    async fn sweep_orphans(self: &Rc<Self>) {
        let known: std::collections::HashSet<String> = self.registry.list_active().into_iter().map(|row| row.id).collect();
        let registry_born = self.registry.created_at_ms();
        for meta in disk::list_worker_metas() {
            if known.contains(&meta.id) {
                continue;
            }
            #[cfg(test)]
            if ORPHAN_SCOPE.with(|scope| scope.borrow().as_ref().is_some_and(|prefix| !meta.id.starts_with(prefix.as_str()))) {
                continue;
            }
            // Live workers with no active row are spared only when they may
            // belong to a registry this daemon cannot see: the database was
            // reset or recreated (deleted, or set aside as corrupt) while they
            // kept running. Such workers started before this database file
            // existed. One that started after it was spawned by a daemon using
            // this very registry, so its missing row means its create or
            // respawn never committed (the daemon died between the spawn and
            // the row write); its caller already saw the create fail and nothing
            // will ever adopt it, so it is killed even when the registry has no
            // other active terminal (a first-ever create, say). Without a
            // readable creation time, a live worker is spared as before.
            // Dead leftover metadata is always removed.
            let alive = matches_start(meta.pid as i64, meta.started_at.map(|s| s as i64));
            // Process start times are whole seconds; so is the comparison.
            let spawned_for_this_registry = meta.started_at.zip(registry_born).is_some_and(|(started, born)| started >= born / 1000 * 1000);
            if known.is_empty() && alive && !spawned_for_this_registry {
                continue;
            }
            procs::kill_terminal(&[(meta.pty_pid.map(|p| p as i64), meta.pty_started_at.map(|s| s as i64))], &[(Some(meta.pid as i64), meta.started_at.map(|s| s as i64))]).await;
            disk::remove_worker_meta(&meta.id);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::Registry;

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, future)
    }

    /// A RUNNING row with the given worker and shell identities, and worker
    /// metadata built by `meta` from the terminal id.
    fn seed_terminal(worker: (i64, Option<i64>), shell: (Option<i64>, Option<i64>), meta: impl FnOnce(&str) -> Value) -> (Rc<Daemon>, Rc<Registry>, String) {
        let home = crate::layout::init_test_home();
        let registry = Rc::new(Registry::open(&home.join("readopt.db")).unwrap());
        let daemon = Daemon::new(registry.clone());
        let id = format!("readopt-{}", termbridge_common::paths::random_hex(4));
        let row = TerminalRow {
            id: id.clone(),
            project_root: "/p".into(),
            project_root_key: "/p".into(),
            worktree_root: None,
            git_common_dir: None,
            name: id.clone(),
            shell: "zsh".into(),
            cwd: "/p".into(),
            status: state::RUNNING.into(),
            generation: 1,
            pid: shell.0,
            pid_started_at: shell.1,
            worker_pid: Some(worker.0),
            worker_started_at: worker.1,
            created_at: 1,
            last_output_at: None,
            exit_code: None,
            exit_signal: None,
            termination_reason: None,
            output_complete: None,
            unpersisted_bytes: None,
            latest_seq: 0,
            oldest_seq: 1,
        };
        daemon.states.mark_created(&row, None).unwrap();
        let path = crate::layout::worker_meta_path(&id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, meta(&id).to_string()).unwrap();
        (daemon, registry, id)
    }

    /// A RUNNING row whose registry identity is this test process, so the
    /// worker reads as alive while its metadata decides how reconnect fails.
    /// No pty pid: giving up must never signal a real process.
    fn stuck_terminal(meta_started_at: Option<u64>) -> (Rc<Daemon>, Rc<Registry>, String) {
        let me = std::process::id();
        // Nothing listens on the pipe, so even a matching identity cannot be adopted.
        seed_terminal((me as i64, None), (None, None), |id| {
            json!({
                "id": id, "generation": 1, "pid": me, "startedAt": meta_started_at,
                "pipe": crate::layout::worker_pipe_name(id, 1).unwrap().display().to_string(),
                "ptyPid": null, "ptyStartedAt": null, "encoding": "utf-8", "shellKind": "zsh"
            })
        })
    }

    /// A `sleep` in its own process group, standing in for a worker or a shell.
    fn sleeper() -> (std::process::Child, i64, i64) {
        use std::os::unix::process::CommandExt;
        let mut child = std::process::Command::new("/bin/sleep").arg("120").process_group(0).spawn().unwrap();
        let pid = child.id() as i64;
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < deadline {
            if let Some(started) = procs::start_time(pid) {
                return (child, pid, started);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let _ = child.kill();
        let _ = child.wait();
        panic!("no start time for {pid}");
    }

    fn status(registry: &Registry, id: &str) -> String {
        registry.get(id).unwrap().status
    }

    #[test]
    fn readopt_delay_doubles_from_the_heartbeat_up_to_the_cap() {
        assert_eq!(readopt_delay_ms(0), HEARTBEAT_MS);
        assert_eq!(readopt_delay_ms(1), HEARTBEAT_MS);
        assert_eq!(readopt_delay_ms(2), 2 * HEARTBEAT_MS);
        assert_eq!(readopt_delay_ms(4), 8 * HEARTBEAT_MS);
        assert_eq!(readopt_delay_ms(7), 64 * HEARTBEAT_MS);
        assert_eq!(readopt_delay_ms(8), READOPT_MAX_DELAY_MS);
        assert_eq!(readopt_delay_ms(u32::MAX), READOPT_MAX_DELAY_MS, "no shift overflow");
    }

    #[test]
    fn a_refused_readopt_backs_off_and_then_marks_the_terminal_lost() {
        // A reused pid: the meta's start time is not the running process's.
        let (daemon, registry, id) = stuck_terminal(Some(1));
        block_on(async {
            for round in 1..READOPT_GIVE_UP_AFTER {
                let before = termbridge_common::util::now_ms();
                daemon.readopt_pending(u64::MAX).await;
                let stats = daemon.connection_diagnostics(&id);
                assert_eq!(stats.consecutive_failures, round);
                assert_eq!(stats.last_refusal, Some("identity_mismatch"));
                assert!(stats.retry_at >= before + readopt_delay_ms(round), "round {round} must back off");
                assert_eq!(status(&registry, &id), state::RUNNING, "round {round} gives up too early");

                // Before retry_at the beat leaves the terminal alone.
                let attempts = stats.attempts;
                daemon.readopt_pending(termbridge_common::util::now_ms()).await;
                assert_eq!(daemon.connection_diagnostics(&id).attempts, attempts, "round {round} retried inside its backoff");
            }
            daemon.readopt_pending(u64::MAX).await;
            assert_eq!(status(&registry, &id), state::LOST);
            assert!(disk::read_worker_meta(&id).is_none(), "the stale meta is removed with the terminal");
            assert!(registry.list_active().iter().all(|row| row.id != id), "a LOST terminal leaves the readopt set");
        });
        registry.close();
    }

    #[test]
    fn an_unreachable_live_worker_ends_detached_and_keeps_a_capped_retry() {
        // The identity matches, but nothing answers on the pipe.
        let (daemon, registry, id) = stuck_terminal(None);
        block_on(async {
            for _ in 1..READOPT_GIVE_UP_AFTER {
                daemon.readopt_pending(u64::MAX).await;
                assert_eq!(status(&registry, &id), state::RUNNING);
            }
            daemon.readopt_pending(u64::MAX).await;
            let stats = daemon.connection_diagnostics(&id);
            assert_eq!(stats.last_refusal, None, "the pipe was refused at connect, not before");
            assert_eq!(status(&registry, &id), state::DETACHED);
            assert!(disk::read_worker_meta(&id).is_some(), "a live worker's meta is kept for a later readopt");

            let before = termbridge_common::util::now_ms();
            daemon.readopt_pending(u64::MAX).await;
            let stats = daemon.connection_diagnostics(&id);
            assert_eq!(stats.consecutive_failures, READOPT_GIVE_UP_AFTER + 1, "a DETACHED terminal is still retried");
            assert!(stats.retry_at >= before + READOPT_MAX_DELAY_MS);
            assert_eq!(status(&registry, &id), state::DETACHED);
        });
        registry.close();
    }

    #[test]
    fn a_live_worker_on_another_socket_ends_detached_and_is_never_signalled() {
        // The socket directory now resolves elsewhere than when the worker
        // started (XDG_RUNTIME_DIR changed, or /tmp/termbridge-<uid> became
        // unusable), so the metadata's pipe is refused. Worker and shell are alive.
        let (mut worker, worker_pid, worker_started) = sleeper();
        let (mut shell, shell_pid, shell_started) = sleeper();
        let (daemon, registry, id) = seed_terminal((worker_pid, Some(worker_started)), (Some(shell_pid), Some(shell_started)), |id| {
            json!({
                "id": id, "generation": 1, "pid": worker_pid, "startedAt": worker_started,
                "pipe": "/nonexistent/termbridge-elsewhere/worker.sock",
                "ptyPid": shell_pid, "ptyStartedAt": shell_started, "encoding": "utf-8", "shellKind": "zsh"
            })
        });
        block_on(async {
            // A client polling inspect or attach reconnects in the foreground:
            // recorded, but it never counts toward giving up.
            let row = registry.get(&id).unwrap();
            for _ in 0..2 * READOPT_GIVE_UP_AFTER {
                assert!(!daemon.reconnect(&row).await);
            }
            let stats = daemon.connection_diagnostics(&id);
            assert_eq!(stats.last_refusal, Some("pipe_mismatch"));
            assert_eq!(stats.consecutive_failures, 0, "foreground reconnects inflated the readopt failure count");
            assert_eq!(stats.attempts, 2 * READOPT_GIVE_UP_AFTER as u64);
            assert_eq!(status(&registry, &id), state::RUNNING);

            for _ in 0..READOPT_GIVE_UP_AFTER {
                daemon.readopt_pending(u64::MAX).await;
            }
            assert_eq!(daemon.connection_diagnostics(&id).consecutive_failures, READOPT_GIVE_UP_AFTER);
            assert_eq!(status(&registry, &id), state::DETACHED);
            assert!(disk::read_worker_meta(&id).is_some(), "a live worker's meta is kept for a later readopt");

            daemon.readopt_pending(u64::MAX).await;
            assert_eq!(status(&registry, &id), state::DETACHED, "a DETACHED terminal is retried, not reaped");
        });
        // kill_tree's grace is asynchronous; give a stray signal time to land.
        std::thread::sleep(Duration::from_millis(300));
        assert!(procs::matches_start_strict(worker_pid, Some(worker_started)), "giving up signalled the live worker");
        assert!(procs::matches_start_strict(shell_pid, Some(shell_started)), "giving up killed the live shell");
        registry.close();
        for child in [&mut worker, &mut shell] {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn a_respawned_generation_does_not_inherit_reconnect_failures() {
        let (daemon, registry, id) = stuck_terminal(None);
        block_on(async {
            for _ in 0..READOPT_GIVE_UP_AFTER {
                daemon.readopt_pending(u64::MAX).await;
            }
            assert_eq!(daemon.connection_diagnostics(&id).consecutive_failures, READOPT_GIVE_UP_AFTER);
            assert_eq!(status(&registry, &id), state::DETACHED);

            assert!(daemon.states.mark_respawned(&id, 2, &[], None).unwrap());
            let fresh = daemon.connection_diagnostics(&id);
            assert_eq!(fresh.generation, 2);
            assert_eq!((fresh.attempts, fresh.consecutive_failures, fresh.retry_at), (0, 0, 0), "generation 2 must start with a fresh budget");
            // Generation 1's row is stale now: reconnecting it does nothing.
            let mut stale = registry.get(&id).unwrap();
            stale.generation = 1;
            assert!(!daemon.reconnect(&stale).await);
            assert_eq!(daemon.connection_diagnostics(&id).attempts, 0);
        });
        registry.close();
    }

    #[test]
    fn a_handshake_identity_change_fails_adoption_and_closes_the_socket() {
        use termbridge_common::protocol::{encode_frame, FrameParser};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::UnixListener;
        for (mismatch, fail_ping) in [("pid", 1), ("generation", 1), ("pid", 2), ("generation", 2)] {
            let (daemon, registry, id) = stuck_terminal(None);
            block_on(async {
                let meta = disk::read_worker_meta(&id).unwrap();
                let _ = std::fs::remove_file(&meta.pipe);
                let listener = UnixListener::bind(&meta.pipe).unwrap();
                let server = tokio::task::spawn_local(async move {
                    let (mut stream, _) = listener.accept().await.unwrap();
                    let mut parser = FrameParser::default();
                    let mut buf = [0u8; 4096];
                    let mut pings = 0;
                    loop {
                        let n = stream.read(&mut buf).await.unwrap();
                        if n == 0 { break; }
                        for request in parser.push(&buf[..n]).unwrap() {
                            pings += 1;
                            let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "result": {
                                "pid": meta.pid + u64::from(mismatch == "pid" && pings == fail_ping),
                                "generation": 1 + u64::from(mismatch == "generation" && pings == fail_ping),
                                "protocol_version": termbridge_common::contract::WORKER_PROTOCOL_VERSION
                            }});
                            stream.write_all(&encode_frame(&reply)).await.unwrap();
                        }
                    }
                });
                assert!(!daemon.reconnect(&registry.get(&id).unwrap()).await);
                let stats = daemon.connection_diagnostics(&id);
                assert!(stats.last_error.as_deref().is_some_and(|e| e.contains(&format!("{mismatch} mismatch"))), "{mismatch} at ping {fail_ping}: {:?}", stats.last_error);
                assert!(!daemon.has_live(&id), "{mismatch} at ping {fail_ping} left the impostor published");
                // The socket is closed, so the fake worker's read loop ends.
                tokio::time::timeout(Duration::from_secs(2), server).await.unwrap().unwrap();
                let _ = std::fs::remove_file(&meta.pipe);
            });
            registry.close();
        }
    }

    /// Waits (on the test's event loop, so tokio can reap its child) until none
    /// of `pids` runs; a zombie has no start time and does not count.
    async fn all_gone(pids: &[i64], ms: u64) -> bool {
        let deadline = std::time::Instant::now() + Duration::from_millis(ms);
        loop {
            if pids.iter().all(|pid| !procs::exists(*pid) || procs::start_time(*pid).is_none()) {
                return true;
            }
            if std::time::Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn kill_all(pids: &[i64]) {
        for pid in pids {
            unsafe { libc::kill(*pid as i32, libc::SIGKILL) };
        }
    }

    #[test]
    fn a_failed_spawn_kills_a_worker_that_never_wrote_its_metadata() {
        use std::os::unix::fs::PermissionsExt;
        let home = crate::layout::init_test_home();
        let registry = Rc::new(Registry::open(&home.join("spawn.db")).unwrap());
        let daemon = Daemon::new(registry.clone());
        // A worker that runs (with a child of its own, standing in for the
        // shell) but never writes metadata or answers on its socket.
        let pid_file = home.join("silent-worker.pids");
        let script = home.join("silent-worker.sh");
        std::fs::write(&script, format!("#!/bin/sh\n/bin/sleep 120 &\necho $! >> '{0}'\necho $$ >> '{0}'\nexec /bin/sleep 120\n", pid_file.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        spawn::TEST_WORKER_PROGRAM.with(|p| *p.borrow_mut() = Some(script.clone()));
        let id = format!("silent-{}", termbridge_common::paths::random_hex(4));
        let pids = block_on(async {
            let input = SpawnInput { id: id.clone(), generation: 1, cwd: home.display().to_string(), cols: 80, rows: 24, command: Some("echo started".into()), keep_awake: None, env: None };
            let outcome = daemon.start_worker(input).await.unwrap();
            assert!(matches!(outcome, StartOutcome::Failed(_)), "the handshake cannot succeed");
            let pids: Vec<i64> = std::fs::read_to_string(&pid_file).unwrap_or_default().lines().filter_map(|l| l.trim().parse().ok()).collect();
            assert_eq!(pids.len(), 2, "the stand-in worker did not start");
            let gone = all_gone(&pids, 5000).await;
            if !gone {
                kill_all(&pids);
            }
            assert!(gone, "a failed spawn left its worker or the worker's child running");
            pids
        });
        spawn::TEST_WORKER_PROGRAM.with(|p| *p.borrow_mut() = None);
        assert!(daemon.spawned.borrow().is_empty() && daemon.spawning.borrow().is_empty());
        assert!(!crate::layout::worker_boot_path(&id).exists(), "the boot file is discarded");
        kill_all(&pids);
        registry.close();
    }

    fn publish(daemon: &Daemon, id: &str, generation: u64, client: &Rc<WorkerClient>) {
        let me = std::process::id() as i64;
        daemon.live.borrow_mut().insert(
            id.to_string(),
            Rc::new(LiveWorker {
                id: id.to_string(),
                generation,
                client: client.clone(),
                worker_pid: me,
                worker_started_at: procs::start_time(me),
                encoding: "utf-8".into(),
                shell_kind: "zsh".into(),
                heartbeat_misses: std::cell::Cell::new(0),
                body_subscribed: std::cell::Cell::new(false),
                protocol_version: 1,
                capabilities: Vec::new(),
                worker_build_id: None,
                config_pushed: std::cell::RefCell::new(None),
            }),
        );
    }

    #[test]
    fn a_failure_on_an_old_connection_leaves_the_newer_one_alone() {
        let (daemon, registry, id) = stuck_terminal(None);
        block_on(async {
            let pipe = crate::layout::worker_pipe_name(&id, 1).unwrap();
            let old = WorkerClient::new(&pipe);
            let newer = WorkerClient::new(&pipe);
            // A slow inspect on `old` timed out; meanwhile a reconnect published `newer`.
            publish(&daemon, &id, 1, &newer);
            daemon.handle_connection_lost(&id, Some(&old)).await;
            assert!(daemon.live(&id).is_some_and(|live| Rc::ptr_eq(&live.client, &newer)), "a stale failure dropped the healthy connection");
            // A caller that found no connection at all does not drop one that appeared since.
            daemon.handle_connection_lost(&id, None).await;
            assert!(daemon.live(&id).is_some_and(|live| Rc::ptr_eq(&live.client, &newer)));
            assert_eq!(status(&registry, &id), state::RUNNING);
            // The failing connection itself is still dropped.
            daemon.handle_connection_lost(&id, Some(&newer)).await;
            assert!(daemon.live(&id).is_none_or(|live| !Rc::ptr_eq(&live.client, &newer)));
        });
        registry.close();
    }

    /// A stand-in worker on `pipe` that answers every ping as `pid`/`generation`,
    /// slowly enough for a second adopter to race the first. Counts connections.
    fn fake_worker(pipe: &std::path::Path, pid: u64, generation: u64) -> (Rc<std::cell::Cell<u32>>, tokio::task::JoinHandle<()>) {
        use termbridge_common::protocol::{encode_frame, FrameParser};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let _ = std::fs::remove_file(pipe);
        let listener = tokio::net::UnixListener::bind(pipe).unwrap();
        let connections = Rc::new(std::cell::Cell::new(0u32));
        let counter = connections.clone();
        let server = tokio::task::spawn_local(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else { return };
                counter.set(counter.get() + 1);
                tokio::task::spawn_local(async move {
                    let mut parser = FrameParser::default();
                    let mut buf = [0u8; 4096];
                    loop {
                        let Ok(n) = stream.read(&mut buf).await else { return };
                        if n == 0 { return; }
                        for request in parser.push(&buf[..n]).unwrap_or_default() {
                            tokio::time::sleep(Duration::from_millis(30)).await;
                            let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "pid": pid, "generation": generation, "protocol_version": termbridge_common::contract::WORKER_PROTOCOL_VERSION } });
                            if stream.write_all(&encode_frame(&reply)).await.is_err() { return; }
                        }
                    }
                });
            }
        });
        (connections, server)
    }

    #[test]
    fn a_create_adopt_is_the_reconnect_flight_so_a_racing_readopt_cannot_close_it() {
        let (daemon, registry, id) = stuck_terminal(None);
        block_on(async {
            let meta = disk::read_worker_meta(&id).unwrap();
            let (connections, server) = fake_worker(Path::new(&meta.pipe), meta.pid, 1);
            let row = registry.get(&id).unwrap();
            // The row is RUNNING (create just recorded it) while create adopts;
            // a heartbeat readopt or an inspect by name reconnects at once.
            let (adopted, raced) = tokio::join!(daemon.adopt_started(&id, 1, &meta), daemon.reconnect(&row));
            assert_eq!(adopted, Ok(()), "the create's own adopt failed");
            assert!(raced, "the racing reconnect shares the create's result");
            assert_eq!(connections.get(), 1, "the racing reconnect opened a second connection");
            assert!(daemon.has_live(&id));
            assert!(daemon.reconnect_in_flight.borrow().is_empty());
            daemon.forget_live(&id);
            server.abort();
            let _ = std::fs::remove_file(&meta.pipe);
        });
        registry.close();
    }

    /// A pid with a start time that no longer runs.
    fn dead_process() -> (i64, i64) {
        let (mut child, pid, started) = sleeper();
        let _ = child.kill();
        let _ = child.wait();
        (pid, started)
    }

    fn write_exit(id: &str, generation: u64, exit_code: i64) {
        let path = crate::layout::exit_file_path(id, generation);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, json!({ "id": id, "generation": generation, "exit_code": exit_code, "exit_signal": null, "termination_reason": "exit", "output_complete": true, "unpersisted_bytes": 0 }).to_string()).unwrap();
    }

    #[test]
    fn recovery_reaps_an_unrecorded_respawn_and_settles_the_row() {
        // The daemon died mid-respawn: generation 1's worker was stopped, the
        // generation-2 worker wrote its metadata, and the row never moved on.
        let (worker_one, worker_one_started) = dead_process();
        let (mut worker_two, worker_two_pid, worker_two_started) = sleeper();
        let (mut shell_two, shell_two_pid, shell_two_started) = sleeper();
        let (daemon, registry, id) = seed_terminal((worker_one, Some(worker_one_started)), (None, None), |id| {
            json!({
                "id": id, "generation": 2, "pid": worker_two_pid, "startedAt": worker_two_started,
                "pipe": crate::layout::worker_pipe_name(id, 2).unwrap().display().to_string(),
                "ptyPid": shell_two_pid, "ptyStartedAt": shell_two_started, "encoding": "utf-8", "shellKind": "zsh"
            })
        });
        ORPHAN_SCOPE.with(|scope| *scope.borrow_mut() = Some(id.clone()));
        block_on(async {
            daemon.recover().await;
            assert_eq!(status(&registry, &id), state::LOST, "a row whose own worker is dead must not stay DETACHED");
            assert!(disk::read_worker_meta(&id).is_none());
            assert!(all_gone(&[worker_two_pid, shell_two_pid], 5000).await, "the unregistered generation-2 worker kept running");
        });
        for child in [&mut worker_two, &mut shell_two] {
            let _ = child.kill();
            let _ = child.wait();
        }
        registry.close();
    }

    #[test]
    fn stopping_a_terminal_whose_worker_is_gone_settles_it_from_the_exit_record() {
        for (force, exit_record) in [(false, true), (false, false), (true, true), (true, false)] {
            let (worker, worker_started) = dead_process();
            let (daemon, registry, id) = seed_terminal((worker, Some(worker_started)), (None, None), |id| {
                json!({
                    "id": id, "generation": 1, "pid": worker, "startedAt": worker_started,
                    "pipe": crate::layout::worker_pipe_name(id, 1).unwrap().display().to_string(),
                    "ptyPid": null, "ptyStartedAt": null, "encoding": "utf-8", "shellKind": "zsh"
                })
            });
            if exit_record {
                write_exit(&id, 1, 7);
            }
            block_on(async {
                let reply = daemon.stop(&id, 1, force, Some("tester"), None).await.unwrap();
                let row = registry.get(&id).unwrap();
                let case = format!("force={force} exit_record={exit_record}: {reply}");
                assert!(crate::results::is_ok(&reply), "{case}");
                assert_eq!(reply["status"].as_str(), Some(row.status.as_str()), "the reply must state the settled status: {case}");
                assert_ne!(row.status, state::RUNNING, "{case}");
                if exit_record {
                    assert_eq!(row.status, state::EXITED, "{case}");
                    assert_eq!(row.exit_code, Some(7), "the exit record's code, not unknown: {case}");
                    assert_eq!(row.termination_reason.as_deref(), Some("exit"), "{case}");
                } else if !force {
                    assert_eq!(row.status, state::LOST, "{case}");
                }
            });
            registry.close();
        }
    }

    #[test]
    fn a_pid_without_a_known_start_time_is_neither_signalled_nor_waited_for() {
        // The same rule kill_terminal signals by: an identity that cannot be
        // confirmed is not ours. It used to count as owned, so shutdown waited
        // for a process it would never kill and failed "could not confirm".
        let (mut stranger, pid, started) = sleeper();
        assert!(!procs::matches_start_strict(pid, None));
        assert!(procs::matches_start_strict(pid, Some(started)));
        let (daemon, registry, id) = seed_terminal((pid, None), (Some(pid), None), |id| {
            json!({
                "id": id, "generation": 1, "pid": pid, "startedAt": null,
                "pipe": crate::layout::worker_pipe_name(id, 1).unwrap().display().to_string(),
                "ptyPid": pid, "ptyStartedAt": null, "encoding": "utf-8", "shellKind": "zsh"
            })
        });
        block_on(async {
            let started_at = std::time::Instant::now();
            let reply = daemon.shutdown_worker(&id, Some(1)).await;
            assert!(reply.is_ok(), "an unconfirmable pid must not block shutdown: {reply:?}");
            assert!(started_at.elapsed() < Duration::from_millis(1400), "it must not wait for a process it will not kill");
        });
        assert!(procs::exists(pid), "a pid whose identity is unknown must never be signalled");
        let _ = stranger.kill();
        let _ = stranger.wait();
        registry.close();
    }

    fn write_meta(id: &str, worker: (i64, i64)) {
        let path = crate::layout::worker_meta_path(id);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let meta = json!({
            "id": id, "generation": 1, "pid": worker.0, "startedAt": worker.1,
            "pipe": crate::layout::worker_pipe_name(id, 1).unwrap().display().to_string(),
            "ptyPid": null, "ptyStartedAt": null, "encoding": "utf-8", "shellKind": "zsh"
        });
        std::fs::write(&path, meta.to_string()).unwrap();
    }

    #[test]
    fn an_interrupted_first_create_does_not_leave_its_worker_running() {
        let home = crate::layout::init_test_home();
        let registry = Rc::new(Registry::open(&home.join("first-create.db")).unwrap());
        assert!(registry.list_active().is_empty());
        // Spawned by a daemon using this registry, which died before the row write.
        std::thread::sleep(Duration::from_millis(20));
        let (mut worker, pid, started) = sleeper();
        let id = format!("interrupted-{}", termbridge_common::paths::random_hex(4));
        ORPHAN_SCOPE.with(|scope| *scope.borrow_mut() = Some(id.clone()));
        write_meta(&id, (pid, started));
        let daemon = Daemon::new(registry.clone());
        block_on(async {
            daemon.sweep_orphans().await;
            assert!(all_gone(&[pid], 5000).await, "the orphan of an interrupted first create kept running");
        });
        assert!(disk::read_worker_meta(&id).is_none());
        let _ = worker.kill();
        let _ = worker.wait();
        registry.close();
    }

    #[test]
    fn workers_older_than_a_reset_registry_are_spared() {
        let (mut worker, pid, started) = sleeper();
        // Start times have one-second resolution.
        std::thread::sleep(Duration::from_millis(1100));
        let home = crate::layout::init_test_home();
        // The registry was recreated after this worker started.
        let registry = Rc::new(Registry::open(&home.join("reset.db")).unwrap());
        let id = format!("pre-reset-{}", termbridge_common::paths::random_hex(4));
        ORPHAN_SCOPE.with(|scope| *scope.borrow_mut() = Some(id.clone()));
        write_meta(&id, (pid, started));
        let daemon = Daemon::new(registry.clone());
        block_on(async { daemon.sweep_orphans().await });
        std::thread::sleep(Duration::from_millis(300));
        assert!(procs::matches_start_strict(pid, Some(started)), "a worker from before the registry reset was killed");
        assert!(disk::read_worker_meta(&id).is_some());
        disk::remove_worker_meta(&id);
        let _ = worker.kill();
        let _ = worker.wait();
        registry.close();
    }

    #[test]
    fn diagnostic_errors_keep_the_concrete_cause() {
        let message = "connect /tmp/worker.sock: Connection refused (os error 61)";
        assert_eq!(classify_error(message), json!({ "name": "Error", "code": "error", "message": message }));
        assert_eq!(classify_error("worker RPC timeout")["code"], "timeout");
    }


    /// A shutdown that cancels startup recovery mid-handshake must release
    /// the flight's waiters and close the socket the abandoned client opened.
    #[test]
    fn cancelling_recovery_releases_waiters_and_the_unpublished_socket() {
        use tokio::io::AsyncReadExt;
        use tokio::net::UnixListener;
        let (daemon, registry, id) = stuck_terminal(None);
        block_on(async {
            let row = registry.get(&id).unwrap();
            let meta = disk::read_worker_meta(&id).unwrap();
            let listener = UnixListener::bind(&meta.pipe).unwrap();
            let attempting = daemon.clone();
            let task = tokio::task::spawn_local(async move { attempting.reconnect(&row).await });
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            assert!(stream.read(&mut buf).await.unwrap() > 0, "recovery must reach the handshake");
            let flight = daemon.reconnect_in_flight.borrow().get(&id).unwrap().clone();
            task.abort();
            assert!(task.await.unwrap_err().is_cancelled());
            let waited = tokio::time::timeout(Duration::from_secs(2), flight.wait()).await;
            assert!(waited.is_ok(), "waiters on a cancelled reconnect flight must be released");
            assert!(!waited.unwrap());
            assert!(daemon.reconnect_in_flight.borrow().is_empty(), "the cancelled flight must be removed from reconnect_in_flight");
            assert!(!daemon.has_live(&id));
            let closed = tokio::time::timeout(Duration::from_secs(1), stream.read(&mut buf)).await;
            assert!(closed.is_ok(), "the handshake socket must be closed when the reconnect is cancelled");
            assert_eq!(closed.unwrap().unwrap(), 0);
            let _ = std::fs::remove_file(&meta.pipe);
        });
        registry.close();
    }
}
