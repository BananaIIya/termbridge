//! Starting a worker (formerly apps/daemon/worker-spawn.ts, removed in S2): the
//! boot file, the detached process, and the handshake that proves it is the
//! one we started.

use std::cell::Cell;
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::rc::Rc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use termbridge_common::boot::{Boot, Paths, BOOT_VERSION as WORKER_BOOT_VERSION};
use termbridge_common::contract::{MIN_WORKER_PROTOCOL_VERSION, WORKER_PROTOCOL_VERSION};
use termbridge_common::paths::{atomic_write, ensure_private_dir};
use termbridge_common::procs::process_exists;
use termbridge_common::wire::Positive;

use crate::config::Config;
use crate::daemon::BUILD_ID;
use crate::disk::{discard_worker_boot, read_worker_meta, WorkerMeta};
use crate::layout;
use crate::worker_client::WorkerClient;

pub struct SpawnInput {
    pub id: String,
    pub generation: u64,
    pub cwd: String,
    pub cols: u64,
    pub rows: u64,
    pub command: Option<String>,
    pub keep_awake: Option<bool>,
    pub env: Option<BTreeMap<String, String>>,
}

fn positive(value: u64) -> Positive {
    serde_json::from_value(Value::from(value.max(1))).expect("positive")
}

pub fn worker_boot(input: &SpawnInput, config: &Config) -> Result<Boot, String> {
    Ok(Boot {
        boot_version: WORKER_BOOT_VERSION,
        id: input.id.clone(),
        generation: positive(input.generation),
        command: input.command.clone().unwrap_or_default(),
        cwd: input.cwd.clone(),
        cols: positive(input.cols),
        rows: positive(input.rows),
        keep_awake: input.keep_awake.unwrap_or(false),
        env: input.env.clone(),
        daemon_build_id: BUILD_ID.to_string(),
        paths: Paths {
            state_root: layout::state_root(),
            watch_state_root: std::env::var_os("TERMBRIDGE_HOME").is_some_and(|v| !v.is_empty()),
            socket: layout::worker_pipe_name(&input.id, input.generation)?,
            token_file: layout::token_path(),
            diagnostics_file: layout::diagnostics_path(),
            workers_dir: layout::workers_dir(),
            meta_file: layout::worker_meta_path(&input.id),
            log_dir: layout::log_dir_for(&input.id, input.generation),
            exit_file: layout::exit_file_path(&input.id, input.generation),
            checkpoint_file: layout::checkpoint_path(&input.id, input.generation),
            run_dir: layout::run_directory(&input.id, input.generation),
        },
        config: config.worker_config(),
    })
}

fn executable(path: &Path) -> bool {
    std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).map(|c| unsafe { libc::access(c.as_ptr(), libc::X_OK) } == 0).unwrap_or(false)
}

/// The worker binary: TERMBRIDGE_WORKER_BIN when set, otherwise
/// `termbridge-worker` next to this daemon. There is no other implementation.
pub fn worker_program() -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(bin) = TEST_WORKER_PROGRAM.with(|p| p.borrow().clone()) {
        return Ok(bin);
    }
    if let Some(bin) = std::env::var("TERMBRIDGE_WORKER_BIN").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        let resolved = termbridge_common::paths::resolve(Path::new(&bin));
        if !executable(&resolved) {
            return Err(format!("TERMBRIDGE_WORKER_BIN is not an executable file: {}", resolved.display()));
        }
        return Ok(resolved);
    }
    let sibling = std::env::current_exe().ok().and_then(|exe| exe.parent().map(|dir| dir.join("termbridge-worker")));
    match sibling {
        Some(path) if executable(&path) => Ok(path),
        Some(path) => Err(format!("worker binary missing: {} is not executable; reinstall with `termbridge install` or set TERMBRIDGE_WORKER_BIN", path.display())),
        None => Err("worker binary missing: cannot resolve this daemon's own path; set TERMBRIDGE_WORKER_BIN".to_string()),
    }
}

