//! Files workers leave for the daemon (WorkerSchemas.disk), read with the same
//! checks as the TypeScript daemon, plus retention and file cleanup.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use serde::Deserialize;
use serde_json::Value;
use termbridge_common::store::{load_or_rebuild_index_with, SegmentMeta, StoreIndex};

use crate::layout::{checkpoint_path, exit_file_path, log_dir_for, logs_root, run_directory, screens_root, worker_boot_dir, worker_boot_path, worker_log_path, worker_meta_path, workers_dir};

fn positive<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let value = u64::deserialize(d)?;
    if value == 0 {
        return Err(serde::de::Error::custom("expected a positive integer"));
    }
    Ok(value)
}

fn optional_positive<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u64>, D::Error> {
    match Option::<u64>::deserialize(d)? {
        Some(0) => Err(serde::de::Error::custom("expected a positive integer")),
        other => Ok(other),
    }
}

/// `disk.meta`: a live worker's `<id>.json`.
#[derive(Clone, Debug, Deserialize)]
pub struct WorkerMeta {
    pub id: String,
    #[serde(deserialize_with = "positive")]
    pub generation: u64,
    #[serde(deserialize_with = "positive")]
    pub pid: u64,
    #[serde(rename = "startedAt")]
    pub started_at: Option<u64>,
    pub pipe: String,
    #[serde(rename = "ptyPid", deserialize_with = "optional_positive")]
    pub pty_pid: Option<u64>,
    #[serde(rename = "ptyStartedAt")]
    pub pty_started_at: Option<u64>,
    pub encoding: String,
    #[serde(rename = "shellKind")]
    pub shell_kind: String,
}

fn parse_meta(text: &str, id: &str) -> Option<WorkerMeta> {
    serde_json::from_str::<WorkerMeta>(text).ok().filter(|meta| meta.id == id)
}

pub fn read_worker_meta(id: &str) -> Option<WorkerMeta> {
    fs::read_to_string(worker_meta_path(id)).ok().and_then(|text| parse_meta(&text, id))
}

pub fn remove_worker_meta(id: &str) {
    remove_owned_file(&worker_meta_path(id));
}

/// `<id>.json` directly in the workers directory; logs and old boot files are not metas.
pub fn list_worker_metas() -> Vec<WorkerMeta> {
    let Ok(entries) = fs::read_dir(workers_dir()) else { return Vec::new() };
    let mut metas = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".json") else { continue };
        if id.is_empty() || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
            continue;
        }
        if let Some(meta) = fs::read_to_string(entry.path()).ok().and_then(|text| parse_meta(&text, id)) {
            metas.push(meta);
        }
    }
    metas
}

/// `disk.exit` / `terminalExit`.
#[derive(Clone, Debug, Deserialize)]
pub struct TerminalExit {
    pub id: String,
    #[serde(deserialize_with = "positive")]
    pub generation: u64,
    pub exit_code: Option<i64>,
    #[serde(deserialize_with = "optional_positive")]
    pub exit_signal: Option<u64>,
    pub termination_reason: String,
    pub output_complete: bool,
    pub unpersisted_bytes: u64,
}

pub const TERMINATION_REASONS: [&str; 6] = ["exit", "signal", "force_stop", "shutdown", "worker_lost", "unknown"];

impl TerminalExit {
    pub fn valid(&self) -> bool {
        TERMINATION_REASONS.contains(&self.termination_reason.as_str())
    }

    pub fn details(&self) -> crate::state::ExitDetails {
        crate::state::ExitDetails {
            exit_signal: self.exit_signal.map(|s| s as i64),
            termination_reason: Some(self.termination_reason.clone()),
            output_complete: Some(self.output_complete),
            unpersisted_bytes: Some(self.unpersisted_bytes as i64),
        }
    }
}

