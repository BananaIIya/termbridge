//! The worker binary as a process: what its shell inherits through the
//! spawn helper, and how it behaves when its own stdio is broken.

use std::process::{Command, Stdio};

const WORKER: &str = env!("CARGO_BIN_EXE_termbridge-worker");
/// pty::HELPER_MARKER.
const HELPER: &str = "__termbridge_pty_helper";

/// Run `script` with bash the way a terminal's shell is started: exec'd by the
/// worker binary in helper mode (cwd, then the shell's argv).
fn through_helper(script: &str) -> String {
    let output = Command::new(WORKER)
        .args([HELPER, "/", "/bin/bash", "-c", script])
        .stdin(Stdio::null())
        .stderr(Stdio::inherit())
        .output()
        .unwrap();
    assert!(output.status.success(), "{:?}", output.status);
    String::from_utf8(output.stdout).unwrap()
}

/// Rust starts programs with SIGPIPE ignored, and exec keeps an ignored
/// disposition. A shell that inherited it would never see a pipeline's
/// writer die of SIGPIPE.
#[test]
fn the_shell_starts_with_sigpipe_at_its_default() {
    assert_eq!(through_helper("yes | head -1 >/dev/null; echo \"${PIPESTATUS[*]}\"").trim(), "141 0");
}

#[test]
fn the_shell_inherits_no_ignored_or_blocked_signals() {
    // The shell's own mask, from `ps`.
    assert_eq!(through_helper("/bin/ps -o sigmask= -p $$").trim(), "0");
    // Ignored dispositions pass from the shell to its jobs; perl lists the
    // ones it started with (it ignores SIGFPE itself).
    let ignored = through_helper("/usr/bin/perl -e 'print join(q(,), sort grep { ($SIG{$_} // q()) eq q(IGNORE) } keys %SIG)'");
    assert_eq!(ignored.trim(), "FPE", "a job inherits ignored signals: {ignored:?}");
}

/// A worker's stderr is a log file on the state volume. When it cannot be
/// written (disk full, file gone), a diagnostic line must be dropped instead
/// of panicking the exit path.
#[test]
fn an_unwritable_stderr_does_not_turn_an_exit_into_a_panic() {
    let mut fds = [0; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    unsafe { libc::close(fds[0]) };
    let stderr = unsafe { <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fds[1]) };
    // No boot file: the worker reports that on stderr and exits 2.
    let status = Command::new(WORKER)
        .env_remove("TERMBRIDGE_WORKER_BOOT")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(stderr))
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(2), "{status:?}");
    // `--build-id` with stdout closed the same way.
    let mut fds = [0; 2];
    assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
    unsafe { libc::close(fds[0]) };
    let stdout = unsafe { <std::os::fd::OwnedFd as std::os::fd::FromRawFd>::from_raw_fd(fds[1]) };
    let status = Command::new(WORKER).arg("--build-id").stdout(Stdio::from(stdout)).stderr(Stdio::null()).status().unwrap();
    assert_eq!(status.code(), Some(0), "{status:?}");
}