#[cfg(test)]
thread_local! {
    /// A stand-in worker for this test thread only; the environment is shared
    /// by every test in the process.
    pub static TEST_WORKER_PROGRAM: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

pub struct Spawned {
    pub pid: Option<u32>,
    /// Set once the child process has exited (it was reaped here).
    pub exited: Rc<Cell<Option<Option<i32>>>>,
}

pub fn spawn_worker(input: &SpawnInput, config: &Config) -> Result<Spawned, String> {
    let program = worker_program()?;
    layout::ensure_state_dirs().map_err(|e| e.to_string())?;
    let log_path = layout::worker_log_path(&input.id);
    let log = OpenOptions::new().append(true).create(true).mode(0o600).open(&log_path).ok();
    if log.is_some() {
        termbridge_common::paths::restrict_to_current_user(&log_path);
    }
    let boot_file = layout::worker_boot_path(&input.id);
    let result = (|| -> Result<Spawned, String> {
        ensure_private_dir(&layout::worker_boot_dir()).map_err(|e| e.to_string())?;
        let boot = worker_boot(input, config)?;
        let mut text = serde_json::to_vec(&boot).map_err(|e| e.to_string())?;
        text.push(b'\n');
        atomic_write(&boot_file, &text, true).map_err(|e| e.to_string())?;
        let mut command = tokio::process::Command::new(&program);
        command
            .current_dir(layout::state_root())
            .env("TERMBRIDGE_WORKER_ID", &input.id)
            .env("TERMBRIDGE_GENERATION", input.generation.to_string())
            .env("TERMBRIDGE_WORKER_BOOT", &boot_file)
            .stdin(Stdio::null())
            .kill_on_drop(false);
        match &log {
            Some(file) => {
                let out = file.try_clone().map_err(|e| e.to_string())?;
                let err = file.try_clone().map_err(|e| e.to_string())?;
                command.stdout(Stdio::from(out)).stderr(Stdio::from(err));
            }
            None => {
                command.stdout(Stdio::null()).stderr(Stdio::null());
            }
        }
        unsafe {
            // Detached like Node's `detached: true`: its own session, so the
            // worker outlives this daemon and its process group.
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut child = command.spawn().map_err(|error| {
            let _ = std::fs::write(&log_path, format!("spawn failed: {error}\n"));
            error.to_string()
        })?;
        let pid = child.id();
        let exited = Rc::new(Cell::new(None));
        let flag = exited.clone();
        tokio::task::spawn_local(async move {
            let status = child.wait().await.ok().and_then(|s| s.code());
            flag.set(Some(status));
        });
        Ok(Spawned { pid, exited })
    })();
    if result.is_err() {
        discard_worker_boot(&input.id);
    }
    result
}

#[derive(Deserialize)]
pub struct PingReply {
    pub pid: u64,
    pub generation: u64,
    pub protocol_version: Option<u64>,
    pub capabilities: Option<Vec<String>>,
    pub worker_build_id: Option<String>,
    pub durable_seq: Option<u64>,
}

pub struct Protocol {
    pub version: u64,
    pub capabilities: Vec<String>,
    pub build_id: Option<String>,
}

/// checkWorkerProtocol.
pub fn check_protocol(ping: &PingReply) -> Result<Protocol, String> {
    let version = ping.protocol_version.unwrap_or(1);
    if version > WORKER_PROTOCOL_VERSION as u64 || version < MIN_WORKER_PROTOCOL_VERSION as u64 {
        return Err(format!("worker speaks protocol {version}; this daemon supports {MIN_WORKER_PROTOCOL_VERSION}..{WORKER_PROTOCOL_VERSION}"));
    }
    Ok(Protocol { version, capabilities: ping.capabilities.clone().unwrap_or_default(), build_id: ping.worker_build_id.clone() })
}

fn worker_log_tail(id: &str) -> String {
    let Ok(text) = std::fs::read(layout::worker_log_path(id)) else { return String::new() };
    let start = text.len().saturating_sub(4000);
    String::from_utf8_lossy(&text[start..]).into_owned()
}

fn with_worker_log(id: &str, message: String) -> String {
    let tail = worker_log_tail(id);
    if tail.is_empty() { message } else { format!("{message}\n--- worker log ---\n{tail}") }
}

/// waitForWorker: until the worker's meta names the expected pipe and its ping
/// answers with the expected generation, pid and a supported protocol.
pub async fn wait_for_worker(id: &str, timeout_ms: u64, generation: u64, spawned: &Spawned) -> Result<WorkerMeta, String> {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut last_error: Option<String> = None;
    while Instant::now() < deadline {
        if let Some(code) = spawned.exited.get() {
            let code = code.map(|c| c.to_string()).unwrap_or_else(|| "null".into());
            return Err(with_worker_log(id, format!("worker process exited during handshake code={code} signal=null")));
        }
        let meta = read_worker_meta(id);
        let pipe = layout::worker_pipe_name(id, generation).ok();
        if let Some(meta) = meta.filter(|m| m.generation == generation && Some(PathBuf::from(&m.pipe)) == pipe && process_exists(m.pid as i32)) {
            let client = WorkerClient::new(Path::new(&meta.pipe));
            let attempt = async {
                client.connect(800).await?;
                let ping: PingReply = client.call("ping", json!({}), 800).await?;
                if ping.generation != generation {
                    return Err(format!("worker generation mismatch: expected {generation}, found {}", ping.generation));
                }
                if ping.pid != meta.pid {
                    return Err("worker pid mismatch".to_string());
                }
                check_protocol(&ping).map_err(|e| format!("PROTOCOL:{e}"))?;
                Ok(())
            };
            let outcome = attempt.await;
            client.close();
            match outcome {
                Ok(()) => return Ok(meta),
                Err(error) if error.starts_with("PROTOCOL:") => return Err(with_worker_log(id, error.trim_start_matches("PROTOCOL:").to_string())),
                Err(error) => last_error = Some(error),
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        } else {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }
    Err(with_worker_log(id, last_error.unwrap_or_else(|| "worker handshake timed out".into())))
}

/// The native worker binary's own build id, for mixed-build detection.
pub async fn native_worker_build_id() -> Option<String> {
    let bin = worker_program().ok()?;
    let output = tokio::time::timeout(Duration::from_secs(2), tokio::process::Command::new(bin).arg("--build-id").stdin(Stdio::null()).output()).await.ok()?.ok()?;
    let id = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && id.len() >= 8 && id.bytes().all(|b| b.is_ascii_hexdigit())).then_some(id)
}
