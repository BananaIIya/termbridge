//! The daemon's shared state. One thread and one local task set, like the
//! TypeScript daemon's event loop: supervisor, sessions, features and the IPC
//! server are `impl Daemon` blocks in their own modules over this one struct.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::rc::Rc;

use serde_json::Value;
use termbridge_common::paths::TokenCache;
use tokio::sync::Notify;

use crate::leases::{ClaimStore, LeaseTable};
use crate::obj;
use crate::registry::Registry;
use crate::state::TerminalStateMachine;
use crate::worker_client::WorkerClient;

pub const BUILD_ID: &str = env!("TERMBRIDGE_BUILD_ID");

thread_local! {
    static TOKEN: RefCell<Option<TokenCache>> = const { RefCell::new(None) };
    static LOADED_AT: Cell<u64> = const { Cell::new(0) };
}

/// auth.token, re-read when the file changes so replacing it rotates the secret.
pub fn auth_token() -> String {
    TOKEN.with(|cell| {
        let mut cell = cell.borrow_mut();
        let cache = cell.get_or_insert_with(|| TokenCache::new(crate::layout::token_path()));
        cache.current()
    })
}

/// The repository this daemon belongs to, when it runs from a checkout
/// (native/target/release/termbridged or dist/native/termbridged): the
/// nearest ancestor holding both package.json and native/Cargo.toml. Only the
/// claim paste command needs it, and only when no `bin/termbridge` shim is
/// installed.
pub fn repo_root() -> PathBuf {
    if let Some(root) = std::env::var_os("TERMBRIDGE_REPO_ROOT").map(PathBuf::from) {
        return root;
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut dir = exe.parent().map(PathBuf::from);
        for _ in 0..6 {
            let Some(candidate) = dir else { break };
            if candidate.join("package.json").exists() && candidate.join("native").join("Cargo.toml").exists() {
                return candidate;
            }
            dir = candidate.parent().map(PathBuf::from);
        }
    }
    startup_cwd().to_path_buf()
}

static STARTUP_CWD: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// The working directory, read once. getcwd(3) walks the tree upwards opening
/// each parent, and under launchd a parent inside a TCC-protected folder
/// (~/Desktop, ~/Documents) blocks that open until the user answers a consent
/// prompt nobody sees. Read per request it stalled the whole daemon; Node's
/// process.cwd() is cached the same way, so the TypeScript daemon never did.
pub fn startup_cwd() -> &'static std::path::Path {
    STARTUP_CWD.get_or_init(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/")))
}

pub fn runtime() -> Value {
    LOADED_AT.with(|at| {
        if at.get() == 0 {
            at.set(termbridge_common::util::now_ms());
        }
    });
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        other => other,
    };
    Value::Object(obj! {
        "product_version" => termbridge_common::contract::PRODUCT_VERSION,
        "protocol_version" => termbridge_common::contract::IPC_PROTOCOL_VERSION,
        "build_id" => BUILD_ID,
        "node" => format!("rust-daemon {}", termbridge_common::contract::PRODUCT_VERSION),
        "platform" => platform,
        "arch" => arch,
        "loaded_at" => LOADED_AT.with(Cell::get),
        "daemon_impl" => "rust"
    })
}

/// A value several callers wait for while one of them computes it.
pub struct Flight<T: Clone> {
    value: RefCell<Option<T>>,
    notify: Notify,
}

impl<T: Clone> Flight<T> {
    pub fn new() -> Rc<Self> {
        Rc::new(Flight { value: RefCell::new(None), notify: Notify::new() })
    }

    pub fn finish(&self, value: T) {
        *self.value.borrow_mut() = Some(value);
        self.notify.notify_waiters();
    }

    pub async fn wait(&self) -> T {
        loop {
            let notified = self.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(value) = self.value.borrow().clone() {
                return value;
            }
            notified.await;
        }
    }
}

