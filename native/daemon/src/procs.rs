//! Process identity and process-tree kills (packages/process-control), on
//! libproc: no `ps` spawns for start times or trees.

use std::cell::RefCell;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use termbridge_common::procs::{descendants, process_exists, session_members, signal, start_time_ms, Identity};

use crate::obj;

const START_TIME_TOLERANCE_MS: u64 = 1500;

/// Tolerant identity: an unknown or unreadable start time is not proof of reuse.
pub fn matches_start(pid: i64, started_at: Option<i64>) -> bool {
    if pid <= 0 || !process_exists(pid as i32) {
        return false;
    }
    let Some(expected) = started_at else { return true };
    let Some(current) = start_time_ms(pid as i32) else { return true };
    current.abs_diff(expected.max(0) as u64) <= START_TIME_TOLERANCE_MS
}

/// Fail-closed identity for destructive actions.
pub fn matches_start_strict(pid: i64, started_at: Option<i64>) -> bool {
    if pid <= 0 || !process_exists(pid as i32) {
        return false;
    }
    match (started_at, start_time_ms(pid as i32)) {
        (Some(expected), Some(current)) => expected >= 0 && current == expected as u64,
        _ => false,
    }
}

pub fn exists(pid: i64) -> bool {
    pid > 0 && process_exists(pid as i32)
}

pub fn start_time(pid: i64) -> Option<i64> {
    if pid <= 0 { None } else { start_time_ms(pid as i32).map(|t| t as i64) }
}

/// killProcessTreeIfStartedAsync: only when `pid` is still the process that
/// started at `started_at`. None when it was not; otherwise the targets that
/// were still alive after the SIGKILL round. A `hangup` root is a PTY shell:
/// its whole session goes too, including jobs already reparented away.
pub async fn kill_tree_if_started(pid: Option<i64>, started_at: Option<i64>, hangup: bool) -> Option<Vec<Identity>> {
    let pid = pid?;
    if !matches_start_strict(pid, started_at) {
        return None;
    }
    Some(kill_tree(Identity { pid: pid as i32, started_at: started_at.map(|time| time as u64) }, hangup).await)
}

/// Force-stop a terminal whose worker cannot do it itself: each PTY shell with
/// its tree and session first, while the (possibly suspended) worker still
/// pins the shell, then the worker's own tree. Returns whatever survived.
pub async fn kill_terminal(ptys: &[(Option<i64>, Option<i64>)], workers: &[(Option<i64>, Option<i64>)]) -> Vec<Identity> {
    let mut survivors = Vec::new();
    for (pid, started_at) in ptys {
        survivors.extend(kill_tree_if_started(*pid, *started_at, true).await.unwrap_or_default());
    }
    for (pid, started_at) in workers {
        survivors.extend(kill_tree_if_started(*pid, *started_at, false).await.unwrap_or_default());
    }
    survivors.retain(alive);
    survivors
}

fn signal_targets(targets: &[Identity], sig: libc::c_int) {
    for target in targets {
        if target.still_same() {
            signal(target.pid, sig);
        }
    }
}

fn signal_group(pid: i32, sig: libc::c_int) {
    if unsafe { libc::kill(-pid, sig) } != 0 {
        signal(pid, sig);
    }
}

/// Still running as the same process. A zombie has no readable start time,
/// so it no longer counts.
fn alive(target: &Identity) -> bool {
    target.still_same()
}

/// The members of the session `leader` leads, while that session id can still
/// only be the leader's: the leader is unchanged or gone (an exited or zombie
/// leader keeps its id reserved for the jobs it left). A pid reused by another
/// process with a readable start time stops the scan.
fn session_of(leader: Identity) -> Vec<Identity> {
    let Some(expected) = leader.started_at else { return Vec::new() };
    if start_time_ms(leader.pid).is_some_and(|current| current != expected) {
        return Vec::new();
    }
    session_members(leader.pid).into_iter().filter(|member| member.started_at.is_some_and(|at| at >= expected)).collect()
}

fn merge(targets: &mut Vec<Identity>, found: Vec<Identity>) {
    for identity in found {
        if !targets.iter().any(|t| t.pid == identity.pid && t.started_at == identity.started_at) {
            targets.push(identity);
        }
    }
}

