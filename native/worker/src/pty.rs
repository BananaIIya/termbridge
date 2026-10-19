//! PTY spawn, environment preparation and raw master-fd I/O.
//! Mirrors the POSIX half of the former packages/terminal-core (removed in S2)
//! and node-pty's unix fork path, including its termios defaults.

use std::collections::BTreeMap;
use std::ffi::{CString, OsString};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::PermissionsExt;

pub use termbridge_common::runs::quote_posix;
pub use termbridge_common::shell::{resolve_shell, ShellLaunch};

fn denied_env(name: &str) -> bool {
    ["TERM_PROGRAM", "TERM_SESSION_ID", "TMUX", "STY", "ZDOTDIR", "GIT_ASKPASS", "VIRTUAL_ENV", "__CFBundleIdentifier"].contains(&name)
        || ["ITERM_", "VSCODE_", "CURSOR_", "XPC_", "CONDA_"].iter().any(|prefix| name.starts_with(prefix))
}

fn owned_zdotdir(home: &str, directory: &str) -> bool {
    // Resolve symlinks and `..` before comparing components. A missing directory
    // cannot supply shell configuration; explicit overrides are handled separately.
    match (std::fs::canonicalize(home), std::fs::canonicalize(directory)) {
        (Ok(home), Ok(directory)) => directory.starts_with(home),
        _ => {
            let home = std::path::Path::new(home);
            let directory = std::path::Path::new(directory);
            home.is_absolute() && directory.is_absolute()
                && !home.components().chain(directory.components()).any(|part| matches!(part, std::path::Component::ParentDir))
                && directory.starts_with(home)
        }
    }
}

/// Host-session variables that would make the managed shell impersonate the
/// user's GUI terminal. A TermBridge-owned ZDOTDIR is the one exception.
pub fn sanitize_env(source: &BTreeMap<OsString, OsString>) -> BTreeMap<OsString, OsString> {
    let mut env = BTreeMap::new();
    for (key, value) in source {
        let name = key.to_string_lossy();
        if denied_env(&name) {
            continue;
        }
        env.insert(key.clone(), value.clone());
    }
    let get = |k: &str| source.get(&OsString::from(k)).map(|v| v.to_string_lossy().to_string()).filter(|v| !v.is_empty());
    let zdotdir = get("TERMBRIDGE_ZDOTDIR").or_else(|| match (get("TERMBRIDGE_HOME"), get("ZDOTDIR")) {
        (Some(home), Some(z)) if owned_zdotdir(&home, &z) => Some(z),
        _ => None,
    });
    if let Some(z) = zdotdir {
        env.insert("ZDOTDIR".into(), z.into());
    }
    env
}

fn ensure_ignorespace(existing: &str) -> String {
    if existing.split(':').any(|part| part == "ignorespace" || part == "ignoreboth") {
        existing.to_string()
    } else if existing.is_empty() {
        "ignorespace".into()
    } else {
        format!("ignorespace:{existing}")
    }
}

/// Config directory the managed zsh should behave as, before the history shim
/// takes ZDOTDIR. `TERMBRIDGE_ZDOTDIR` wins; a host ZDOTDIR is kept only when
/// it lives under TERMBRIDGE_HOME.
pub fn user_zdot(env: &BTreeMap<OsString, OsString>) -> Option<std::path::PathBuf> {
    let get = |key: &str| env.get(&OsString::from(key)).map(|value| value.to_string_lossy().into_owned()).filter(|value| !value.is_empty());
    if let Some(dir) = get("TERMBRIDGE_ZDOTDIR") {
        return Some(std::path::PathBuf::from(dir));
    }
    match (get("TERMBRIDGE_HOME"), get("ZDOTDIR")) {
        (Some(home), Some(dir)) if owned_zdotdir(&home, &dir) => Some(std::path::PathBuf::from(dir)),
        _ => None,
    }
}

