//! Process inspection through libproc instead of spawning `ps`.
//!
//! The TypeScript worker read the process table with `ps` for every start-time
//! check, every tree kill and every soft-stop sample, and some of those calls
//! were synchronous. Under load (a fat process table) that is what pushed exit
//! paths past their deadlines. Everything here is a direct syscall.

use std::mem;

/// Darwin reports this tpgid when the session has no foreground process group.
pub const NO_FOREGROUND_PGID: i32 = 100_000;

/// A child that has exited and not been reaped yet (`waitid` with WNOWAIT).
pub fn has_exited(pid: i32) -> bool {
    let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::waitid(libc::P_PID, pid as libc::id_t, &mut info, libc::WEXITED | libc::WNOHANG | libc::WNOWAIT) };
    rc == 0 && info.si_pid == pid
}

pub fn process_exists(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let rc = unsafe { libc::kill(pid, 0) };
    rc == 0 || matches!(std::io::Error::last_os_error().raw_os_error(), Some(libc::EPERM))
}

fn bsd_info(pid: i32) -> Option<libc::proc_bsdinfo> {
    if pid <= 0 {
        return None;
    }
    let mut info: libc::proc_bsdinfo = unsafe { mem::zeroed() };
    let size = mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let rc = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, &mut info as *mut _ as *mut libc::c_void, size)
    };
    (rc == size).then_some(info)
}

/// Whole seconds, in milliseconds: exactly what `ps -o lstart=` yields, which
/// is what the daemon compares worker and PTY identities against.
pub fn start_time_ms(pid: i32) -> Option<u64> {
    bsd_info(pid).map(|info| info.pbi_start_tvsec * 1000)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminalGroups {
    /// Process group of the shell itself.
    pub own: i32,
    /// Process group the terminal currently sends its signals to.
    pub foreground: i32,
}

pub fn terminal_groups(pid: i32) -> Option<TerminalGroups> {
    let info = bsd_info(pid)?;
    let own = info.pbi_pgid as i32;
    let foreground = info.e_tpgid as i32;
    (own > 0 && foreground > 0).then_some(TerminalGroups { own, foreground })
}

/// True only when a job process group holds the tty, not when the shell owns
/// it and not when Darwin reports no foreground group.
pub fn has_foreground_job(groups: Option<TerminalGroups>, child_count: usize) -> bool {
    if child_count > 0 {
        return true;
    }
    match groups {
        None => false,
        Some(g) => g.foreground != g.own && g.foreground != NO_FOREGROUND_PGID,
    }
}

pub fn child_pids(pid: i32) -> Vec<i32> {
    let mut capacity = 64usize;
    loop {
        let mut buf = vec![0i32; capacity];
        let bytes = (capacity * mem::size_of::<i32>()) as libc::c_int;
        let rc = unsafe { libc::proc_listchildpids(pid, buf.as_mut_ptr() as *mut libc::c_void, bytes) };
        if rc <= 0 {
            return Vec::new();
        }
        // Darwin returns a count of pids here, not bytes.
        let count = rc as usize;
        if count < capacity {
            buf.truncate(count);
            buf.retain(|&child| child > 0);
            return buf;
        }
        if capacity >= 65536 {
            buf.retain(|&child| child > 0);
            return buf;
        }
        capacity *= 4;
    }
}

/// One-letter state like the first column of `ps -o stat`.
pub fn state_letter(pid: i32) -> &'static str {
    match bsd_info(pid).map(|info| info.pbi_status) {
        Some(1) => "I",
        Some(2) => "R",
        Some(3) => "S",
        Some(4) => "T",
        Some(5) => "Z",
        _ => "?",
    }
}

pub fn pgid_of(pid: i32) -> Option<i32> {
    bsd_info(pid).map(|info| info.pbi_pgid as i32)
}

#[derive(Clone, Copy, Debug)]
pub struct Identity {
    pub pid: i32,
    pub started_at: Option<u64>,
}

