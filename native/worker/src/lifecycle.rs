//! Asynchronous flows: PTY I/O, child reaping, process-tree kill, finalize,
//! orphan detection, signals, and the exit watchdog.
//!
//! The TypeScript worker's exit paths could stall on a synchronous 1.5 s
//! `Atomics.wait` and synchronous `ps` spawns. Here every wait is a timer on
//! the event loop, and every decision to exit also arms a watchdog thread that
//! force-exits if the orderly path does not finish in time.

use std::os::fd::AsRawFd;
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Value};
use termbridge_common::log_line;
use tokio::io::unix::AsyncFd;
use tokio::signal::unix::{signal, SignalKind};

use crate::diag;
use crate::paths;
use crate::procs::{self, Identity};
use crate::pty;
use crate::util::{mono_ms, now_ms, Utf8Stream};
use crate::wire::{self, TerminalExit};
use crate::worker::{with_worker_later, Phase, Shared, Teardown, Worker, SHELL_PID};

static LISTEN: OnceLock<(PathBuf, u64, u64)> = OnceLock::new();
static WATCHDOG_ARMED: AtomicBool = AtomicBool::new(false);
/// Longest a finalizing worker waits for a kill in progress: the 1.5 s grace
/// period plus the same margin `stop_pty` gives a concurrent caller.
const KILL_WAIT_MS: u64 = 2500;

pub fn remember_listen_path(path: PathBuf, dev: u64, ino: u64) {
    let _ = LISTEN.set((path, dev, ino));
}