/// Startup files that load the user's zsh config, then point HISTFILE at a
/// private file and turn HIST_IGNORE_SPACE back on. /etc/zshrc would otherwise
/// set HISTFILE to the user's ~/.zsh_history after the command-line option.
pub fn install_zsh_startup(dir: &std::path::Path, user_zdot: Option<&std::path::Path>, hist_file: &std::path::Path) -> io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    let shim = quote_posix(&dir.to_string_lossy());
    let hist = quote_posix(&hist_file.to_string_lossy());
    let user = user_zdot.map(|path| path.to_string_lossy().into_owned());
    std::fs::write(dir.join(".zshenv"), source_user_then_restore(&user, ".zshenv", &shim))?;
    std::fs::write(dir.join(".zprofile"), source_user_then_restore(&user, ".zprofile", &shim))?;
    std::fs::write(dir.join(".zshrc"), source_user(&user, ".zshrc"))?;
    std::fs::write(dir.join(".zlogin"), zlogin(&user, &hist))?;
    for name in [".zshenv", ".zprofile", ".zshrc", ".zlogin"] {
        let _ = std::fs::set_permissions(dir.join(name), std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn source_user(user: &Option<String>, name: &str) -> String {
    match user {
        Some(dir) => {
            let file = quote_posix(&format!("{dir}/{name}"));
            let dir = quote_posix(dir);
            format!("if [[ -r {file} ]]; then\n  ZDOTDIR={dir}\n  source {file}\nfi\n")
        }
        None => format!("if [[ -r \"$HOME/{name}\" ]]; then\n  unset ZDOTDIR\n  source \"$HOME/{name}\"\nfi\n"),
    }
}

/// /etc/zshrc runs after .zprofile and sets HISTFILE from ZDOTDIR. Put the shim
/// back so that assignment is not the user's history file.
fn source_user_then_restore(user: &Option<String>, name: &str, shim: &str) -> String {
    format!("{}ZDOTDIR={shim}\n", source_user(user, name))
}

fn zlogin(user: &Option<String>, hist: &str) -> String {
    format!(
        "\
{source}setopt HIST_IGNORE_SPACE
HISTSIZE=2000
SAVEHIST=1000
HISTFILE={hist}
case ${{HISTCONTROL-}} in
  *ignorespace*|*ignoreboth*) ;;
  '') HISTCONTROL=ignorespace ;;
  *) HISTCONTROL=ignorespace:$HISTCONTROL ;;
esac
{restore}",
        source = source_user(user, ".zlogin"),
        restore = match user {
            Some(dir) => format!("ZDOTDIR={}\n", quote_posix(dir)),
            None => "unset ZDOTDIR\n".to_string(),
        },
    )
}