/// SIGHUP (when asked) and SIGTERM to the tree and its group, a grace period
/// that does not block, then SIGKILL for whatever is left. A `hangup` root
/// also takes its session, re-enumerated after the grace period so a job
/// forked while handling SIGTERM is not missed. Returns the survivors.
async fn kill_tree(root: Identity, hangup: bool) -> Vec<Identity> {
    let pid = root.pid;
    if !root.still_same() {
        return Vec::new();
    }
    let leader = hangup && unsafe { libc::getsid(pid) } == pid;
    let collect = |targets: &mut Vec<Identity>| {
        if root.still_same() {
            let mut tree = descendants(pid);
            tree.reverse();
            merge(targets, tree);
        }
        if leader {
            merge(targets, session_of(root));
        }
    };
    let mut targets = Vec::new();
    collect(&mut targets);
    if hangup && root.still_same() {
        signal(pid, libc::SIGHUP);
        signal_targets(&targets, libc::SIGHUP);
    }
    signal_targets(&targets, libc::SIGTERM);
    if root.still_same() {
        signal_group(pid, libc::SIGTERM);
    }
    let deadline = Instant::now() + Duration::from_millis(1500);
    while Instant::now() < deadline && (alive(&root) || targets.iter().any(alive)) {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    collect(&mut targets);
    signal_targets(&targets, libc::SIGKILL);
    if root.still_same() {
        signal_group(pid, libc::SIGKILL);
    }
    // Anything forked between the last scan and its SIGKILL is still in the
    // session; a few short rounds catch it.
    let mut rounds = 0;
    loop {
        tokio::time::sleep(Duration::from_millis(25)).await;
        let before = targets.len();
        if leader {
            merge(&mut targets, session_of(root));
        }
        let fresh: Vec<Identity> = targets[before..].to_vec();
        signal_targets(&fresh, libc::SIGKILL);
        rounds += 1;
        if (fresh.is_empty() && !targets.iter().any(alive)) || rounds >= 40 {
            break;
        }
    }
    let mut survivors: Vec<Identity> = targets.into_iter().filter(alive).collect();
    if alive(&root) {
        survivors.push(root);
    }
    survivors
}

thread_local! {
    static INDEPENDENCE: RefCell<Option<(libc::pid_t, u64, Value)>> = const { RefCell::new(None) };
}

/// This daemon's ancestors (nearest first) and whether any looks like Codex
/// or termbridge-mcp. Reparenting invalidates the 30 s cache immediately.
pub async fn independence_report() -> Value {
    let pid = std::process::id() as i64;
    let parent = unsafe { libc::getppid() };
    let now = termbridge_common::util::now_ms();
    if let Some(cached) = INDEPENDENCE.with(|c| c.borrow().as_ref().filter(|(p, at, _)| *p == parent && now.saturating_sub(*at) < 30_000).map(|(_, _, v)| v.clone())) {
        return cached;
    }
    let forbidden_name = Regex::new(r"(?i)^(codex|chatgpt|termbridge-mcp)(\.exe)?$").expect("static regex");
    let forbidden_cmd = Regex::new(r"(?i)/(?:Codex|ChatGPT)\.app/|termbridge-mcp|@openai[\\/]codex|chatgpt\.exe|\\codex\.exe").expect("static regex");
    let line = Regex::new(r"^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$").expect("static regex");
    let mut chain = Vec::new();
    let mut current = pid;
    for _ in 0..8 {
        if current <= 1 {
            break;
        }
        let Ok(Ok(output)) = tokio::time::timeout(Duration::from_secs(2), tokio::process::Command::new("ps").args(["-o", "pid=,ppid=,comm=,args=", "-p", &current.to_string()]).stdin(std::process::Stdio::null()).stderr(std::process::Stdio::null()).output()).await else { break };
        let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let Some(captures) = line.captures(&text) else { break };
        let args = captures.get(4).map(|m| m.as_str()).unwrap_or("").to_string();
        let first = args.split_whitespace().next().unwrap_or_else(|| captures.get(3).map(|m| m.as_str()).unwrap_or(""));
        let name = std::path::Path::new(first.trim_end_matches(':')).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
        let proc_pid: i64 = captures[1].parse().unwrap_or(0);
        let ppid: i64 = captures[2].parse().unwrap_or(0);
        chain.push((proc_pid, ppid, name, args));
        current = ppid;
    }
    let mut independent = true;
    let mut reason = Value::Null;
    for (proc_pid, _, name, cmd) in chain.iter().skip(1) {
        if forbidden_name.is_match(name) || forbidden_cmd.is_match(cmd) {
            independent = false;
            reason = Value::from(format!("ancestor {name} ({proc_pid}) looks like Codex or termbridge-mcp"));
            break;
        }
    }
    let ancestry: Vec<Value> = chain.into_iter().map(|(p, pp, name, cmd)| Value::Object(obj! { "pid" => p, "ppid" => pp, "name" => name, "cmd" => cmd })).collect();
    let value = Value::Object(obj! { "independent" => independent, "reason" => reason, "ancestry" => ancestry });
    INDEPENDENCE.with(|c| *c.borrow_mut() = Some((parent, now, value.clone())));
    value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn independence_cache_is_reused_while_the_parent_is_unchanged() {
        let parent = unsafe { libc::getppid() };
        let cached = serde_json::json!({ "independent": false, "reason": "cached ancestor" });
        INDEPENDENCE.with(|c| *c.borrow_mut() = Some((parent, crate::util::now_ms(), cached.clone())));
        assert_eq!(independence_report().await, cached);
    }

    #[tokio::test]
    async fn a_changed_parent_invalidates_the_independence_cache_without_waiting() {
        let parent = unsafe { libc::getppid() };
        let cached = serde_json::json!({ "independent": false, "reason": "previous parent" });
        INDEPENDENCE.with(|c| *c.borrow_mut() = Some((parent + 1, crate::util::now_ms(), cached.clone())));
        let refreshed = independence_report().await;
        assert_ne!(refreshed, cached);
        assert_eq!(refreshed["ancestry"][0]["pid"], std::process::id());
        assert_eq!(refreshed["ancestry"][0]["ppid"], parent);
    }
}
