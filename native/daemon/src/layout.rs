//! The state-tree layout (packages/state-paths): where every TermBridge file
//! and socket lives. The daemon owns it and hands workers their paths in the
//! boot file.

use std::fs;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use sha2::{Digest, Sha256};
use termbridge_common::paths::{resolve, uid};

pub fn default_state_root() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"));
    if cfg!(target_os = "macos") {
        home.join("Library").join("Application Support").join("TermBridge")
    } else {
        home.join(".local").join("share").join("termbridge")
    }
}

/// Where the state tree should live, from the environment. Call
/// `init_state_root` with this once from `main` before any other path helper.
pub fn resolve_state_root() -> PathBuf {
    match std::env::var_os("TERMBRIDGE_HOME").filter(|v| !v.is_empty()) {
        Some(home) => resolve(Path::new(&home)),
        None => default_state_root(),
    }
}

/// The initialized state tree. Panics if `main` has not called `init_state_root`.
pub fn state_root() -> PathBuf {
    termbridge_common::paths::state_root()
}

pub fn is_default_state_root() -> bool {
    resolve(&state_root()) == resolve(&default_state_root())
}

pub fn sha256_hex(text: &str) -> String {
    let digest = Sha256::digest(text.as_bytes());
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn current_user_sid() -> String {
    uid().to_string()
}

fn socket_dir_usable(dir: &Path) -> bool {
    if termbridge_common::paths::mkdir_p_mode(dir, 0o700).is_err() {
        return false;
    }
    match fs::symlink_metadata(dir) {
        Ok(meta) => meta.is_dir() && !meta.file_type().is_symlink() && meta.uid() == uid(),
        Err(_) => false,
    }
}

static SOCKET_DIR: OnceLock<PathBuf> = OnceLock::new();

/// A short per-user directory under /tmp (macOS) or $XDG_RUNTIME_DIR, so socket
/// paths stay below the 104-byte sockaddr limit; state/run when that is unusable.
pub fn socket_directory() -> Result<PathBuf, String> {
    if let Some(dir) = SOCKET_DIR.get() {
        return Ok(dir.clone());
    }
    let base = std::env::var_os("XDG_RUNTIME_DIR")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| if cfg!(target_os = "macos") { PathBuf::from("/tmp") } else { std::env::temp_dir() });
    let preferred = base.join(format!("termbridge-{}", current_user_sid()));
    if socket_dir_usable(&preferred) {
        let _ = SOCKET_DIR.set(preferred.clone());
        return Ok(preferred);
    }
    let fallback = state_root().join("run");
    if !socket_dir_usable(&fallback) {
        return Err(format!("IPC directory is not owned by the current user: {}", preferred.display()));
    }
    let _ = SOCKET_DIR.set(fallback.clone());
    Ok(fallback)
}

pub fn prepare_socket_directory(pipe: &Path) -> Result<(), String> {
    let dir = pipe.parent().ok_or("socket path has no directory")?;
    termbridge_common::paths::mkdir_p_mode(dir, 0o700).map_err(|e| e.to_string())?;
    let meta = fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid() {
        return Err(format!("IPC directory is not owned by the current user: {}", dir.display()));
    }
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    Ok(())
}

pub fn pipe_name_for_user() -> Result<PathBuf, String> {
    let hash = sha256_hex(&format!("{}:{}", current_user_sid(), state_root().display()));
    Ok(socket_directory()?.join(format!("termbridge-v1-{}.sock", &hash[..16])))
}

pub fn worker_pipe_name(id: &str, generation: u64) -> Result<PathBuf, String> {
    let hash = sha256_hex(&format!("{}:{}:{}:{}", current_user_sid(), state_root().display(), id, generation));
    Ok(socket_directory()?.join(format!("termbridge-worker-{}.sock", &hash[..16])))
}

pub fn config_path() -> PathBuf {
    state_root().join("config.json")
}

/// The secret that keys audit digests (sessions' `digest`).
pub fn audit_key_path() -> PathBuf {
    state_root().join("state").join("audit.key")
}

pub fn token_path() -> PathBuf {
    state_root().join("auth.token")
}

pub fn pid_path() -> PathBuf {
    state_root().join("daemon.pid")
}

pub fn db_path() -> PathBuf {
    state_root().join("state").join("terminals.db")
}

pub fn logs_root() -> PathBuf {
    state_root().join("state").join("logs")
}

pub fn screens_root() -> PathBuf {
    state_root().join("state").join("screens")
}

pub fn workers_dir() -> PathBuf {
    state_root().join("state").join("workers")
}

pub fn commands_root() -> PathBuf {
    state_root().join("state").join("commands")
}

