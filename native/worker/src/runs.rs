//! Tracked command runs (formerly apps/worker/command-runner.ts, removed in
//! S2; the CLI side is packages/command-runs). Shell hooks write marker files
//! into a private directory; the worker polls them. The scripts are frozen as
//! fixtures in tests/fixtures/shell-integration and checked byte-for-byte.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use crate::paths::{atomic_write, ensure_private_dir, random_uuid, restrict_to_current_user};
use crate::util::{mono_ms, now_ms};
use crate::wire::{CommandIntegration, Run, RunResult, RunStatus};

pub use termbridge_common::runs::{quote_posix, read_saved_run, valid_run_id};

pub fn source_script(file: &Path) -> String {
    format!(" . {}", quote_posix(&file.to_string_lossy()))
}

fn integration_script(directory: &Path, nonce: &str, shell: &str) -> String {
    let prompt = if shell == "zsh" {
        "typeset -ga precmd_functions\nprecmd_functions=(__tb_prompt \"${precmd_functions[@]}\")".to_string()
    } else {
        "if [[ \"$(declare -p PROMPT_COMMAND 2>/dev/null)\" == 'declare -a '* ]]; then\n  PROMPT_COMMAND=(__tb_prompt \"${PROMPT_COMMAND[@]}\")\nelse\n  PROMPT_COMMAND=(__tb_prompt \"${PROMPT_COMMAND-}\")\nfi".to_string()
    };
    let ret = if shell == "zsh" { "0" } else { "\"$__tb_prompt_code\"" };
    format!(
        "__tb_root={root}\n__tb_nonce={nonce}\n__tb_active=''\n__tb_prompt_seq=0\n__tb_emit() {{\n  builtin printf '%s\\n%s\\n%s\\n' \"$2\" \"$PWD\" \"$__tb_nonce\" > \"$__tb_root/$1\"\n}}\n__tb_finish() {{\n  if [[ -n \"$__tb_active\" ]]; then\n    __tb_emit \"$__tb_active.done\" \"$1\"\n    __tb_active=''\n  fi\n}}\n__tb_prompt() {{\n  local __tb_prompt_code=$?\n  __tb_finish \"$__tb_prompt_code\"\n  __tb_prompt_seq=$((__tb_prompt_seq + 1))\n  __tb_emit ready \"$__tb_prompt_seq\"\n  return {ret}\n}}\n{prompt}\n",
        root = quote_posix(&directory.to_string_lossy()),
        nonce = quote_posix(nonce),
    )
}

fn execution_script(directory: &Path, run_id: &str) -> String {
    let command_file = directory.join(format!("{run_id}.command.sh"));
    format!(
        "__tb_active={}\n__tb_emit \"$__tb_active.start\" 0\n. {}\n__tb_run_code=$?\n__tb_finish \"$__tb_run_code\"\nreturn \"$__tb_run_code\"\n",
        quote_posix(run_id),
        quote_posix(&command_file.to_string_lossy())
    )
}

#[derive(Clone)]
struct Marker {
    value: i64,
    cwd: String,
    timestamp: u64,
}

/// What a marker file looked like when it was last parsed. An unchanged file
/// is not re-opened or re-chmodded; idle polling costs a single stat.
type MarkerStamp = (i64, i64, u64, u64);

pub struct Runner {
    id: String,
    generation: u64,
    pub directory: PathBuf,
    pub bootstrap: String,
    nonce: String,
    prompt_seq: i64,
    idle: bool,
    active: Option<Run>,
    pub submitting: bool,
    closed: bool,
    interrupt_deadline: u64,
    pub last_error: Option<String>,
    pub cwd: Option<String>,
    /// The journal's durable seq, kept current by the worker (io.seq()).
    pub seq_hint: u64,
    markers: HashMap<String, (MarkerStamp, Option<Marker>)>,
}

impl Runner {
    /// `run_dir` is paths.run_dir from the boot file.
    pub fn new(id: &str, generation: u64, shell: &str, run_dir: &Path) -> std::io::Result<Self> {
        let directory = run_dir.to_path_buf();
        ensure_private_dir(&directory)?;
        let nonce = random_uuid();
        let file = directory.join("integration.sh");
        // Regenerated on every start and only read by this worker's shell: no fsync.
        atomic_write(&file, integration_script(&directory, &nonce, shell).as_bytes(), false)?;
        Ok(Self {
            id: id.to_string(),
            generation,
            bootstrap: source_script(&file),
            directory,
            nonce,
            prompt_seq: 0,
            idle: false,
            active: None,
            submitting: false,
            closed: false,
            interrupt_deadline: 0,
            last_error: None,
            cwd: None,
            seq_hint: 0,
            markers: HashMap::new(),
        })
    }

