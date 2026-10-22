//! TermBridge per-terminal worker (formerly apps/worker/main.ts, removed in
//! S2). It implements packages/worker-protocol: the daemon spawns it with a
//! boot file, talks to it over a framed JSON-RPC socket, and reads the journal,
//! checkpoint, exit and meta files it writes.

mod boot;
mod lifecycle;
mod pty;
mod pump;
mod rpc;
mod runs;
mod screen;
mod wire;
mod worker;

pub use termbridge_common::{contract, diag, paths, procs, protocol, store, util};

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::os::unix::fs::PermissionsExt;
use std::rc::Rc;
use std::sync::atomic::Ordering;

use serde_json::json;
use termbridge_common::log_line;
use tokio::io::unix::AsyncFd;

use crate::worker::{Worker, WorkerParts, DEGRADED, SHELL_PID};

fn main() {
    let args: Vec<OsString> = std::env::args_os().collect();
    if args.get(1).is_some_and(|arg| arg == pty::HELPER_MARKER) {
        pty::run_helper(&args[2..]);
    }
    // The daemon compares this with a running worker's worker_build_id.
    if args.get(1).is_some_and(|arg| arg == "--build-id") {
        use std::io::Write as _;
        let _ = writeln!(std::io::stdout().lock(), "{}", wire::WORKER_BUILD_ID);
        return;
    }
    unsafe {
        libc::umask(0o077);
    }
    // Pin the monotonic epoch before anything measures an interval.
    let _ = util::mono_ms();
    let default_hook = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        DEGRADED.store(true, Ordering::Relaxed);
        let id = std::env::var("TERMBRIDGE_WORKER_ID").unwrap_or_default();
        diag::record_throttled(&format!("worker_error:uncaught:{id}"), 5000, "worker_error", json!({ "id": id, "phase": "uncaught", "error": "panic", "worker_impl": "rust" }));
        default_hook(info);
    }));
    // Searches are the only blocking work. Two threads keep a burst of
    // concurrent searches from turning into a thread per request.
    let runtime = match tokio::runtime::Builder::new_current_thread().enable_all().max_blocking_threads(2).build() {
        Ok(runtime) => runtime,
        Err(error) => {
            log_line!("worker runtime failed: {error}");
            std::process::exit(1);
        }
    };
    let local = tokio::task::LocalSet::new();
    let code = local.block_on(&runtime, run());
    lifecycle::exit_process(code);
}

