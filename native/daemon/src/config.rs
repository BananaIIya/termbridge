//! config.json (packages/config): validation, clamps with warnings, a 2 s
//! cache keyed by mtime, and the worker slice handed out in boot files.

use std::cell::RefCell;
use std::fs;
use std::time::UNIX_EPOCH;

use serde_json::Value;

use crate::layout::config_path;
use crate::util::js_number;

#[derive(Clone, Debug)]
pub struct Config {
    pub daemon: DaemonSection,
    pub retention: RetentionSection,
    pub security: SecuritySection,
    pub terminal: TerminalSection,
}

#[derive(Clone, Debug)]
pub struct DaemonSection {
    pub autostart: bool,
    pub start_mode: String,
    pub ipc: String,
}

#[derive(Clone, Debug)]
pub struct RetentionSection {
    pub max_memory_mb_per_terminal: f64,
    pub max_disk_mb_total: f64,
    pub max_age_days: f64,
}

#[derive(Clone, Debug)]
pub struct SecuritySection {
    pub allowed_roots: Vec<String>,
    pub allowed_shells: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct TerminalSection {
    pub default_cols: f64,
    pub default_rows: f64,
    pub max_total: f64,
    pub scrollback_lines: f64,
    pub checkpoint_interval_ms: f64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            daemon: DaemonSection {
                autostart: true,
                start_mode: if cfg!(target_os = "macos") { "launch_agent".into() } else { "detached".into() },
                ipc: "auto".into(),
            },
            retention: RetentionSection { max_memory_mb_per_terminal: 4.0, max_disk_mb_total: 200.0, max_age_days: 2.0 },
            security: SecuritySection { allowed_roots: Vec::new(), allowed_shells: vec!["zsh".into(), "bash".into()] },
            terminal: TerminalSection { default_cols: 120.0, default_rows: 40.0, max_total: 24.0, scrollback_lines: 1000.0, checkpoint_interval_ms: 2000.0 },
        }
    }
}

impl Config {
    pub fn daemon_json(&self) -> Value {
        Value::Object(crate::obj! { "autostart" => self.daemon.autostart, "start_mode" => self.daemon.start_mode.clone(), "ipc" => self.daemon.ipc.clone() })
    }

    /// resolveWorkerConfig (packages/worker-protocol).
    pub fn worker_config(&self) -> termbridge_common::boot::WorkerConfig {
        use termbridge_common::contract::MAX_SCREEN_HISTORY_LINES;
        let mib = 1024.0 * 1024.0;
        let share = self.terminal.max_total.max(1.0);
        let disk_share = (self.retention.max_disk_mb_total * mib) / share;
        let positive = |value: f64| positive_of(value);
        termbridge_common::boot::WorkerConfig {
            max_memory_bytes: positive((self.retention.max_memory_mb_per_terminal * mib).floor().max(64.0)),
            max_segment_bytes: positive((256f64).max((4.0 * mib).min(disk_share / 4.0)).floor()),
            retention_max_disk_bytes: positive(disk_share.floor().max(1.0)),
            retention_max_age_ms: positive((self.retention.max_age_days * 24.0 * 60.0 * 60.0 * 1000.0).floor().max(1.0)),
            scrollback_lines: positive((MAX_SCREEN_HISTORY_LINES as f64).min(self.terminal.scrollback_lines.floor()).max(1.0)),
            checkpoint_interval_ms: positive(self.terminal.checkpoint_interval_ms.floor().max(1.0)),
            allowed_shells: self.security.allowed_shells.clone(),
        }
    }
}

fn positive_of(value: f64) -> termbridge_common::wire::Positive {
    serde_json::from_value(Value::from(value.max(1.0) as u64)).expect("a positive integer")
}

struct Cache {
    at: u64,
    mtime_ms: f64,
    value: Config,
}