fn is_utf8_locale(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

pub fn managed_env(base: &BTreeMap<OsString, OsString>, launch: &ShellLaunch, initial_command: &str, cwd: &str) -> BTreeMap<OsString, OsString> {
    let mut env = sanitize_env(base);
    env.insert("TERM".into(), "xterm-256color".into());
    env.insert("COLORTERM".into(), "truecolor".into());
    env.insert("TERM_PROGRAM".into(), "termbridge".into());
    env.insert("SHELL_SESSIONS_DISABLE".into(), "1".into());
    env.remove(&OsString::from("TERMBRIDGE_INITIAL_COMMAND"));
    if !initial_command.is_empty() {
        env.insert("TERMBRIDGE_INITIAL_COMMAND".into(), initial_command.into());
    }
    // Bash reads HISTCONTROL from the environment before the first line.
    // zsh's /etc/zshrc overwrites HISTFILE; the startup shim sets it back
    // after the user's rc files and before that line is read.
    let histcontrol = env.get(&OsString::from("HISTCONTROL")).map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    env.insert("HISTCONTROL".into(), ensure_ignorespace(&histcontrol).into());
    if let Some(hist) = env.get(&OsString::from("TERMBRIDGE_HISTFILE")).cloned() {
        env.insert("HISTFILE".into(), hist);
    }
    if let Some(shim) = env.get(&OsString::from("TERMBRIDGE_ZSH_SHIM")).cloned() {
        env.insert("ZDOTDIR".into(), shim);
        env.remove(&OsString::from("TERMBRIDGE_ZSH_SHIM"));
    }
    env.remove(&OsString::from("TERMBRIDGE_COMMAND"));
    env.remove(&OsString::from("TERMBRIDGE_EXTRA_ENV"));
    // Spawn plumbing for this worker only; nothing the shell should inherit.
    env.remove(&OsString::from("TERMBRIDGE_WORKER_BOOT"));
    env.remove(&OsString::from("TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN"));
    env.insert("SHELL".into(), launch.executable.clone().into());
    let utf8_locale = "en_US.UTF-8";
    let get = |env: &BTreeMap<OsString, OsString>, k: &str| {
        env.get(&OsString::from(k)).map(|v| v.to_string_lossy().to_string()).unwrap_or_default()
    };
    let lc_all = get(&env, "LC_ALL");
    if !lc_all.is_empty() && !is_utf8_locale(&lc_all) {
        env.insert("LC_ALL".into(), utf8_locale.into());
    }
    let lc_all = get(&env, "LC_ALL");
    let lc_ctype = get(&env, "LC_CTYPE");
    let lang = get(&env, "LANG");
    let effective = if !lc_all.is_empty() { lc_all.clone() } else if !lc_ctype.is_empty() { lc_ctype.clone() } else { lang.clone() };
    if !is_utf8_locale(&effective) {
        env.insert("LANG".into(), utf8_locale.into());
        env.insert("LC_CTYPE".into(), utf8_locale.into());
    } else if lang.is_empty() {
        let value = if !lc_all.is_empty() { lc_all } else if !lc_ctype.is_empty() { lc_ctype } else { utf8_locale.to_string() };
        env.insert("LANG".into(), value.into());
    }
    // node-pty stamps these last.
    env.insert("PWD".into(), cwd.into());
    env.insert("TERM".into(), "xterm-256color".into());
    env
}

fn cstring(bytes: Vec<u8>) -> CString {
    CString::new(bytes.into_iter().filter(|b| *b != 0).collect::<Vec<u8>>()).unwrap_or_default()
}

/// node-pty's termios for a new pty (src/unix/pty.cc).
fn node_pty_termios() -> libc::termios {
    let mut term: libc::termios = unsafe { std::mem::zeroed() };
    term.c_iflag = libc::ICRNL | libc::IXON | libc::IXANY | libc::IMAXBEL | libc::BRKINT | libc::IUTF8;
    term.c_oflag = libc::OPOST | libc::ONLCR;
    term.c_cflag = libc::CREAD | libc::CS8 | libc::HUPCL;
    term.c_lflag = libc::ICANON | libc::ISIG | libc::IEXTEN | libc::ECHO | libc::ECHOE | libc::ECHOK | libc::ECHOKE | libc::ECHOCTL;
    term.c_cc[libc::VEOF] = 4;
    term.c_cc[libc::VEOL] = 0xff;
    term.c_cc[libc::VEOL2] = 0xff;
    term.c_cc[libc::VERASE] = 0x7f;
    term.c_cc[libc::VWERASE] = 23;
    term.c_cc[libc::VKILL] = 21;
    term.c_cc[libc::VREPRINT] = 18;
    term.c_cc[libc::VINTR] = 3;
    term.c_cc[libc::VQUIT] = 0x1c;
    term.c_cc[libc::VSUSP] = 26;
    term.c_cc[libc::VSTART] = 17;
    term.c_cc[libc::VSTOP] = 19;
    term.c_cc[libc::VLNEXT] = 22;
    term.c_cc[libc::VDISCARD] = 15;
    term.c_cc[libc::VMIN] = 1;
    term.c_cc[libc::VTIME] = 0;
    term.c_cc[libc::VDSUSP] = 25;
    term.c_cc[libc::VSTATUS] = 20;
    unsafe {
        libc::cfsetispeed(&mut term, libc::B38400);
        libc::cfsetospeed(&mut term, libc::B38400);
    }
    term
}

pub struct Spawned {
    pub master: OwnedFd,
    pub pid: i32,
}

/// Signals on macOS are 1..NSIG (<sys/signal.h>: NSIG is 32).
const NSIG: libc::c_int = 32;

/// Give the shell default signal dispositions and an empty signal mask.
///
/// The helper is this Rust binary, and Rust's runtime starts every program
/// with SIGPIPE ignored. An ignored disposition (unlike a handler) survives
/// exec, so without this the shell and every job it starts would ignore
/// SIGPIPE: `yes | head -1` in bash prints "Broken pipe" and exits 1 instead
/// of dying of SIGPIPE, and a writer whose reader is gone can spin forever.
/// zsh happens to reset SIGPIPE itself; bash does not. posix_spawn already
/// reset everything for the helper (POSIX_SPAWN_SETSIGDEF/SETSIGMASK), so
/// this only undoes what the runtime did since, whatever that is.
fn reset_signals_for_exec() {
    unsafe {
        for sig in 1..NSIG {
            if sig != libc::SIGKILL && sig != libc::SIGSTOP {
                libc::signal(sig, libc::SIG_DFL);
            }
        }
        let mut none: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut none);
        libc::pthread_sigmask(libc::SIG_SETMASK, &none, std::ptr::null_mut());
    }
}

