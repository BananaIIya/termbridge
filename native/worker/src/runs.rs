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

/// The line typed to load the integration script. The worker puts the
/// script's path in TERMBRIDGE_INTEGRATION and the script unsets it, so the
/// echoed line stays short and never wraps.
pub const BOOTSTRAP_LINE: &str = " . \"$TERMBRIDGE_INTEGRATION\"";

/// The line typed to start a tracked run, relative to `$__tb_root`.
pub fn run_line(run_id: &str) -> String {
    format!(" . \"$__tb_root\"/{}", quote_posix(&format!("{run_id}.run.sh")))
}

/// Bash runs every element of a PROMPT_COMMAND array only from 5.1 on; older
/// bash (macOS ships 3.2) runs element 0 alone, which would drop the user's own
/// prompt command. There it stays a string, with `__tb_prompt;` in front.
/// Sourcing the integration again never adds the hook twice.
const BASH_PROMPT: &str = "\
if (( BASH_VERSINFO[0] > 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] >= 1) )); then
  if [[ ${PROMPT_COMMAND[0]-} != __tb_prompt ]]; then
    if [[ \"$(declare -p PROMPT_COMMAND 2>/dev/null)\" == 'declare -a '* ]]; then
      PROMPT_COMMAND=(__tb_prompt \"${PROMPT_COMMAND[@]}\")
    else
      PROMPT_COMMAND=(__tb_prompt \"${PROMPT_COMMAND-}\")
    fi
  fi
else
  case ${PROMPT_COMMAND-} in
    __tb_prompt|'__tb_prompt;'*) ;;
    '') PROMPT_COMMAND=__tb_prompt ;;
    *) PROMPT_COMMAND=\"__tb_prompt;$PROMPT_COMMAND\" ;;
  esac
fi";

/// The echoed command line sits between two OSC markers carrying the nonce
/// (termbridge_common::ansi), so program output cannot fake them. Every
/// prompt also prints a TermBridge prompt marker: plain text never keeps an
/// echo suppressed past it, whatever happened to the end marker.
fn integration_script(directory: &Path, nonce: &str, shell: &str) -> String {
    let prompt = if shell == "zsh" {
        "typeset -ga precmd_functions\nprecmd_functions=(__tb_prompt \"${precmd_functions[@]}\")"
    } else {
        BASH_PROMPT
    };
    let ret = if shell == "zsh" { "0" } else { "\"$__tb_prompt_code\"" };
    format!(
        "\
__tb_root={root}
__tb_nonce={nonce}
__tb_active=''
__tb_prompt_seq=0
unset TERMBRIDGE_INTEGRATION
__tb_lock_history() {{
  if [[ -n $ZSH_VERSION ]]; then
    setopt HIST_IGNORE_SPACE
  fi
  case ${{HISTCONTROL-}} in
    *ignorespace*|*ignoreboth*) ;;
    '') HISTCONTROL=ignorespace ;;
    *) HISTCONTROL=ignorespace:$HISTCONTROL ;;
  esac
  if [[ -n ${{TERMBRIDGE_HISTFILE-}} ]]; then
    HISTFILE=\"$TERMBRIDGE_HISTFILE\"
  fi
}}
__tb_show() {{
  [[ -n $1 ]] || return 0
  builtin printf '\\033]133;TermBridge;%s;echo\\007\\033[2m$ %s\\033[0m\\n\\033]133;TermBridge;%s;echo-end\\007' \"$__tb_nonce\" \"$1\" \"$__tb_nonce\"
}}
__tb_emit() {{
  builtin printf '%s\\n%s\\n%s\\n' \"$2\" \"$PWD\" \"$__tb_nonce\" > \"$__tb_root/$1\"
}}
__tb_finish() {{
  if [[ -n \"$__tb_active\" ]]; then
    builtin printf '\\033]133;TermBridge;%s;%s\\007' \"$__tb_nonce\" \"$__tb_active\" > /dev/tty
    __tb_emit \"$__tb_active.done\" \"$1\"
    __tb_active=''
  fi
}}
__tb_prompt() {{
  local __tb_prompt_code=$?
  __tb_lock_history
  __tb_finish \"$__tb_prompt_code\"
  builtin printf '\\033]133;TermBridge;prompt\\007' > /dev/tty
  __tb_prompt_seq=$((__tb_prompt_seq + 1))
  __tb_emit ready \"$__tb_prompt_seq\"
  return {ret}
}}
__tb_lock_history
{prompt}
if [[ -n ${{TERMBRIDGE_INITIAL_COMMAND-}} ]]; then
  __tb_cmd=\"$TERMBRIDGE_INITIAL_COMMAND\"
  unset TERMBRIDGE_INITIAL_COMMAND
  __tb_show \"$__tb_cmd\"
  eval \"$__tb_cmd\"
  unset __tb_cmd
fi
",
        root = quote_posix(&directory.to_string_lossy()),
        nonce = quote_posix(nonce),
    )
}

