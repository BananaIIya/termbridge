//! Data both sides of the worker protocol exchange (packages/worker-protocol).

use serde::de::Deserializer;
use serde::{Deserialize, Serialize};

/// A JSON integer greater than zero (`z.number().int().positive()`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(transparent)]
pub struct Positive(u64);

impl Positive {
    pub fn get(self) -> u64 {
        self.0
    }
}

impl<'de> Deserialize<'de> for Positive {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match u64::deserialize(deserializer)? {
            0 => Err(serde::de::Error::custom("expected a positive integer")),
            value => Ok(Positive(value)),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RunStatus {
    Queued,
    Running,
    Completed,
    Interrupted,
    Rejected,
    Uncertain,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            RunStatus::Queued => "QUEUED",
            RunStatus::Running => "RUNNING",
            RunStatus::Completed => "COMPLETED",
            RunStatus::Interrupted => "INTERRUPTED",
            RunStatus::Rejected => "REJECTED",
            RunStatus::Uncertain => "UNCERTAIN",
        }
    }

    pub fn finished(self) -> bool {
        !matches!(self, RunStatus::Queued | RunStatus::Running | RunStatus::Uncertain)
    }
}

/// `commandRun`: created by the daemon, advanced by the worker, saved as `<run_dir>/<run_id>.json`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Run {
    pub run_id: String,
    pub operation_id: String,
    pub terminal_id: String,
    pub generation: Positive,
    pub command: String,
    pub status: RunStatus,
    pub created_at: u64,
    pub started_at: Option<u64>,
    pub ended_at: Option<u64>,
    pub cwd_start: Option<String>,
    pub cwd_end: Option<String>,
    pub exit_code: Option<i64>,
    pub reason: Option<String>,
    pub start_seq: u64,
    pub end_seq: Option<u64>,
}

