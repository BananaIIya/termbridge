//! terminal.doctor (formerly apps/daemon/doctor.ts, removed in S2).

use std::cell::Cell;
use std::collections::HashSet;
use std::rc::Rc;

use serde_json::{json, Value};

use crate::daemon::Daemon;
use crate::obj;
use crate::results::{code, code_of, is_ok, message_of};
use crate::scope::{detect_git_roots, managed_terminal_in_scope, normalize_path};
use crate::util::now_ms;

thread_local! {
    static LAUNCHD: Cell<Option<(u64, bool)>> = const { Cell::new(None) };
}

const LAUNCHCTL_TIMEOUT_MS: u64 = 2000;

/// Whether `program` exits 0, run off the event loop: a launchctl that hangs
/// (launchd busy, or a stuck XPC lookup) must not stall every other client.
/// None when it did not finish in time; it is killed then.
async fn command_succeeds(program: &str, args: &[&str], timeout_ms: u64) -> Option<bool> {
    let child = tokio::process::Command::new(program).args(args).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).kill_on_drop(true).spawn();
    let Ok(mut child) = child else { return Some(false) };
    match tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), child.wait()).await {
        Ok(status) => Some(status.is_ok_and(|s| s.success())),
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            None
        }
    }
}

struct Finding {
    id: &'static str,
    ok: bool,
    code: &'static str,
    message: String,
}

fn access_writable(path: &std::path::Path) -> bool {
    let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()) else { return false };
    unsafe { libc::access(c_path.as_ptr(), libc::W_OK) == 0 }
}

impl Daemon {
    pub fn registry_file_state(&self) -> (bool, bool) {
        let db = crate::layout::db_path();
        let present = db.exists();
        (present, present && access_writable(&db))
    }