    /// Changed runs to broadcast as `terminal.run`.
    pub fn snapshot(&mut self, changed: &mut Vec<Run>) -> CommandIntegration {
        self.poll(changed);
        CommandIntegration {
            ready: self.idle && self.active.is_none() && !self.submitting && !self.closed,
            cwd: self.cwd.clone(),
            active_run_id: self.active_run_id(),
            last_error: self.last_error.clone(),
        }
    }

    pub fn active_run_id(&self) -> Option<String> {
        self.active.as_ref().map(|run| run.run_id.clone())
    }

    pub fn saved(&self, run_id: &str) -> Option<Run> {
        read_saved_run(&self.directory, &self.id, self.generation, run_id)
    }

    pub fn input(&mut self, changed: &mut Vec<Run>) {
        self.poll(changed);
        self.idle = false;
    }

    /// A soft stop that lands before the wrapper starts would otherwise leave
    /// the run QUEUED forever, holding RUN_BUSY.
    pub fn note_soft_stop(&mut self, changed: &mut Vec<Run>) {
        self.poll(changed);
        self.interrupt_deadline = mono_ms() + 300;
    }

    pub fn is_idle(&self) -> bool {
        self.idle
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    /// Markers only need prompt polling while something is waiting on them: a
    /// tracked run, a submit, or a soft stop's settle window. Otherwise the
    /// prompt state is read on demand by snapshot() and submit().
    pub fn needs_fast_poll(&self) -> bool {
        self.active.is_some() || self.submitting || self.interrupt_deadline > 0
    }

    /// First half of submit(): dedupe and busy checks. The caller then waits
    /// for an idle prompt with `poll` and completes with `reserve`.
    pub fn precheck(&self, run: &Run) -> Option<RunResult> {
        if let Some(prior) = self.saved(&run.run_id) {
            return Some(RunResult::accepted(Some(prior)));
        }
        if self.closed || self.active.is_some() || self.submitting {
            return Some(RunResult::refused("RUN_BUSY", "A command run is already active or the shell is closed"));
        }
        None
    }

    /// Writes the scripts and reserves the run durably before anything reaches
    /// the PTY. Returns the line to type, or the reply on failure.
    pub fn reserve(&mut self, run: &Run, changed: &mut Vec<Run>) -> Result<String, RunResult> {
        let run_id = &run.run_id;
        let command = run.command.as_str();
        let mut active = run.clone();
        active.start_seq = self.seq_hint + 1;
        let prepared = (|| -> io::Result<PathBuf> {
            // Sourced right away and deleted when the run finishes; the durable
            // record is the run JSON saved below.
            atomic_write(&self.directory.join(format!("{run_id}.command.sh")), format!("{command}\n").as_bytes(), false)?;
            let wrapper = self.directory.join(format!("{run_id}.run.sh"));
            atomic_write(&wrapper, execution_script(&self.directory, run_id).as_bytes(), false)?;
            self.persist(&active)?;
            Ok(wrapper)
        })();
        let wrapper = match prepared {
            Ok(wrapper) => wrapper,
            Err(error) => {
                self.remove_run_files(run_id);
                return Err(failure_reply(&error));
            }
        };
        // A refused reservation was never delivered: it must not broadcast a
        // QUEUED run that the daemon would then wait on indefinitely.
        self.active = Some(active.clone());
        changed.push(active);
        self.idle = false;
        Ok(source_script(&wrapper))
    }

    pub fn delivery_failed(&mut self, reason: &str, changed: &mut Vec<Run>) -> RunResult {
        if let Some(mut active) = self.active.clone() {
            active.status = RunStatus::Uncertain;
            active.reason = Some(reason.to_string());
            self.active = Some(active.clone());
            let _ = self.save(&active, changed);
        }
        let run_id = self.active_run_id().unwrap_or_default();
        RunResult {
            run: Some(self.saved(&run_id)),
            ..RunResult::refused("INPUT_UNCONFIRMED", "Run delivery is unconfirmed; query this run_id instead of submitting again")
        }
    }

    pub fn active(&self) -> Option<&Run> {
        self.active.as_ref()
    }

    fn finish(&mut self, code: Option<i64>, status: RunStatus, reason: &str, changed: &mut Vec<Run>) {
        self.poll(changed);
        let Some(mut result) = self.active.clone() else { return };
        result.status = status;
        result.ended_at = Some(now_ms());
        result.exit_code = code;
        result.reason = Some(reason.to_string());
        // No completion marker: the shell's final cwd was not observed.
        result.cwd_end = None;
        result.end_seq = Some(self.seq_hint);
        let _ = self.save(&result, changed);
        self.active = None;
    }

    pub fn close(&mut self, code: Option<i64>, interrupted: bool, changed: &mut Vec<Run>) {
        self.closed = true;
        if interrupted {
            self.finish(code, RunStatus::Interrupted, "worker_stopped", changed);
        } else {
            self.finish(code, RunStatus::Completed, "shell_exit", changed);
        }
        self.interrupt_deadline = 0;
    }

    fn marker(&mut self, name: &str) -> Option<Marker> {
        let file = self.directory.join(name);
        let Ok(meta) = fs::metadata(&file) else {
            self.markers.remove(name);
            return None;
        };
        let stamp = (meta.mtime(), meta.mtime_nsec(), meta.len(), meta.ino());
        if let Some((cached, value)) = self.markers.get(name) {
            if *cached == stamp {
                return value.clone();
            }
        }
        let value = self.parse_marker(&file, &meta);
        self.markers.insert(name.to_string(), (stamp, value.clone()));
        value
    }

    fn parse_marker(&self, file: &Path, meta: &fs::Metadata) -> Option<Marker> {
        restrict_to_current_user(file);
        if meta.len() > 64 * 1024 {
            return None;
        }
        let text = fs::read_to_string(file).ok()?;
        let suffix = format!("\n{}\n", self.nonce);
        let body = text.strip_suffix(&suffix)?;
        let first = text.find('\n')?;
        if first < 1 {
            return None;
        }
        let value: i64 = text[..first].trim().parse().ok()?;
        let cwd = if body.len() > first { body[first + 1..].to_string() } else { String::new() };
        let timestamp = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| (d.as_secs_f64() * 1000.0).round() as u64)
            .unwrap_or(0);
        Some(Marker { value, cwd, timestamp })
    }

