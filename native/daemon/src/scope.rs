//! Project identity and scope (packages/project-scope): path normalization,
//! allowed_roots and git worktree detection.

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use termbridge_common::paths::resolve;

#[derive(Clone, Debug)]
pub struct NormalizedPath {
    pub display: String,
    pub key: String,
    pub exists: bool,
}

/// Real path of `input`, or of its nearest existing parent joined with the rest
/// (/var -> /private/var even for a child that does not exist yet).
pub fn normalize_path(input: &str) -> NormalizedPath {
    let resolved = resolve(Path::new(input));
    let (mut real, exists) = match std::fs::canonicalize(&resolved) {
        Ok(real) => (real, true),
        Err(_) => {
            let exists = resolved.exists();
            let mut real = resolved.clone();
            let mut parent = resolved.parent().map(Path::to_path_buf);
            while let Some(dir) = parent {
                if let Ok(canonical) = std::fs::canonicalize(&dir) {
                    if let Ok(rest) = resolved.strip_prefix(&dir) {
                        real = canonical.join(rest);
                    }
                    break;
                }
                parent = dir.parent().map(Path::to_path_buf);
            }
            (real, exists)
        }
    };
    real = resolve(&real);
    let display = real.display().to_string();
    NormalizedPath { key: display.clone(), display, exists }
}

pub fn is_path_allowed(project_root: &str, allowed_roots: &[String]) -> bool {
    if allowed_roots.is_empty() {
        return true;
    }
    let target = PathBuf::from(normalize_path(project_root).display);
    allowed_roots.iter().any(|root| {
        let allowed = PathBuf::from(normalize_path(root).display);
        target == allowed || target.starts_with(&allowed)
    })
}

#[derive(Clone, Debug, Default)]
pub struct GitRoots {
    pub worktree_root: Option<String>,
    pub git_common_dir: Option<String>,
}

const GIT_CACHE_MS: u64 = 10_000;
/// A result that only says git was killed at the deadline is not an answer
/// about the directory: keep it this briefly, so a git that was stuck on a
/// one-off stall (a privacy prompt for ~/Desktop) is asked again soon.
const GIT_TIMEOUT_CACHE_MS: u64 = 2_000;
/// One git query (and the one-time xcode-select probe) may take this long; a
/// git that hangs (a FIFO for .git/config, a stuck filesystem) is killed and
/// the directory is treated as outside any repository until the next refresh.
const GIT_DEADLINE: Duration = Duration::from_millis(2000);

/// key -> (stored at, fresh for ms, roots).
static GIT_CACHE: Mutex<Option<HashMap<String, (u64, u64, GitRoots)>>> = Mutex::new(None);
static GIT_BINARY: OnceLock<Option<String>> = OnceLock::new();

/// Blocking; call only off the daemon's event loop, or with a short deadline.
fn git_binary() -> Option<String> {
    GIT_BINARY
        .get_or_init(|| {
            if cfg!(target_os = "macos") {
                if Path::new("/opt/homebrew/bin/git").exists() {
                    Some("/opt/homebrew/bin/git".to_string())
                } else if run_bounded(Command::new("/usr/bin/xcode-select").arg("-p"), Instant::now() + GIT_DEADLINE).ok().flatten().is_some() {
                    Some("git".to_string())
                } else {
                    None
                }
            } else {
                Some("git".to_string())
            }
        })
        .clone()
}

/// The child was still running at the deadline and was killed.
#[derive(Debug, PartialEq)]
struct TimedOut;

/// Run to completion before `deadline` and return stdout on success (None on
/// failure); a child still running at the deadline is killed: Err(TimedOut).
fn run_bounded(command: &mut Command, deadline: Instant) -> Result<Option<String>, TimedOut> {
    let Ok(mut child) = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return Ok(None) };
    let Some(mut stdout) = child.stdout.take() else {
        let _ = child.kill();
        let _ = child.wait();
        return Ok(None);
    };
    // Drain stdout on its own thread so a chatty child cannot block on a full pipe.
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let _ = std::io::Read::take(&mut stdout, 1024 * 1024).read_to_end(&mut out);
        out
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let out = reader.join().unwrap_or_default();
                return Ok(status.success().then(|| String::from_utf8_lossy(&out).trim().to_string()));
            }
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(TimedOut);
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(None);
            }
        }
    }
}