    pub async fn doctor(self: &Rc<Self>, project_root: &str) -> Value {
        let project = normalize_path(project_root);
        let git = detect_git_roots(&project.display);
        let independent = crate::procs::independence_report().await;
        let is_independent = independent["independent"].as_bool().unwrap_or(false);
        let listed = self.list(&project.display, false);
        let (bytes, segments) = match crate::journal::blocking(|_| Ok(crate::disk::disk_usage())).await {
            Ok(usage) => usage,
            Err(error) => return crate::results::fail(code::WORKER_UNREACHABLE, &error),
        };
        // The policy actually in force; None when config.json never parsed in
        // this daemon, so doctor reports the start mode as unknown instead of
        // the defaults.
        let effective = crate::config::load().ok();
        let env: std::collections::BTreeMap<std::ffi::OsString, std::ffi::OsString> = std::env::vars_os().collect();
        let shell = match termbridge_common::shell::resolve_shell(&env) {
            Ok(launch) => json!({ "executable": launch.executable, "kind": launch.kind, "encoding": "utf-8" }),
            Err(error) => json!({ "error": error }),
        };

        let mut findings: Vec<Finding> = Vec::new();
        let config_issue = crate::config::load_error();
        let clamps = crate::config::clamp_warnings();
        findings.push(Finding {
            id: "configuration",
            ok: config_issue.is_none(),
            code: if config_issue.is_some() { code::CONFIG_INVALID } else { code::OK },
            message: match &config_issue {
                // With no earlier good version in this daemon, terminal creation is refused.
                Some(issue) if crate::config::load().is_err() => format!("{issue}. Creating, recreating and claiming terminals and starting task groups are refused, and retention sweeps are paused, until it parses."),
                Some(issue) => format!("{issue}. The daemon keeps using the last valid configuration it loaded."),
                None if clamps.is_empty() => "Configuration is valid".into(),
                None => clamps.join("; "),
            },
        });
        if is_independent {
            findings.push(Finding { id: "process_tree", ok: true, code: code::OK, message: "Daemon is not parented by Codex or termbridge-mcp".into() });
        } else {
            let reason = independent["reason"].as_str().filter(|r| !r.is_empty()).unwrap_or("Daemon is still parented by Codex or termbridge-mcp");
            findings.push(Finding { id: "process_tree", ok: false, code: code::DAEMON_NOT_INDEPENDENT, message: reason.into() });
        }
        let label = crate::layout::launch_agent_label();
        let now = now_ms();
        let cached = LAUNCHD.with(|cache| cache.get().filter(|(at, _)| now.saturating_sub(*at) <= 10_000).map(|(_, loaded)| loaded));
        // launchd started this daemon (the plist sets TERMBRIDGE_LAUNCHD=1): loaded.
        let under_launchd = std::env::var("TERMBRIDGE_LAUNCHD").is_ok_and(|v| v == "1");
        let loaded = match cached {
            _ if under_launchd => Some(true),
            Some(loaded) => Some(loaded),
            None => {
                let service = format!("gui/{}/{label}", unsafe { libc::getuid() });
                let loaded = command_succeeds("/bin/launchctl", &["print", &service], LAUNCHCTL_TIMEOUT_MS).await;
                if let Some(loaded) = loaded {
                    LAUNCHD.with(|cache| cache.set(Some((now, loaded))));
                }
                loaded
            }
        };
        let autostart = match &effective {
            Some(config) => effective_autostart(config.daemon.autostart, &config.daemon.start_mode, loaded),
            None => "unknown",
        };
        let launch_agent_mode = effective.as_ref().is_some_and(|config| config.daemon.start_mode == "launch_agent");
        // Informational: a daemon that clients start on demand works without
        // the LaunchAgent, so its absence is not a failed check.
        findings.push(Finding {
            id: "launchd",
            ok: true,
            code: code::OK,
            message: match loaded {
                Some(true) => format!("LaunchAgent {label} is loaded"),
                Some(false) if autostart == "detached" && launch_agent_mode => {
                    format!("LaunchAgent {label} is not loaded; TermBridge clients start the daemon on demand instead (termbridge install registers the LaunchAgent)")
                }
                Some(false) => format!("LaunchAgent {label} is not loaded"),
                None => format!("launchctl did not answer within {LAUNCHCTL_TIMEOUT_MS} ms; LaunchAgent {label} state is unknown"),
            },
        });
        let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_default();
        findings.push(Finding { id: "node_path", ok: true, code: code::OK, message: format!("Rust daemon {exe}") });
        match crate::spawn::worker_program() {
            Ok(bin) => findings.push(Finding { id: "worker_binary", ok: true, code: code::OK, message: format!("Rust worker {}", bin.display()) }),
            Err(error) => findings.push(Finding { id: "worker_binary", ok: false, code: code::WORKER_UNREACHABLE, message: error }),
        }
        let umask = unsafe {
            let previous = libc::umask(0o077);
            libc::umask(previous);
            previous
        };
        findings.push(Finding {
            id: "umask",
            ok: true,
            code: code::OK,
            message: if umask == 0o077 { "Process umask is 077 (inherited from a locked-down LaunchAgent)".into() } else { format!("Process umask {umask:03o}") },
        });
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default();
        // A HOME without Application Support (a test or scratch HOME) is not
        // a privacy denial; only a directory that exists and cannot be read is.
        let (tcc_ok, tcc_message) = match std::fs::read_dir(home.join("Library").join("Application Support")) {
            Ok(_) => (true, "Application Support is readable"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (true, "This HOME has no Library/Application Support; nothing to check"),
            Err(_) => (false, "Cannot read Application Support; check Full Disk Access"),
        };
        findings.push(Finding { id: "tcc", ok: tcc_ok, code: if tcc_ok { code::OK } else { code::PATH_NOT_ALLOWED }, message: tcc_message.into() });
        let listening = self.listening.get();
        let pipe = crate::layout::pipe_name_for_user().map(|p| p.display().to_string()).unwrap_or_default();
        findings.push(Finding { id: "ipc", ok: listening, code: if listening { code::OK } else { code::DAEMON_UNAVAILABLE }, message: if listening { format!("Listening on {pipe}") } else { "IPC server is not listening".into() } });
        let (db_ok, registry_writable) = self.registry_file_state();
        findings.push(Finding { id: "registry", ok: db_ok, code: if db_ok { code::OK } else { code::STALE_REGISTRY }, message: if db_ok { "SQLite registry is present".into() } else { "Registry database is missing".into() } });
        findings.push(Finding { id: "registry_writable", ok: registry_writable, code: if registry_writable { code::OK } else { code::STALE_REGISTRY }, message: if registry_writable { "SQLite registry is writable".into() } else { "SQLite registry is not writable".into() } });
        let shell_error = shell.get("error").and_then(Value::as_str).map(str::to_string);
        findings.push(Finding {
            id: "encoding",
            ok: shell_error.is_none(),
            code: if shell_error.is_some() { code::UNSUPPORTED_SHELL } else { code::OK },
            message: shell_error.clone().unwrap_or_else(|| format!("{} startup protocol is utf-8", shell["kind"].as_str().unwrap_or(""))),
        });
        if !is_ok(&listed) && code_of(&listed) == code::NO_MANAGED_TERMINAL {
            // A fresh install, or a project nobody created a terminal in yet:
            // a normal state, not a fault.
            findings.push(Finding { id: "managed_terminals", ok: true, code: code::NO_MANAGED_TERMINAL, message: message_of(&listed).to_string() });
        } else {
            let count = listed["terminals"].as_array().map(Vec::len).unwrap_or(0);
            findings.push(Finding { id: "managed_terminals", ok: true, code: code::OK, message: format!("Found {count} TermBridge terminal(s) in this worktree") });
        }
        findings.push(Finding {
            id: "codex_native",
            ok: true,
            code: code::OK,
            message: "Native Codex screen capture is unavailable on this platform. Use terminal_create or paste a claim command into a terminal; earlier scrollback is not imported.".into(),
        });

        let scoped_rows: Vec<_> = self.registry.list_all().into_iter().filter(|row| managed_terminal_in_scope(&row.project_root_key, row.git_common_dir.as_deref(), &project.key, git.git_common_dir.as_deref())).collect();
        let scoped_ids: HashSet<String> = scoped_rows.iter().map(|row| row.id.clone()).collect();
        let workers: Vec<Value> = self.worker_health().into_iter().filter(|worker| worker["id"].as_str().is_some_and(|id| scoped_ids.contains(id))).collect();
        let dead = workers.iter().filter(|worker| worker["ok"] != Value::Bool(true)).count();
        if dead > 0 {
            findings.push(Finding { id: "workers", ok: false, code: code::WORKER_UNREACHABLE, message: format!("{dead} worker process(es) are gone (recovery will re-adopt or mark them LOST)") });
        } else {
            findings.push(Finding { id: "workers", ok: true, code: code::OK, message: if workers.is_empty() { "No live workers in this daemon".into() } else { format!("{} worker process(es) alive", workers.len()) } });
        }
        let known: HashSet<String> = self.registry.all_ids().into_iter().collect();
        let leftover_metas = crate::disk::list_worker_metas().into_iter().filter(|meta| !known.contains(&meta.id)).count();
        if leftover_metas > 0 {
            findings.push(Finding { id: "orphan_workers", ok: false, code: code::STALE_REGISTRY, message: format!("{leftover_metas} worker meta file(s) have no terminals row (create aborted after spawn)") });
        }
        let leftover_logs = std::fs::read_dir(crate::layout::logs_root())
            .map(|entries| entries.flatten().filter(|entry| entry.file_name().to_str().is_some_and(|name| !name.starts_with('.') && !known.contains(name))).count())
            .unwrap_or(0);
        if leftover_logs > 0 {
            findings.push(Finding { id: "orphan_logs", ok: false, code: code::STALE_REGISTRY, message: format!("{leftover_logs} log director{} have no terminals row", if leftover_logs == 1 { "y" } else { "ies" }) });
        }
        let leftover_generations = self.registry.orphan_generations();
        let leftover_runs = self.registry.activity().orphan_runs();
        if leftover_generations > 0 || leftover_runs > 0 {
            findings.push(Finding { id: "orphan_rows", ok: false, code: code::STALE_REGISTRY, message: format!("{leftover_generations} generation row(s) and {leftover_runs} run row(s) reference missing terminals (no sqlite foreign key)") });
        }
        let lost: Vec<_> = scoped_rows.iter().filter(|row| row.status == crate::state::LOST).collect();
        if !lost.is_empty() {
            findings.push(Finding { id: "lost_terminals", ok: false, code: code::STALE_REGISTRY, message: format!("{} LOST terminal record(s) are still in the registry. Run termbridge prune, or call terminal_prune, to remove them.", lost.len()) });
        }

        let blocking = findings
            .iter()
            .find(|f| !f.ok && f.code == code::CONFIG_INVALID)
            .or_else(|| findings.iter().find(|f| !f.ok && f.code == code::DAEMON_NOT_INDEPENDENT))
            .or_else(|| findings.iter().find(|f| !f.ok && f.id == "ipc"))
            .or_else(|| findings.iter().find(|f| !f.ok && !f.id.starts_with("orphan_")));

        let mut recoveries: Vec<Value> = listed["recoveries"].as_array().cloned().unwrap_or_default();
        if !lost.is_empty() && !recoveries.iter().any(|r| r["action"].as_str() == Some("prune")) {
            recoveries.push(Value::Object(obj! { "action" => "prune", "tool" => "terminal_prune", "history_recoverable" => false }));
        }
        // ok and code agree: ok:true always comes with code OK, and any failed
        // check other than leftover files (orphan_*: reported, but not a fault
        // in what the daemon can do) makes it ok:false with that check's code.
        let healthy = blocking.is_none();
        let transitions: Vec<Value> = self.states.recent_transitions(200).into_iter().filter(|t| t["id"].as_str().is_some_and(|id| scoped_ids.contains(id))).collect();
        let transitions = transitions[transitions.len().saturating_sub(20)..].to_vec();
        let findings_json: Vec<Value> = findings.iter().map(|f| json!({ "id": f.id, "ok": f.ok, "code": f.code, "message": f.message })).collect();
        let mut result = obj! {
            "ok" => healthy,
            "code" => blocking.map(|f| f.code).unwrap_or(code::OK),
            "message" => blocking.map(|f| f.message.clone()).unwrap_or_else(|| "Daemon, IPC, registry and encoding look healthy. Check scope is TermBridge only.".into()),
            "scope" => json!({ "project_root": project.display, "project_root_key": project.key, "source": "termbridge_registry" })
        };
        if !recoveries.is_empty() {
            result.insert("recoveries".into(), Value::Array(recoveries));
        }
        let pid = std::process::id();
        let extra = obj! {
            "findings" => findings_json,
            "config" => json!({ "path": crate::layout::config_path().display().to_string(), "valid": config_issue.is_none(), "error": config_issue, "warnings": clamps }),
            "daemon_impl" => "rust",
            "worker_impl" => "rust",
            "daemon" => json!({ "pid": pid, "ppid": unsafe { libc::getppid() }, "alive": true, "independent": is_independent, "in_job": false, "ancestry": independent["ancestry"].clone(), "start_mode": effective.as_ref().map(|config| config.daemon.start_mode.clone()) }),
            "ipc" => json!({ "listening": listening, "pipe": pipe, "token_present": crate::layout::token_path().exists() }),
            "registry" => listed,
            "encoding" => json!({ "startup_protocol": "utf-8", "shell": shell }),
            "capabilities" => json!({ "platform": "darwin", "managed_terminals": true, "native_screen_capture": false, "claim": true, "autostart": autostart }),
            "paths" => json!({ "state_root": crate::layout::state_root().display().to_string(), "project": { "display": project.display, "key": project.key, "exists": project.exists }, "worktree_root": git.worktree_root, "git_common_dir": git.git_common_dir }),
            "logs" => json!({ "bytes": bytes, "segments": segments }),
            "screens" => json!({ "state_root": crate::layout::state_root().display().to_string() }),
            "workers" => workers,
            "state_transitions" => transitions
        };
        crate::results::merge(&mut result, extra);
        Value::Object(result)
    }
}

/// How this daemon gets started without a manual `daemon start`:
/// "launch_agent" when the LaunchAgent is loaded (or launchctl did not say),
/// "detached" when clients start it on demand (start_mode detached, or
/// launch_agent with the agent not loaded), "manual" when automatic start is
/// off (packages/ipc-client starts nothing then).
fn effective_autostart(enabled: bool, start_mode: &str, loaded: Option<bool>) -> &'static str {
    if !enabled || start_mode == "manual" {
        return "manual";
    }
    match (start_mode, loaded) {
        ("launch_agent", Some(true) | None) => "launch_agent",
        _ => "detached",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn autostart_reports_how_the_daemon_really_starts() {
        assert_eq!(effective_autostart(true, "launch_agent", Some(true)), "launch_agent");
        assert_eq!(effective_autostart(true, "launch_agent", Some(false)), "detached");
        assert_eq!(effective_autostart(true, "launch_agent", None), "launch_agent");
        assert_eq!(effective_autostart(true, "detached", Some(true)), "detached");
        assert_eq!(effective_autostart(true, "manual", Some(true)), "manual");
        assert_eq!(effective_autostart(false, "launch_agent", Some(true)), "manual");
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        tokio::task::LocalSet::new().block_on(&runtime, future)
    }

    #[test]
    fn a_hanging_probe_times_out_without_blocking_the_event_loop() {
        block_on(async {
            // A timer on the same single-threaded loop keeps ticking while the
            // probe runs: a synchronous wait would hold it for the whole 30 s.
            let ticks = std::rc::Rc::new(Cell::new(0u32));
            let counter = ticks.clone();
            let ticker = tokio::task::spawn_local(async move {
                loop {
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                    counter.set(counter.get() + 1);
                }
            });
            let started = std::time::Instant::now();
            assert_eq!(command_succeeds("/bin/sleep", &["30"], 300).await, None);
            assert!(started.elapsed() < std::time::Duration::from_secs(5), "the probe was not cut off: {:?}", started.elapsed());
            assert!(ticks.get() >= 5, "the event loop stalled while the probe ran ({} ticks)", ticks.get());
            ticker.abort();
            assert_eq!(command_succeeds("/usr/bin/true", &[], 2000).await, Some(true));
            assert_eq!(command_succeeds("/usr/bin/false", &[], 2000).await, Some(false));
        });
    }
}