/// A worker this daemon holds an authenticated connection to.
pub struct LiveWorker {
    pub id: String,
    pub generation: u64,
    pub client: Rc<WorkerClient>,
    pub worker_pid: i64,
    pub worker_started_at: Option<i64>,
    pub encoding: String,
    pub shell_kind: String,
    pub heartbeat_misses: Cell<u32>,
    pub body_subscribed: Cell<bool>,
    #[allow(dead_code)]
    pub protocol_version: u64,
    pub capabilities: Vec<String>,
    #[allow(dead_code)]
    pub worker_build_id: Option<String>,
    pub config_pushed: RefCell<Option<String>>,
}

#[derive(Clone, Default)]
pub struct ConnectionStats {
    /// The terminal generation these counters describe; a respawn starts fresh.
    pub generation: u64,
    pub attempts: u64,
    pub last_error: Option<String>,
    pub last_error_at: Option<u64>,
    pub last_connected_at: Option<u64>,
    /// Background readopt failures since the last successful adopt; it backs
    /// off on these. Foreground reconnects (inspect, attach, send) do not count.
    pub consecutive_failures: u32,
    /// Why the last attempt was refused before connecting, if it was. Only some
    /// refusals prove the worker is gone; see `supervisor::WORKER_GONE_REFUSALS`.
    pub last_refusal: Option<&'static str>,
    /// Background readopt leaves the terminal alone until then.
    pub retry_at: u64,
}

#[derive(Clone)]
pub enum AttachEvent {
    Output { data: String, seq: u64 },
    Exit { exit_code: Option<i64>, details: Option<crate::state::ExitDetails> },
}

pub type AttachListener = Rc<dyn Fn(AttachEvent)>;

/// A terminal that attached clients have resized: the size to put back when
/// the last of them detaches, so one attach does not leave the shared PTY
/// at a person's window size for every later reader.
pub struct AttachResize {
    pub generation: u64,
    pub restore: (u64, u64),
    /// Listener keys of the attached clients that resized it.
    pub resizers: HashSet<u64>,
}

pub struct Daemon {
    pub registry: Rc<Registry>,
    pub states: TerminalStateMachine,
    pub started_at: u64,
    // supervisor
    pub live: RefCell<HashMap<String, Rc<LiveWorker>>>,
    pub reconnect_in_flight: RefCell<HashMap<String, Rc<Flight<bool>>>>,
    pub reconnect_stats: RefCell<HashMap<String, ConnectionStats>>,
    pub spawning: RefCell<HashSet<String>>,
    /// Worker processes spawned but not yet handshaken: id -> (pid, start time).
    pub spawned: RefCell<HashMap<String, (i64, Option<i64>)>>,
    pub subscribe_in_flight: RefCell<HashSet<String>>,
    /// Terminals whose heartbeat failure is being handled off the beat, so a
    /// slow handler (waiting behind a stop or delete) is not started twice.
    pub beat_failures_in_flight: RefCell<HashSet<String>>,
    pub beating: Cell<bool>,
    pub disposing: Cell<bool>,
    // sessions
    pub attach_listeners: RefCell<HashMap<String, Vec<(u64, AttachListener)>>>,
    pub listener_ids: Cell<u64>,
    /// The terminal size each attached client found (by listener key).
    pub attach_baselines: RefCell<HashMap<u64, (u64, u64)>>,
    pub attach_resizes: RefCell<HashMap<String, AttachResize>>,
    pub output_waiters: RefCell<HashMap<String, Rc<Notify>>>,
    pub run_waiters: RefCell<HashMap<String, Rc<Notify>>>,
    pub leases: RefCell<LeaseTable>,
    /// The last few terminal.send texts per terminal, so a wait can tell when its
    /// pattern would only match the echo of what was typed.
    pub recent_sends: RefCell<HashMap<String, std::collections::VecDeque<crate::sessions::SentText>>>,
    pub claims: RefCell<ClaimStore>,
    pub creates: RefCell<HashMap<String, Rc<Flight<Value>>>>,
    pub pending_seq: RefCell<HashMap<String, i64>>,
    pub event_output_at: RefCell<HashMap<String, u64>>,
    pub create_slots: Cell<u64>,
    // features
    pub disposed: Cell<bool>,
    pub ticking: Cell<bool>,
    pub last_diag_at: Cell<u64>,
    pub storage_states: RefCell<HashMap<String, String>>,
    pub diagnostics_cache: RefCell<Option<(u64, String, Value)>>,
    pub task_jobs: RefCell<HashMap<String, Rc<Cell<bool>>>>,
    pub task_done: RefCell<HashMap<String, Rc<Flight<()>>>>,
    pub task_group_failures: RefCell<HashMap<String, Value>>,
    // ipc
    pub listening: Cell<bool>,
    pub pipe: RefCell<Option<PathBuf>>,
    pub shutdown_requested: RefCell<Option<Rc<dyn Fn(bool)>>>,
    pub audit_timer: Cell<bool>,
    pub accept_task: RefCell<Option<tokio::task::JoinHandle<()>>>,
    pub connections: RefCell<Vec<Rc<crate::ipc::ConnWriter>>>,
}