fn git(binary: &str, dir: &str, arg: &str, deadline: Instant) -> Result<Option<String>, TimedOut> {
    run_bounded(Command::new(binary).args(["-C", dir, "rev-parse", arg]), deadline)
}

fn cached_git_roots(key: &str, fresh_only: bool) -> Option<GitRoots> {
    let now = termbridge_common::util::now_ms();
    let cache = GIT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.as_ref()?.get(key).filter(|(at, ttl, _)| !fresh_only || now.saturating_sub(*at) < *ttl).map(|(_, _, v)| v.clone())
}

fn store_git_roots(key: String, (value, timed_out): (GitRoots, bool)) {
    let ttl = if timed_out { GIT_TIMEOUT_CACHE_MS } else { GIT_CACHE_MS };
    let mut cache = GIT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let cache = cache.get_or_insert_with(HashMap::new);
    if cache.len() > 512 {
        cache.clear();
    }
    cache.insert(key, (termbridge_common::util::now_ms(), ttl, value));
}

/// Blocking: the two `git rev-parse` calls, bounded by GIT_DEADLINE. Also
/// says whether git was killed at the deadline.
fn compute_git_roots(dir: &str) -> (GitRoots, bool) {
    compute_git_roots_within(dir, GIT_DEADLINE)
}

fn compute_git_roots_within(dir: &str, limit: Duration) -> (GitRoots, bool) {
    let started = Instant::now();
    let deadline = started + limit;
    let Some(binary) = git_binary() else { return (GitRoots::default(), false) };
    let outcome = git(&binary, dir, "--show-toplevel", deadline).and_then(|top| Ok((top, git(&binary, dir, "--git-common-dir", deadline)?)));
    match outcome {
        Ok((Some(top), Some(common))) => {
            let common_abs = if Path::new(&common).is_absolute() { PathBuf::from(&common) } else { resolve(&Path::new(dir).join(&common)) };
            let roots = GitRoots {
                worktree_root: Some(normalize_path(&top).display),
                git_common_dir: Some(normalize_path(&common_abs.display().to_string()).display),
            };
            (roots, false)
        }
        Ok(_) => (GitRoots::default(), false),
        Err(TimedOut) => {
            record_git_timeout(dir, started.elapsed());
            (GitRoots::default(), true)
        }
    }
}

/// A git killed at the deadline leaves the directory treated as outside any
/// repository (sibling worktrees lose their shared scope) until the next
/// query. Record it: diagnostics hold no paths, so the record carries a hash
/// of the directory and daemon.log names it. The usual cause is a macOS
/// privacy prompt for a project under ~/Desktop or ~/Documents, which an
/// ad-hoc signed daemon may meet again after every upgrade.
fn record_git_timeout(dir: &str, elapsed: Duration) {
    // Not normalized again: a folder that stalled git can stall realpath too.
    let key = dir;
    let dir_hash = crate::layout::sha256_hex(key)[..16].to_string();
    if !termbridge_common::diag::throttle(&format!("git_timeout:{dir_hash}"), 60_000) {
        return;
    }
    termbridge_common::diag::record("git_timeout", serde_json::json!({ "dir_hash": dir_hash, "elapsed_ms": elapsed.as_millis() as u64, "deadline_ms": GIT_DEADLINE.as_millis() as u64 }));
    #[cfg(not(test))]
    crate::log(&format!("git rev-parse in {key} was killed after {} ms; treating it as outside any repository for now (a macOS privacy prompt for this folder can cause this)", elapsed.as_millis()));
}

