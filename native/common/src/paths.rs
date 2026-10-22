//! Safe writes inside the state tree, the auth token and socket helpers.
//!
//! Where things live is not decided here: the daemon resolves every path and
//! hands them over in the boot file (boot.rs). This module only knows the state
//! root it was given, so it can refuse to write through symlinks that leave it
//! and refuse to bring back a root that was deleted on purpose.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;

use crate::util::now_ms;

static STATE_ROOT: OnceLock<PathBuf> = OnceLock::new();

/// Set once, from the boot file or the daemon's resolved home, before anything writes.
pub fn init_state_root(root: &Path) {
    let resolved = resolve(root);
    if resolved.as_os_str().is_empty() {
        panic!("init_state_root refused an empty path");
    }
    let _ = STATE_ROOT.set(resolved);
}

/// The configured root. Panics if `init_state_root` has not run: an empty
/// fallback is a prefix of every absolute path and would chmod `$HOME`.
pub fn state_root() -> PathBuf {
    try_state_root().unwrap_or_else(|| panic!("init_state_root must be called before any state-tree access"))
}

/// The configured root, if `init_state_root` has run with a real path.
pub fn try_state_root() -> Option<PathBuf> {
    STATE_ROOT.get().cloned().filter(|root| !root.as_os_str().is_empty())
}

fn configured_state_root() -> Option<PathBuf> {
    try_state_root()
}

/// `path.resolve` without touching the filesystem: absolute, `.`/`..` collapsed,
/// no trailing separator. Symlinks are deliberately left alone, exactly as Node does.
pub fn resolve(input: &Path) -> PathBuf {
    let joined = if input.is_absolute() {
        input.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/")).join(input)
    };
    let mut out = PathBuf::from("/");
    for part in joined.components() {
        match part {
            Component::RootDir | Component::Prefix(_) | Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(name),
        }
    }
    out
}

pub fn uid() -> u32 {
    unsafe { libc::getuid() }
}

pub fn prepare_socket_directory(pipe: &Path) -> io::Result<()> {
    let dir = pipe.parent().unwrap_or(Path::new("/"));
    mkdir_p_mode(dir, 0o700)?;
    let meta = fs::symlink_metadata(dir)?;
    if !meta.is_dir() || meta.file_type().is_symlink() || meta.uid() != uid() {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("IPC directory is not owned by the current user: {}", dir.display()),
        ));
    }
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
}

pub fn mkdir_p_mode(dir: &Path, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(mode).create(dir)
}

/// Refuse to mkdir/chmod through a symlink that lands outside the state tree.
fn assert_inside_state_tree(target: &Path) -> io::Result<()> {
    let Some(root) = configured_state_root() else {
        return Ok(());
    };
    let root_real = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
    let abs = resolve(target);
    let Ok(rel) = abs.strip_prefix(&root) else { return Ok(()) };
    let mut acc = root.clone();
    for seg in rel.components() {
        acc.push(seg);
        let Ok(meta) = fs::symlink_metadata(&acc) else { return Ok(()) };
        if !meta.file_type().is_symlink() {
            continue;
        }
        let real = fs::canonicalize(&acc).map_err(|_| {
            io::Error::new(io::ErrorKind::PermissionDenied, "Refusing dangling symlink in the TermBridge state tree")
        })?;
        if !real.starts_with(&root_real) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "Refusing symlink that escapes the TermBridge state tree",
            ));
        }
    }
    Ok(())
}

static ROOT_LOCK: OnceLock<(u64, u64)> = OnceLock::new();

/// Called once startup is done. From then on nothing in this process may
/// create the state root again: a recursive mkdir for a checkpoint, a
/// diagnostic or a token re-read would otherwise bring back a HOME that was
/// deleted on purpose and leave it behind after the worker exits. A root that
/// is missing, or was replaced by a new directory, refuses the write.
pub fn lock_state_root() {
    let identity = fs::metadata(state_root()).map(|m| (m.dev(), m.ino())).unwrap_or((u64::MAX, u64::MAX));
    let _ = ROOT_LOCK.set(identity);
}