/// Only our own inode: a replacement worker may have rebound this path.
pub fn unlink_listen_path() {
    if let Some((path, dev, ino)) = LISTEN.get() {
        if paths::is_socket(path) == Some((*dev, *ino)) {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub fn exit_process(code: i32) -> ! {
    unlink_listen_path();
    std::process::exit(code)
}

/// A decision to exit must end in an exit. If the orderly path has not finished
/// by `ms`, a thread outside the event loop kills the shell's group (only while
/// it is still our unreaped child) and exits.
pub fn arm_watchdog(ms: u64, reason: &'static str) {
    if WATCHDOG_ARMED.swap(true, Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(ms));
        let shell = SHELL_PID.load(Ordering::SeqCst);
        if shell > 0 {
            unsafe {
                libc::kill(-shell, libc::SIGKILL);
                libc::kill(shell, libc::SIGKILL);
            }
        }
        // The diagnostics file and stderr (the worker log) sit on the state
        // tree's filesystem, and a stall there is the likeliest reason the
        // orderly path never finished. Report on the side and exit regardless.
        report_within(Duration::from_millis(WATCHDOG_REPORT_MS), move || {
            unlink_listen_path();
            let message = format!("worker watchdog: {reason} did not finish within {ms}ms; forcing exit\n");
            unsafe {
                libc::write(2, message.as_ptr() as *const libc::c_void, message.len());
            }
            diag::record("worker_watchdog", json!({ "reason": reason, "after_ms": ms }));
        });
        unsafe { libc::_exit(0) };
    });
}

/// How long a firing watchdog lets its report run before exiting anyway.
const WATCHDOG_REPORT_MS: u64 = 200;

/// Run `report` on its own thread and wait at most `budget` for it. Returns
/// whether it finished; one that blocks is simply left behind.
fn report_within(budget: Duration, report: impl FnOnce() + Send + 'static) -> bool {
    let (done, finished) = std::sync::mpsc::channel();
    let spawned = std::thread::Builder::new().spawn(move || {
        report();
        let _ = done.send(());
    });
    spawned.is_ok() && finished.recv_timeout(budget).is_ok()
}

/// Run a task the worker cannot live without. If it panics, the worker is no
/// longer trustworthy: hang up the shell like a closed terminal and exit
/// without announcing, so the daemon records LOST instead of waiting forever on
/// a process that still answers pings but no longer pumps output.
pub fn supervise<F>(name: &'static str, task: F)
where
    F: std::future::Future<Output = ()> + 'static,
{
    let handle = tokio::task::spawn_local(task);
    tokio::task::spawn_local(async move {
        if let Err(error) = handle.await {
            if error.is_panic() {
                crate::worker::DEGRADED.store(true, Ordering::Relaxed);
                diag::record("worker_error", json!({ "phase": "task_panic", "task": name, "worker_impl": "rust" }));
                log_line!("worker task {name} panicked; exiting");
                let shell = SHELL_PID.load(Ordering::SeqCst);
                if shell > 0 {
                    unsafe {
                        libc::kill(-shell, libc::SIGHUP);
                        libc::kill(shell, libc::SIGHUP);
                    }
                }
                exit_process(70);
            }
        }
    });
}

async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

// ---- PTY I/O ---------------------------------------------------------------

/// Bytes the reader thread has taken from the PTY master for the event loop.
struct ReaderQueue {
    data: Vec<u8>,
    eof: bool,
    failed: bool,
}

struct ReaderShared {
    queue: std::sync::Mutex<ReaderQueue>,
    ready: tokio::sync::Notify,
    hold: AtomicBool,
    stop: AtomicBool,
}

/// The reader thread stops taking output once this much waits for the event loop.
const READER_QUEUE_CAP: usize = 1024 * 1024;
/// Most output the event loop processes before it yields to other tasks.
const HANDOFF_BYTES: usize = 32 * 1024;

/// A macOS PTY buffers about 1 KB, so the shell blocks whenever its output is
/// not drained promptly. Reading on the event loop let every journal append and
/// screen parse stall the shell; a dedicated thread keeps draining the master
/// while the loop processes whatever has accumulated, in one batch.
pub async fn pty_reader(shared: Shared, fd: Rc<AsyncFd<std::os::fd::OwnedFd>>) {
    let reader = Arc::new(ReaderShared { queue: std::sync::Mutex::new(ReaderQueue { data: Vec::new(), eof: false, failed: false }), ready: tokio::sync::Notify::new(), hold: AtomicBool::new(false), stop: AtomicBool::new(false) });
    let dup = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    let thread = if dup >= 0 {
        let thread_reader = reader.clone();
        match std::thread::Builder::new().name("pty-reader".into()).spawn(move || read_master(dup, thread_reader)) {
            Ok(handle) => Some(handle),
            Err(_) => {
                unsafe { libc::close(dup) };
                None
            }
        }
    } else {
        None
    };
    let Some(thread) = thread else {
        log_line!("worker could not start the pty reader thread");
        reader.queue.lock().map(|mut q| q.eof = true).ok();
        shared.borrow_mut().io.reader_failed = true;
        return finish_reader(&shared, Utf8Stream::default());
    };
    let mut decoder = Utf8Stream::default();
    let mut saw_output = false;
    let mut spare: Vec<u8> = Vec::new();
    loop {
        let (hold, resume) = {
            let w = shared.borrow();
            (w.pump.paused || w.io.reader_hold, w.io.read_resume.clone())
        };
        reader.hold.store(hold, Ordering::SeqCst);
        if hold {
            tokio::select! {
                _ = resume.notified() => {}
                _ = sleep_ms(100) => {}
            }
            continue;
        }
        thread.thread().unpark();
        let ready = reader.ready.notified();
        tokio::pin!(ready);
        ready.as_mut().enable();
        let mut batch = std::mem::take(&mut spare);
        let eof = {
            let mut queue = reader.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::swap(&mut queue.data, &mut batch);
            if queue.failed {
                shared.borrow_mut().io.reader_failed = true;
            }
            queue.eof
        };
        if !batch.is_empty() {
            // Hand over at most HANDOFF_BYTES between turns of the loop, so the
            // notification writers flush each journal batch before the next.
            let mut slices = batch.chunks(HANDOFF_BYTES).peekable();
            while let Some(slice) = slices.next() {
                let text = decoder.push(slice);
                {
                    let mut w = shared.borrow_mut();
                    if !saw_output {
                        saw_output = true;
                        w.io.first_output.notify_one();
                    }
                    if !text.is_empty() {
                        w.on_pty_text(&text);
                    }
                }
                if slices.peek().is_some() {
                    tokio::task::yield_now().await;
                }
            }
            batch.clear();
            spare = batch;
            continue;
        }
        spare = batch;
        if eof {
            break;
        }
        // No timer: the thread notifies for new bytes and for EOF.
        tokio::select! {
            _ = ready => {}
            _ = resume.notified() => {}
        }
    }
    reader.stop.store(true, Ordering::SeqCst);
    thread.thread().unpark();
    finish_reader(&shared, decoder);
}

fn finish_reader(shared: &Shared, mut decoder: Utf8Stream) {
    let tail = decoder.finish();
    let mut w = shared.borrow_mut();
    if !tail.is_empty() {
        w.on_pty_text(&tail);
    }
    w.io.eof = true;
    w.io.eof_wake.notify_waiters();
    w.io.write_wake.notify_one();
}

/// A kqueue watching one descriptor for input (or hang-up).
struct ReadWatch {
    kq: i32,
}

impl ReadWatch {
    fn new(fd: i32) -> std::io::Result<Self> {
        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut change: libc::kevent = unsafe { std::mem::zeroed() };
        change.ident = fd as libc::uintptr_t;
        change.filter = libc::EVFILT_READ;
        change.flags = libc::EV_ADD;
        if unsafe { libc::kevent(kq, &change, 1, std::ptr::null_mut(), 0, std::ptr::null()) } < 0 {
            let error = std::io::Error::last_os_error();
            unsafe { libc::close(kq) };
            return Err(error);
        }
        Ok(Self { kq })
    }

    /// Whether the descriptor became readable (or failed) within `timeout`; None waits indefinitely.
    fn wait(&self, timeout: Option<Duration>) -> bool {
        let mut event: libc::kevent = unsafe { std::mem::zeroed() };
        let spec = timeout.map(|t| libc::timespec { tv_sec: t.as_secs() as libc::time_t, tv_nsec: t.subsec_nanos() as libc::c_long });
        let spec_ptr = spec.as_ref().map_or(std::ptr::null(), |s| s as *const libc::timespec);
        let rc = unsafe { libc::kevent(self.kq, std::ptr::null(), 0, &mut event, 1, spec_ptr) };
        rc > 0 || (rc < 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR))
    }
}

impl Drop for ReadWatch {
    fn drop(&mut self) {
        unsafe { libc::close(self.kq) };
    }
}

/// Output separated from the previous by at least this long starts a new burst.
const BURST_GAP: Duration = Duration::from_millis(1);
/// Until a burst has produced this much, every read reaches the event loop at
/// once: an echo, a command's few lines and its prompt are never held back.
/// (Holding a command's output even a millisecond behind its echo put it in the
/// next 25 ms seq notification window.)
const COALESCE_AFTER_BYTES: usize = 64 * 1024;
/// Past that, the event loop is woken once this much has accumulated...
const BURST_WAKE_BYTES: usize = 16 * 1024;
/// ...or once the oldest unannounced bytes have waited this long.
const BURST_WAKE_DELAY: Duration = Duration::from_millis(1);
/// A macOS PTY holds at most this much output; a read this size means the program waited.
const PTY_READ_LIMIT: usize = 1024;
/// A burst is paced only after this much output, so ordinary commands never spin.
const PACE_AFTER_BYTES: usize = 256 * 1024;
const SPIN_STEP_US: u64 = 2;
const SPIN_MAX_US: u64 = 20;

/// Paces reads inside a long burst of output.
///
/// A program writing line by line wakes this thread once per write, and each
/// wake-up costs the program a little of its own time. Waiting a few
/// microseconds before the next read lets several lines accumulate, so the
/// program runs with fewer interruptions: 12% faster in a bench against
/// `fold -w 100`, the same pacing node gets from doing work between reads. The
/// wait adapts to the program: a full read means the buffer filled and the
/// program blocked, so the wait halves; a read under half the buffer means it
/// can grow. It spins, because a sleep overshoots by more than the buffer takes
/// to fill.
#[derive(Default)]
struct ReadPacer {
    spin_us: u64,
    burst_bytes: usize,
}

impl ReadPacer {
    /// Record a read of `n` bytes; the microseconds to wait before the next.
    fn after_read(&mut self, n: usize, starts_burst: bool) -> u64 {
        if starts_burst {
            self.spin_us = 0;
            self.burst_bytes = 0;
        }
        self.burst_bytes = self.burst_bytes.saturating_add(n);
        if self.burst_bytes < PACE_AFTER_BYTES {
            return 0;
        }
        if n >= PTY_READ_LIMIT {
            self.spin_us /= 2;
        } else if n < PTY_READ_LIMIT / 2 {
            self.spin_us = (self.spin_us + SPIN_STEP_US).min(SPIN_MAX_US);
        }
        self.spin_us
    }

    /// Bytes read since the current burst started.
    fn burst_bytes(&self) -> usize {
        self.burst_bytes
    }
}

fn spin_for(us: u64) {
    if us == 0 {
        return;
    }
    let until = std::time::Instant::now() + Duration::from_micros(us);
    while std::time::Instant::now() < until {
        std::hint::spin_loop();
    }
}

fn read_master(fd: i32, reader: Arc<ReaderShared>) {
    let mut buf = vec![0u8; 64 * 1024];
    let mark_eof = |reader: &ReaderShared| {
        reader.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).eof = true;
        reader.ready.notify_one();
    };
    let watch = match ReadWatch::new(fd) {
        Ok(watch) => watch,
        Err(error) => {
            log_line!("worker pty reader cannot watch the terminal: {error}");
            reader.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).failed = true;
            mark_eof(&reader);
            unsafe { libc::close(fd) };
            return;
        }
    };
    let mut pacer = ReadPacer::default();
    let mut last_read = std::time::Instant::now() - BURST_GAP;
    // Bytes queued since the event loop was last woken: a PTY hands over one
    // write per read, and a cross-thread wake-up per line would double the cost.
    let mut unannounced_since: Option<std::time::Instant> = None;
    loop {
        if reader.stop.load(Ordering::SeqCst) {
            break;
        }
        let full = reader.queue.lock().map(|q| q.data.len() >= READER_QUEUE_CAP).unwrap_or(false);
        if reader.hold.load(Ordering::SeqCst) || full {
            if unannounced_since.take().is_some() {
                reader.ready.notify_one();
            }
            // The event loop unparks this thread whenever it takes bytes or releases a hold.
            std::thread::park_timeout(Duration::from_secs(1));
            continue;
        }
        let timeout = unannounced_since.map(|since| BURST_WAKE_DELAY.saturating_sub(since.elapsed()));
        if !watch.wait(timeout) {
            // The delay ran out: announce what has accumulated.
            if unannounced_since.take().is_some() {
                reader.ready.notify_one();
            }
            continue;
        }
        match pty::read_nonblocking(fd, &mut buf) {
            Ok(0) => {
                mark_eof(&reader);
                break;
            }
            Ok(n) => {
                let now = std::time::Instant::now();
                let starts_burst = now.duration_since(last_read) >= BURST_GAP;
                let (was_empty, queued) = {
                    let mut queue = reader.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                    let was_empty = queue.data.is_empty();
                    queue.data.extend_from_slice(&buf[..n]);
                    (was_empty, queue.data.len())
                };
                let spin = pacer.after_read(n, starts_burst);
                if pacer.burst_bytes() < COALESCE_AFTER_BYTES {
                    // Bytes already queued are taken by the event loop before it waits again.
                    if was_empty {
                        unannounced_since = None;
                        reader.ready.notify_one();
                    }
                } else if queued >= BURST_WAKE_BYTES {
                    unannounced_since = None;
                    reader.ready.notify_one();
                } else if unannounced_since.is_none() {
                    unannounced_since = Some(now);
                }
                spin_for(spin);
                last_read = std::time::Instant::now();
            }
            Err(error) if matches!(error.raw_os_error(), Some(libc::EINTR | libc::EAGAIN)) => {}
            // EIO: every slave fd is closed.
            Err(error) => {
                if error.raw_os_error() != Some(libc::EIO) {
                    reader.queue.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).failed = true;
                }
                mark_eof(&reader);
                break;
            }
        }
    }
    drop(watch);
    unsafe { libc::close(fd) };
}