    pub fn poll(&mut self, changed: &mut Vec<Run>) {
        let ready = self.marker("ready");
        if let Some(ready) = ready {
            if ready.value > self.prompt_seq {
                self.prompt_seq = ready.value;
                self.idle = true;
                self.cwd = Some(ready.cwd);
            }
        }
        let Some(active) = self.active.clone() else {
            // A soft stop of untracked input has no run to finish below. Its
            // settle window must still expire so an idle worker stops polling
            // the ready marker every 15 ms.
            if mono_ms() >= self.interrupt_deadline {
                self.interrupt_deadline = 0;
            }
            return;
        };
        let run_id = active.run_id.clone();
        let started = self.marker(&format!("{run_id}.start"));
        if let Some(started) = &started {
            if matches!(active.status, RunStatus::Queued | RunStatus::Uncertain) {
                let mut next = active.clone();
                next.status = RunStatus::Running;
                next.started_at = Some(started.timestamp);
                next.cwd_start = Some(started.cwd.clone());
                self.active = Some(next.clone());
                self.interrupt_deadline = 0;
                let _ = self.save(&next, changed);
            }
        }
        if let Some(done) = self.marker(&format!("{run_id}.done")) {
            let mut result = self.active.clone().unwrap_or(active);
            result.status = RunStatus::Completed;
            result.ended_at = Some(done.timestamp);
            result.exit_code = Some(done.value);
            result.reason = Some("command_exit".to_string());
            result.cwd_end = Some(done.cwd.clone());
            result.end_seq = Some(self.seq_hint);
            let _ = self.save(&result, changed);
            self.cwd = Some(done.cwd);
            self.active = None;
            self.interrupt_deadline = 0;
            return;
        }
        if self.interrupt_deadline > 0 && mono_ms() >= self.interrupt_deadline {
            if self.submitting && started.is_none() {
                return;
            }
            let status = self.active.as_ref().map(|run| run.status);
            self.interrupt_deadline = 0;
            if matches!(status, Some(RunStatus::Queued | RunStatus::Uncertain)) && started.is_none() {
                self.finish(Some(130), RunStatus::Interrupted, "soft_stop_before_start", changed);
            }
        }
    }

