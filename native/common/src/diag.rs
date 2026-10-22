//! Append-only diagnostics, same file and record shape as
//! packages/diagnostics/index.ts. Never fails a caller, never records terminal
//! content.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

use crate::paths::{ensure_parent_dir, mkdir_p_mode, try_state_root};
use crate::util::{mono_ms, now_ms};

/// Rotate at MAX_BYTES and keep GENERATIONS older files (`.1` newest): at most
/// 16 MB in all. packages/diagnostics/index.ts rotates and reads the same way.
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const GENERATIONS: u32 = 3;

/// Name of the file under the state root whose presence turns on verbose
/// recording (`termbridge diagnostics verbose on`).
pub const VERBOSE_MARKER: &str = "diagnostics-verbose";

pub fn enabled() -> bool {
    std::env::var("TERMBRIDGE_DIAGNOSTICS").map(|v| v != "off").unwrap_or(true)
}

static VERBOSE: Mutex<Option<(u64, bool)>> = Mutex::new(None);

/// Verbose adds one record per request (method, result code, duration; never
/// parameters or text). On with TERMBRIDGE_DIAGNOSTICS=verbose, or while the
/// marker file exists; the marker is re-checked at most every 2 s.
pub fn verbose() -> bool {
    if !enabled() {
        return false;
    }
    if std::env::var("TERMBRIDGE_DIAGNOSTICS").is_ok_and(|v| v == "verbose") {
        return true;
    }
    let now = mono_ms();
    let mut guard = VERBOSE.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((checked_at, value)) = *guard {
        if now.saturating_sub(checked_at) < 2000 {
            return value;
        }
    }
    let value = try_state_root().is_some_and(|root| root.join(VERBOSE_MARKER).exists());
    *guard = Some((now, value));
    value
}

static FILE: OnceLock<PathBuf> = OnceLock::new();

/// The daemon's diagnostics file (paths.diagnostics_file). Until the boot file
/// is read there is nowhere to record, and records are dropped.
pub fn init(file: PathBuf) {
    let _ = FILE.set(file);
}

fn generation(file: &Path, n: u32) -> PathBuf {
    let mut name = file.as_os_str().to_os_string();
    name.push(format!(".{n}"));
    PathBuf::from(name)
}

fn rotate(file: &PathBuf) {
    if fs::metadata(file).map(|m| m.len() < MAX_BYTES).unwrap_or(true) {
        return;
    }
    let _ = fs::remove_file(generation(file, GENERATIONS));
    for n in (1..GENERATIONS).rev() {
        let _ = fs::rename(generation(file, n), generation(file, n + 1));
    }
    let _ = fs::rename(file, generation(file, 1));
}

pub fn record(kind: &str, data: Value) {
    if !enabled() {
        return;
    }
    let Some(file) = FILE.get() else { return };
    let root = try_state_root();
    if root.as_ref().is_some_and(|root| file.starts_with(root)) {
        // A state root that is gone (or locked after startup and replaced) is
        // never recreated just to hold a diagnostic.
        if ensure_parent_dir(file).is_err() {
            return;
        }
        rotate(file);
    } else if let Some(parent) = file.parent() {
        // A file of its own (TERMBRIDGE_DIAGNOSTICS_FILE): collected, never rotated.
        let _ = mkdir_p_mode(parent, 0o700);
    }
    let mut row = Map::new();
    row.insert("at".into(), Value::from(now_ms()));
    row.insert("kind".into(), Value::from(kind));
    if let Value::Object(fields) = data {
        for (key, value) in fields {
            row.insert(key, value);
        }
    }
    let Ok(mut line) = serde_json::to_vec(&Value::Object(row)) else { return };
    line.push(b'\n');
    if let Ok(mut handle) = OpenOptions::new().append(true).create(true).mode(0o600).custom_flags(libc::O_CLOEXEC).open(file) {
        let _ = handle.write_all(&line);
    }
}

static THROTTLE: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// True at most once per `min_interval_ms` for `key`: a fault that repeats
/// every few milliseconds must not spend the whole budget (of diagnostics or
/// of a log file).
pub fn throttle(key: &str, min_interval_ms: u64) -> bool {
    let now = mono_ms();
    let mut guard = THROTTLE.lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if let Some(previous) = map.get(key) {
        if now.saturating_sub(*previous) < min_interval_ms {
            return false;
        }
    }
    if map.len() > 256 {
        map.clear();
    }
    map.insert(key.to_string(), now);
    true
}

/// A fault that repeats every few milliseconds must not spend the whole budget.
pub fn record_throttled(key: &str, min_interval_ms: u64, kind: &str, data: Value) {
    if throttle(key, min_interval_ms) {
        record(kind, data);
    }
}
