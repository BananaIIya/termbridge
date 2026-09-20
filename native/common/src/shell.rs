//! Which shell a managed terminal runs (formerly resolveShell in packages/terminal-core, removed in S2).

use std::collections::BTreeMap;
use std::ffi::{CString, OsString};
use std::path::Path;

#[derive(Clone, Debug)]
pub struct ShellLaunch {
    pub executable: String,
    pub args: Vec<String>,
    pub kind: String,
}

pub fn resolve_shell(env: &BTreeMap<OsString, OsString>) -> Result<ShellLaunch, String> {
    let requested = env
        .get(&OsString::from("TERMBRIDGE_SHELL"))
        .map(|v| v.to_string_lossy().trim().to_string())
        .filter(|v| !v.is_empty());
    let executable = requested.unwrap_or_else(|| "/bin/zsh".to_string());
    let kind = Path::new(&executable).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if !executable.starts_with('/') || (kind != "zsh" && kind != "bash") {
        return Err("TERMBRIDGE_SHELL must be an absolute path to zsh or bash".into());
    }
    let c_exe = CString::new(executable.clone()).map_err(|e| e.to_string())?;
    if unsafe { libc::access(c_exe.as_ptr(), libc::X_OK) } != 0 {
        return Err(format!("EACCES: permission denied, access '{executable}'"));
    }
    Ok(ShellLaunch { executable, args: vec!["-il".into()], kind })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(shell: Option<&str>) -> BTreeMap<OsString, OsString> {
        let mut map = BTreeMap::new();
        if let Some(shell) = shell {
            map.insert(OsString::from("TERMBRIDGE_SHELL"), OsString::from(shell));
        }
        map
    }

    #[test]
    fn selects_executable_zsh_by_default_and_supports_an_explicit_bash() {
        let default = resolve_shell(&env(None)).unwrap();
        assert_eq!(default.executable, "/bin/zsh");
        assert_eq!(default.kind, "zsh");
        assert_eq!(default.args, ["-il"], "interactive login shell, like a terminal emulator");
        let bash = resolve_shell(&env(Some("/bin/bash"))).unwrap();
        assert_eq!(bash.kind, "bash");
        assert_eq!(resolve_shell(&env(Some("  /bin/bash  "))).unwrap().executable, "/bin/bash", "whitespace is trimmed");
        assert_eq!(resolve_shell(&env(Some(""))).unwrap().executable, "/bin/zsh", "an empty override means the default");
    }

    #[test]
    fn rejects_relative_paths_other_shells_and_missing_binaries() {
        assert!(resolve_shell(&env(Some("zsh; echo nope"))).is_err(), "a relative or injected value never reaches exec");
        assert!(resolve_shell(&env(Some("/bin/sh"))).is_err(), "only zsh and bash carry the shell integration");
        let missing = resolve_shell(&env(Some("/missing/zsh"))).unwrap_err();
        assert!(missing.contains("EACCES"), "{missing}");
    }
}