pub async fn pty_writer(shared: Shared, fd: Rc<AsyncFd<std::os::fd::OwnedFd>>) {
    loop {
        let (empty, wake, eof) = {
            let w = shared.borrow();
            (w.io.write_queue.is_empty(), w.io.write_wake.clone(), w.io.eof)
        };
        if eof {
            shared.borrow_mut().io.fail_queued_input("PTY closed");
            return;
        }
        if empty {
            // notify_one stores a permit, so a write queued between the check
            // and this await is never missed; no fallback timer needed.
            wake.notified().await;
            continue;
        }
        let mut guard = match fd.writable().await {
            Ok(guard) => guard,
            Err(error) => {
                shared.borrow_mut().io.fail_queued_input(&error.to_string());
                return;
            }
        };
        let result = guard.try_io(|inner| {
            let mut w = shared.borrow_mut();
            let (front, _) = w.io.write_queue.as_slices();
            let chunk = front.len().min(64 * 1024);
            let slice = front[..chunk].to_vec();
            match pty::write_nonblocking(inner.get_ref().as_raw_fd(), &slice) {
                Ok(0) => Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "PTY write returned zero")),
                Ok(n) => {
                    w.io.write_queue.drain(..n);
                    Ok(n)
                }
                Err(error) => Err(error),
            }
        });
        match result {
            Ok(Ok(_)) | Err(_) => {}
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Ok(Err(error)) => {
                shared.borrow_mut().io.fail_queued_input(&error.to_string());
                return;
            }
        }
    }
}

/// Type the fixed initial-command line once the shell has printed something
/// (plus 5 ms), or after 2.5 s, then release sends queued before that.
pub async fn initial_command(shared: Shared) {
    let wake = shared.borrow().io.first_output.clone();
    tokio::select! {
        // The shell's first output is its prompt being drawn; neither zsh nor
        // bash discards input queued before its line editor starts. A short beat
        // keeps the typed line from echoing ahead of that first prompt.
        _ = wake.notified() => sleep_ms(5).await,
        _ = sleep_ms(2500) => {}
    }
    let line = format!("{}\r", shared.borrow().runs.bootstrap);
    let mut w = shared.borrow_mut();
    let _ = w.pty_write(line.as_bytes());
    w.flush_queued_sends();
}

// ---- children ----------------------------------------------------------------

pub async fn watch_children(shared: Shared) {
    let mut sigchld = signal(SignalKind::child()).ok();
    loop {
        match sigchld.as_mut() {
            Some(stream) => {
                tokio::select! {
                    _ = stream.recv() => {}
                    _ = sleep_ms(5000) => {}
                }
            }
            None => sleep_ms(250).await,
        }
        let status = {
            let mut w = shared.borrow_mut();
            w.keep_awake_active();
            w.try_reap_shell()
        };
        if let Some(status) = status {
            tokio::task::spawn_local(on_shell_exit(shared.clone(), status));
            break;
        }
    }
    // The shell is gone; keep caffeinate from lingering as a zombie until exit.
    loop {
        sleep_ms(500).await;
        shared.borrow_mut().keep_awake_active();
    }
}