pub fn daemon_log_path() -> PathBuf {
    state_root().join("daemon.log")
}

pub fn launch_agent_log_path() -> PathBuf {
    state_root().join("launch-agent.log")
}

pub fn worker_log_path(id: &str) -> PathBuf {
    workers_dir().join(format!("{id}.log"))
}

pub fn worker_meta_path(id: &str) -> PathBuf {
    workers_dir().join(format!("{id}.json"))
}

pub fn worker_boot_dir() -> PathBuf {
    workers_dir().join("boot")
}

pub fn worker_boot_path(id: &str) -> PathBuf {
    worker_boot_dir().join(format!("{id}.json"))
}

pub fn log_dir_for(id: &str, generation: u64) -> PathBuf {
    logs_root().join(id).join(generation.to_string())
}

pub fn exit_file_path(id: &str, generation: u64) -> PathBuf {
    log_dir_for(id, generation).join("exit.json")
}

pub fn checkpoint_path(id: &str, generation: u64) -> PathBuf {
    screens_root().join(id).join(generation.to_string()).join("checkpoint.json")
}

pub fn run_directory(id: &str, generation: u64) -> PathBuf {
    commands_root().join(id).join(generation.to_string())
}

pub fn diagnostics_path() -> PathBuf {
    match std::env::var_os("TERMBRIDGE_DIAGNOSTICS_FILE").filter(|v| !v.is_empty()) {
        Some(file) => PathBuf::from(file),
        None => state_root().join("diagnostics.jsonl"),
    }
}

pub const LAUNCH_AGENT_LABEL: &str = "io.termbridge.daemon";

pub fn launch_agent_label() -> String {
    if let Some(label) = std::env::var("TERMBRIDGE_LAUNCH_AGENT_LABEL").ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty()) {
        return label;
    }
    if is_default_state_root() {
        return LAUNCH_AGENT_LABEL.to_string();
    }
    let digest = sha256_hex(&state_root().display().to_string());
    format!("{LAUNCH_AGENT_LABEL}.home-{}", &digest[..12])
}

/// ensureStateDirs: every directory of the tree, 0700.
pub fn ensure_state_dirs() -> std::io::Result<()> {
    let root = state_root();
    for dir in [root.clone(), root.join("state"), logs_root(), screens_root(), workers_dir(), root.join("bin"), root.join("run")] {
        termbridge_common::paths::ensure_private_dir(&dir)?;
    }
    Ok(())
}

fn walk_private_tree(dir: &Path, depth: usize, launchers: bool) {
    let Ok(meta) = fs::symlink_metadata(dir) else { return };
    if meta.file_type().is_symlink() {
        return;
    }
    if !meta.is_dir() {
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o600));
        return;
    }
    let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    if depth > 16 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            walk_private_tree(&path, depth + 1, false);
        } else {
            // Only the shipped launchers directly under bin are executable.
            // Restore the bit even if an older daemon removed it.
            let launcher = launchers && entry.file_name().to_str().is_some_and(|name| matches!(name, "termbridge" | "termbridge-mcp" | "termbridged"));
            let _ = fs::set_permissions(&path, fs::Permissions::from_mode(if launcher && meta.is_file() { 0o700 } else { 0o600 }));
        }
    }
}

/// lockDownStateTree.
pub fn lock_down_state_tree() {
    let _ = ensure_state_dirs();
    let root = state_root();
    let _ = fs::set_permissions(&root, fs::Permissions::from_mode(0o700));
    walk_private_tree(&root.join("state"), 0, false);
    walk_private_tree(&root.join("run"), 0, false);
    walk_private_tree(&root.join("bin"), 0, true);
    for file in [token_path(), db_path(), daemon_log_path(), launch_agent_log_path(), pid_path(), config_path()] {
        if let Ok(meta) = fs::metadata(&file) {
            let mode = if meta.is_dir() { 0o700 } else { 0o600 };
            let _ = fs::set_permissions(&file, fs::Permissions::from_mode(mode));
        }
    }
    restrict_sqlite(&db_path());
}

#[cfg(test)]
pub fn init_test_home() -> PathBuf {
    let root = std::env::temp_dir().join(format!("tb-daemon-test-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&root);
    termbridge_common::paths::init_state_root(&root);
    let case = root.join(termbridge_common::paths::random_hex(6));
    let _ = std::fs::create_dir_all(&case);
    case
}

pub fn restrict_sqlite(file: &Path) {
    termbridge_common::paths::restrict_to_current_user(file);
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut extra = file.as_os_str().to_os_string();
        extra.push(suffix);
        let extra = PathBuf::from(extra);
        if extra.exists() {
            termbridge_common::paths::restrict_to_current_user(&extra);
        }
    }
}