impl Daemon {
    pub fn new(registry: Rc<Registry>) -> Rc<Self> {
        Rc::new(Daemon {
            states: TerminalStateMachine::new(registry.clone()),
            registry,
            started_at: termbridge_common::util::now_ms(),
            live: RefCell::new(HashMap::new()),
            reconnect_in_flight: RefCell::new(HashMap::new()),
            reconnect_stats: RefCell::new(HashMap::new()),
            spawning: RefCell::new(HashSet::new()),
            spawned: RefCell::new(HashMap::new()),
            subscribe_in_flight: RefCell::new(HashSet::new()),
            beat_failures_in_flight: RefCell::new(HashSet::new()),
            beating: Cell::new(false),
            disposing: Cell::new(false),
            attach_listeners: RefCell::new(HashMap::new()),
            listener_ids: Cell::new(0),
            attach_baselines: RefCell::new(HashMap::new()),
            attach_resizes: RefCell::new(HashMap::new()),
            output_waiters: RefCell::new(HashMap::new()),
            run_waiters: RefCell::new(HashMap::new()),
            leases: RefCell::new(LeaseTable::default()),
            recent_sends: RefCell::new(HashMap::new()),
            claims: RefCell::new(ClaimStore::default()),
            creates: RefCell::new(HashMap::new()),
            pending_seq: RefCell::new(HashMap::new()),
            event_output_at: RefCell::new(HashMap::new()),
            create_slots: Cell::new(0),
            disposed: Cell::new(false),
            ticking: Cell::new(false),
            last_diag_at: Cell::new(0),
            storage_states: RefCell::new(HashMap::new()),
            diagnostics_cache: RefCell::new(None),
            task_jobs: RefCell::new(HashMap::new()),
            task_done: RefCell::new(HashMap::new()),
            task_group_failures: RefCell::new(HashMap::new()),
            listening: Cell::new(false),
            pipe: RefCell::new(None),
            shutdown_requested: RefCell::new(None),
            audit_timer: Cell::new(false),
            accept_task: RefCell::new(None),
            connections: RefCell::new(Vec::new()),
        })
    }

    pub fn live(&self, id: &str) -> Option<Rc<LiveWorker>> {
        self.live.borrow().get(id).cloned()
    }

    pub fn has_live(&self, id: &str) -> bool {
        self.live.borrow().contains_key(id)
    }

    pub fn live_ids(&self) -> Vec<String> {
        self.live.borrow().keys().cloned().collect()
    }

    /// For reporting only (doctor, health): the last good or default values.
    pub fn config(&self) -> crate::config::Config {
        crate::config::load_or_default()
    }

    /// For anything that starts or recreates a terminal: fails closed when
    /// config.json exists but cannot be parsed and no earlier version of it
    /// parsed in this daemon. The defaults would allow every project root and
    /// reset allowed_shells, so they are never a stand-in for a broken file.
    pub fn config_checked(&self) -> Result<crate::config::Config, Value> {
        crate::config::load().map_err(|error| config_refusal(&error))
    }