pub fn read_terminal_exit(id: &str, generation: u64) -> Option<TerminalExit> {
    let text = fs::read_to_string(exit_file_path(id, generation)).ok()?;
    let exit: TerminalExit = serde_json::from_str(&text).ok()?;
    (exit.valid() && exit.id == id && exit.generation == generation).then_some(exit)
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct CheckpointShape {
    #[serde(deserialize_with = "positive")]
    cols: u64,
    #[serde(deserialize_with = "positive")]
    rows: u64,
    cursor: CursorShape,
    alt_screen: bool,
    visible: Vec<String>,
    scrollback: Vec<String>,
    version: u64,
    dropped_bytes: u64,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct CursorShape {
    x: u64,
    y: u64,
}

/// A screen snapshot (`screen` in the worker protocol), unknown fields kept.
pub fn valid_screen(value: &Value) -> bool {
    serde_json::from_value::<CheckpointShape>(value.clone()).is_ok()
}

thread_local! {
    static CHECKPOINTS: RefCell<HashMap<String, (f64, Value)>> = RefCell::new(HashMap::new());
}

fn mtime_ms(path: &Path) -> Option<f64> {
    fs::metadata(path).ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|d| d.as_secs_f64() * 1000.0)
}

pub fn read_screen_checkpoint(id: &str, generation: u64) -> Option<Value> {
    let file = checkpoint_path(id, generation);
    let key = format!("{id}:{generation}");
    let Some(mtime) = mtime_ms(&file) else {
        CHECKPOINTS.with(|c| c.borrow_mut().remove(&key));
        return None;
    };
    if let Some(cached) = CHECKPOINTS.with(|c| c.borrow().get(&key).filter(|(at, _)| *at == mtime).map(|(_, v)| v.clone())) {
        return Some(cached);
    }
    let parsed = fs::read_to_string(&file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()).filter(valid_screen);
    CHECKPOINTS.with(|c| {
        let mut cache = c.borrow_mut();
        match &parsed {
            Some(value) => {
                if cache.len() >= 64 {
                    if let Some(first) = cache.keys().next().cloned() {
                        cache.remove(&first);
                    }
                }
                cache.insert(key, (mtime, value.clone()));
            }
            None => {
                cache.remove(&key);
            }
        }
    });
    parsed
}

pub fn forget_screen_checkpoint(id: &str) {
    let prefix = format!("{id}:");
    CHECKPOINTS.with(|c| c.borrow_mut().retain(|key, _| !key.starts_with(&prefix)));
}

/// A worker's saved run as JSON, when it is on contract and belongs to this terminal.
pub fn read_saved_run(id: &str, generation: u64, run_id: &str) -> Option<Value> {
    termbridge_common::runs::read_saved_run(&run_directory(id, generation), id, generation, run_id).and_then(|run| serde_json::to_value(run).ok())
}

pub fn list_log_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let Ok(terminals) = fs::read_dir(logs_root()) else { return dirs };
    for terminal in terminals.flatten() {
        if !terminal.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(generations) = fs::read_dir(terminal.path()) else { continue };
        for generation in generations.flatten() {
            if generation.file_type().is_ok_and(|kind| kind.is_dir()) {
                dirs.push(generation.path());
            }
        }
    }
    dirs
}

fn written_at(segment: &SegmentMeta) -> u64 {
    segment.last_write_at.unwrap_or(segment.created_at)
}

fn write_index(dir: &Path, index: &StoreIndex) {
    if let Ok(mut json) = serde_json::to_vec(index) {
        json.push(b'\n');
        if let Ok(relative) = dir.join("index.json").strip_prefix(crate::layout::state_root()) {
            let _ = crate::owned_files::write(&crate::layout::state_root(), relative, &json);
        }
    }
}

fn segment_bytes_on_disk(dir: &Path) -> u64 {
    fs::read_dir(dir)
        .map(|entries| entries.flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".tblog")).filter_map(|e| e.metadata().ok()).map(|m| m.len()).sum())
        .unwrap_or(0)
}

#[derive(Default)]
pub struct SweepResult {
    pub deleted_segments: u64,
    pub deleted_dirs: u64,
}