/// argv[1] marker that turns this binary into node-pty's spawn-helper.
pub const HELPER_MARKER: &str = "__termbridge_pty_helper";

/// Helper mode: runs in the new session with the slave on fds 0-2. Opening the
/// slave without O_NOCTTY makes it this session's controlling terminal; then
/// chdir and exec the shell. Same steps as node-pty's spawn-helper.cc.
pub fn run_helper(args: &[OsString]) -> ! {
    unsafe {
        let slave = libc::ttyname(0);
        if !slave.is_null() {
            let fd = libc::open(slave, libc::O_RDWR);
            if fd >= 0 {
                libc::close(fd);
            }
        }
    }
    let cwd = args.first().cloned().unwrap_or_default();
    let file = args.get(1).cloned().unwrap_or_default();
    // stderr is the terminal here, so a failure shows up in the terminal's own
    // output instead of as an unexplained exit code 1.
    let fail = |what: String| -> ! {
        let message = format!("termbridge: {what}: {}\r\n", io::Error::last_os_error());
        unsafe {
            libc::write(2, message.as_ptr() as *const libc::c_void, message.len());
            libc::_exit(1);
        }
    };
    if !cwd.is_empty() {
        let c_cwd = cstring(cwd.clone().into_vec());
        if unsafe { libc::chdir(c_cwd.as_ptr()) } == -1 {
            fail(format!("cannot enter working directory {}", cwd.to_string_lossy()));
        }
    }
    let argv_store: Vec<CString> = args[1..].iter().map(|a| cstring(a.clone().into_vec())).collect();
    let mut argv: Vec<*const libc::c_char> = argv_store.iter().map(|c| c.as_ptr()).collect();
    argv.push(std::ptr::null());
    let c_file = cstring(file.clone().into_vec());
    reset_signals_for_exec();
    unsafe {
        libc::execvp(c_file.as_ptr(), argv.as_ptr());
    }
    fail(format!("cannot start {}", file.to_string_lossy()))
}

const POSIX_SPAWN_SETSID: libc::c_int = 0x0400;
const TIOCPTYGNAME: libc::c_ulong = 0x4080_7453;

struct FdGuard(libc::c_int);
impl Drop for FdGuard {
    fn drop(&mut self) {
        if self.0 >= 0 {
            unsafe { libc::close(self.0) };
        }
    }
}

fn os_err<T>() -> io::Result<T> {
    Err(io::Error::last_os_error())
}