/// detectGitRoots, cached for 10 s per directory, computed on a blocking
/// thread so the daemon keeps serving other connections meanwhile.
pub async fn git_roots(dir: &str) -> GitRoots {
    let key = normalize_path(dir).key;
    if let Some(cached) = cached_git_roots(&key, true) {
        return cached;
    }
    let owned = dir.to_string();
    let (value, timed_out) = tokio::time::timeout(GIT_DEADLINE * 3, tokio::task::spawn_blocking(move || compute_git_roots(&owned)))
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or((GitRoots::default(), true));
    store_git_roots(key, (value.clone(), timed_out));
    value
}

/// The synchronous view used inside request handlers. The IPC layer warms the
/// cache for the request's project with `git_roots` first, so this is a lookup;
/// a stale entry is still served rather than blocking. Only a directory never
/// seen before is computed here, still within GIT_DEADLINE.
pub fn detect_git_roots(dir: &str) -> GitRoots {
    let key = normalize_path(dir).key;
    if let Some(cached) = cached_git_roots(&key, false) {
        return cached;
    }
    let computed = compute_git_roots(dir);
    let value = computed.0.clone();
    store_git_roots(key, computed);
    value
}

/// Same project, or a sibling worktree of the same git common dir.
pub fn managed_terminal_in_scope(row_key: &str, row_common: Option<&str>, caller_key: &str, caller_common: Option<&str>) -> bool {
    if row_key == caller_key {
        return true;
    }
    matches!((row_common, caller_common), (Some(a), Some(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn same_project_root_key_is_in_scope() {
        assert!(managed_terminal_in_scope("/proj", None, "/proj", None));
    }

    #[test]
    fn a_different_project_is_out_of_scope() {
        assert!(!managed_terminal_in_scope("/proj-a", None, "/proj-b", None));
    }

    #[test]
    fn sibling_worktrees_that_share_a_git_common_dir_stay_in_scope() {
        assert!(managed_terminal_in_scope("/repo/main", Some("/repo/.git"), "/repo/wt", Some("/repo/.git")));
    }

    #[test]
    fn matching_git_dirs_is_not_enough_when_either_side_is_missing() {
        assert!(!managed_terminal_in_scope("/a", Some("/a/.git"), "/b", None));
    }

    #[test]
    fn empty_allowed_roots_admit_any_project() {
        assert!(is_path_allowed("/anywhere", &[]));
    }

    #[test]
    fn a_child_still_running_at_the_deadline_is_killed_and_reported() {
        let started = Instant::now();
        assert_eq!(run_bounded(Command::new("/bin/sleep").arg("5"), Instant::now() + Duration::from_millis(100)), Err(TimedOut));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert_eq!(run_bounded(Command::new("/bin/echo").arg("hi"), Instant::now() + GIT_DEADLINE), Ok(Some("hi".to_string())));
        assert_eq!(run_bounded(&mut Command::new("/usr/bin/false"), Instant::now() + GIT_DEADLINE), Ok(None));
    }

    #[test]
    fn a_git_killed_at_the_deadline_is_flagged_and_cached_only_briefly() {
        // git blocks opening a FIFO where .git/config should be.
        let dir = std::env::temp_dir().join(format!("tb-scope-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".git/objects")).unwrap();
        std::fs::create_dir_all(dir.join(".git/refs")).unwrap();
        std::fs::write(dir.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let fifo = std::ffi::CString::new(dir.join(".git/config").display().to_string()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let path = dir.display().to_string();
        let (roots, timed_out) = compute_git_roots_within(&path, Duration::from_millis(300));
        assert!(timed_out, "git should still be blocked on the FIFO at the deadline");
        assert!(roots.worktree_root.is_none());
        let key = normalize_path(&path).key;
        store_git_roots(key.clone(), (roots, true));
        assert!(cached_git_roots(&key, true).is_some());
        {
            let mut cache = GIT_CACHE.lock().unwrap();
            let entry = cache.as_mut().unwrap().get_mut(&key).unwrap();
            entry.0 -= GIT_TIMEOUT_CACHE_MS + 1;
        }
        assert!(cached_git_roots(&key, true).is_none(), "a timed-out answer must expire long before GIT_CACHE_MS");
        assert!(cached_git_roots(&key, false).is_some(), "but is still served when only a stale answer is wanted");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