    fn persist(&mut self, run: &Run) -> io::Result<()> {
        let run_id = &run.run_id;
        let mut json = serde_json::to_vec(run).map_err(io::Error::other)?;
        json.push(b'\n');
        if let Err(error) = atomic_write(&self.directory.join(format!("{run_id}.json")), &json, true) {
            self.last_error = Some(error.to_string());
            return Err(error);
        }
        Ok(())
    }

    fn save(&mut self, run: &Run, changed: &mut Vec<Run>) -> io::Result<()> {
        let result = self.persist(run);
        // For a delivered run, daemon sqlite still needs the in-memory status
        // even when updating its worker-side record fails.
        changed.push(run.clone());
        result?;
        if run.status.finished() {
            self.remove_run_files(&run.run_id);
        }
        Ok(())
    }

    fn remove_run_files(&mut self, run_id: &str) {
        for suffix in [".command.sh", ".command.ps1", ".run.sh", ".run.ps1", ".start", ".done"] {
            let _ = fs::remove_file(self.directory.join(format!("{run_id}{suffix}")));
        }
        self.markers.remove(&format!("{run_id}.start"));
        self.markers.remove(&format!("{run_id}.done"));
    }
}

/// Classified by errno, not message text: io::Error messages are not Node's,
/// and matching "ENOSPC" in them silently misses EDQUOT and ENOMEM.
fn failure_reply(error: &io::Error) -> RunResult {
    let exhausted = matches!(error.raw_os_error(), Some(libc::ENOSPC | libc::EDQUOT | libc::ENOMEM | libc::EMFILE | libc::ENFILE))
        || matches!(error.kind(), io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded | io::ErrorKind::OutOfMemory);
    RunResult::refused(if exhausted { "RESOURCE_EXHAUSTED" } else { "INVALID_ARGUMENT" }, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const FIXTURE_DIR: &str = "/tmp/tb state/it's/1";
    const FIXTURE_NONCE: &str = "5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31";

    fn test_runner() -> Runner {
        let dir = std::env::temp_dir().join(format!("tb-rust-runner-{}", crate::paths::random_hex(6)));
        Runner::new("t", 1, "zsh", &dir).unwrap()
    }

    fn queued_run() -> Run {
        serde_json::from_value(serde_json::json!({
            "run_id": "run-1",
            "operation_id": "operation-1",
            "terminal_id": "t",
            "generation": 1,
            "command": "printf hello",
            "status": "QUEUED",
            "created_at": now_ms(),
            "start_seq": 0,
        })).unwrap()
    }

    #[test]
    fn scripts_match_the_golden_files_shared_with_the_typescript_worker() {
        let dir = Path::new(FIXTURE_DIR);
        assert_eq!(integration_script(dir, FIXTURE_NONCE, "zsh"), include_str!("../../../tests/fixtures/shell-integration/zsh-integration.sh"));
        assert_eq!(integration_script(dir, FIXTURE_NONCE, "bash"), include_str!("../../../tests/fixtures/shell-integration/bash-integration.sh"));
        assert_eq!(execution_script(dir, "run-1"), include_str!("../../../tests/fixtures/shell-integration/posix-execution.sh"));
    }

    #[test]
    fn resource_exhaustion_is_classified_by_errno() {
        for errno in [libc::ENOSPC, libc::EDQUOT, libc::ENOMEM, libc::EMFILE, libc::ENFILE] {
            assert_eq!(failure_reply(&io::Error::from_raw_os_error(errno)).code, Some("RESOURCE_EXHAUSTED"), "errno {errno}");
        }
        assert_eq!(failure_reply(&io::Error::new(io::ErrorKind::StorageFull, "test storage full")).code, Some("RESOURCE_EXHAUSTED"));
        assert_eq!(failure_reply(&io::Error::from_raw_os_error(libc::EACCES)).code, Some("INVALID_ARGUMENT"));
    }

    #[test]
    fn an_untracked_soft_stop_leaves_fast_polling_after_its_settle_window() {
        let mut runner = test_runner();
        let mut changed = Vec::new();
        runner.note_soft_stop(&mut changed);
        assert!(runner.needs_fast_poll());
        runner.poll(&mut changed);
        assert!(runner.needs_fast_poll(), "the settle window still waits for shell markers");
        runner.interrupt_deadline = mono_ms() - 1;
        runner.poll(&mut changed);
        assert!(!runner.needs_fast_poll(), "an idle terminal must return to the slow cadence");
        assert!(changed.is_empty());

        runner.note_soft_stop(&mut changed);
        runner.close(None, true, &mut changed);
        assert!(!runner.needs_fast_poll(), "closing cancels any remaining settle window");
        fs::remove_dir_all(&runner.directory).unwrap();
    }

    #[test]
    fn a_queued_run_is_interrupted_only_after_submission_finishes() {
        let mut runner = test_runner();
        let mut changed = Vec::new();
        assert!(runner.reserve(&queued_run(), &mut changed).is_ok());
        runner.submitting = true;
        runner.note_soft_stop(&mut changed);
        runner.interrupt_deadline = mono_ms() - 1;
        runner.poll(&mut changed);
        assert_eq!(runner.active().unwrap().status, RunStatus::Queued);
        assert!(runner.needs_fast_poll());

        runner.submitting = false;
        runner.poll(&mut changed);
        assert!(runner.active().is_none());
        assert_eq!(runner.saved("run-1").unwrap().status, RunStatus::Interrupted);
        assert!(!runner.needs_fast_poll());
        fs::remove_dir_all(&runner.directory).unwrap();
    }

    #[test]
    fn failed_reservations_remove_partial_scripts_and_never_announce_a_run() {
        // A directory occupying either target reliably fails atomic rename,
        // including under a privileged test user that can bypass file modes.
        for blocked_suffix in [".run.sh", ".json"] {
            let mut runner = test_runner();
            runner.idle = true;
            let blocked = runner.directory.join(format!("run-1{blocked_suffix}"));
            fs::create_dir(&blocked).unwrap();
            let mut changed = Vec::new();
            let refused = runner.reserve(&queued_run(), &mut changed).unwrap_err();
            assert!(!refused.ok);
            assert!(changed.is_empty(), "refusal must not publish a phantom QUEUED run");
            assert!(runner.active().is_none());
            assert!(runner.is_idle(), "a failed reservation never typed into the shell");
            assert!(!runner.directory.join("run-1.command.sh").exists());
            if blocked_suffix == ".json" {
                assert!(!runner.directory.join("run-1.run.sh").exists());
            }

            fs::remove_dir(&blocked).unwrap();
            assert!(runner.reserve(&queued_run(), &mut changed).is_ok());
            assert_eq!(changed.len(), 1, "retry announces the durably reserved run once");
            assert_eq!(runner.saved("run-1"), runner.active().cloned());
            fs::remove_dir_all(&runner.directory).unwrap();
        }
    }

    #[test]
    fn marker_cache_rereads_only_when_the_file_changes() {
        let dir = std::env::temp_dir().join(format!("tb-rust-marker-{}", crate::paths::random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        let mut runner = Runner {
            id: "t".into(),
            generation: 1,
            directory: dir.clone(),
            bootstrap: String::new(),
            nonce: "nonce-1".into(),
            prompt_seq: 0,
            idle: false,
            active: None,
            submitting: false,
            closed: false,
            interrupt_deadline: 0,
            last_error: None,
            cwd: None,
            seq_hint: 0,
            markers: HashMap::new(),
        };
        let ready = dir.join("ready");
        fs::write(&ready, "1\n/tmp/a\nnonce-1\n").unwrap();
        let mut changed = Vec::new();
        runner.poll(&mut changed);
        assert!(runner.is_idle());
        assert_eq!(runner.cwd.as_deref(), Some("/tmp/a"));
        runner.idle = false;
        // Same file: the cached value is reused and prompt_seq does not advance.
        runner.poll(&mut changed);
        assert!(!runner.is_idle());
        std::thread::sleep(std::time::Duration::from_millis(5));
        fs::write(&ready, "2\n/tmp/b\nnonce-1\n").unwrap();
        runner.poll(&mut changed);
        assert!(runner.is_idle());
        assert_eq!(runner.cwd.as_deref(), Some("/tmp/b"));
        // A torn write (no nonce trailer yet) is not a prompt.
        runner.idle = false;
        std::thread::sleep(std::time::Duration::from_millis(5));
        fs::write(&ready, "3\n/tmp/c\n").unwrap();
        runner.poll(&mut changed);
        assert!(!runner.is_idle());
        fs::remove_dir_all(&dir).unwrap();
    }
}