    /// registry.audit with the deferred flush timer the TypeScript registry keeps.
    pub fn audit(self: &Rc<Self>, client_id: Option<&str>, terminal_id: Option<&str>, action: &str, digest: Option<String>, result_code: Option<&str>) {
        let schedule = self.registry.audit(crate::registry::AuditEvent {
            client_id: client_id.map(str::to_string),
            terminal_id: terminal_id.map(str::to_string),
            action: action.to_string(),
            argument_digest: digest,
            result_code: result_code.map(str::to_string),
        });
        if schedule {
            self.schedule_audit_flush();
        }
    }

    pub fn schedule_audit_flush(self: &Rc<Self>) {
        if self.audit_timer.get() {
            return;
        }
        self.audit_timer.set(true);
        let daemon = self.clone();
        let delay = self.registry.audit_retry_delay_ms();
        tokio::task::spawn_local(async move {
            crate::util::sleep_ms(delay).await;
            daemon.audit_timer.set(false);
            if daemon.registry.flush_audit().is_err() {
                daemon.schedule_audit_flush();
            }
        });
    }
}

/// The reply for a request refused because config.json is unusable.
pub fn config_refusal(error: &str) -> Value {
    let path = crate::layout::config_path().display().to_string();
    crate::results::fail_full(
        crate::results::code::CONFIG_INVALID,
        &format!("{error}. TermBridge will not create, recreate or claim terminals, or start task groups, until {path} parses again; existing terminals can still be listed, inspected, read, stopped and deleted. Fix the file, or delete it to return to the defaults."),
        obj! { "config_path" => path, "config_error" => error },
        Some(serde_json::json!([{ "action": "fix_config", "tool": "terminal_doctor", "history_recoverable": false }])),
        None,
    )
}

thread_local! {
    static AUDIT_KEY: std::cell::OnceCell<Vec<u8>> = const { std::cell::OnceCell::new() };
}

/// The per-install secret that keys audit digests: random, created once,
/// 0600 in the state directory. If it cannot be read or created, a key for
/// this process only is used, so digests still never become plain hashes.
fn audit_key() -> Vec<u8> {
    AUDIT_KEY.with(|key| {
        key.get_or_init(|| match termbridge_common::paths::read_or_create_token(&crate::layout::audit_key_path()) {
            Ok(secret) if secret.len() >= 32 => secret.into_bytes(),
            _ => termbridge_common::paths::random_hex(32).into_bytes(),
        })
        .clone()
    })
}

/// The audit log's fingerprint of an argument (sent text, a claim name).
/// Keyed, so a low-entropy input such as a password or an OTP typed into a
/// terminal cannot be recovered by hashing guesses; equal inputs still match.
pub fn digest(text: &str) -> String {
    crate::util::hmac_16(&audit_key(), text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_matches_rfc_4231() {
        // Test case 2.
        let mac = crate::util::hmac_sha256(b"Jefe", b"what do ya want for nothing?");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
        // Test case 6: a key longer than the block is hashed first.
        let mac = crate::util::hmac_sha256(&[0xaa; 131], b"Test Using Larger Than Block-Size Key - Hash Key First");
        let hex: String = mac.iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(hex, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54");
    }

    #[test]
    fn audit_digests_are_keyed_by_a_private_install_secret() {
        use std::os::unix::fs::PermissionsExt;
        crate::layout::init_test_home();
        let otp = "424242";
        let digest_one = digest(otp);
        assert_eq!(digest_one.len(), 16);
        assert_eq!(digest(otp), digest_one, "equal input, equal digest");
        assert_ne!(digest_one, crate::layout::sha256_hex(otp)[..16], "an unsalted hash is brute-forceable");
        let key_file = crate::layout::audit_key_path();
        assert_eq!(std::fs::metadata(&key_file).unwrap().permissions().mode() & 0o777, 0o600);
        let secret = std::fs::read_to_string(&key_file).unwrap();
        assert_eq!(digest_one, crate::util::hmac_16(secret.trim().as_bytes(), otp), "the digest is keyed by that file");
    }
}
