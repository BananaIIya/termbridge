//! Unix socket peer policy shared by the daemon and every worker.

use std::os::fd::RawFd;

#[cfg(target_os = "macos")]
extern "C" {
    /// libsystem_sandbox (part of libSystem): nonzero when `pid` runs under a
    /// sandbox profile, for a NULL operation and SANDBOX_FILTER_NONE.
    fn sandbox_check(pid: libc::pid_t, operation: *const libc::c_char, filter: libc::c_int, ...) -> libc::c_int;
}

/// The pid at the other end of a connected Unix socket.
#[cfg(target_os = "macos")]
fn peer_pid(fd: RawFd) -> Option<libc::pid_t> {
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let rc = unsafe { libc::getsockopt(fd, libc::SOL_LOCAL, libc::LOCAL_PEERPID, &mut pid as *mut libc::pid_t as *mut libc::c_void, &mut len) };
    (rc == 0 && pid > 0).then_some(pid)
}

#[cfg(target_os = "macos")]
fn process_sandboxed(pid: libc::pid_t) -> bool {
    unsafe { sandbox_check(pid, std::ptr::null(), 0) != 0 }
}

/// True when this process itself runs under a sandbox profile. Seatbelt is
/// inherited across fork and exec, so a daemon started from a sandboxed shell
/// (Codex's command sandbox, Claude Code's Bash sandbox) is sandboxed too, and
/// every worker it starts refuses it as a peer.
pub fn current_process_sandboxed() -> bool {
    #[cfg(target_os = "macos")]
    {
        process_sandboxed(unsafe { libc::getpid() })
    }
    #[cfg(not(target_os = "macos"))]
    {
        false
    }
}

/// Codex runs model-issued commands under a seatbelt sandbox that can still
/// read auth.token and, with network access, connect to this socket; such a
/// command would drive terminals without the MCP approval prompts. So a
/// sandboxed peer is refused whatever token it presents. TermBridge's own MCP
/// server and CLI run unsandboxed (Codex starts MCP servers outside the
/// sandbox). A peer whose pid cannot be read is refused too.
pub fn peer_refusal(fd: RawFd) -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let Some(pid) = peer_pid(fd) else { return Some("Authentication failed: cannot identify the connecting process".into()) };
        if process_sandboxed(pid) {
            return Some("Sandboxed processes can't drive TermBridge: this connection comes from a sandboxed process (such as a command Codex runs in its sandbox). Use the TermBridge MCP tools instead.".into());
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = fd;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(target_os = "macos")]
    use std::os::fd::AsRawFd;

    #[cfg(target_os = "macos")]
    #[test]
    fn a_sandboxed_peer_is_identified_and_refused() {
        // Our own end of a socket pair: an unsandboxed peer is accepted.
        let (left, _right) = std::os::unix::net::UnixStream::pair().unwrap();
        assert_eq!(peer_pid(left.as_raw_fd()), Some(std::process::id() as libc::pid_t));
        assert_eq!(peer_refusal(left.as_raw_fd()), None);
        // sandbox-exec applies the profile, then execs the command in place.
        let mut child = std::process::Command::new("/usr/bin/sandbox-exec").args(["-p", "(version 1)(allow default)", "/bin/sleep", "30"]).spawn().unwrap();
        let pid = child.id() as libc::pid_t;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut sandboxed = false;
        while !sandboxed && std::time::Instant::now() < deadline {
            sandboxed = process_sandboxed(pid);
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
        assert!(sandboxed, "sandbox_check did not report the sandbox-exec child as sandboxed");
        assert!(!process_sandboxed(std::process::id() as libc::pid_t));
        assert!(!current_process_sandboxed());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn an_unidentifiable_peer_is_refused() {
        assert!(peer_refusal(-1).unwrap().contains("cannot identify"));
    }
}
