//! termbridged: the TermBridge daemon (formerly apps/daemon/main.ts, removed in S2). One process per
//! user owns the registry, supervises detached workers and serves clients.

mod activity;
mod config;
mod daemon;
mod disk;
mod doctor;
mod features;
mod ipc;
mod journal;
mod layout;
mod leases;
mod params;
mod owned_files;
mod procs;
mod read_format;
mod registry;
mod results;
mod scope;
mod sessions;
mod spawn;
mod state;
mod supervisor;
mod tasks;
mod util;
mod worker_client;

use std::cell::RefCell;
use std::io::{IsTerminal, Write};
use std::path::Path;
use std::rc::Rc;
use std::time::Duration;

use serde_json::{json, Value};
use termbridge_common::diag;
use termbridge_common::protocol::{encode_frame, FrameParser};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use crate::daemon::{Daemon, BUILD_ID};
use crate::registry::Registry;

const MAX_DAEMON_LOG_BYTES: u64 = 2 * 1024 * 1024;
const RETENTION_SWEEP_MS: u64 = 60 * 1000;
const STATE_ROOT_WATCH_MS: u64 = 1000;

pub fn log(message: &str) {
    let line = format!("{} {message}\n", leases::iso(util::now_ms()));
    let file = layout::daemon_log_path();
    if std::fs::metadata(&file).is_ok_and(|m| m.len() >= MAX_DAEMON_LOG_BYTES) {
        let mut rotated = file.as_os_str().to_os_string();
        rotated.push(".1");
        let _ = std::fs::remove_file(&rotated);
        let _ = std::fs::rename(&file, &rotated);
    }
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(mut handle) = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&file) {
        let _ = handle.write_all(line.as_bytes());
        termbridge_common::paths::restrict_to_current_user(&file);
    }
    if std::io::stdout().is_terminal() {
        let _ = std::io::stderr().write_all(line.as_bytes());
    }
}

fn print_json(value: Value) {
    let mut out = std::io::stdout();
    let _ = writeln!(out, "{value}");
    let _ = out.flush();
}

fn launchd() -> bool {
    std::env::var("TERMBRIDGE_LAUNCHD").is_ok_and(|v| v == "1")
}

/// A write transaction on run/daemon-lock.sqlite held for the process lifetime.
fn acquire_instance_lock() -> Result<Option<rusqlite::Connection>, String> {
    let file = layout::state_root().join("run").join("daemon-lock.sqlite");
    if let Some(parent) = file.parent() {
        termbridge_common::paths::ensure_private_dir(parent).map_err(|e| e.to_string())?;
    }
    let db = rusqlite::Connection::open(&file).map_err(|e| e.to_string())?;
    layout::restrict_sqlite(&file);
    let locked = db.execute_batch("PRAGMA busy_timeout = 100").and_then(|_| db.execute_batch("BEGIN IMMEDIATE"));
    match locked {
        Ok(()) => Ok(Some(db)),
        Err(rusqlite::Error::SqliteFailure(error, _)) if error.code == rusqlite::ErrorCode::DatabaseBusy || error.code == rusqlite::ErrorCode::DatabaseLocked => Ok(None),
        Err(error) if error.to_string().contains("database is locked") => Ok(None),
        Err(error) => Err(error.to_string()),
    }
}

/// One authenticated request to whichever daemon owns the socket.
async fn peer_request(method: &str, timeout_ms: u64) -> Option<Value> {
    let pipe = layout::pipe_name_for_user().ok()?;
    let exchange = async {
        let mut stream = tokio::net::UnixStream::connect(&pipe).await.ok()?;
        let token = termbridge_common::paths::read_or_create_token(&layout::token_path()).ok()?;
        let frame = encode_frame(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": {}, "auth": token }));
        stream.write_all(&frame).await.ok()?;
        let mut parser = FrameParser::default();
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            let n = stream.read(&mut buf).await.ok()?;
            if n == 0 {
                return None;
            }
            for message in parser.push(&buf[..n]).ok()? {
                if message.get("id") == Some(&json!(1)) {
                    return Some(message);
                }
            }
        }
    };
    tokio::time::timeout(Duration::from_millis(timeout_ms), exchange).await.ok().flatten()
}

