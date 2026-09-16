//! Append-only diagnostics, same file and record shape as
//! packages/diagnostics/index.ts. Never fails a caller, never records terminal
//! content.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use serde_json::{Map, Value};

use crate::paths::{ensure_parent_dir, mkdir_p_mode, try_state_root};
use crate::util::{mono_ms, now_ms};

const MAX_BYTES: u64 = 1024 * 1024;

pub fn enabled() -> bool {
    std::env::var("TERMBRIDGE_DIAGNOSTICS").map(|v| v != "off").unwrap_or(true)
}

static FILE: OnceLock<PathBuf> = OnceLock::new();

/// The daemon's diagnostics file (paths.diagnostics_file). Until the boot file
/// is read there is nowhere to record, and records are dropped.
pub fn init(file: PathBuf) {
    let _ = FILE.set(file);
}

fn rotate(file: &PathBuf) {
    if fs::metadata(file).map(|m| m.len() < MAX_BYTES).unwrap_or(true) {
        return;
    }
    let mut rotated = file.as_os_str().to_os_string();
    rotated.push(".1");
    let _ = fs::remove_file(&rotated);
    let _ = fs::rename(file, &rotated);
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

/// A fault that repeats every few milliseconds must not spend the whole budget.
pub fn record_throttled(key: &str, min_interval_ms: u64, kind: &str, data: Value) {
    let now = mono_ms();
    {
        let mut guard = THROTTLE.lock().unwrap_or_else(|p| p.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        if let Some(previous) = map.get(key) {
            if now.saturating_sub(*previous) < min_interval_ms {
                return;
            }
        }
        if map.len() > 256 {
            map.clear();
        }
        map.insert(key.to_string(), now);
    }
    record(kind, data);
}