async fn run() -> i32 {
    let boot = match boot::load() {
        Ok(boot) => boot,
        Err(error) => {
            log_line!("{error}");
            return 2;
        }
    };
    paths::init_state_root(&boot.paths.state_root);
    diag::init(boot.paths.diagnostics_file.clone());
    let id = boot.id.clone();
    let generation = boot.generation.get();
    let cols = boot.cols.get().clamp(1, 4000) as u16;
    let rows = boot.rows.get().clamp(1, 4000) as u16;
    let config = boot.config.clone();

    if let Err(error) = paths::read_or_create_token(&boot.paths.token_file) {
        log_line!("worker could not prepare the state tree: {error}");
        return 1;
    }
    let worker_started_at = procs::start_time_ms(std::process::id() as i32);

    // The spawn environment: this process's env plus the boot file's extras.
    let mut base_env: BTreeMap<OsString, OsString> = std::env::vars_os().collect();
    base_env.remove(&OsString::from("TERMBRIDGE_COMMAND"));
    base_env.remove(&OsString::from("TERMBRIDGE_EXTRA_ENV"));
    for (key, value) in boot.env.iter().flatten() {
        base_env.insert(key.into(), value.into());
    }

    let launch = match pty::resolve_shell(&base_env) {
        Ok(launch) => launch,
        Err(error) => {
            log_line!("worker pty spawn failed: {error}");
            return 2;
        }
    };

    let mut store = match store::Store::open(&boot.paths.log_dir, config.max_memory_bytes.get() as usize, config.max_segment_bytes.get()) {
        Ok(store) => store,
        Err(error) => {
            log_line!("worker could not open its journal: {error}");
            return 1;
        }
    };
    let screen = screen::Screen::new(cols as usize, rows as usize, config.scrollback_lines.get() as usize);
    let runner = match runs::Runner::new(&id, generation, &launch.kind, &boot.paths.run_dir) {
        Ok(runner) => runner,
        Err(error) => {
            log_line!("worker could not install shell integration: {error}");
            return 1;
        }
    };
    // Readers of this journal (search, plain reads, the daemon) hide an echoed
    // command line only between markers carrying this nonce.
    if let Err(error) = store.set_echo_nonce(runner.nonce()) {
        log_line!("worker could not record its echo nonce: {error}");
    }
    let pipe = boot.paths.socket.clone();
    let shared = Worker::new(WorkerParts {
        id: id.clone(),
        generation,
        worker_started_at,
        daemon_build_id: boot.daemon_build_id.clone(),
        paths: boot.paths.clone(),
        config: config.clone(),
        store,
        screen,
        runs: runner,
        launch: launch.clone(),
    });
    if boot.keep_awake {
        shared.borrow_mut().set_keep_awake(true);
    }

    // Listen before the PTY exists, but accept only after it does.
    if let Err(error) = paths::prepare_socket_directory(&pipe) {
        log_line!("worker listen failed: {error}");
        return 1;
    }
    lifecycle::unlink_dead_socket(&pipe).await;
    let listener = match tokio::net::UnixListener::bind(&pipe) {
        Ok(listener) => listener,
        Err(error) => {
            log_line!("worker listen failed: {error}");
            return 1;
        }
    };
    let _ = std::fs::set_permissions(&pipe, std::fs::Permissions::from_mode(0o600));
    if let Some((dev, ino)) = paths::is_socket(&pipe) {
        lifecycle::remember_listen_path(pipe.clone(), dev, ino);
    }

    if !config.allowed_shells.iter().any(|shell| shell == &launch.kind) {
        log_line!("worker pty spawn failed: Shell {} is not in security.allowed_shells", launch.kind);
        return 2;
    }
    let hist_file = boot.paths.run_dir.join("shell_history");
    let user_zdot = pty::user_zdot(&base_env);
    if launch.kind == "zsh" {
        let shim = boot.paths.run_dir.join("zdot");
        if let Err(error) = pty::install_zsh_startup(&shim, user_zdot.as_deref(), &hist_file) {
            log_line!("worker could not isolate shell history: {error}");
            return 1;
        }
        base_env.insert("TERMBRIDGE_ZSH_SHIM".into(), shim.into());
    }
    base_env.insert("TERMBRIDGE_HISTFILE".into(), hist_file.into());
    base_env.insert("TERMBRIDGE_INTEGRATION".into(), boot.paths.run_dir.join("integration.sh").into());
    let env = pty::managed_env(&base_env, &launch, &boot.command, &boot.cwd);
    let spawned = match pty::spawn(&launch, &boot.cwd, cols, rows, &env) {
        Ok(spawned) => spawned,
        Err(error) => {
            log_line!("worker pty spawn failed: {error}");
            return 2;
        }
    };
    let pty_pid = spawned.pid;
    let pty_started_at = procs::start_time_ms(pty_pid);
    SHELL_PID.store(pty_pid, Ordering::SeqCst);
    // Reads happen on the pty-reader thread; the event loop only waits to write.
    // SAFETY: the AsyncFd takes ownership of the OwnedFd, which keeps that
    // descriptor open and unchanged until the AsyncFd drops it.
    let master = match unsafe { AsyncFd::register_with_interest(spawned.master, tokio::io::Interest::WRITABLE) } {
        Ok(fd) => Rc::new(fd),
        Err(error) => {
            log_line!("worker pty spawn failed: {error}");
            unsafe {
                libc::kill(pty_pid, libc::SIGKILL);
            }
            return 2;
        }
    };
    {
        let mut w = shared.borrow_mut();
        w.shell.master = Some(master.clone());
        w.shell.pid = pty_pid;
    }
    lifecycle::supervise("pty_reader", lifecycle::pty_reader(shared.clone(), master.clone()));
    lifecycle::supervise("pty_writer", lifecycle::pty_writer(shared.clone(), master));
    lifecycle::supervise("watch_children", lifecycle::watch_children(shared.clone()));
    lifecycle::supervise("initial_command", lifecycle::initial_command(shared.clone()));

    let meta = wire::WorkerMeta {
        id: &id,
        generation,
        pid: std::process::id(),
        started_at: worker_started_at,
        pipe: pipe.to_string_lossy().into_owned(),
        pty_pid,
        pty_started_at,
        encoding: "utf-8",
        shell_kind: &launch.kind,
    };
    let meta_written = paths::ensure_parent_dir(&boot.paths.meta_file).and_then(|_| {
        let mut bytes = serde_json::to_vec(&meta).unwrap_or_default();
        bytes.push(b'\n');
        // Only meaningful while this worker lives; a crash cannot tear a rename
        // and power loss ends the worker too, so no fsync.
        paths::atomic_write(&boot.paths.meta_file, &bytes, false)
    });
    if let Err(error) = meta_written {
        log_line!("worker could not write its meta file: {error}");
    }
    // Startup created everything this worker needs; never recreate the root after this.
    paths::lock_state_root();
    tokio::task::spawn_local(lifecycle::sweep_dead_worker_sockets(pipe.clone(), boot.paths.workers_dir.clone()));
    lifecycle::supervise("housekeeping", lifecycle::housekeeping(shared.clone()));
    lifecycle::supervise("orphan_watch", lifecycle::orphan_watch(shared.clone()));
    lifecycle::supervise("on_sigterm", lifecycle::on_sigterm(shared.clone()));

    loop {
        match listener.accept().await {
            Ok((stream, _)) => rpc::register_client(&shared, stream),
            Err(error) => {
                // EMFILE and friends: back off instead of spinning.
                log_line!("worker accept failed: {error}");
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            }
        }
    }
}