async fn daemon_already_responding() -> bool {
    peer_request("ping", 1500).await.is_some_and(|reply| reply["result"]["ok"] == Value::Bool(true))
}

fn read_pid_file() -> Option<(i64, Option<i64>)> {
    let raw: Value = serde_json::from_str(&std::fs::read_to_string(layout::pid_path()).ok()?).ok()?;
    let pid = raw["pid"].as_i64().filter(|p| *p != 0)?;
    Some((pid, raw["startedAt"].as_f64().map(|s| s as i64)))
}

fn write_pid_file(pid: u32, started_at: i64, pipe: &Path) {
    let _ = layout::ensure_state_dirs();
    let text = format!("{}\n", json!({ "pid": pid, "startedAt": started_at, "pipe": pipe.display().to_string() }));
    let _ = termbridge_common::paths::atomic_write(&layout::pid_path(), text.as_bytes(), false);
}

async fn wait_for_pid_exit(pid: i64, started_at: Option<i64>, ms: u64) {
    let deadline = std::time::Instant::now() + Duration::from_millis(ms);
    while std::time::Instant::now() < deadline {
        if !procs::exists(pid) {
            return;
        }
        if started_at.is_some() && !procs::matches_start_strict(pid, started_at) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

async fn request_peer_shutdown() {
    let peer = read_pid_file();
    let _ = peer_request("daemon.shutdown", 8000).await;
    if let Some((pid, started_at)) = peer {
        wait_for_pid_exit(pid, started_at, 10_000).await;
    }
}

fn truncate_file(file: &Path) {
    use std::os::unix::fs::OpenOptionsExt;
    if std::fs::OpenOptions::new().create(true).write(true).truncate(true).mode(0o600).open(file).is_ok() {
        termbridge_common::paths::restrict_to_current_user(file);
    }
}

fn maybe_stop_crash_loop() {
    if !launchd() {
        return;
    }
    let marker = layout::state_root().join("run").join("starts.json");
    let now = util::now_ms() as f64;
    let mut times: Vec<f64> = std::fs::read_to_string(&marker).ok().and_then(|t| serde_json::from_str::<Vec<f64>>(&t).ok()).unwrap_or_default();
    times.retain(|stamp| now - stamp < 60_000.0);
    times.push(now);
    if let Some(parent) = marker.parent() {
        let _ = termbridge_common::paths::ensure_private_dir(parent);
    }
    if std::fs::write(&marker, serde_json::to_string(&times).unwrap_or_default()).is_ok() {
        termbridge_common::paths::restrict_to_current_user(&marker);
    }
    if times.len() >= 6 {
        log("crash loop detected; exiting 0 so launchd stops restarting");
        std::process::exit(0);
    }
}

/// termbridged's exit status when it is sandboxed (EX_NOPERM). The CLI's
/// startDaemonAndWait (packages/ipc-client DAEMON_EXIT_SANDBOXED) maps it to
/// a message telling the user to start the daemon from an unsandboxed shell.
const EXIT_SANDBOXED: i32 = 77;

/// A sandbox profile is inherited across exec, so a daemon autostarted from a
/// sandboxed command (Codex exec, Claude Code's Bash sandbox) is sandboxed
/// too, and every worker refuses it as a peer: each create would fail after
/// the handshake timeout with nothing but "worker closed". Refuse to start
/// instead, before taking the instance lock or creating anything. The log
/// line is best effort: it is appended only to an existing state tree, and
/// the sandbox may deny even that.
fn refuse_to_run_sandboxed() {
    if !termbridge_common::peer::current_process_sandboxed() {
        return;
    }
    let message = "termbridged refuses to run inside a sandbox (it was started from a sandboxed process, such as a command Codex or Claude Code runs in its sandbox): workers would refuse it. Start it from an unsandboxed terminal with `termbridge daemon start`, or let the TermBridge MCP server start it.";
    let line = format!("{} {message}\n", leases::iso(util::now_ms()));
    let file = layout::daemon_log_path();
    if file.parent().is_some_and(Path::is_dir) {
        use std::os::unix::fs::OpenOptionsExt;
        if let Ok(mut handle) = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&file) {
            let _ = handle.write_all(line.as_bytes());
        }
    }
    let _ = std::io::stderr().write_all(line.as_bytes());
    std::process::exit(EXIT_SANDBOXED);
}

fn install_panic_hook() {
    std::panic::set_hook(Box::new(|info| {
        let location = info.location().map(|l| format!(" at {}:{}", l.file(), l.line())).unwrap_or_default();
        let payload = info.payload().downcast_ref::<&str>().map(|s| s.to_string()).or_else(|| info.payload().downcast_ref::<String>().cloned()).unwrap_or_default();
        log(&format!("uncaught panic {payload}{location}"));
        diag::record("daemon_error", json!({ "pid": std::process::id(), "phase": "uncaught", "error": { "name": "Error", "code": "panic" }, "daemon_impl": "rust" }));
        // State may be half-updated (a terminal lock held, a reconnect flight
        // never finished), so a panic is not caught per request: exit and let
        // launchd restart a clean daemon that re-adopts the workers. Workers are
        // detached and wait up to their orphan grace (24 h by default) for that,
        // including when the crash-loop guard has stopped launchd restarting.
        std::process::exit(1);
    }));
}

async fn run() -> Result<(), String> {
    // Read once here: if getcwd is going to block on a TCC prompt it blocks a
    // daemon that has not yet claimed the socket, not one that clients trust.
    let _ = daemon::startup_cwd();
    layout::ensure_state_dirs().map_err(|e| e.to_string())?;
    layout::lock_down_state_tree();
    diag::init(layout::diagnostics_path());
    let mut lock = acquire_instance_lock()?;
    if lock.is_none() && launchd() && daemon_already_responding().await {
        request_peer_shutdown().await;
        let deadline = std::time::Instant::now() + Duration::from_millis(8000);
        while lock.is_none() && std::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(100)).await;
            lock = acquire_instance_lock()?;
        }
    }
    let Some(lock) = lock else {
        let responding = daemon_already_responding().await;
        print_json(json!({ "ok": responding, "already_running": true, "message": if responding { "Daemon already running" } else { "Daemon instance is busy; its lock is still held" } }));
        std::process::exit(if responding { 0 } else { 1 });
    };
    // Held until exit; the kernel releases it after a crash.
    std::mem::forget(lock);
    truncate_file(&layout::launch_agent_log_path());
    maybe_stop_crash_loop();
    let own_pid = std::process::id();
    if let Some((pid, started_at)) = read_pid_file().filter(|(pid, _)| *pid != own_pid as i64) {
        if procs::exists(pid) && procs::matches_start(pid, started_at) {
            if daemon_already_responding().await {
                if launchd() {
                    log(&format!("launchd taking over from pid={pid}"));
                    request_peer_shutdown().await;
                    wait_for_pid_exit(pid, started_at, 10_000).await;
                } else {
                    log(&format!("already running pid={pid}"));
                    print_json(json!({ "ok": true, "already_running": true, "pid": pid }));
                    std::process::exit(0);
                }
            }
            if procs::matches_start_strict(pid, started_at) {
                return Err(format!("Daemon pid={pid} is still alive; refusing to replace its socket"));
            }
        }
    }

    let registry = Rc::new(Registry::open(&layout::db_path())?);
    let daemon = Daemon::new(registry.clone());
    termbridge_common::paths::read_or_create_token(&layout::token_path()).map_err(|e| e.to_string())?;
    // Startup created everything; from here a deleted or replaced state root
    // is never recreated (no token, diagnostics or directories), the token
    // check fails closed, and the watch below ends this daemon.
    termbridge_common::paths::lock_state_root();
    daemon.start_heartbeat();
    daemon.start_features();

    let pipe = layout::pipe_name_for_user()?;
    let listener = match daemon.listen(&pipe) {
        Ok(listener) => listener,
        Err(error) => {
            if daemon_already_responding().await {
                if launchd() {
                    log("another daemon owns the pipe; launchd requesting shutdown then retrying");
                    request_peer_shutdown().await;
                    daemon.listen(&pipe).map_err(|_| error.to_string())?
                } else {
                    log("another daemon owns the pipe and answers ping");
                    print_json(json!({ "ok": true, "already_running": true }));
                    std::process::exit(0);
                }
            } else if ipc::remove_stale_socket(&pipe).await {
                daemon.listen(&pipe).map_err(|_| error.to_string())?
            } else {
                return Err(error.to_string());
            }
        }
    };
    // Every way to stop the daemon has a consumer before the first client is
    // served: startup recovery can take seconds per slow worker, and a
    // `daemon stop` or SIGTERM in that window must neither be acknowledged
    // and dropped nor kill the process without the shutdown below.
    let (request_tx, mut request_rx) = tokio::sync::mpsc::unbounded_channel::<(String, bool)>();
    {
        let tx = request_tx.clone();
        *daemon.shutdown_requested.borrow_mut() = Some(Rc::new(move |kill_workers: bool| {
            let _ = tx.send(("rpc".into(), kill_workers));
        }));
    }
    let root_watch = tokio::task::spawn_local(watch_state_root(request_tx.clone()));
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt()).map_err(|e| e.to_string())?;
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).map_err(|e| e.to_string())?;
    let shutdown = async {
        tokio::select! {
            _ = sigint.recv() => ("SIGINT".to_string(), false),
            _ = sigterm.recv() => ("SIGTERM".to_string(), false),
            request = request_rx.recv() => request.unwrap_or(("rpc".into(), false)),
        }
    };
    tokio::pin!(shutdown);
    let sweep = |daemon: Rc<Daemon>| async move {
        let result = daemon.sweep_logs().await;
        if result.deleted_dirs > 0 || result.deleted_segments > 0 {
            log(&format!("retention removed dirs={} segments={}", result.deleted_dirs, result.deleted_segments));
        }
    };

    daemon.serve(listener, &pipe);
    write_pid_file(own_pid, procs::start_time(own_pid as i64).unwrap_or(util::now_ms() as i64), &pipe);

    // A shutdown during recovery cancels it. Cancelling is safe: an abandoned
    // handshake closes its socket and releases anyone waiting on it, and the
    // shutdown below applies keep/kill to workers not yet adopted as well.
    let mut sweeper = None;
    let (reason, kill_workers) = tokio::select! {
        reason = &mut shutdown => reason,
        () = async {
            let recovered = daemon.recover().await;
            if recovered > 0 {
                log(&format!("reconnected {recovered} worker(s)"));
            }
            sweep(daemon.clone()).await;
        } => {
            sweeper = Some({
                let daemon = daemon.clone();
                tokio::task::spawn_local(async move {
                    let mut interval = tokio::time::interval(Duration::from_millis(RETENTION_SWEEP_MS));
                    interval.tick().await;
                    loop {
                        interval.tick().await;
                        sweep(daemon.clone()).await;
                    }
                })
            });
            log(&format!("termbridged {} listening on {} pid={own_pid} ppid={} impl=rust build={BUILD_ID}", termbridge_common::contract::PRODUCT_VERSION, pipe.display(), unsafe { libc::getppid() }));
            diag::record("daemon_start", json!({ "pid": own_pid, "version": termbridge_common::contract::PRODUCT_VERSION, "launchd": launchd(), "daemon_impl": "rust" }));
            print_json(json!({ "ok": true, "pid": own_pid, "pipe": pipe.display().to_string() }));
            shutdown.await
        }
    };
    log(&format!("shutdown {reason}{}", if kill_workers { " kill_workers" } else { "" }));
    diag::record("daemon_stop", json!({ "reason": reason, "kill_workers": kill_workers }));
    if let Some(sweeper) = sweeper {
        sweeper.abort();
    }
    root_watch.abort();
    daemon.disposing.set(true);
    daemon.flush_seq_updates();
    // In-flight creates never reached their caller; nothing they started may
    // outlive this daemon, whichever way it shuts down.
    let unconfirmed_spawns = daemon.cancel_spawns().await;
    let unconfirmed = if kill_workers { daemon.kill_all_workers().await } else { daemon.disconnect_all(); Vec::new() };
    if unconfirmed_spawns > 0 || !unconfirmed.is_empty() {
        log(&format!("shutdown could not confirm exit: {unconfirmed_spawns} spawned process(es), terminals {unconfirmed:?}"));
        diag::record("daemon_shutdown", json!({ "unconfirmed_spawns": unconfirmed_spawns, "unconfirmed_terminals": unconfirmed }));
    }
    daemon.close_ipc();
    let _ = std::fs::remove_file(&pipe);
    if let Some(hold) = std::env::var("TERMBRIDGE_SHUTDOWN_HOLD_MS").ok().and_then(|v| v.parse::<f64>().ok()).filter(|h| h.is_finite() && *h > 0.0) {
        tokio::time::sleep(Duration::from_millis(hold.min(30_000.0) as u64)).await;
    }
    let _ = registry.flush_audit();
    registry.close();
    std::process::exit(0);
}

