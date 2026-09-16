//! Tracked-run files the daemon and the worker both read.

use std::fs;
use std::path::Path;

use crate::wire::Run;

/// Quote one literal argument for POSIX shells (quotePosixArg in packages/platform).
pub fn quote_posix(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

pub fn valid_run_id(run_id: &str) -> bool {
    !run_id.is_empty() && run_id.len() <= 80 && run_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// `<run_dir>/<run_id>.json`, when it belongs to this terminal generation and parses.
pub fn read_saved_run(run_dir: &Path, id: &str, generation: u64, run_id: &str) -> Option<Run> {
    if !valid_run_id(run_id) {
        return None;
    }
    let text = fs::read_to_string(run_dir.join(format!("{run_id}.json"))).ok()?;
    let run: Run = serde_json::from_str(&text).ok()?;
    (run.run_id == run_id && run.terminal_id == id && run.generation.get() == generation).then_some(run)
}