pub fn spawn(launch: &ShellLaunch, cwd: &str, cols: u16, rows: u16, env: &BTreeMap<OsString, OsString>) -> io::Result<Spawned> {
    let helper = std::env::current_exe()?;
    // Keep the pty pair off fds 0-2 even if this process was started with
    // some of them closed.
    let mut low_fds = Vec::new();
    for _ in 0..3 {
        let fd = unsafe { libc::posix_openpt(libc::O_RDWR) };
        if fd < 0 {
            break;
        }
        let low = fd <= libc::STDERR_FILENO;
        low_fds.push(FdGuard(fd));
        if !low {
            break;
        }
    }
    let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
    if master < 0 {
        return os_err();
    }
    let master_guard = FdGuard(master);
    if unsafe { libc::grantpt(master) } != 0 || unsafe { libc::unlockpt(master) } != 0 {
        return os_err();
    }
    let mut name = [0 as libc::c_char; 128];
    if unsafe { libc::ioctl(master, TIOCPTYGNAME, name.as_mut_ptr()) } == -1 {
        return os_err();
    }
    let slave = unsafe { libc::open(name.as_ptr(), libc::O_RDWR | libc::O_NOCTTY | libc::O_CLOEXEC) };
    if slave < 0 {
        return os_err();
    }
    let slave_guard = FdGuard(slave);
    let term = node_pty_termios();
    if unsafe { libc::tcsetattr(slave, libc::TCSANOW, &term) } == -1 {
        return os_err();
    }
    resize(&slave, cols, rows)?;

    let mut argv_store = vec![
        cstring(helper.into_os_string().into_vec()),
        cstring(HELPER_MARKER.as_bytes().to_vec()),
        cstring(cwd.as_bytes().to_vec()),
        cstring(launch.executable.clone().into_bytes()),
    ];
    argv_store.extend(launch.args.iter().map(|a| cstring(a.clone().into_bytes())));
    let mut argv: Vec<*mut libc::c_char> = argv_store.iter().map(|c| c.as_ptr() as *mut libc::c_char).collect();
    argv.push(std::ptr::null_mut());
    let env_store: Vec<CString> = env
        .iter()
        .map(|(k, v)| {
            let mut entry = k.clone().into_vec();
            entry.push(b'=');
            entry.extend_from_slice(v.as_bytes());
            cstring(entry)
        })
        .collect();
    let mut envp: Vec<*mut libc::c_char> = env_store.iter().map(|c| c.as_ptr() as *mut libc::c_char).collect();
    envp.push(std::ptr::null_mut());

    let mut pid: libc::pid_t = 0;
    let err = unsafe {
        let mut acts: libc::posix_spawn_file_actions_t = std::mem::zeroed();
        libc::posix_spawn_file_actions_init(&mut acts);
        libc::posix_spawn_file_actions_adddup2(&mut acts, slave, libc::STDIN_FILENO);
        libc::posix_spawn_file_actions_adddup2(&mut acts, slave, libc::STDOUT_FILENO);
        libc::posix_spawn_file_actions_adddup2(&mut acts, slave, libc::STDERR_FILENO);
        libc::posix_spawn_file_actions_addclose(&mut acts, slave);
        libc::posix_spawn_file_actions_addclose(&mut acts, master);
        let mut attrs: libc::posix_spawnattr_t = std::mem::zeroed();
        libc::posix_spawnattr_init(&mut attrs);
        let flags = libc::POSIX_SPAWN_CLOEXEC_DEFAULT | libc::POSIX_SPAWN_SETSIGDEF | libc::POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSID;
        let mut err = libc::posix_spawnattr_setflags(&mut attrs, flags as libc::c_short);
        if err == 0 {
            let mut all: libc::sigset_t = std::mem::zeroed();
            libc::sigfillset(&mut all);
            err = libc::posix_spawnattr_setsigdefault(&mut attrs, &all);
        }
        if err == 0 {
            let mut none: libc::sigset_t = std::mem::zeroed();
            libc::sigemptyset(&mut none);
            err = libc::posix_spawnattr_setsigmask(&mut attrs, &none);
        }
        if err == 0 {
            // The shell gets umask 022 like the TypeScript worker gave it,
            // while this process keeps its private 077.
            let previous = libc::umask(0o022);
            loop {
                err = libc::posix_spawn(&mut pid, argv[0], &acts, &attrs, argv.as_ptr(), envp.as_ptr());
                if err != libc::EINTR {
                    break;
                }
            }
            libc::umask(previous);
        }
        libc::posix_spawn_file_actions_destroy(&mut acts);
        libc::posix_spawnattr_destroy(&mut attrs);
        err
    };
    drop(slave_guard);
    drop(low_fds);
    if err != 0 {
        return Err(io::Error::from_raw_os_error(err));
    }
    let master = {
        let fd = master_guard.0;
        std::mem::forget(master_guard);
        fd
    };
    unsafe {
        libc::fcntl(master, libc::F_SETFD, libc::FD_CLOEXEC);
        let flags = libc::fcntl(master, libc::F_GETFL);
        libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK);
    }
    Ok(Spawned { master: unsafe { OwnedFd::from_raw_fd(master) }, pid })
}

