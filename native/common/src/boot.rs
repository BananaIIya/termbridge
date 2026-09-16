//! The boot file: `boot` in packages/worker-protocol. The daemon writes it,
//! the worker reads it.
//!
//! The daemon owns the state-tree layout and config.json. It resolves both into
//! this file, so the worker derives no path from TERMBRIDGE_HOME and parses no
//! config of its own; later config changes arrive as `config.update`.

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::wire::Positive;

/// The boot layout this build writes and its workers require.
pub use crate::contract::WORKER_BOOT_VERSION as BOOT_VERSION;

#[derive(Debug, Serialize, Deserialize)]
pub struct Boot {
    pub boot_version: u32,
    pub id: String,
    pub generation: Positive,
    pub command: String,
    pub cwd: String,
    pub cols: Positive,
    pub rows: Positive,
    pub keep_awake: bool,
    pub env: Option<BTreeMap<String, String>>,
    /// The build of the daemon that spawned this worker (runtime.build_id).
    pub daemon_build_id: String,
    pub paths: Paths,
    pub config: WorkerConfig,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Paths {
    pub state_root: PathBuf,
    /// Exit as soon as state_root disappears or is replaced.
    pub watch_state_root: bool,
    pub socket: PathBuf,
    pub token_file: PathBuf,
    pub diagnostics_file: PathBuf,
    pub workers_dir: PathBuf,
    pub meta_file: PathBuf,
    pub log_dir: PathBuf,
    pub exit_file: PathBuf,
    pub checkpoint_file: PathBuf,
    pub run_dir: PathBuf,
}

/// `workerConfig`: config.json resolved into the units the worker uses.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct WorkerConfig {
    pub max_memory_bytes: Positive,
    pub max_segment_bytes: Positive,
    /// Hot: applied on the next retention prune after a config.update.
    pub retention_max_disk_bytes: Positive,
    /// Hot.
    pub retention_max_age_ms: Positive,
    pub scrollback_lines: Positive,
    pub checkpoint_interval_ms: Positive,
    pub allowed_shells: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> serde_json::Value {
        serde_json::json!({
            "boot_version": 2, "id": "t1", "generation": 1, "command": "", "cwd": "/tmp",
            "cols": 120, "rows": 40, "keep_awake": false, "env": null, "daemon_build_id": "abc",
            "paths": {
                "state_root": "/s", "watch_state_root": true, "socket": "/r/w.sock", "token_file": "/s/auth.token",
                "diagnostics_file": "/s/diagnostics.jsonl", "workers_dir": "/s/state/workers", "meta_file": "/s/state/workers/t1.json",
                "log_dir": "/s/state/logs/t1/1", "exit_file": "/s/state/logs/t1/1/exit.json",
                "checkpoint_file": "/s/state/screens/t1/1/checkpoint.json", "run_dir": "/s/state/commands/t1/1"
            },
            "config": {
                "max_memory_bytes": 4194304, "max_segment_bytes": 2182705, "retention_max_disk_bytes": 8730930,
                "retention_max_age_ms": 172800000, "scrollback_lines": 1000, "checkpoint_interval_ms": 2000,
                "allowed_shells": ["zsh", "bash"]
            },
            "a_field_from_a_newer_daemon": true
        })
    }

    #[test]
    fn a_boot_file_parses_and_ignores_unknown_fields() {
        let boot: Boot = serde_json::from_value(sample()).unwrap();
        assert_eq!(boot.generation.get(), 1);
        assert_eq!(boot.config.allowed_shells, ["zsh", "bash"]);
        assert!(boot.paths.watch_state_root);
    }

    #[test]
    fn a_zero_where_a_positive_count_belongs_is_rejected() {
        let mut value = sample();
        value["config"]["max_segment_bytes"] = 0.into();
        assert!(serde_json::from_value::<Boot>(value).is_err());
    }
}