thread_local! {
    static CACHE: RefCell<Option<Cache>> = const { RefCell::new(None) };
    static ERROR: RefCell<Option<String>> = const { RefCell::new(None) };
    static WARNINGS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

const CACHE_MS: u64 = 2000;

pub fn load_error() -> Option<String> {
    ERROR.with(|e| e.borrow().clone())
}

pub fn clamp_warnings() -> Vec<String> {
    WARNINGS.with(|w| w.borrow().clone())
}

fn mtime_ms() -> f64 {
    fs::metadata(config_path())
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// Strict about what it understands, lenient about what it does not: a key or
/// section this daemon does not know (written by a newer CLI, or a typo) is
/// ignored with a warning, so a forward-compatible config never stops the
/// daemon. Invalid JSON, a wrong type or an invalid value is fatal, because
/// guessing there could silently widen allowed_roots or shorten retention.
fn parse(raw: &Value, warnings: &mut Vec<String>) -> Result<Config, String> {
    let Value::Object(sections) = raw else { return Err("config must be an object".into()) };
    let mut value = Config::default();
    for (section, fields) in sections {
        let known: &[&str] = match section.as_str() {
            "daemon" => &["autostart", "start_mode", "ipc"],
            "retention" => &["max_memory_mb_per_terminal", "max_disk_mb_total", "max_age_days"],
            "security" => &["allowed_roots", "allowed_shells"],
            "terminal" => &["default_cols", "default_rows", "max_total", "scrollback_lines", "checkpoint_interval_ms"],
            _ => {
                warnings.push(format!("Unknown config section {section} was ignored"));
                continue;
            }
        };
        let Value::Object(fields) = fields else { return Err(format!("Invalid config section: {section}")) };
        for (key, field) in fields {
            if !known.contains(&key.as_str()) {
                warnings.push(format!("Unknown config field {section}.{key} was ignored"));
                continue;
            }
            apply_field(&mut value, section, key, field)?;
        }
    }
    if !["launch_agent", "logon_task", "detached", "manual"].contains(&value.daemon.start_mode.as_str()) {
        return Err("Invalid daemon.start_mode".into());
    }
    if !["auto", "pipe", "socket"].contains(&value.daemon.ipc.as_str()) {
        return Err("Invalid daemon.ipc".into());
    }
    Ok(value)
}

fn apply_field(value: &mut Config, section: &str, key: &str, field: &Value) -> Result<(), String> {
    let invalid = || format!("Invalid config value: {section}.{key}");
    let number = || field.as_f64().filter(|n| n.is_finite()).ok_or_else(invalid);
    let array = || -> Result<Vec<String>, String> {
        let Value::Array(items) = field else { return Err(format!("Invalid config array: {section}.{key}")) };
        items
            .iter()
            .map(|item| match item {
                Value::String(s) if !s.trim().is_empty() && !s.contains('\0') => Ok(s.clone()),
                _ => Err(format!("Invalid config array: {section}.{key}")),
            })
            .collect()
    };
    match (section, key) {
        ("daemon", "autostart") => value.daemon.autostart = field.as_bool().ok_or_else(invalid)?,
        ("daemon", "start_mode") => value.daemon.start_mode = field.as_str().ok_or_else(invalid)?.to_string(),
        ("daemon", "ipc") => value.daemon.ipc = field.as_str().ok_or_else(invalid)?.to_string(),
        ("retention", "max_memory_mb_per_terminal") => value.retention.max_memory_mb_per_terminal = number()?,
        ("retention", "max_disk_mb_total") => value.retention.max_disk_mb_total = number()?,
        ("retention", "max_age_days") => value.retention.max_age_days = number()?,
        ("security", "allowed_roots") => value.security.allowed_roots = array()?,
        ("security", "allowed_shells") => value.security.allowed_shells = array()?,
        ("terminal", "default_cols") => value.terminal.default_cols = number()?,
        ("terminal", "default_rows") => value.terminal.default_rows = number()?,
        ("terminal", "max_total") => value.terminal.max_total = number()?,
        ("terminal", "scrollback_lines") => value.terminal.scrollback_lines = number()?,
        ("terminal", "checkpoint_interval_ms") => value.terminal.checkpoint_interval_ms = number()?,
        _ => return Err(format!("Unknown config field: {section}.{key}")),
    }
    Ok(())
}

/// loadConfig: an invalid file keeps serving the last good value (and reports
/// the error); with none, the load fails.
pub fn load() -> Result<Config, String> {
    let now = termbridge_common::util::now_ms();
    let mtime = mtime_ms();
    let cached = CACHE.with(|c| c.borrow().as_ref().filter(|c| now.saturating_sub(c.at) < CACHE_MS && c.mtime_ms == mtime).map(|c| c.value.clone()));
    if let Some(value) = cached {
        return Ok(value);
    }
    let file = config_path();
    // Only a path that is really absent selects the defaults. A dangling
    // symlink, or one that cannot be checked, is a broken config that fails
    // closed; `exists()` follows the link and would call it absent.
    let exists = !matches!(fs::symlink_metadata(&file), Err(error) if error.kind() == std::io::ErrorKind::NotFound);
    let mut warnings = Vec::new();
    let mut value = if !exists {
        Config::default()
    } else {
        let parsed = fs::read_to_string(&file)
            .map_err(|_| "cannot read config".to_string())
            .and_then(|text| serde_json::from_str::<Value>(&text).map_err(|e| e.to_string()))
            .and_then(|raw| parse(&raw, &mut warnings));
        match parsed {
            Ok(value) => value,
            Err(error) => {
                let message = format!("Invalid TermBridge configuration in {}: {error}", file.display());
                ERROR.with(|e| *e.borrow_mut() = Some(message.clone()));
                let previous = CACHE.with(|c| {
                    let mut cache = c.borrow_mut();
                    cache.as_mut().map(|entry| {
                        entry.at = now;
                        entry.mtime_ms = mtime;
                        entry.value.clone()
                    })
                });
                return previous.ok_or(message);
            }
        }
    };
    ERROR.with(|e| *e.borrow_mut() = None);
    let defaults = Config::default();
    if !exists {
        warnings.push("config.json is missing; using defaults".to_string());
    }
    let configured_max = value.terminal.max_total;
    if configured_max.fract() != 0.0 || configured_max <= 0.0 {
        warnings.push(format!("terminal.max_total={} is invalid; using {}", js_number(configured_max), js_number(defaults.terminal.max_total)));
        value.terminal.max_total = defaults.terminal.max_total;
    }
    for (key, min, max) in [("scrollback_lines", 500.0, 20000.0), ("checkpoint_interval_ms", 250.0, 60000.0)] {
        let slot = if key == "scrollback_lines" { &mut value.terminal.scrollback_lines } else { &mut value.terminal.checkpoint_interval_ms };
        let configured = *slot;
        let next = configured.floor().min(max).max(min);
        if next != configured {
            warnings.push(format!("terminal.{key}={} was clamped to {}", js_number(configured), js_number(next)));
        }
        *slot = next;
    }
    let memory = value.retention.max_memory_mb_per_terminal;
    let next_memory = if memory >= 1.0 { memory.min(1024.0) } else { defaults.retention.max_memory_mb_per_terminal };
    if next_memory != memory {
        warnings.push(format!("retention.max_memory_mb_per_terminal={} was clamped to {}", js_number(memory), js_number(next_memory)));
    }
    value.retention.max_memory_mb_per_terminal = next_memory;
    let age = value.retention.max_age_days;
    let next_age = if age >= 1.0 { age.floor().min(3650.0) } else { defaults.retention.max_age_days };
    if next_age != age {
        warnings.push(format!("retention.max_age_days={} is invalid; using {} (logs are not wiped)", js_number(age), js_number(next_age)));
    }
    value.retention.max_age_days = next_age;
    for (key, min, max) in [("default_cols", 20.0, 400.0), ("default_rows", 5.0, 120.0), ("max_total", 1.0, 1024.0)] {
        let slot = match key {
            "default_cols" => &mut value.terminal.default_cols,
            "default_rows" => &mut value.terminal.default_rows,
            _ => &mut value.terminal.max_total,
        };
        let before = *slot;
        *slot = before.floor().min(max).max(min);
        if *slot != before {
            warnings.push(format!("terminal.{key}={} was clamped to {}", js_number(before), js_number(*slot)));
        }
    }
    let disk = value.retention.max_disk_mb_total;
    let next_disk = if disk > 0.0 { disk.min(1024.0 * 1024.0) } else { defaults.retention.max_disk_mb_total };
    if next_disk != disk {
        warnings.push(format!("retention.max_disk_mb_total={} was clamped to {}", js_number(disk), js_number(next_disk)));
    }
    value.retention.max_disk_mb_total = next_disk;
    if value.security.allowed_shells.is_empty() {
        warnings.push("security.allowed_shells is empty; create/spawn will be refused".to_string());
    }
    WARNINGS.with(|w| *w.borrow_mut() = warnings);
    CACHE.with(|c| *c.borrow_mut() = Some(Cache { at: now, mtime_ms: mtime, value: value.clone() }));
    Ok(value)
}

/// The last good configuration, or the defaults when there is none. Only for
/// reporting (doctor, health): anything that starts, spawns or sweeps must use
/// `load()` and stop when it fails, since the defaults allow every project
/// root and would apply the default retention to existing history.
pub fn load_or_default() -> Config {
    load().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(text: &str) -> (Result<Config, String>, Vec<String>) {
        let mut warnings = Vec::new();
        let value = serde_json::from_str::<Value>(text).map_err(|e| e.to_string()).and_then(|raw| parse(&raw, &mut warnings));
        (value, warnings)
    }

    #[test]
    fn unknown_keys_and_sections_are_ignored_with_a_warning() {
        let (value, warnings) = parsed(r#"{"security":{"allowed_roots":["/p"],"future_flag":true},"future":{"x":1}}"#);
        let value = value.expect("an unknown key must not make the file invalid");
        assert_eq!(value.security.allowed_roots, ["/p"], "the known keys still apply");
        assert!(warnings.iter().any(|w| w.contains("security.future_flag")), "{warnings:?}");
        assert!(warnings.iter().any(|w| w.contains("section future")), "{warnings:?}");
    }

    #[test]
    fn wrong_types_and_invalid_values_stay_fatal() {
        for text in [r#"{"security":{"allowed_roots":"/p"}}"#, r#"{"retention":{"max_age_days":"2"}}"#, r#"{"daemon":{"start_mode":"cron"}}"#, r#"{"security":[]}"#, "[]"] {
            assert!(parsed(text).0.is_err(), "{text} must be rejected");
        }
    }
}