async fn on_shell_exit(shared: Shared, status: pty::Reaped) {
    let exited_at = mono_ms();
    shared.borrow_mut().cancel_pending_interrupt();
    // node-pty reports exit only after the pty stream closes, or 200 ms later,
    // so trailing output is not lost.
    wait_for_eof(&shared, 200).await;
    let (code, sig) = reaped_status(status);
    let leftovers = {
        // Nobody asked for this exit: hang up the session's leftovers. An
        // explicit stop, shutdown or orphan exit is already killing them in
        // stop_pty, which is stricter than a hangup.
        let mut w = shared.borrow_mut();
        if w.lifecycle.teardown().is_none() && !w.lifecycle.killing {
            std::mem::take(&mut w.shell.session_leftovers)
        } else {
            Vec::new()
        }
    };
    if !leftovers.is_empty() {
        hang_up_session(&shared, leftovers, exited_at).await;
    }
    // A shell that exits because we asked it to (stop, shutdown, SIGTERM, orphan
    // exit) announces like any other: hung up, it can exit before the requester's
    // own finalize runs, and must not look like a lost worker when it does.
    finalize_exit(shared, code, sig).await;
}

/// Hang up what the shell left in its session, as a terminal window closing
/// would. A job that asked to survive a hangup (nohup, or its own handler)
/// keeps running; anything that left the session with setsid was never in it.
///
/// One signal is not enough: a job signalled in the first moments after the
/// shell exits can survive a hangup that the same job dies of a little later.
/// So the hangup repeats for whatever is still alive, stopping as soon as
/// nothing is left, within well under a second.
async fn hang_up_session(shared: &Shared, targets: Vec<Identity>, exited_at: u64) {
    let found = targets.len();
    // A job launched just before `exit` may not have reached its own setup yet
    // (nohup ignoring SIGHUP, say). Give the session a moment to settle.
    let settle = (exited_at + 100).saturating_sub(mono_ms());
    if settle > 0 {
        sleep_ms(settle).await;
    }
    let mut alive = crate::worker::hang_up(&targets);
    let mut rounds = vec![alive.len()];
    for wait in [100u64, 200, 400] {
        if alive.is_empty() {
            break;
        }
        sleep_ms(wait).await;
        alive = crate::worker::hang_up(&alive);
        rounds.push(alive.len());
    }
    let w = shared.borrow();
    diag::record(
        "session_cleanup",
        json!({ "id": w.id, "generation": w.generation, "mode": "hangup", "session_members": found, "alive_after_rounds": rounds, "left_running": alive.len() }),
    );
}

/// End the terminal: everything in the shell's tree and in its session.
///
/// The shell gets SIGHUP, which an interactive zsh or bash treats as a closed
/// terminal: it saves history, runs its exit hooks, hangs up its jobs and exits
/// within milliseconds. SIGTERM alone is ignored by an interactive shell, which
/// used to make every stop wait out the full grace period and SIGKILL it. Every
/// other target gets SIGHUP and SIGTERM, so both nohup'd jobs and ones that
/// treat HUP as "reload" still stop. Whatever is left after `wait_ms` (the wait
/// ends early once all targets are gone) gets SIGKILL, including jobs that had
/// already been reparented away from the shell but were still in its session.
/// Concurrent callers share one kill.
pub async fn stop_pty(shared: Shared, wait_ms: u64) {
    let (already, done) = {
        let mut w = shared.borrow_mut();
        w.cancel_pending_interrupt();
        if !w.spawned() || w.shell.reaped {
            return;
        }
        let already = w.lifecycle.killing;
        w.lifecycle.killing = true;
        (already, w.lifecycle.kill_done.clone())
    };
    if already {
        let notified = done.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if shared.borrow().lifecycle.killing {
            let _ = tokio::time::timeout(Duration::from_millis(wait_ms + 1000), notified).await;
        }
        return;
    }
    // Whatever happens below (including a panic), `killing` is cleared and
    // waiters are released, so a later stop can still escalate to SIGKILL.
    let _guard = KillGuard(Rc::downgrade(&shared));
    let shell = shared.borrow().shell.pid;
    // The shell is our unreaped child here, so its pid, group and session id
    // are all still ours.
    let mut targets = collect_targets(shell, &[]);
    let signal_all = |targets: &[Identity], sig: libc::c_int| {
        for target in targets {
            if target.still_same() {
                procs::signal(target.pid, sig);
            }
        }
    };
    let signal_shell = |sig: libc::c_int, shared: &Shared| {
        if !shared.borrow().shell.reaped && !procs::signal(-shell, sig) {
            procs::signal(shell, sig);
        }
    };
    let hup_targets = targets.len();
    if !shared.borrow().shell.reaped {
        procs::signal(shell, libc::SIGHUP);
    }
    signal_all(&targets, libc::SIGHUP);
    signal_all(&targets, libc::SIGTERM);
    signal_shell(libc::SIGTERM, &shared);
    let t0 = mono_ms();
    let deadline = t0 + wait_ms;
    while mono_ms() < deadline {
        let shell_gone = {
            let mut w = shared.borrow_mut();
            if let Some(status) = w.try_reap_shell() {
                tokio::task::spawn_local(on_shell_exit(shared.clone(), status));
            }
            w.shell.reaped
        };
        if shell_gone && targets.iter().all(|t: &Identity| !t.still_same()) {
            break;
        }
        sleep_ms(10).await;
    }
    // Pick up anything forked during the grace period: re-enumerate while the
    // shell still pins its session, or use the snapshot taken as it was reaped.
    let leftovers = {
        let w = shared.borrow();
        if w.shell.reaped { w.shell.session_leftovers.clone() } else { Vec::new() }
    };
    let reaped = shared.borrow().shell.reaped;
    targets = if reaped { merge_targets(targets, leftovers) } else { collect_targets(shell, &targets) };
    let survivors = targets.iter().filter(|t| t.still_same()).count() + usize::from(!reaped);
    signal_all(&targets, libc::SIGKILL);
    signal_shell(libc::SIGKILL, &shared);
    let w = shared.borrow();
    diag::record(
        "session_cleanup",
        json!({ "id": w.id, "generation": w.generation, "mode": "kill", "targets": hup_targets, "killed_after_grace": survivors, "waited_ms": mono_ms() - t0, "grace_ms": wait_ms }),
    );
}

/// Descendants of the shell plus the other members of its session, youngest
/// first, merged into `existing`. Only valid while the shell is unreaped.
fn collect_targets(shell: i32, existing: &[Identity]) -> Vec<Identity> {
    let mut found = procs::descendants(shell);
    found.reverse();
    found.extend(procs::session_members(shell));
    merge_targets(existing.to_vec(), found)
}