fn assert_state_root_intact() -> io::Result<()> {
    let Some(expected) = ROOT_LOCK.get() else { return Ok(()) };
    match fs::metadata(state_root()) {
        Ok(meta) if (meta.dev(), meta.ino()) == *expected => Ok(()),
        Ok(_) => Err(io::Error::new(io::ErrorKind::NotFound, "TermBridge state root was replaced")),
        Err(_) => Err(io::Error::new(io::ErrorKind::NotFound, "TermBridge state root is gone")),
    }
}

/// False once the root locked by `lock_state_root` is gone or was replaced;
/// always true before the lock.
pub fn state_root_intact() -> bool {
    assert_state_root_intact().is_ok()
}

/// mkdir 0700 and chmod every ancestor up to the state root, ignoring umask.
pub fn ensure_private_dir(dir: &Path) -> io::Result<()> {
    assert_state_root_intact()?;
    assert_inside_state_tree(dir)?;
    mkdir_p_mode(dir, 0o700)?;
    assert_inside_state_tree(dir)?;
    if fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).is_err() {
        return Ok(());
    }
    if let Some(stop) = configured_state_root() {
        chmod_ancestors_until(dir, &stop);
    }
    Ok(())
}

/// chmod every ancestor of `dir` up to `stop` inclusive. An empty `stop` is
/// treated as unset: `Path::starts_with("")` is true for every absolute path,
/// and walking that would lock down `$HOME` and `/`.
fn chmod_ancestors_until(dir: &Path, stop: &Path) {
    if stop.as_os_str().is_empty() {
        return;
    }
    let stop = resolve(stop);
    let mut current = resolve(dir).parent().map(Path::to_path_buf);
    for _ in 0..12 {
        let Some(dir) = current else { break };
        if !dir.starts_with(&stop) {
            break;
        }
        if fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).is_err() {
            break;
        }
        if dir == stop {
            break;
        }
        current = dir.parent().map(Path::to_path_buf);
    }
}

/// The directory that holds `file`, created privately.
pub fn ensure_parent_dir(file: &Path) -> io::Result<()> {
    match file.parent() {
        Some(dir) => ensure_private_dir(dir),
        None => Ok(()),
    }
}

