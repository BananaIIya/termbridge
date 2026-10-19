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
    check_login_shell(&executable, Path::new("/etc/shells"))?;
    // zsh records a line before the command runs. The option has to be on
    // before rc files return, and again after them: see the worker's zsh shim.
    let args = if kind == "zsh" {
        vec!["-il".into(), "-o".into(), "histignorespace".into()]
    } else {
        vec!["-il".into()]
    };
    Ok(ShellLaunch { executable, args, kind })
}

/// A basename of zsh or bash is not enough: any file called zsh would pass.
/// The shell, symlinks resolved, must still be zsh or bash and must be one of
/// the login shells the administrator listed in `shells_file` (each entry
/// resolved too, so a listed Homebrew symlink still matches its target).
fn check_login_shell(executable: &str, shells_file: &Path) -> Result<(), String> {
    let resolved = std::fs::canonicalize(executable).map_err(|e| format!("cannot resolve TERMBRIDGE_SHELL {executable}: {e}"))?;
    let kind = resolved.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    if kind != "zsh" && kind != "bash" {
        return Err(format!("TERMBRIDGE_SHELL {executable} resolves to {}, which is not zsh or bash", resolved.display()));
    }
    let listed = std::fs::read_to_string(shells_file).unwrap_or_default();
    let allowed = listed
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('/'))
        .any(|line| std::fs::canonicalize(line).is_ok_and(|entry| entry == resolved));
    if !allowed {
        return Err(format!("TERMBRIDGE_SHELL {executable} resolves to {}, which is not listed in {}", resolved.display(), shells_file.display()));
    }
    Ok(())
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
        assert_eq!(default.args, ["-il", "-o", "histignorespace"], "interactive login zsh that ignores a leading space");
        let bash = resolve_shell(&env(Some("/bin/bash"))).unwrap();
        assert_eq!(bash.kind, "bash");
        assert_eq!(bash.args, ["-il"]);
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

    #[test]
    fn a_shell_must_resolve_to_a_listed_login_shell() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("tb-shells-{}-{}", std::process::id(), crate::paths::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let shells = dir.join("shells");
        std::fs::write(&shells, "# comment\n/bin/zsh\n/bin/bash\n").unwrap();
        // Any executable named zsh passed the old basename check.
        let fake = dir.join("zsh");
        std::fs::write(&fake, "#!/bin/sh\necho pwned\n").unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let error = check_login_shell(fake.to_str().unwrap(), &shells).unwrap_err();
        assert!(error.contains("not listed"), "{error}");
        assert!(resolve_shell(&env(Some(fake.to_str().unwrap()))).is_err(), "resolve_shell must apply the check");
        // A link named bash that resolves to a listed shell is that shell.
        let link = dir.join("bash");
        std::os::unix::fs::symlink("/bin/bash", &link).unwrap();
        check_login_shell(link.to_str().unwrap(), &shells).unwrap();
        // A link named zsh that resolves to something else is not zsh.
        let disguised = dir.join("sub");
        std::fs::create_dir_all(&disguised).unwrap();
        let disguised = disguised.join("zsh");
        std::os::unix::fs::symlink("/bin/sh", &disguised).unwrap();
        assert!(check_login_shell(disguised.to_str().unwrap(), &shells).unwrap_err().contains("not zsh or bash"));
        // A listed path is accepted; an unlisted real shell is not.
        check_login_shell("/bin/zsh", &shells).unwrap();
        std::fs::write(&shells, "/bin/zsh\n").unwrap();
        assert!(check_login_shell("/bin/bash", &shells).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