fn merge_targets(mut base: Vec<Identity>, extra: Vec<Identity>) -> Vec<Identity> {
    for identity in extra {
        if !base.iter().any(|b| b.pid == identity.pid && b.started_at == identity.started_at) {
            base.push(identity);
        }
    }
    base
}

struct KillGuard(std::rc::Weak<std::cell::RefCell<Worker>>);

impl Drop for KillGuard {
    fn drop(&mut self) {
        with_worker_later(&self.0, |w| {
            w.lifecycle.killing = false;
            w.lifecycle.kill_done.notify_waiters();
        });
    }
}

/// Wait (bounded) for a `stop_pty` in progress to finish, SIGKILL included.
async fn wait_for_kill(shared: &Shared, ms: u64) {
    let done = shared.borrow().lifecycle.kill_done.clone();
    let notified = done.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if shared.borrow().lifecycle.killing {
        let _ = tokio::time::timeout(Duration::from_millis(ms), notified).await;
    }
}

async fn wait_for_eof(shared: &Shared, ms: u64) {
    let eof = shared.borrow().io.eof_wake.clone();
    let notified = eof.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if !shared.borrow().io.eof {
        let _ = tokio::time::timeout(Duration::from_millis(ms), notified).await;
    }
}

async fn wait_for_finalize(shared: &Shared, ms: u64) {
    let wake = shared.borrow().lifecycle.finalize_wake.clone();
    let notified = wake.notified();
    tokio::pin!(notified);
    notified.as_mut().enable();
    if !matches!(shared.borrow().lifecycle.phase(), Phase::Finalizing { .. }) {
        return;
    }
    let _ = tokio::time::timeout(Duration::from_millis(ms), notified).await;
}

async fn flush_until_idle(shared: &Shared, ms: u64, require_eof: bool) {
    let deadline = mono_ms() + ms;
    let was_closed = {
        let mut w = shared.borrow_mut();
        let was = w.pump.closed;
        w.pump.closed = false;
        w.pump.reset_for_exit();
        was
    };
    loop {
        let pending = {
            let mut w = shared.borrow_mut();
            if w.pump.pending_bytes() == 0 {
                0
            } else {
                w.drain(true);
                w.pump.pending_bytes()
            }
        };
        if (pending == 0 && (!require_eof || shared.borrow().io.eof)) || mono_ms() >= deadline {
            break;
        }
        sleep_ms(15).await;
    }
    shared.borrow_mut().pump.closed = was_closed;
}

/// A requested orderly shutdown commonly makes zsh exit(1) or bash die on
/// SIGHUP. Those are successful terminal shutdowns; keep unexpected codes,
/// SIGKILL and unknown results intact. Natural exits and force stops stay raw.
fn terminal_exit_status(teardown: Option<Teardown>, code: Option<i64>, sig: i32) -> (Option<i64>, i32) {
    let shutdown = matches!(teardown, Some(Teardown::Shutdown | Teardown::Sigterm | Teardown::Orphaned));
    if shutdown && ((sig == 0 && matches!(code, Some(0 | 1))) || (code.is_none() && matches!(sig, libc::SIGHUP | libc::SIGTERM))) {
        (Some(0), 0)
    } else {
        (code, sig)
    }
}

/// `(exit_code, exit_signal)` for what waitpid reported.
fn reaped_status(status: pty::Reaped) -> (Option<i64>, i32) {
    match status {
        pty::Reaped::Exited(code) => (Some(code as i64), 0),
        pty::Reaped::Signaled(sig) => (None, sig),
        pty::Reaped::Unknown => (None, 0),
    }
}

/// The raw status an exit reports. A shutdown path (shutdown RPC, SIGTERM,
/// orphan exit) finalizes with nothing known, but stop_pty may have reaped the
/// shell while on_shell_exit was still waiting for the PTY to drain; that
/// reaped status is the real one and wins.
pub fn known_exit_status(raw_code: Option<i64>, raw_sig: i32, reaped: Option<pty::Reaped>) -> (Option<i64>, i32) {
    match reaped {
        Some(status) if raw_code.is_none() && raw_sig == 0 => reaped_status(status),
        _ => (raw_code, raw_sig),
    }
}

/// Flush, checkpoint and close the journal, then announce the exit. Every
/// orderly exit announces; the daemon records LOST only when a worker dies
/// without getting here (SIGKILL, or a critical task panicking in `supervise`).
/// How long finalize drains the PTY into the journal before it writes the exit
/// file, and how long a teardown that started finalize waits for it to finish.
/// The wait must cover the drain plus the exit file and the exit notification,
/// or a slow disk lets the process exit with output and exit.json unwritten.
const FINALIZE_FLUSH_MS: u64 = 2500;
const FINALIZE_WAIT_MS: u64 = FINALIZE_FLUSH_MS + 500;