impl Identity {
    pub fn of(pid: i32) -> Self {
        Self { pid, started_at: start_time_ms(pid) }
    }

    /// Fail closed: an unreadable start time never authorizes a signal.
    pub fn still_same(&self) -> bool {
        match (self.started_at, start_time_ms(self.pid)) {
            (Some(expected), Some(current)) => expected == current,
            _ => false,
        }
    }
}

/// Every descendant of `root`, youngest generation last, captured while the
/// root still exists so reparented grandchildren are not missed.
pub fn descendants(root: i32) -> Vec<Identity> {
    let mut out = Vec::new();
    let mut frontier = vec![root];
    let mut seen = std::collections::HashSet::from([root]);
    while let Some(parent) = frontier.pop() {
        for child in child_pids(parent) {
            if seen.insert(child) {
                out.push(Identity::of(child));
                frontier.push(child);
            }
        }
        if out.len() > 4096 {
            break;
        }
    }
    out
}

pub fn all_pids() -> Vec<i32> {
    let mut capacity = 4096usize;
    loop {
        let mut buf = vec![0i32; capacity];
        let bytes = (capacity * mem::size_of::<i32>()) as libc::c_int;
        let rc = unsafe { libc::proc_listallpids(buf.as_mut_ptr() as *mut libc::c_void, bytes) };
        if rc <= 0 {
            return Vec::new();
        }
        let count = rc as usize;
        if count < capacity || capacity >= 1 << 20 {
            buf.truncate(count.min(capacity));
            buf.retain(|&pid| pid > 0);
            return buf;
        }
        capacity *= 4;
    }
}

/// Every process still in session `sid` except the leader itself.
///
/// This is how a terminal's leftovers are found after its shell has exited:
/// the kernel clears the session's controlling tty when the leader exits, so
/// a background job then shows tty `??` and cannot be found by terminal. Its
/// session id stays. `getsid` is one syscall per process; teardown only.
pub fn session_members(sid: i32) -> Vec<Identity> {
    if sid <= 1 {
        return Vec::new();
    }
    let me = std::process::id() as i32;
    all_pids()
        .into_iter()
        .filter(|&pid| pid != sid && pid != me && unsafe { libc::getsid(pid) } == sid)
        .map(Identity::of)
        .filter(|identity| identity.started_at.is_some())
        .collect()
}

pub fn signal(pid: i32, sig: libc::c_int) -> bool {
    unsafe { libc::kill(pid, sig) == 0 }
}

pub fn resident_bytes(pid: i32) -> Option<u64> {
    let mut info: libc::proc_taskinfo = unsafe { mem::zeroed() };
    let size = mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    let rc = unsafe {
        libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, &mut info as *mut _ as *mut libc::c_void, size)
    };
    (rc == size).then_some(info.pti_resident_size)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::os::unix::process::CommandExt;

    #[test]
    fn session_members_finds_a_job_that_left_the_process_tree() {
        // A new session whose leader starts a job and exits: the job is
        // reparented away, and only the session id still ties it to the leader.
        let mut command = std::process::Command::new("/bin/sh");
        command.args(["-c", "sleep 30 & echo $!"]).stdout(std::process::Stdio::piped());
        unsafe {
            command.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        let mut leader = command.spawn().unwrap();
        let leader_pid = leader.id() as i32;
        let mut line = String::new();
        BufReader::new(leader.stdout.take().unwrap()).read_line(&mut line).unwrap();
        let job: i32 = line.trim().parse().unwrap();
        // Enumerate before reaping, the way the worker does, then reap.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !has_exited(leader_pid) && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let members = session_members(leader_pid);
        let _ = leader.wait();
        signal(job, libc::SIGKILL);
        assert!(members.iter().any(|m| m.pid == job), "job {job} not among {members:?}");
        assert!(members.iter().all(|m| m.pid != leader_pid));
    }
}