/// The state root was deleted (`rm -rf`, `uninstall --purge` racing a
/// running daemon) or replaced: shut down instead of writing into unlinked
/// files. Only "not found" or a different directory counts, twice in a row,
/// so a transient stat error (EIO, EACCES) cannot end the daemon. Workers are
/// left alone: each one watches the same root and exits on its own when it is
/// really gone (home_gone), while a false alarm must never end the user's
/// shells. Exit status 0, so launchd's KeepAlive (SuccessfulExit false) does
/// not restart a daemon into the deleted tree.
async fn watch_state_root(shutdown: tokio::sync::mpsc::UnboundedSender<(String, bool)>) {
    let mut misses = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(STATE_ROOT_WATCH_MS)).await;
        let definitely_gone = match std::fs::metadata(layout::state_root()) {
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
            Ok(_) => !termbridge_common::paths::state_root_intact(),
        };
        if !definitely_gone {
            misses = 0;
            continue;
        }
        misses += 1;
        if misses >= 2 {
            let _ = std::io::stderr().write_all(format!("{} state root {} is gone or was replaced; shutting down\n", leases::iso(util::now_ms()), layout::state_root().display()).as_bytes());
            let _ = shutdown.send(("state_root_gone".into(), false));
            return;
        }
    }
}

thread_local! {
    static EXIT_CODE: RefCell<i32> = const { RefCell::new(0) };
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--build-id") {
        println!("{BUILD_ID}");
        return;
    }
    if args.iter().any(|a| a == "--version") {
        println!("termbridged {} (rust, build {BUILD_ID})", termbridge_common::contract::PRODUCT_VERSION);
        return;
    }
    unsafe {
        libc::umask(0o077);
    }
    termbridge_common::paths::init_state_root(&layout::resolve_state_root());
    refuse_to_run_sandboxed();
    install_panic_hook();
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
        Ok(runtime) => runtime,
        Err(error) => {
            log(&format!("fatal {error}"));
            std::process::exit(1);
        }
    };
    let local = tokio::task::LocalSet::new();
    let outcome = local.block_on(&runtime, run());
    if let Err(error) = outcome {
        log(&format!("fatal {error}"));
        EXIT_CODE.with(|c| *c.borrow_mut() = 1);
    }
    std::process::exit(EXIT_CODE.with(|c| *c.borrow()));
}