pub async fn finalize_exit(shared: Shared, raw_code: Option<i64>, raw_sig: i32) {
    let unknown = raw_code.is_none() && raw_sig == 0;
    let (mut raw_code, mut raw_sig) = {
        let mut w = shared.borrow_mut();
        let reaped = if unknown { w.shell_status() } else { None };
        known_exit_status(raw_code, raw_sig, reaped)
    };
    let (mut code, mut sig) = terminal_exit_status(shared.borrow().lifecycle.teardown(), raw_code, raw_sig);
    {
        let mut w = shared.borrow_mut();
        if !w.lifecycle.begin_finalize(code) {
            return;
        }
        w.cancel_pending_interrupt();
        w.cancel_checkpoint_timer();
        // Keep the reader running throughout the drain budget. Holding first
        // parks the reader thread and the event-loop consumer, so bytes still
        // queued after the shell exits are never flushed.
        w.io.reader_hold = false;
        w.io.read_resume.notify_one();
    }
    arm_watchdog(10_000, "finalize");
    flush_until_idle(&shared, FINALIZE_FLUSH_MS, true).await;
    shared.borrow_mut().io.reader_hold = true;
    {
        let mut w = shared.borrow_mut();
        // A shell killed at the end of a stop is usually reaped by now.
        if raw_code.is_none() && raw_sig == 0 {
            if let Some(status) = w.shell_status() {
                (raw_code, raw_sig) = reaped_status(status);
                (code, sig) = terminal_exit_status(w.lifecycle.teardown(), raw_code, raw_sig);
                w.lifecycle.update_code(code);
            }
        }
        w.flush_seq_note();
        w.write_checkpoint();
        w.pump.closed = true;
        let pending = w.pump.pending_bytes() as u64;
        let dropped = w.pump.dropped_bytes();
        let output_complete = w.io.output_complete(pending, dropped);
        let output_unread = !w.io.eof || w.io.reader_failed;
        if pending > 0 {
            log_line!("worker exited with {pending} unpersisted output bytes ({})", w.pump.last_error().unwrap_or("flush budget exhausted"));
        }
        w.store.close();
        let teardown = w.lifecycle.teardown();
        let mut changed = Vec::new();
        w.runs.close(code, teardown.is_some(), &mut changed);
        w.broadcast_runs(changed);
        let reason = teardown.map(Teardown::reason).unwrap_or(if sig != 0 {
            "signal"
        } else if code.is_none() {
            "unknown"
        } else {
            "exit"
        });
        let completion = TerminalExit {
            id: w.id.clone(),
            generation: w.generation,
            exit_code: code,
            exit_signal: (sig != 0).then_some(sig),
            termination_reason: reason,
            output_complete,
            output_unread,
            unpersisted_bytes: pending + dropped,
        };
        diag::record(
            "worker_exit",
            json!({
                "id": w.id,
                "generation": w.generation,
                "outcome": reason,
                "announced": true,
                "exit_code": code,
                "raw_exit_code": raw_code,
                "raw_exit_signal": if raw_sig != 0 { Value::from(raw_sig) } else { Value::Null },
                "exit_signal": if sig != 0 { Value::from(sig) } else { Value::Null },
                "output_complete": output_complete,
                "output_unread": output_unread,
                "unpersisted_bytes": pending + dropped,
                "dropped_bytes": dropped,
                "store_error": w.pump.last_error(),
                "degraded": crate::worker::DEGRADED.load(Ordering::Relaxed),
                "uptime_ms": w.worker_started_at.map(|at| now_ms().saturating_sub(at)),
                "worker_impl": "rust",
            }),
        );
        // The exit file first: it survives a daemon that is not connected right now.
        if let Ok(mut bytes) = serde_json::to_vec(&completion) {
            bytes.push(b'\n');
            let _ = paths::atomic_write(&w.paths.exit_file, &bytes, true);
        }
        w.clients.broadcast(&wire::notification_frame("terminal.exit", &completion));
    }
    let deadline = mono_ms() + 150;
    while mono_ms() < deadline {
        if shared.borrow().clients.drained() {
            break;
        }
        sleep_ms(5).await;
    }
    // A hung-up shell exits well inside a stop's grace period. Exiting with it
    // would skip the SIGKILL that follows, which is the only thing that ends a
    // job ignoring SIGHUP and SIGTERM. The exit is already announced; the
    // process just stays until the kill is done.
    wait_for_kill(&shared, KILL_WAIT_MS).await;
    {
        let mut w = shared.borrow_mut();
        let _ = std::fs::remove_file(&w.paths.meta_file);
        w.lifecycle.finish();
    }
    unlink_listen_path();
    // The exit notification was fully written above (queues drained), and a
    // peer can still read it after this process is gone.
    tokio::task::spawn_local(async {
        tokio::task::yield_now().await;
        exit_process(0);
    });
}

/// Daemon-requested shutdown: kill, reply, then give finalize time to flush the
/// checkpoint, final seq and exit notification before the process disappears.
pub async fn shutdown(shared: Shared, reply: impl FnOnce(&Shared)) {
    shared.borrow_mut().lifecycle.request(Teardown::Shutdown);
    arm_watchdog(8_000, "shutdown");
    // Reply before the kill: a hung-up shell exits within milliseconds and this
    // worker right after it, which would lose a reply sent afterwards.
    reply(&shared);
    stop_pty(shared.clone(), 1500).await;
    let start = {
        let mut w = shared.borrow_mut();
        w.io.reader_hold = false;
        w.io.read_resume.notify_one();
        w.lifecycle.is_live()
    };
    if start {
        tokio::task::spawn_local(finalize_exit(shared.clone(), None, 0));
        tokio::task::yield_now().await;
    }
    wait_for_finalize(&shared, FINALIZE_WAIT_MS).await;
    exit_process(0);
}

pub async fn on_sigterm(shared: Shared) {
    let Ok(mut stream) = signal(SignalKind::terminate()) else { return };
    stream.recv().await;
    {
        let mut w = shared.borrow_mut();
        w.lifecycle.request(Teardown::Sigterm);
        w.io.reader_hold = true;
    }
    arm_watchdog(12_000, "sigterm");
    flush_until_idle(&shared, 1500, false).await;
    {
        // Read again while the shell hangs up: it writes to the terminal on the
        // way out, and a held reader would stall it until the grace period ends.
        let mut w = shared.borrow_mut();
        w.io.reader_hold = false;
        w.io.read_resume.notify_one();
    }
    stop_pty(shared.clone(), 1500).await;
    let start = shared.borrow().lifecycle.is_live();
    if start {
        tokio::task::spawn_local(finalize_exit(shared.clone(), None, 0));
        tokio::task::yield_now().await;
    }
    wait_for_finalize(&shared, 4000).await;
    let meta_file = shared.borrow().paths.meta_file.clone();
    let _ = std::fs::remove_file(meta_file);
    exit_process(0);
}

// ---- orphan watch --------------------------------------------------------------

const ORPHAN_GRACE_MAX_MS: u64 = 24 * 60 * 60_000;

fn orphan_grace_ms() -> u64 {
    std::env::var("TERMBRIDGE_WORKER_ORPHAN_MS")
        .ok()
        .and_then(|raw| raw.trim().parse::<f64>().ok())
        .filter(|ms| ms.is_finite() && *ms >= 250.0)
        .map(|ms| (ms.floor() as u64).min(ORPHAN_GRACE_MAX_MS))
        .unwrap_or(ORPHAN_GRACE_MAX_MS)
}

