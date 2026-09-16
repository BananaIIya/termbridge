//! Which shell a managed terminal runs (resolveShell in packages/terminal-core).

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