pub fn restrict_to_current_user(file: &Path) {
    let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn temp_path_for(file: &Path) -> PathBuf {
    let n = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut name = file.as_os_str().to_os_string();
    name.push(format!(".{}.{}.{}.tmp", std::process::id(), now_ms(), n));
    PathBuf::from(name)
}

/// Write a sibling temp file, optionally fsync, then rename it over the target
/// so a crash can never leave a truncated file behind.
///
/// The fsync is plain fsync(2), as in the TypeScript worker. `File::sync_all`
/// is F_FULLFSYNC on macOS, which also flushes the drive's cache: about 4 ms a
/// call instead of well under 1 ms, on the event loop, three times per tracked
/// run. Crash safety is the same either way; only power loss differs.
pub fn atomic_write(file: &Path, data: &[u8], fsync: bool) -> io::Result<()> {
    let tmp = temp_path_for(file);
    let result = (|| {
        let mut handle = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .custom_flags(libc::O_CLOEXEC)
            .open(&tmp)?;
        handle.write_all(data)?;
        if fsync && unsafe { libc::fsync(std::os::fd::AsRawFd::as_raw_fd(&handle)) } != 0 {
            return Err(io::Error::last_os_error());
        }
        drop(handle);
        fs::rename(&tmp, file)
    })();
    if let Err(error) = result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    restrict_to_current_user(file);
    Ok(())
}

fn read_trimmed(file: &Path) -> String {
    let mut text = String::new();
    if let Ok(mut handle) = File::open(file) {
        let _ = handle.read_to_string(&mut text);
    }
    text.trim().to_string()
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    if getrandom::fill(&mut buf).is_err() {
        // Only reachable if the kernel RNG is unavailable; still unique per process.
        for (i, byte) in buf.iter_mut().enumerate() {
            *byte = ((now_ms() >> (i % 8)) as u8) ^ (std::process::id() as u8).wrapping_add(i as u8);
        }
    }
    buf.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn random_uuid() -> String {
    let mut buf = [0u8; 16];
    let _ = getrandom::fill(&mut buf);
    buf[6] = (buf[6] & 0x0f) | 0x40;
    buf[8] = (buf[8] & 0x3f) | 0x80;
    let hex: String = buf.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

/// Everyone (daemon, MCP, worker) converges on the first token written.
pub fn read_or_create_token(file: &Path) -> io::Result<String> {
    ensure_parent_dir(file)?;
    let existing = read_trimmed(file);
    if !existing.is_empty() {
        return Ok(existing);
    }
    let token = random_hex(32);
    let created = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_CLOEXEC)
        .open(file)
        .and_then(|mut handle| handle.write_all(token.as_bytes()));
    if created.is_err() {
        let winner = read_trimmed(file);
        if !winner.is_empty() {
            return Ok(winner);
        }
        atomic_write(file, token.as_bytes(), true)?;
        let back = read_trimmed(file);
        return Ok(if back.is_empty() { token } else { back });
    }
    restrict_to_current_user(file);
    Ok(token)
}

/// Re-read on every request so replacing auth.token rotates the secret without
/// a restart. A cheap mtime check keeps that from being a read per frame.
pub struct TokenCache {
    file: PathBuf,
    mtime: Option<(i64, i64, u64)>,
    value: String,
}

impl TokenCache {
    pub fn new(file: PathBuf) -> Self {
        Self { file, mtime: None, value: String::new() }
    }

    /// The token, or an empty string (which authorizes nobody) when it cannot
    /// be read or created. Fails closed once the state root locked at startup
    /// is gone or replaced: the token is never re-minted into a deleted tree,
    /// and a token in a replacement tree is not ours.
    pub fn current(&mut self) -> String {
        if !state_root_intact() {
            self.value.clear();
            self.mtime = None;
            return String::new();
        }
        let stamp = fs::metadata(&self.file).ok().map(|meta| (meta.mtime(), meta.mtime_nsec(), meta.ino()));
        if stamp.is_some() && stamp == self.mtime && !self.value.is_empty() {
            return self.value.clone();
        }
        self.value = read_or_create_token(&self.file).unwrap_or_default();
        self.mtime = fs::metadata(&self.file).ok().map(|meta| (meta.mtime(), meta.mtime_nsec(), meta.ino()));
        self.value.clone()
    }
}

pub fn tokens_equal(left: &str, right: &str) -> bool {
    let (a, b) = (left.as_bytes(), right.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub fn is_socket(path: &Path) -> Option<(u64, u64)> {
    use std::os::unix::fs::FileTypeExt;
    let meta = fs::symlink_metadata(path).ok()?;
    meta.file_type().is_socket().then(|| (meta.dev(), meta.ino()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mode(path: &Path) -> u32 {
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn ancestor_chmod_stops_at_the_state_root_and_ignores_an_empty_root() {
        let base = std::env::temp_dir().join(format!("tb-paths-chmod-{}", std::process::id()));
        let home = base.join("a").join("b").join("home");
        let leaf = home.join("state");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&leaf).unwrap();
        for path in [&base, &base.join("a"), &base.join("a").join("b"), &home, &leaf] {
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        chmod_ancestors_until(&leaf, Path::new(""));
        assert_eq!(mode(&base), 0o755, "an unset root must not chmod ancestors");
        assert_eq!(mode(&base.join("a")), 0o755);
        assert_eq!(mode(&home), 0o755);
        chmod_ancestors_until(&leaf, &home);
        assert_eq!(mode(&base), 0o755, "directories above the state root stay untouched");
        assert_eq!(mode(&base.join("a")), 0o755);
        assert_eq!(mode(&base.join("a").join("b")), 0o755);
        assert_eq!(mode(&home), 0o700);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn state_root_panics_before_init() {
        if try_state_root().is_some() {
            return;
        }
        assert!(std::panic::catch_unwind(state_root).is_err());
    }
}