/// Default 24 h with no daemon connection. Terminals must outlive a daemon
/// that is gone for longer than a restart: a panic exits the daemon, and after
/// six starts in a minute it exits 0 so launchd stops restarting it; the shells
/// then wait for a manual `daemon start` to re-adopt them. The grace only bounds
/// workers nobody will ever come back for. Ending workers on purpose (delete,
/// uninstall, `daemon.shutdown` with kill_workers) never waits on it, the
/// daemon's sweep_orphans kills leftovers it has no row for, and a watched
/// state root that disappears (or is replaced) ends the worker within a tick.
pub async fn orphan_watch(shared: Shared) {
    use std::os::unix::fs::MetadataExt;
    let grace = orphan_grace_ms();
    let tick = (grace / 4).clamp(250, 2000);
    let home = {
        let w = shared.borrow();
        w.paths.watch_state_root.then(|| w.paths.state_root.clone())
    };
    let identity = home.as_ref().and_then(|h| std::fs::metadata(h).ok()).map(|m| (m.dev(), m.ino()));
    {
        let w = shared.borrow();
        diag::record("orphan_watch", json!({ "outcome": "armed", "grace_ms": grace, "tick_ms": tick, "worker_id": w.id, "generation": w.generation }));
    }
    let home_gone = || -> bool {
        let Some(home) = &home else { return false };
        match std::fs::metadata(home) {
            Ok(meta) => identity.is_some_and(|(dev, ino)| meta.dev() != dev || meta.ino() != ino),
            Err(_) => true,
        }
    };
    loop {
        sleep_ms(tick).await;
        if home_gone() {
            abandon_orphan(shared.clone(), "home_gone").await;
            return;
        }
        {
            let w = shared.borrow();
            let idle = mono_ms().saturating_sub(w.clients.last_daemon_seen);
            let clients = w.clients.authed_count();
            if clients > 0 {
                if idle >= grace {
                    diag::record_throttled(
                        &format!("orphan_blocked:{}:{}", w.id, w.generation),
                        5_000,
                        "orphan_watch",
                        json!({ "outcome": "blocked_by_clients", "clients": clients, "idle_ms": idle, "grace_ms": grace, "worker_id": w.id, "generation": w.generation }),
                    );
                }
                continue;
            }
            if idle < grace {
                continue;
            }
        }
        abandon_orphan(shared.clone(), "orphan_timeout").await;
        return;
    }
}

async fn abandon_orphan(shared: Shared, reason: &'static str) {
    let t0 = mono_ms();
    {
        let mut w = shared.borrow_mut();
        if w.lifecycle.teardown() == Some(Teardown::Orphaned) || !w.lifecycle.is_live() {
            return;
        }
        w.lifecycle.request(Teardown::Orphaned);
        diag::record(
            "orphan_watch",
            json!({ "outcome": reason, "idle_ms": mono_ms().saturating_sub(w.clients.last_daemon_seen), "clients": w.clients.authed_count(), "worker_id": w.id, "generation": w.generation }),
        );
    }
    log_line!("worker {reason}; stopping PTY and exiting");
    arm_watchdog(8_000, reason);
    if reason == "home_gone" {
        // Nothing left to flush into: kill without the grace period and go.
        let t_stop = mono_ms();
        stop_pty(shared.clone(), 0).await;
        let w = shared.borrow();
        diag::record(
            "orphan_watch",
            json!({ "outcome": "home_gone_exit", "worker_id": w.id, "generation": w.generation, "detect_to_stop_ms": t_stop - t0, "stop_pty_ms": mono_ms() - t_stop, "flushed": false }),
        );
        exit_process(0);
    }
    let t_stop = mono_ms();
    stop_pty(shared.clone(), 1500).await;
    let t_flushed = mono_ms();
    if shared.borrow().lifecycle.is_live() {
        tokio::task::spawn_local(finalize_exit(shared.clone(), None, 0));
        tokio::task::yield_now().await;
    }
    wait_for_finalize(&shared, FINALIZE_WAIT_MS).await;
    {
        let w = shared.borrow();
        diag::record(
            "orphan_watch",
            json!({ "outcome": "orphan_timeout_exit", "worker_id": w.id, "generation": w.generation, "detect_to_stop_ms": t_stop - t0, "stop_pty_ms": t_flushed - t_stop, "finalize_ms": mono_ms() - t_flushed, "flushed": true }),
        );
    }
    exit_process(0);
}

// ---- periodic ------------------------------------------------------------------

/// Marker polling, index flushes and the retention sweep. Polls every 15 ms
/// only while a tracked run, submit or soft stop is waiting on the shell's
/// markers; an idle terminal wakes about once a second.
pub async fn housekeeping(shared: Shared) {
    let mut last_sweep = mono_ms();
    let mut next = 15u64;
    let wake = shared.borrow().housekeeping_wake.clone();
    loop {
        tokio::select! {
            _ = sleep_ms(next) => {}
            _ = wake.notified() => {}
        }
        let mut w = shared.borrow_mut();
        let mut changed = Vec::new();
        w.runs.poll(&mut changed);
        w.broadcast_runs(changed);
        w.store.flush_index_if_due();
        if mono_ms().saturating_sub(last_sweep) >= 60_000 {
            last_sweep = mono_ms();
            let retention = w.retention();
            w.store.prune_retained(retention);
        }
        // A stat per marker while a run is waited on; completion is seen within
        // ~15 ms instead of 75 ms. Unchanged markers are not re-read.
        let cadence = if w.runs.needs_fast_poll() { 15 } else { 1000 };
        next = w.store.index_flush_due_in().map_or(cadence, |due| cadence.min(due.max(10)));
    }
}

/// Remove sockets left by workers that died without unlinking them.
pub async fn sweep_dead_worker_sockets(own: PathBuf, workers_dir: PathBuf) {
    let Some(dir) = own.parent().map(PathBuf::from) else { return };
    let Ok(entries) = std::fs::read_dir(&dir) else { return };
    let mut live = std::collections::HashSet::from([own.clone()]);
    if let Ok(metas) = std::fs::read_dir(&workers_dir) {
        for entry in metas.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
            let Ok(meta) = serde_json::from_str::<Value>(&text) else { continue };
            let pid = meta.get("pid").and_then(Value::as_i64).unwrap_or(0) as i32;
            if let (true, Some(pipe)) = (procs::process_exists(pid), meta.get("pipe").and_then(Value::as_str)) {
                live.insert(PathBuf::from(pipe));
            }
        }
    }
    let re = regex::Regex::new(r"^termbridge-worker-[0-9a-f]+\.sock$").expect("static regex");
    let mut considered = 0;
    for entry in entries.flatten() {
        if considered >= 2048 {
            break;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if !re.is_match(&name) {
            continue;
        }
        let full = dir.join(&name);
        if live.contains(&full) {
            continue;
        }
        considered += 1;
        unlink_dead_socket(&full).await;
    }
}