/// sweepRetention: drop directories past max age, then the oldest segments
/// until the total fits, never touching a directory a live worker owns.
pub fn sweep_retention(max_disk_bytes: f64, max_age_ms: f64, dirs: &[PathBuf], protect: &HashSet<PathBuf>) -> SweepResult {
    let now = termbridge_common::util::now_ms();
    let mut indexes: HashMap<PathBuf, StoreIndex> = HashMap::new();
    let mut deleted_dirs = 0;
    for dir in dirs {
        if protect.contains(dir) {
            continue;
        }
        let index = load_or_rebuild_index_with(dir, false);
        let newest = index.segments.last().map(written_at).unwrap_or(0);
        if newest > 0 && (now.saturating_sub(newest)) as f64 > max_age_ms {
            if remove_owned(dir) {
                deleted_dirs += 1;
            }
        } else {
            indexes.insert(dir.clone(), index);
        }
    }
    let mut candidates: Vec<(PathBuf, SegmentMeta)> = Vec::new();
    let mut total = 0u64;
    for dir in dirs {
        if !dir.exists() {
            continue;
        }
        if protect.contains(dir) {
            total += segment_bytes_on_disk(dir);
            continue;
        }
        let Some(index) = indexes.get(dir) else { continue };
        for segment in &index.segments {
            total += segment.bytes;
            candidates.push((dir.clone(), segment.clone()));
        }
    }
    candidates.sort_by_key(|(_, segment)| written_at(segment));
    let mut deleted_segments = 0;
    let mut removed: HashMap<PathBuf, HashSet<String>> = HashMap::new();
    for (dir, segment) in candidates {
        if (total as f64) <= max_disk_bytes {
            break;
        }
        if remove_owned_file(&dir.join(&segment.file)) {
            total = total.saturating_sub(segment.bytes);
            deleted_segments += 1;
            removed.entry(dir).or_default().insert(segment.file.clone());
        }
    }
    for (dir, files) in removed {
        if let Some(index) = indexes.get_mut(&dir) {
            index.segments.retain(|segment| !files.contains(&segment.file));
            index.oldest_seq = index.segments.first().map(|s| s.first_seq).unwrap_or(index.latest_seq + 1);
            write_index(&dir, index);
        }
    }
    SweepResult { deleted_segments, deleted_dirs }
}

pub fn disk_usage() -> (u64, usize) {
    let mut bytes = 0;
    let mut segments = 0;
    for dir in list_log_dirs() {
        let index = load_or_rebuild_index_with(&dir, false);
        segments += index.segments.len();
        bytes += index.segments.iter().map(|s| s.bytes).sum::<u64>();
    }
    (bytes, segments)
}

pub fn sweep_screen_checkpoints(protect: &HashSet<String>) {
    let Ok(entries) = fs::read_dir(screens_root()) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !protect.contains(&name) {
            remove_owned(&entry.path());
        }
    }
}

fn remove_owned(target: &Path) -> bool {
    target.strip_prefix(crate::layout::state_root()).is_ok_and(|relative| crate::owned_files::remove(&crate::layout::state_root(), relative).is_ok())
}

fn remove_owned_file(target: &Path) -> bool {
    target.strip_prefix(crate::layout::state_root()).is_ok_and(|relative| crate::owned_files::remove_file(&crate::layout::state_root(), relative).is_ok())
}

/// True when logs, screens and command dirs for this id are gone. The
/// worker's stderr log goes too (best effort: it is not history, and its
/// terminal's worker has already been shut down).
pub fn remove_terminal_files(id: &str, generation: u64) -> bool {
    let commands = run_directory(id, generation).parent().map(Path::to_path_buf).unwrap_or_default();
    let targets = [logs_root().join(id), screens_root().join(id), commands];
    // Evaluate every tree even when one fails. Only a successful unlink (or
    // ENOENT) means absent; dangling links and permission failures are distinct.
    let mut removed = true;
    for target in targets {
        removed &= remove_owned(&target);
    }
    remove_owned_file(&worker_log_path(id));
    removed
}

/// Any generation's output for this terminal is still on disk (what
/// terminal_history reads).
pub fn has_retained_logs(id: &str) -> bool {
    fs::read_dir(logs_root().join(id)).is_ok_and(|mut entries| entries.next().is_some())
}