fn execution_script(directory: &Path, run_id: &str) -> String {
    let command_file = directory.join(format!("{run_id}.command.sh"));
    format!(
        "__tb_active={id}\n__tb_emit \"$__tb_active.start\" 0\n__tb_show \"$(< {file})\"\nbuiltin printf '\\033]133;TermBridge;%s;%s;start\\007' \"$__tb_nonce\" \"$__tb_active\" > /dev/tty\n. {file}\n__tb_run_code=$?\n__tb_finish \"$__tb_run_code\"\nreturn \"$__tb_run_code\"\n",
        id = quote_posix(run_id),
        file = quote_posix(&command_file.to_string_lossy()),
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
    fence_tail: Vec<u8>,
    fence_seq: Option<u64>,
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
            bootstrap: BOOTSTRAP_LINE.to_string(),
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
            fence_tail: Vec::new(),
            fence_seq: None,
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

    /// The integration nonce: in completion fences, marker files and echo markers.
    pub fn nonce(&self) -> &str {
        &self.nonce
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
        if self.closed {
            return Some(RunResult::refused("RUN_BUSY", "The shell is closed. Create the terminal again before running a command."));
        }
        if let Some(run) = &self.active {
            return Some(RunResult::refused(
                "RUN_BUSY",
                format!("Run {} is still active. Call wait_run with that run_id, or stop the terminal to interrupt it.", run.run_id),
            ));
        }
        if self.submitting {
            return Some(RunResult::refused(
                "RUN_BUSY",
                "A command run is already being submitted. Call wait_run with its run_id, or stop the terminal to interrupt it.",
            ));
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
        let prepared = (|| -> io::Result<()> {
            // Sourced right away and deleted when the run finishes; the durable
            // record is the run JSON saved below.
            atomic_write(&self.directory.join(format!("{run_id}.command.sh")), format!("{command}\n").as_bytes(), false)?;
            atomic_write(&self.directory.join(format!("{run_id}.run.sh")), execution_script(&self.directory, run_id).as_bytes(), false)?;
            self.persist(&active)?;
            Ok(())
        })();
        if let Err(error) = prepared {
            self.remove_run_files(run_id);
            return Err(failure_reply(&error));
        }
        // A refused reservation was never delivered: it must not broadcast a
        // QUEUED run that the daemon would then wait on indefinitely.
        self.active = Some(active.clone());
        self.fence_tail.clear();
        self.fence_seq = None;
        changed.push(active);
        self.idle = false;
        Ok(run_line(run_id))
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

    /// A completion fence is trusted only after the same output stream that
    /// precedes it has reached the journal. File markers alone cannot order PTY I/O.
    pub fn observe_durable(&mut self, bytes: &[u8], seq: u64, changed: &mut Vec<Run>) {
        self.seq_hint = seq;
        if let Some(active) = &self.active {
            if self.fence_seq.is_none() {
                let fence = format!("\x1b]133;TermBridge;{};{}\x07", self.nonce, active.run_id);
                self.fence_tail.extend_from_slice(bytes);
                if self.fence_tail.windows(fence.len()).any(|part| part == fence.as_bytes()) {
                    self.fence_seq = Some(seq);
                    self.fence_tail.clear();
                } else if self.fence_tail.len() >= fence.len() {
                    self.fence_tail.drain(..self.fence_tail.len() - (fence.len() - 1));
                }
            }
        }
        self.poll(changed);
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
            let Some(end_seq) = self.fence_seq else { return };
            let mut result = self.active.clone().unwrap_or(active);
            result.status = RunStatus::Completed;
            result.ended_at = Some(done.timestamp);
            result.exit_code = Some(done.value);
            result.reason = Some("command_exit".to_string());
            result.cwd_end = Some(done.cwd.clone());
            result.end_seq = Some(end_seq);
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
    fn done_marker_waits_for_the_complete_durable_output_fence() {
        let mut runner = test_runner();
        let mut changed = Vec::new();
        assert!(runner.reserve(&queued_run(), &mut changed).is_ok());
        fs::write(runner.directory.join("run-1.done"), format!("0\n/tmp\n{}\n", runner.nonce)).unwrap();
        runner.poll(&mut changed);
        assert!(runner.active().is_some(), "file completion must not outrun the reader");
        let fence = format!("\x1b]133;TermBridge;{};run-1\x07", runner.nonce);
        runner.observe_durable(b"last output\n", 10, &mut changed);
        for (index, byte) in fence.bytes().enumerate() {
            runner.observe_durable(&[byte], 11 + index as u64, &mut changed);
            if index + 1 < fence.len() {
                assert!(runner.active().is_some(), "partial fences cannot complete a run");
            }
        }
        assert!(runner.active().is_none());
        let result = runner.saved("run-1").unwrap();
        assert_eq!(result.status, RunStatus::Completed);
        assert_eq!(result.end_seq, Some(10 + fence.len() as u64));
        runner.observe_durable(b"later prompt", 100, &mut changed);
        assert_eq!(runner.saved("run-1").unwrap().end_seq, result.end_seq);
        fs::remove_dir_all(&runner.directory).unwrap();
    }

    #[test]
    fn scripts_match_the_golden_files_shared_with_the_typescript_worker() {
        let dir = Path::new(FIXTURE_DIR);
        assert_eq!(integration_script(dir, FIXTURE_NONCE, "zsh"), include_str!("../../../tests/fixtures/shell-integration/zsh-integration.sh"));
        assert_eq!(integration_script(dir, FIXTURE_NONCE, "bash"), include_str!("../../../tests/fixtures/shell-integration/bash-integration.sh"));
        assert_eq!(execution_script(dir, "run-1"), include_str!("../../../tests/fixtures/shell-integration/posix-execution.sh"));
    }

    /// macOS ships bash 3.2, which runs only element 0 of a PROMPT_COMMAND
    /// array: the user's own prompt command must survive the integration
    /// there, and loading it twice must not hook the prompt twice.
    #[test]
    fn bash_keeps_the_users_prompt_command_and_hooks_the_prompt_once() {
        let mut tried = 0;
        for bash in ["/bin/bash", "/opt/homebrew/bin/bash", "/usr/local/bin/bash"] {
            if !Path::new(bash).exists() {
                continue;
            }
            tried += 1;
            let dir = std::env::temp_dir().join(format!("tb-rust-bash-prompt-{}", crate::paths::random_hex(6)));
            fs::create_dir_all(&dir).unwrap();
            let script = dir.join("integration.sh");
            fs::write(&script, integration_script(&dir, FIXTURE_NONCE, "bash")).unwrap();
            let mark = dir.join("user-prompt-ran");
            let input = "PROMPT_COMMAND='touch \"$MARK\"'\n. \"$SCRIPT\"\n. \"$SCRIPT\"\nrm -f \"$MARK\" \"$__tb_root/ready\"\n:\nprintf '%s\\n' \"${PROMPT_COMMAND[@]}\" > \"$__tb_root/hooks\"\nexit\n";
            let mut child = std::process::Command::new(bash)
                .args(["--norc", "--noprofile", "-i"])
                .env("MARK", &mark)
                .env("SCRIPT", &script)
                // An interactive bash writes history on exit: never to the user's.
                .env("HOME", &dir)
                .env("HISTFILE", "/dev/null")
                .env_remove("PROMPT_COMMAND")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .unwrap();
            std::io::Write::write_all(child.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
            drop(child.stdin.take());
            assert!(child.wait().unwrap().success());
            assert!(mark.exists(), "{bash}: the user's PROMPT_COMMAND no longer runs");
            let ready = fs::read_to_string(dir.join("ready")).unwrap_or_default();
            assert!(ready.ends_with(&format!("{FIXTURE_NONCE}\n")), "{bash}: __tb_prompt did not run: {ready:?}");
            let hooks = fs::read_to_string(dir.join("hooks")).unwrap();
            assert_eq!(hooks.matches("__tb_prompt").count(), 1, "{bash}: {hooks:?}");
            assert!(hooks.contains("touch \"$MARK\""), "{bash}: {hooks:?}");
            fs::remove_dir_all(&dir).unwrap();
        }
        assert!(tried > 0, "no bash to test with");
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
            fence_tail: Vec::new(),
            fence_seq: None,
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