/// Refused twice, a moment apart, at the same inode. A worker starting at the
/// same time refuses between its bind and its listen, before its meta exists;
/// one refusal (or any connect error) was enough to delete that live socket.
pub async fn unlink_dead_socket(path: &std::path::Path) {
    let Some(identity) = paths::is_socket(path) else { return };
    let refused = || async {
        let probe = tokio::time::timeout(Duration::from_millis(200), tokio::net::UnixStream::connect(path)).await;
        matches!(probe, Ok(Err(error)) if error.raw_os_error() == Some(libc::ECONNREFUSED))
    };
    if !refused().await {
        return;
    }
    tokio::time::sleep(Duration::from_millis(DEAD_SOCKET_RECHECK_MS)).await;
    if refused().await && paths::is_socket(path) == Some(identity) {
        let _ = std::fs::remove_file(path);
    }
}

const DEAD_SOCKET_RECHECK_MS: u64 = 150;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn orderly_shutdown_normalizes_hangup_but_preserves_failures() {
        for teardown in [Teardown::Shutdown, Teardown::Sigterm, Teardown::Orphaned] {
            assert_eq!(terminal_exit_status(Some(teardown), Some(1), 0), (Some(0), 0));
            assert_eq!(terminal_exit_status(Some(teardown), None, libc::SIGHUP), (Some(0), 0));
            assert_eq!(terminal_exit_status(Some(teardown), None, libc::SIGTERM), (Some(0), 0));
            assert_eq!(terminal_exit_status(Some(teardown), Some(7), 0), (Some(7), 0));
            assert_eq!(terminal_exit_status(Some(teardown), None, libc::SIGKILL), (None, libc::SIGKILL));
            assert_eq!(terminal_exit_status(Some(teardown), None, 0), (None, 0));
        }
        for teardown in [None, Some(Teardown::ForceStop)] {
            assert_eq!(terminal_exit_status(teardown, Some(1), 0), (Some(1), 0));
            assert_eq!(terminal_exit_status(teardown, None, libc::SIGHUP), (None, libc::SIGHUP));
        }
    }

    /// A shutdown finalizes with nothing known; a status the shell was
    /// reaped with meanwhile is the real one.
    #[test]
    fn a_reaped_status_wins_over_an_unknown_one() {
        assert_eq!(known_exit_status(None, 0, Some(pty::Reaped::Exited(7))), (Some(7), 0));
        assert_eq!(known_exit_status(None, 0, Some(pty::Reaped::Signaled(libc::SIGKILL))), (None, libc::SIGKILL));
        assert_eq!(known_exit_status(None, 0, Some(pty::Reaped::Unknown)), (None, 0));
        assert_eq!(known_exit_status(None, 0, None), (None, 0));
        assert_eq!(known_exit_status(Some(3), 0, Some(pty::Reaped::Exited(7))), (Some(3), 0), "a known status is kept");
        // Orderly-shutdown normalization still applies to the reaped status.
        let (code, sig) = known_exit_status(None, 0, Some(pty::Reaped::Signaled(libc::SIGHUP)));
        assert_eq!(terminal_exit_status(Some(Teardown::Shutdown), code, sig), (Some(0), 0));
        let (code, sig) = known_exit_status(None, 0, Some(pty::Reaped::Exited(7)));
        assert_eq!(terminal_exit_status(Some(Teardown::Shutdown), code, sig), (Some(7), 0));
    }

    #[test]
    fn short_output_is_never_paced() {
        let mut pacer = ReadPacer::default();
        assert_eq!(pacer.after_read(200, true), 0);
        for _ in 0..1000 {
            assert_eq!(pacer.after_read(200, false), 0, "a 200 KB burst stays unpaced");
        }
    }

    #[test]
    fn line_by_line_output_is_paced_and_a_full_buffer_backs_off() {
        let mut pacer = ReadPacer::default();
        pacer.after_read(PACE_AFTER_BYTES, true);
        let mut spin = 0;
        for _ in 0..50 {
            spin = pacer.after_read(130, false);
        }
        assert_eq!(spin, SPIN_MAX_US, "small reads grow the wait to its cap");
        assert_eq!(pacer.after_read(700, false), SPIN_MAX_US, "a read over half the buffer keeps it");
        assert_eq!(pacer.after_read(PTY_READ_LIMIT, false), SPIN_MAX_US / 2, "a full buffer halves it");
        assert_eq!(pacer.after_read(130, true), 0, "a new burst starts unpaced");
    }

    #[test]
    fn a_socket_between_bind_and_listen_is_not_swept() {
        use std::os::fd::FromRawFd;
        let dir = std::env::temp_dir().join(format!("tb-sweep-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("starting.sock");
        let _ = std::fs::remove_file(&path);
        // bind(2) without listen(2): connecting is refused until the owner listens.
        let fd = unsafe { libc::socket(libc::AF_UNIX, libc::SOCK_STREAM, 0) };
        assert!(fd >= 0);
        let mut addr: libc::sockaddr_un = unsafe { std::mem::zeroed() };
        addr.sun_family = libc::AF_UNIX as libc::sa_family_t;
        for (slot, byte) in addr.sun_path.iter_mut().zip(path.as_os_str().as_encoded_bytes()) {
            *slot = *byte as libc::c_char;
        }
        let len = std::mem::size_of::<libc::sockaddr_un>() as libc::socklen_t;
        assert_eq!(unsafe { libc::bind(fd, &addr as *const libc::sockaddr_un as *const libc::sockaddr, len) }, 0);
        let owner = unsafe { std::os::fd::OwnedFd::from_raw_fd(fd) };
        let listener = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            assert_eq!(unsafe { libc::listen(std::os::fd::AsRawFd::as_raw_fd(&owner), 16) }, 0);
            std::thread::sleep(Duration::from_millis(500));
            drop(owner);
        });
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        runtime.block_on(unlink_dead_socket(&path));
        assert!(path.exists(), "a worker that was still starting lost its socket");
        listener.join().unwrap();
        runtime.block_on(unlink_dead_socket(&path));
        assert!(!path.exists(), "a socket nobody listens on any more is swept");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_report_that_blocks_does_not_hold_the_watchdog() {
        // Stands in for opening diagnostics.jsonl on a filesystem that hangs.
        let (_hold, blocked) = std::sync::mpsc::channel::<()>();
        let started = Instant::now();
        let finished = report_within(Duration::from_millis(50), move || {
            let _ = blocked.recv();
        });
        assert!(!finished);
        assert!(started.elapsed() < Duration::from_millis(1000), "waited {:?}", started.elapsed());
        assert!(report_within(Duration::from_secs(5), || {}));
    }
}