/// Worker stderr logs (`workers/<id>.log`) nobody needs any more: not one of
/// `keep`, no retained output under logs/<id>, and not written for longer
/// than `max_age_ms`. Age matters for a create that failed before it had a
/// terminal row: its worker log is the only record of why.
pub fn sweep_worker_logs(max_age_ms: f64, keep: &HashSet<String>) -> usize {
    let now = termbridge_common::util::now_ms() as f64;
    let Ok(entries) = fs::read_dir(workers_dir()) else { return 0 };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let Some(id) = name.strip_suffix(".log").filter(|id| !id.is_empty() && !id.starts_with('.')) else { continue };
        if keep.contains(id) || has_retained_logs(id) {
            continue;
        }
        let Some(mtime) = mtime_ms(&entry.path()) else { continue };
        if now - mtime <= max_age_ms {
            continue;
        }
        if remove_owned_file(&entry.path()) {
            removed += 1;
        }
    }
    removed
}

pub fn discard_worker_boot(id: &str) {
    remove_owned_file(&worker_boot_path(id));
}

/// Boot files older than `max_age_ms`, and `<id>.boot.json` left by older builds.
pub fn sweep_stale_worker_boots(max_age_ms: u64) -> usize {
    let now = termbridge_common::util::now_ms() as f64;
    let mut removed = 0;
    let mut sweep = |dir: PathBuf, matches: &dyn Fn(&str) -> bool| {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !matches(&name) {
                continue;
            }
            let Some(mtime) = mtime_ms(&entry.path()) else { continue };
            if now - mtime < max_age_ms as f64 {
                continue;
            }
            if remove_owned_file(&entry.path()) {
                removed += 1;
            }
        }
    };
    sweep(worker_boot_dir(), &|name| name.ends_with(".json"));
    sweep(workers_dir(), &|name| name.ends_with(".boot.json"));
    removed
}

pub fn logs_available(id: &str, generation: u64) -> bool {
    log_dir_for(id, generation).exists()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn age(path: &Path, seconds: i64) {
        let c_path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()).unwrap();
        let then = libc::timeval { tv_sec: (termbridge_common::util::now_ms() / 1000) as libc::time_t - seconds as libc::time_t, tv_usec: 0 };
        assert_eq!(unsafe { libc::utimes(c_path.as_ptr(), [then, then].as_ptr()) }, 0);
    }

    #[test]
    fn worker_logs_go_with_their_terminal_or_once_nothing_needs_them() {
        crate::layout::init_test_home();
        crate::layout::ensure_state_dirs().unwrap();
        let id = |name: &str| format!("{name}-{}", termbridge_common::paths::random_hex(4));
        let (deleted, stale, kept, with_logs, fresh) = (id("deleted"), id("stale"), id("kept"), id("with-logs"), id("fresh"));
        for name in [&deleted, &stale, &kept, &with_logs, &fresh] {
            fs::write(worker_log_path(name), "worker log\n").unwrap();
        }
        fs::create_dir_all(log_dir_for(&deleted, 1)).unwrap();
        assert!(remove_terminal_files(&deleted, 1));
        assert!(!worker_log_path(&deleted).exists(), "deleting a terminal's files takes its worker log too");

        fs::create_dir_all(log_dir_for(&with_logs, 1)).unwrap();
        for name in [&stale, &kept, &with_logs] {
            age(&worker_log_path(name), 3600);
        }
        let keep: HashSet<String> = [kept.clone()].into_iter().collect();
        assert_eq!(sweep_worker_logs(60_000.0, &keep), 1);
        assert!(!worker_log_path(&stale).exists());
        assert!(worker_log_path(&kept).exists(), "a running terminal's worker log stays");
        assert!(worker_log_path(&with_logs).exists(), "a terminal with retained output keeps its worker log");
        assert!(worker_log_path(&fresh).exists(), "a recent log (a create that just failed) stays");
        assert!(has_retained_logs(&with_logs) && !has_retained_logs(&stale));
    }
}