pub fn resize(master: &impl AsRawFd, cols: u16, rows: u16) -> io::Result<()> {
    let size = libc::winsize { ws_row: rows, ws_col: cols, ws_xpixel: 0, ws_ypixel: 0 };
    let rc = unsafe { libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &size) };
    if rc == -1 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

pub fn read_nonblocking(fd: i32, buf: &mut [u8]) -> io::Result<usize> {
    let rc = unsafe { libc::read(fd, buf.as_mut_ptr() as *mut libc::c_void, buf.len()) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(rc as usize)
    }
}

pub fn write_nonblocking(fd: i32, buf: &[u8]) -> io::Result<usize> {
    let rc = unsafe { libc::write(fd, buf.as_ptr() as *const libc::c_void, buf.len()) };
    if rc < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(rc as usize)
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Reaped {
    Exited(i32),
    Signaled(i32),
    /// The child is gone but its status was not ours to collect (ECHILD).
    /// Reported as an unknown result rather than a clean exit 0.
    Unknown,
}

/// Whether `pid` has exited, without reaping it. While the zombie is kept, its
/// pid (and so its session id) cannot be handed to another process.
pub use termbridge_common::procs::has_exited;

/// `waitpid(WNOHANG)`: Some once the child has been reaped.
pub fn try_reap(pid: i32) -> Option<Reaped> {
    let mut status: libc::c_int = 0;
    let rc = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
    if rc != pid {
        if rc == -1 && io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
            return Some(Reaped::Unknown);
        }
        return None;
    }
    if libc::WIFEXITED(status) {
        Some(Reaped::Exited(libc::WEXITSTATUS(status)))
    } else if libc::WIFSIGNALED(status) {
        Some(Reaped::Signaled(libc::WTERMSIG(status)))
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_child_reaped_elsewhere_is_unknown_not_exit_zero() {
        #[allow(clippy::zombie_processes)]
        let child = std::process::Command::new("/usr/bin/false").spawn().unwrap();
        let pid = child.id() as i32;
        let mut status = 0;
        unsafe { libc::waitpid(pid, &mut status, 0) };
        assert!(matches!(try_reap(pid), Some(Reaped::Unknown)));
    }

    #[test]
    fn spawn_plumbing_is_not_inherited_by_the_shell() {
        let launch = ShellLaunch { executable: "/bin/zsh".into(), args: vec!["-il".into()], kind: "zsh".into() };
        let mut base = BTreeMap::new();
        base.insert(OsString::from("TERMBRIDGE_WORKER_BOOT"), OsString::from("/tmp/x/state/workers/t.boot.json"));
        base.insert(OsString::from("TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN"), OsString::from("1"));
        base.insert(OsString::from("TERMBRIDGE_HOME"), OsString::from("/tmp/x"));
        let env = managed_env(&base, &launch, "", "/tmp");
        assert!(!env.contains_key(&OsString::from("TERMBRIDGE_WORKER_BOOT")));
        assert!(!env.contains_key(&OsString::from("TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN")));
        assert_eq!(env.get(&OsString::from("TERMBRIDGE_HOME")), Some(&OsString::from("/tmp/x")));
    }

    fn env_of(pairs: &[(&str, &str)]) -> BTreeMap<OsString, OsString> {
        pairs.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect()
    }

    fn zdotdir(env: &BTreeMap<OsString, OsString>) -> Option<String> {
        env.get(&OsString::from("ZDOTDIR")).map(|v| v.to_string_lossy().to_string())
    }

    /// Mirrors the former tests/unit/managed-env.test.ts: a host ZDOTDIR is
    /// dropped, TermBridge's own survives, and the explicit one wins.
    #[test]
    fn host_session_variables_are_dropped_and_only_termbridge_zdotdir_survives() {
        let host = sanitize_env(&env_of(&[("HOME", "/Users/me"), ("ZDOTDIR", "/Users/me/.cursor-zsh"), ("PATH", "/usr/bin"), ("TERM_PROGRAM", "iTerm.app")]));
        assert_eq!(zdotdir(&host), None, "a host ZDOTDIR is dropped");
        assert_eq!(host.get(&OsString::from("PATH")), Some(&OsString::from("/usr/bin")));
        assert!(!host.contains_key(&OsString::from("TERM_PROGRAM")), "the GUI terminal's identity is dropped");

        let explicit = sanitize_env(&env_of(&[("HOME", "/Users/me"), ("ZDOTDIR", "/Users/me/.cursor-zsh"), ("TERMBRIDGE_ZDOTDIR", "/tmp/tb-zsh-test-abc")]));
        assert_eq!(zdotdir(&explicit).as_deref(), Some("/tmp/tb-zsh-test-abc"), "TERMBRIDGE_ZDOTDIR becomes ZDOTDIR");
        assert_eq!(explicit.get(&OsString::from("TERMBRIDGE_ZDOTDIR")), Some(&OsString::from("/tmp/tb-zsh-test-abc")), "and is kept itself");

        let nested = sanitize_env(&env_of(&[("TERMBRIDGE_HOME", "/tmp/tb-posix-abc"), ("ZDOTDIR", "/tmp/tb-posix-abc/dot-zsh"), ("PATH", "/usr/bin")]));
        assert_eq!(zdotdir(&nested).as_deref(), Some("/tmp/tb-posix-abc/dot-zsh"), "a ZDOTDIR under TERMBRIDGE_HOME is ours");

        let both = sanitize_env(&env_of(&[("TERMBRIDGE_HOME", "/tmp/tb-posix-abc"), ("ZDOTDIR", "/tmp/tb-posix-abc/dot-zsh"), ("TERMBRIDGE_ZDOTDIR", "/tmp/explicit-zdot")]));
        assert_eq!(zdotdir(&both).as_deref(), Some("/tmp/explicit-zdot"), "the explicit one wins over the nested one");
    }
}
    #[test]
    fn host_prefixes_and_directory_component_boundaries_are_respected() {
        for name in ["VSCODE_IPC_HOOK_CLI", "ITERM_SESSION_ID", "CONDA_PREFIX", "XPC_SERVICE_NAME", "CURSOR_TRACE_ID"] {
            assert!(denied_env(name), "{name}");
        }
        for name in ["MY_VSCODE_TOKEN", "CONDA", "VSCODEX", "TERM_PROGRAM_CUSTOM", "PATH"] {
            assert!(!denied_env(name), "{name}");
        }
        assert!(owned_zdotdir("/tmp/termbridge", "/tmp/termbridge/dot-zsh"));
        assert!(!owned_zdotdir("/tmp/termbridge", "/tmp/termbridge-other/dot-zsh"));
        assert!(!owned_zdotdir("/tmp/termbridge", "/tmp/termbridge/../outside"));
    }
