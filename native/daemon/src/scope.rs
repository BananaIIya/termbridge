//! Project identity and scope (packages/project-scope): path normalization,
//! allowed_roots and git worktree detection.

use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use termbridge_common::paths::resolve;

#[derive(Clone, Debug)]
pub struct NormalizedPath {
    pub display: String,
    pub key: String,
    #[allow(dead_code)]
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

thread_local! {
    static GIT_CACHE: RefCell<HashMap<String, (u64, GitRoots)>> = RefCell::new(HashMap::new());
    static GIT_BINARY: RefCell<Option<Option<String>>> = const { RefCell::new(None) };
}

fn git_binary() -> Option<String> {
    GIT_BINARY.with(|cell| {
        if let Some(value) = cell.borrow().clone() {
            return value;
        }
        let value = if cfg!(target_os = "macos") {
            if Path::new("/opt/homebrew/bin/git").exists() {
                Some("/opt/homebrew/bin/git".to_string())
            } else if Command::new("/usr/bin/xcode-select").arg("-p").output().map(|o| o.status.success()).unwrap_or(false) {
                Some("git".to_string())
            } else {
                None
            }
        } else {
            Some("git".to_string())
        };
        *cell.borrow_mut() = Some(value.clone());
        value
    })
}

fn git(binary: &str, dir: &str, arg: &str) -> Option<String> {
    let output = Command::new(binary).args(["-C", dir, "rev-parse", arg]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output().ok()?;
    output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// detectGitRoots, cached for 10 s per directory.
pub fn detect_git_roots(dir: &str) -> GitRoots {
    let key = normalize_path(dir).key;
    let now = termbridge_common::util::now_ms();
    if let Some(cached) = GIT_CACHE.with(|c| c.borrow().get(&key).filter(|(at, _)| now.saturating_sub(*at) < GIT_CACHE_MS).map(|(_, v)| v.clone())) {
        return cached;
    }
    let value = match git_binary() {
        None => GitRoots::default(),
        Some(binary) => match (git(&binary, dir, "--show-toplevel"), git(&binary, dir, "--git-common-dir")) {
            (Some(top), Some(common)) => {
                let common_abs = if Path::new(&common).is_absolute() { PathBuf::from(&common) } else { resolve(&Path::new(dir).join(&common)) };
                GitRoots {
                    worktree_root: Some(normalize_path(&top).display),
                    git_common_dir: Some(normalize_path(&common_abs.display().to_string()).display),
                }
            }
            _ => GitRoots::default(),
        },
    };
    GIT_CACHE.with(|c| {
        let mut cache = c.borrow_mut();
        if cache.len() > 512 {
            cache.clear();
        }
        cache.insert(key, (now, value.clone()));
    });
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
}
