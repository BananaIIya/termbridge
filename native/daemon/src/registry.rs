//! The terminals registry (formerly apps/daemon/registry.ts, removed in S2): the same SQLite file,
//! schema version 3 and migrations as the TypeScript daemon, so either daemon
//! can open what the other wrote.

use std::cell::{Cell, RefCell};
use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::types::{Value as SqlValue, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde_json::{Map, Value};

use crate::activity::ActivityStore;
use crate::layout::{ensure_state_dirs, restrict_sqlite};

pub const REGISTRY_SCHEMA_VERSION: i64 = 3;
const MAX_AUDIT_QUEUE: usize = 5000;
const OPEN_TIMEOUT_MS: u64 = 15_000;

#[derive(Clone, Debug, PartialEq)]
pub struct TerminalRow {
    pub id: String,
    pub project_root: String,
    pub project_root_key: String,
    pub worktree_root: Option<String>,
    pub git_common_dir: Option<String>,
    pub name: String,
    pub shell: String,
    pub cwd: String,
    pub status: String,
    pub generation: u64,
    pub pid: Option<i64>,
    pub pid_started_at: Option<i64>,
    pub worker_pid: Option<i64>,
    pub worker_started_at: Option<i64>,
    pub created_at: i64,
    pub last_output_at: Option<i64>,
    pub exit_code: Option<i64>,
    pub exit_signal: Option<i64>,
    pub termination_reason: Option<String>,
    pub output_complete: Option<i64>,
    pub unpersisted_bytes: Option<i64>,
    pub latest_seq: i64,
    pub oldest_seq: i64,
}

/// A column assignment. Status is not one: it only changes through the state machine.
#[derive(Clone, Debug)]
pub enum Col {
    Int(&'static str, Option<i64>),
    Text(&'static str, Option<String>),
}

impl Col {
    fn name(&self) -> &'static str {
        match self {
            Col::Int(name, _) | Col::Text(name, _) => name,
        }
    }
    fn value(&self) -> SqlValue {
        match self {
            Col::Int(_, Some(v)) => SqlValue::Integer(*v),
            Col::Text(_, Some(v)) => SqlValue::Text(v.clone()),
            _ => SqlValue::Null,
        }
    }
}

pub struct AuditEvent {
    pub client_id: Option<String>,
    pub terminal_id: Option<String>,
    pub action: String,
    pub argument_digest: Option<String>,
    pub result_code: Option<String>,
}

struct QueuedAudit {
    timestamp: i64,
    client_id: Option<String>,
    terminal_id: Option<String>,
    action: String,
    argument_digest: Option<String>,
    result_code: Option<String>,
}

pub struct Registry {
    pub db: Connection,
    audit_queue: RefCell<Vec<QueuedAudit>>,
    savepoint: Cell<u64>,
    audit_failures: Cell<u64>,
    audit_dropped: Cell<u64>,
}

const BASE_SCHEMA: &str = r#"
  CREATE TABLE IF NOT EXISTS terminals (
    id TEXT PRIMARY KEY,
    project_root TEXT NOT NULL,
    project_root_key TEXT NOT NULL,
    worktree_root TEXT,
    git_common_dir TEXT,
    name TEXT NOT NULL,
    shell TEXT NOT NULL,
    cwd TEXT NOT NULL,
    status TEXT NOT NULL,
    generation INTEGER NOT NULL,
    pid INTEGER,
    pid_started_at INTEGER,
    worker_pid INTEGER,
    created_at INTEGER NOT NULL,
    last_output_at INTEGER,
    exit_code INTEGER,
    latest_seq INTEGER NOT NULL DEFAULT 0,
    oldest_seq INTEGER NOT NULL DEFAULT 1
  );
  CREATE UNIQUE INDEX IF NOT EXISTS terminals_project_name
    ON terminals(project_root_key, name) WHERE status != 'DELETED';
  CREATE INDEX IF NOT EXISTS terminals_status ON terminals(status);
  CREATE INDEX IF NOT EXISTS terminals_project_last
    ON terminals(project_root_key, last_output_at DESC, created_at DESC) WHERE status != 'DELETED';
  CREATE INDEX IF NOT EXISTS terminals_git
    ON terminals(git_common_dir) WHERE status != 'DELETED';
  CREATE INDEX IF NOT EXISTS terminals_project_created
    ON terminals(project_root_key, created_at DESC);
  CREATE TABLE IF NOT EXISTS terminal_generations (
    terminal_id TEXT NOT NULL,
    generation INTEGER NOT NULL,
    command TEXT,
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    exit_code INTEGER,
    PRIMARY KEY (terminal_id, generation)
  );
  CREATE TABLE IF NOT EXISTS audit_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp INTEGER NOT NULL,
    client_id TEXT,
    terminal_id TEXT,
    action TEXT NOT NULL,
    argument_digest TEXT,
    result_code TEXT,
    approval_context TEXT
  );
"#;

const EXIT_COLUMNS: [(&str, &str); 4] = [("exit_signal", "INTEGER"), ("termination_reason", "TEXT"), ("output_complete", "INTEGER"), ("unpersisted_bytes", "INTEGER")];

/// A UNIQUE constraint failure: for terminals, another row has this name in
/// this project (terminals_project_name).
pub fn is_unique_violation(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(failure, _) if failure.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE || failure.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_PRIMARYKEY)
}

fn is_busy(error: &rusqlite::Error) -> bool {
    matches!(error, rusqlite::Error::SqliteFailure(e, _) if e.code == rusqlite::ErrorCode::DatabaseBusy || e.code == rusqlite::ErrorCode::DatabaseLocked)
        || error.to_string().contains("database is locked")
}

/// Wait out a shutting-down peer's lock instead of failing immediately.
pub fn open_database(file: &Path) -> Result<Connection, String> {
    let deadline = Instant::now() + Duration::from_millis(OPEN_TIMEOUT_MS);
    let mut last: String;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now()).max(Duration::from_millis(50)).min(Duration::from_secs(5));
        let attempt = (|| -> rusqlite::Result<Connection> {
            let db = Connection::open(file)?;
            db.busy_timeout(remaining)?;
            db.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
            db.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;")?;
            Ok(db)
        })();
        match attempt {
            Ok(db) => return Ok(db),
            Err(error) => {
                last = error.to_string();
                if !is_busy(&error) || Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    Err(format!("Registry sqlite is still locked after {OPEN_TIMEOUT_MS}ms; previous daemon may still be shutting down ({last})"))
}

fn row_from(row: &rusqlite::Row) -> rusqlite::Result<TerminalRow> {
    Ok(TerminalRow {
        id: row.get("id")?,
        project_root: row.get("project_root")?,
        project_root_key: row.get("project_root_key")?,
        worktree_root: row.get("worktree_root")?,
        git_common_dir: row.get("git_common_dir")?,
        name: row.get("name")?,
        shell: row.get("shell")?,
        cwd: row.get("cwd")?,
        status: row.get("status")?,
        generation: row.get::<_, i64>("generation")? as u64,
        pid: row.get("pid")?,
        pid_started_at: row.get("pid_started_at")?,
        worker_pid: row.get("worker_pid")?,
        worker_started_at: row.get("worker_started_at").unwrap_or(None),
        created_at: row.get("created_at")?,
        last_output_at: row.get("last_output_at")?,
        exit_code: row.get("exit_code")?,
        exit_signal: row.get("exit_signal").unwrap_or(None),
        termination_reason: row.get("termination_reason").unwrap_or(None),
        output_complete: row.get("output_complete").unwrap_or(None),
        unpersisted_bytes: row.get("unpersisted_bytes").unwrap_or(None),
        latest_seq: row.get("latest_seq")?,
        oldest_seq: row.get("oldest_seq")?,
    })
}

/// A result row as a JSON object with the statement's column names (SELECT *).
pub fn row_object(row: &rusqlite::Row) -> Map<String, Value> {
    let mut map = Map::new();
    let names: Vec<String> = row.as_ref().column_names().iter().map(|n| n.to_string()).collect();
    for (i, name) in names.into_iter().enumerate() {
        let value = match row.get_ref(i) {
            Ok(ValueRef::Null) | Err(_) => Value::Null,
            Ok(ValueRef::Integer(n)) => Value::from(n),
            Ok(ValueRef::Real(f)) => crate::util::json_number(f),
            Ok(ValueRef::Text(t)) => Value::from(String::from_utf8_lossy(t).into_owned()),
            Ok(ValueRef::Blob(b)) => Value::from(String::from_utf8_lossy(b).into_owned()),
        };
        map.insert(name, value);
    }
    map
}

impl Registry {
    pub fn open(file: &Path) -> Result<Self, String> {
        let _ = ensure_state_dirs();
        if let Some(dir) = file.parent() {
            let _ = termbridge_common::paths::mkdir_p_mode(dir, 0o700);
        }
        let db = open_database(file)?;
        restrict_sqlite(file);
        let registry = Registry { db, audit_queue: RefCell::new(Vec::new()), savepoint: Cell::new(0), audit_failures: Cell::new(0), audit_dropped: Cell::new(0) };
        registry.migrate().map_err(|e| e.to_string())?;
        restrict_sqlite(file);
        Ok(registry)
    }

    /// When this registry's database file was created (its birth time), in ms.
    pub fn created_at_ms(&self) -> Option<u64> {
        let path = self.db.path().filter(|p| !p.is_empty())?;
        let born = std::fs::metadata(path).ok()?.created().ok()?;
        born.duration_since(std::time::UNIX_EPOCH).ok().map(|d| d.as_millis() as u64)
    }

    pub fn activity(&self) -> ActivityStore<'_> {
        ActivityStore { db: &self.db }
    }

    /// Erase every persisted command body while retaining generation tombstones.
    /// Both representations must disappear together, or deletion stays retryable.
    pub fn erase_terminal_commands(&self, id: &str) -> rusqlite::Result<()> {
        self.transaction(|| {
            self.db.execute("DELETE FROM command_runs WHERE terminal_id = ?", [id])?;
            self.db.execute("UPDATE terminal_generations SET command = NULL WHERE terminal_id = ?", [id])?;
            Ok(())
        })
    }

    pub fn transaction<T>(&self, run: impl FnOnce() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
        let id = self.savepoint.get() + 1;
        self.savepoint.set(id);
        let name = format!("registry_{id}");
        self.db.execute_batch(&format!("SAVEPOINT {name}"))?;
        match run() {
            Ok(value) => {
                self.db.execute_batch(&format!("RELEASE {name}"))?;
                Ok(value)
            }
            Err(error) => {
                let _ = self.db.execute_batch(&format!("ROLLBACK TO {name}; RELEASE {name}"));
                Err(error)
            }
        }
    }

    pub fn schema_version(&self) -> i64 {
        self.db.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap_or(0)
    }

    fn columns(&self, table: &str) -> rusqlite::Result<Vec<String>> {
        let mut statement = self.db.prepare(&format!("PRAGMA table_info({table})"))?;
        let names = statement.query_map([], |row| row.get::<_, String>("name"))?.collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(names)
    }

    fn add_missing_columns(&self, table: &str, columns: &[(&str, &str)]) -> rusqlite::Result<()> {
        let present = self.columns(table)?;
        for (name, kind) in columns {
            if !present.iter().any(|p| p == name) {
                self.db.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {name} {kind}"))?;
            }
        }
        Ok(())
    }

    fn drop_columns_if_present(&self, table: &str, names: &[&str]) -> rusqlite::Result<()> {
        let present = self.columns(table)?;
        for name in names {
            if present.iter().any(|p| p == name) {
                self.db.execute_batch(&format!("ALTER TABLE {table} DROP COLUMN {name}"))?;
            }
        }
        Ok(())
    }

    /// The same idempotent steps as the TypeScript registry.
    fn migrate(&self) -> rusqlite::Result<()> {
        let from = self.schema_version();
        self.transaction(|| {
            self.db.execute_batch(BASE_SCHEMA)?;
            self.add_missing_columns("terminals", &EXIT_COLUMNS)?;
            self.add_missing_columns("terminal_generations", &EXIT_COLUMNS)?;
            ActivityStore::ensure_schema(&self.db)?;
            self.add_missing_columns("terminals", &[("worker_started_at", "INTEGER")])?;
            self.drop_columns_if_present("terminal_generations", &["log_path", "screen_checkpoint_path"])?;
            Ok(())
        })?;
        if from < REGISTRY_SCHEMA_VERSION {
            self.db.execute_batch(&format!("PRAGMA user_version = {REGISTRY_SCHEMA_VERSION}"))?;
        }
        Ok(())
    }

    /// A new terminal row. TerminalStateMachine::mark_created is the only caller.
    pub fn insert(&self, row: &TerminalRow, command: Option<&str>) -> rusqlite::Result<()> {
        self.transaction(|| {
            self.db.execute(
                "INSERT INTO terminals (
                  id, project_root, project_root_key, worktree_root, git_common_dir, name, shell, cwd,
                  status, generation, pid, pid_started_at, worker_pid, worker_started_at, created_at, last_output_at,
                  exit_code, latest_seq, oldest_seq
                ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                params![
                    row.id, row.project_root, row.project_root_key, row.worktree_root, row.git_common_dir, row.name, row.shell, row.cwd,
                    row.status, row.generation as i64, row.pid, row.pid_started_at, row.worker_pid, row.worker_started_at, row.created_at,
                    row.last_output_at, row.exit_code, row.latest_seq, row.oldest_seq
                ],
            )?;
            self.db.execute("INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES (?,?,?,?)", params![row.id, row.generation as i64, command, row.created_at])?;
            Ok(())
        })
    }

    pub fn get(&self, id: &str) -> Option<TerminalRow> {
        self.db.query_row("SELECT * FROM terminals WHERE id = ?", [id], row_from).optional().ok().flatten()
    }

    pub fn find_by_name(&self, key: &str, name: &str) -> Option<TerminalRow> {
        self.db.query_row("SELECT * FROM terminals WHERE project_root_key = ? AND name = ? AND status != 'DELETED'", [key, name], row_from).optional().ok().flatten()
    }

    fn rows(&self, sql: &str, args: &[&dyn rusqlite::ToSql]) -> Vec<TerminalRow> {
        let Ok(mut statement) = self.db.prepare_cached(sql) else { return Vec::new() };
        let Ok(rows) = statement.query_map(args, row_from) else { return Vec::new() };
        rows.filter_map(Result::ok).collect()
    }

    pub fn list_by_project(&self, key: &str) -> Vec<TerminalRow> {
        self.rows("SELECT * FROM terminals WHERE project_root_key = ? AND status != 'DELETED' ORDER BY last_output_at DESC, created_at DESC", &[&key])
    }

    pub fn list_by_git_common_dir(&self, common: &str, exclude_key: &str) -> Vec<TerminalRow> {
        self.rows("SELECT * FROM terminals WHERE git_common_dir = ? AND project_root_key != ? AND status != 'DELETED'", &[&common, &exclude_key])
    }

    /// Terminals whose worker should be alive: RUNNING or DETACHED.
    pub fn list_active(&self) -> Vec<TerminalRow> {
        self.rows("SELECT * FROM terminals WHERE status IN ('RUNNING','DETACHED')", &[])
    }

    pub fn list_all(&self) -> Vec<TerminalRow> {
        self.rows("SELECT * FROM terminals WHERE status != 'DELETED'", &[])
    }

    pub fn all_ids(&self) -> Vec<String> {
        let Ok(mut statement) = self.db.prepare_cached("SELECT id FROM terminals") else { return Vec::new() };
        statement.query_map([], |row| row.get::<_, String>(0)).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// DELETED terminals with no activity since `cutoff_ms`: created, last
    /// output and every generation's start and end are all older.
    pub fn deleted_terminals_idle_since(&self, cutoff_ms: i64) -> Vec<(String, u64)> {
        let sql = "SELECT t.id, t.generation FROM terminals t WHERE t.status = 'DELETED' AND MAX(t.created_at, COALESCE(t.last_output_at, 0), \
                   COALESCE((SELECT MAX(MAX(g.started_at, COALESCE(g.ended_at, 0))) FROM terminal_generations g WHERE g.terminal_id = t.id), 0)) < ?";
        let Ok(mut statement) = self.db.prepare_cached(sql) else { return Vec::new() };
        statement.query_map([cutoff_ms], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?.max(0) as u64))).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// Remove a DELETED terminal's row with its generation and run rows, so
    /// none of them dangle. A row in any other status is left alone.
    pub fn forget_deleted_terminal(&self, id: &str) -> rusqlite::Result<bool> {
        self.transaction(|| {
            let deleted: bool = self.db.query_row("SELECT status = 'DELETED' FROM terminals WHERE id = ?", [id], |row| row.get(0)).optional()?.unwrap_or(false);
            if !deleted {
                return Ok(false);
            }
            self.db.execute("DELETE FROM command_runs WHERE terminal_id = ?", [id])?;
            self.db.execute("DELETE FROM terminal_generations WHERE terminal_id = ?", [id])?;
            self.db.execute("DELETE FROM terminals WHERE id = ? AND status = 'DELETED'", [id])?;
            Ok(true)
        })
    }

    pub fn orphan_generations(&self) -> usize {
        self.db
            .query_row("SELECT COUNT(*) FROM terminal_generations g LEFT JOIN terminals t ON t.id = g.terminal_id WHERE t.id IS NULL", [], |row| row.get::<_, i64>(0))
            .unwrap_or(0) as usize
    }

    pub fn last_command(&self, id: &str, generation: Option<u64>) -> Option<String> {
        let result = match generation.filter(|g| *g > 0) {
            Some(generation) => self.db.query_row("SELECT command FROM terminal_generations WHERE terminal_id = ? AND generation = ?", params![id, generation as i64], |row| row.get::<_, Option<String>>(0)),
            None => self.db.query_row("SELECT command FROM terminal_generations WHERE terminal_id = ? ORDER BY generation DESC LIMIT 1", [id], |row| row.get::<_, Option<String>>(0)),
        };
        result.optional().ok().flatten().flatten()
    }

    pub fn generations(&self, id: &str) -> Vec<Map<String, Value>> {
        let Ok(mut statement) = self.db.prepare_cached("SELECT * FROM terminal_generations WHERE terminal_id = ? ORDER BY generation DESC") else { return Vec::new() };
        statement.query_map([id], |row| Ok(row_object(row))).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn history_terminals(&self, key: &str) -> Vec<Map<String, Value>> {
        let Ok(mut statement) = self.db.prepare_cached("SELECT id,name,status,generation FROM terminals WHERE project_root_key = ? ORDER BY created_at DESC LIMIT 500") else { return Vec::new() };
        statement.query_map([key], |row| Ok(row_object(row))).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    /// Any columns but the status.
    pub fn update(&self, id: &str, patch: &[Col]) {
        if patch.is_empty() {
            return;
        }
        let assignments: Vec<String> = patch.iter().map(|c| format!("{} = ?", c.name())).collect();
        let mut values: Vec<SqlValue> = patch.iter().map(Col::value).collect();
        values.push(SqlValue::Text(id.to_string()));
        let _ = self.db.execute(&format!("UPDATE terminals SET {} WHERE id = ?", assignments.join(", ")), params_from_iter(values));
    }

    /// Compare-and-swap status transition. A change of status appends a
    /// `terminal.<status>` activity event with the exit code and reason when set.
    pub fn transition_status(&self, id: &str, from: &[&str], status: &str, patch: &[Col]) -> bool {
        self.try_transition_status(id, from, status, patch).unwrap_or_else(|error| {
            termbridge_common::diag::record("registry_write_failed", serde_json::json!({ "id": id, "status": status, "error": error.to_string() }));
            false
        })
    }

    /// `transition_status` that reports a failed write instead of treating it
    /// as "not applied", for transitions followed by irreversible work.
    pub fn try_transition_status(&self, id: &str, from: &[&str], status: &str, patch: &[Col]) -> rusqlite::Result<bool> {
        if from.is_empty() {
            return Ok(false);
        }
        let previous = self.get(id).map(|row| row.status);
        let mut assignments: Vec<String> = patch.iter().map(|c| format!("{} = ?", c.name())).collect();
        assignments.push("status = ?".into());
        let mut values: Vec<SqlValue> = patch.iter().map(Col::value).collect();
        values.push(SqlValue::Text(status.to_string()));
        values.push(SqlValue::Text(id.to_string()));
        values.extend(from.iter().map(|s| SqlValue::Text(s.to_string())));
        let placeholders = vec!["?"; from.len()].join(", ");
        let changed = self.db.execute(&format!("UPDATE terminals SET {} WHERE id = ? AND status IN ({placeholders})", assignments.join(", ")), params_from_iter(values))?;
        let applied = changed > 0;
        if applied && previous.as_deref() != Some(status) {
            let mut data = crate::obj! { "status" => status };
            for col in patch {
                match col {
                    Col::Int("exit_code", value) => {
                        data.insert("exit_code".into(), value.map(Value::from).unwrap_or(Value::Null));
                    }
                    Col::Text("termination_reason", value) => {
                        data.insert("reason".into(), value.clone().map(Value::from).unwrap_or(Value::Null));
                    }
                    _ => {}
                }
            }
            self.activity().terminal_event(id, &format!("terminal.{}", status.to_lowercase()), Value::Object(data), None);
        }
        Ok(applied)
    }

    pub fn insert_generation(&self, id: &str, generation: u64, command: Option<&str>) -> rusqlite::Result<()> {
        self.db.execute("INSERT OR REPLACE INTO terminal_generations (terminal_id, generation, command, started_at) VALUES (?,?,?,?)", params![id, generation as i64, command, termbridge_common::util::now_ms() as i64])?;
        Ok(())
    }

    pub fn record_generation_end(&self, id: &str, generation: u64, exit_code: Option<i64>, exit_signal: Option<i64>, termination_reason: &str, output_complete: Option<i64>, unpersisted_bytes: Option<i64>) -> rusqlite::Result<()> {
        self.db.execute(
            "UPDATE terminal_generations SET ended_at = ?, exit_code = ?, exit_signal = ?, termination_reason = ?, output_complete = ?, unpersisted_bytes = ? WHERE terminal_id = ? AND generation = ?",
            params![termbridge_common::util::now_ms() as i64, exit_code, exit_signal, termination_reason, output_complete, unpersisted_bytes, id, generation as i64],
        )?;
        Ok(())
    }

    pub fn audit_status(&self) -> Value {
        Value::Object(crate::obj! { "pending" => self.audit_queue.borrow().len(), "failures" => self.audit_failures.get(), "dropped" => self.audit_dropped.get() })
    }

    /// Queue an audit row; create/delete/stop flush at once. Returns whether a
    /// deferred flush should be scheduled.
    pub fn audit(&self, event: AuditEvent) -> bool {
        if self.audit_queue.borrow().len() >= MAX_AUDIT_QUEUE {
            self.audit_dropped.set(self.audit_dropped.get() + 1);
            return false;
        }
        let immediate = matches!(event.action.as_str(), "create" | "delete" | "stop");
        self.audit_queue.borrow_mut().push(QueuedAudit {
            timestamp: termbridge_common::util::now_ms() as i64,
            client_id: event.client_id,
            terminal_id: event.terminal_id,
            action: event.action,
            argument_digest: event.argument_digest,
            result_code: event.result_code,
        });
        if immediate && self.flush_audit().is_ok() {
            return false;
        }
        true
    }

    pub fn audit_retry_delay_ms(&self) -> u64 {
        (250u64 * 2u64.pow(self.audit_failures.get().min(4) as u32)).min(5000)
    }

    pub fn flush_audit(&self) -> rusqlite::Result<()> {
        let batch: Vec<(i64, Option<String>, Option<String>, String, Option<String>, Option<String>)> = self
            .audit_queue
            .borrow()
            .iter()
            .map(|a| (a.timestamp, a.client_id.clone(), a.terminal_id.clone(), a.action.clone(), a.argument_digest.clone(), a.result_code.clone()))
            .collect();
        if batch.is_empty() {
            return Ok(());
        }
        let result = self.transaction(|| {
            let mut statement = self.db.prepare_cached("INSERT INTO audit_events (timestamp, client_id, terminal_id, action, argument_digest, result_code) VALUES (?,?,?,?,?,?)")?;
            for row in &batch {
                statement.execute(params![row.0, row.1, row.2, row.3, row.4, row.5])?;
            }
            Ok(())
        });
        match result {
            Ok(()) => {
                self.audit_queue.borrow_mut().drain(..batch.len());
                Ok(())
            }
            Err(error) => {
                self.audit_failures.set(self.audit_failures.get() + 1);
                Err(error)
            }
        }
    }

    pub fn list_audit(&self, limit: i64) -> Vec<Map<String, Value>> {
        let _ = self.flush_audit();
        let Ok(mut statement) = self.db.prepare_cached("SELECT id, timestamp, client_id, terminal_id, action, argument_digest, result_code FROM audit_events ORDER BY id DESC LIMIT ?") else { return Vec::new() };
        statement.query_map([limit], |row| Ok(row_object(row))).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn prune_audit(&self) {
        let _ = self.flush_audit();
        let cutoff = termbridge_common::util::now_ms() as i64 - 7 * 24 * 60 * 60 * 1000;
        let _ = self.db.execute("DELETE FROM audit_events WHERE timestamp < ?", [cutoff]);
        let keep: Option<i64> = self.db.query_row("SELECT id FROM audit_events ORDER BY id DESC LIMIT 1 OFFSET ?", [5000], |row| row.get(0)).optional().ok().flatten();
        if let Some(keep) = keep {
            let _ = self.db.execute("DELETE FROM audit_events WHERE id < ?", [keep]);
        }
    }

    pub fn close(&self) {
        let _ = self.flush_audit();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use serde_json::json;

    #[test]
    fn command_erasure_rolls_back_both_representations_on_database_failure() {
        let home = crate::layout::init_test_home();
        let registry = Registry::open(&home.join("erase-commands.db")).unwrap();
        registry.db.execute_batch("INSERT INTO terminal_generations (terminal_id,generation,command,started_at) VALUES ('erase',1,'initial',1), ('erase',2,'next',2); INSERT INTO command_runs VALUES ('run','project','op','erase',2,'COMPLETED',1,'{}'); CREATE TRIGGER refuse_erasure BEFORE UPDATE ON terminal_generations BEGIN SELECT RAISE(FAIL,'injected'); END;").unwrap();
        assert!(registry.erase_terminal_commands("erase").is_err());
        assert!(registry.activity().run_by_operation("project", "op").is_some());
        assert_eq!(registry.last_command("erase", None).as_deref(), Some("next"));
        registry.db.execute_batch("DROP TRIGGER refuse_erasure").unwrap();
        registry.erase_terminal_commands("erase").unwrap();
        assert!(registry.activity().run_by_operation("project", "op").is_none());
        assert!(registry.generations("erase").iter().all(|entry| entry["command"].is_null()));
    }

    #[test]
    fn audit_rows_are_batched_but_visible_to_every_reader() {
        let home = crate::layout::init_test_home();
        let registry = Registry::open(&home.join("audit.db")).unwrap();
        registry.audit(AuditEvent { client_id: Some("c1".into()), terminal_id: Some("t1".into()), action: "send".into(), argument_digest: None, result_code: Some("OK".into()) });
        registry.audit(AuditEvent { client_id: Some("c2".into()), terminal_id: Some("t1".into()), action: "resize".into(), argument_digest: None, result_code: Some("OK".into()) });
        let events = registry.list_audit(10);
        assert_eq!(events.len(), 2);
        assert_eq!(events[1]["action"], "send");
        assert_eq!(events[0]["action"], "resize");
        registry.close();
    }

    #[test]
    fn close_flushes_queued_audit_rows() {
        let home = crate::layout::init_test_home();
        let file = home.join("audit-close.db");
        {
            let first = Registry::open(&file).unwrap();
            first.audit(AuditEvent { client_id: Some("c1".into()), terminal_id: Some("t2".into()), action: "stop".into(), argument_digest: None, result_code: Some("OK".into()) });
            first.close();
        }
        let second = Registry::open(&file).unwrap();
        let events = second.list_audit(10);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["action"], "stop");
        second.close();
    }

    #[test]
    fn migrate_promotes_schema_2_to_3() {
        let home = crate::layout::init_test_home();
        let file = home.join("legacy.db");
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch(
                r#"
                CREATE TABLE terminals (
                  id TEXT PRIMARY KEY,
                  project_root TEXT NOT NULL,
                  project_root_key TEXT NOT NULL,
                  worktree_root TEXT,
                  git_common_dir TEXT,
                  name TEXT NOT NULL,
                  shell TEXT NOT NULL,
                  cwd TEXT NOT NULL,
                  status TEXT NOT NULL,
                  generation INTEGER NOT NULL,
                  pid INTEGER,
                  pid_started_at INTEGER,
                  worker_pid INTEGER,
                  created_at INTEGER NOT NULL,
                  last_output_at INTEGER,
                  exit_code INTEGER,
                  latest_seq INTEGER NOT NULL DEFAULT 0,
                  oldest_seq INTEGER NOT NULL DEFAULT 1
                );
                CREATE TABLE terminal_generations (
                  terminal_id TEXT NOT NULL,
                  generation INTEGER NOT NULL,
                  command TEXT,
                  started_at INTEGER NOT NULL,
                  ended_at INTEGER,
                  exit_code INTEGER,
                  log_path TEXT,
                  screen_checkpoint_path TEXT,
                  PRIMARY KEY (terminal_id, generation)
                );
                PRAGMA user_version = 2;
                "#,
            )
            .unwrap();
        }
        let registry = Registry::open(&file).unwrap();
        assert_eq!(registry.schema_version(), REGISTRY_SCHEMA_VERSION);
        let columns = registry.columns("terminals").unwrap();
        assert!(columns.iter().any(|name| name == "worker_started_at"));
        assert!(columns.iter().any(|name| name == "exit_signal"));
        let generations = registry.columns("terminal_generations").unwrap();
        assert!(!generations.iter().any(|name| name == "log_path"));
        assert!(!generations.iter().any(|name| name == "screen_checkpoint_path"));
        registry.close();
    }

    fn fresh_row(id: &str) -> TerminalRow {
        TerminalRow {
            id: id.to_string(),
            project_root: "/p".into(),
            project_root_key: "/p".into(),
            worktree_root: None,
            git_common_dir: None,
            name: id.to_string(),
            shell: "zsh".into(),
            cwd: "/p".into(),
            status: "RUNNING".into(),
            generation: 1,
            pid: None,
            pid_started_at: None,
            worker_pid: None,
            worker_started_at: None,
            created_at: 1,
            last_output_at: None,
            exit_code: None,
            exit_signal: None,
            termination_reason: None,
            output_complete: None,
            unpersisted_bytes: None,
            latest_seq: 0,
            oldest_seq: 1,
        }
    }

    #[test]
    fn retention_forgets_idle_deleted_terminals_and_finished_groups_only() {
        let home = crate::layout::init_test_home();
        let registry = Registry::open(&home.join("forget.db")).unwrap();
        let now = termbridge_common::util::now_ms() as i64;
        for id in ["old-deleted", "busy-deleted", "old-running"] {
            registry.insert(&fresh_row(id), Some("echo")).unwrap();
        }
        registry.db.execute_batch("UPDATE terminals SET status = 'DELETED' WHERE id IN ('old-deleted', 'busy-deleted')").unwrap();
        // A second generation that ran recently keeps busy-deleted.
        registry.db.execute("INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES ('busy-deleted', 2, NULL, ?)", [now]).unwrap();
        registry.db.execute_batch("INSERT INTO command_runs VALUES ('r1','/p','op1','old-deleted',1,'COMPLETED',1,'{}'), ('r2','/p','op2','old-running',1,'COMPLETED',1,'{}');").unwrap();
        let cutoff = now - 60_000;
        let idle = registry.deleted_terminals_idle_since(cutoff);
        assert_eq!(idle, vec![("old-deleted".to_string(), 1)]);
        assert!(registry.forget_deleted_terminal("old-deleted").unwrap());
        assert!(registry.get("old-deleted").is_none());
        let left = |sql: &str| registry.db.query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap();
        assert_eq!(left("SELECT count(*) FROM terminal_generations WHERE terminal_id = 'old-deleted'"), 0);
        assert_eq!(left("SELECT count(*) FROM command_runs WHERE terminal_id = 'old-deleted'"), 0);
        assert!(!registry.forget_deleted_terminal("old-running").unwrap(), "only DELETED rows are forgotten");
        assert_eq!(left("SELECT count(*) FROM command_runs WHERE terminal_id = 'old-running'"), 1);
        assert_eq!(registry.orphan_generations(), 0);

        let group = |id: &str, status: &str, updated: i64, terminal: &str| {
            let record = json!({ "group_id": id, "status": status, "created_at": 1, "updated_at": updated, "tasks": [{ "terminal_id": terminal }] });
            registry.db.execute("INSERT INTO task_groups VALUES (?,?,?,?,?)", params![id, "/p", id, 1, record.to_string()]).unwrap();
        };
        group("old-failed", "FAILED", 1, "gone");
        group("old-stopped-but-running", "STOPPED", 1, "old-running");
        group("old-ready", "READY", 1, "gone");
        group("old-attention", "NEEDS_ATTENTION", 1, "gone");
        group("recent-completed", "COMPLETED", now, "gone");
        assert_eq!(registry.activity().prune_finished_groups(cutoff), 1);
        let kept: Vec<String> = registry.activity().groups(None).iter().filter_map(|g| g["group_id"].as_str().map(str::to_string)).collect();
        assert!(!kept.contains(&"old-failed".to_string()));
        for id in ["old-stopped-but-running", "old-ready", "old-attention", "recent-completed"] {
            assert!(kept.contains(&id.to_string()), "{id} must be kept: {kept:?}");
        }
        registry.close();
    }

    /// F26: a failure in the second table of a write rolls the first back.
    #[test]
    fn second_table_insert_and_exit_failures_roll_back_terminal_state() {
        let home = crate::layout::init_test_home();
        let registry = std::rc::Rc::new(Registry::open(&home.join("transactions.db")).unwrap());
        registry.db.execute_batch("CREATE TRIGGER fail_insert BEFORE INSERT ON terminal_generations BEGIN SELECT RAISE(FAIL, 'injected'); END").unwrap();
        let error = registry.insert(&fresh_row("a"), None).unwrap_err();
        assert!(error.to_string().contains("injected"), "{error}");
        assert!(registry.get("a").is_none(), "the terminals row must not survive a failed generation insert");
        registry.db.execute_batch("DROP TRIGGER fail_insert").unwrap();
        registry.insert(&fresh_row("a"), None).unwrap();

        registry.db.execute_batch("CREATE TRIGGER fail_exit BEFORE UPDATE ON terminal_generations BEGIN SELECT RAISE(FAIL, 'injected'); END").unwrap();
        let machine = crate::state::TerminalStateMachine::new(registry.clone());
        assert!(!machine.mark_exited("a", 1, Some(0), "worker_exit", None));
        assert_eq!(registry.get("a").unwrap().status, "RUNNING");
        assert_eq!(registry.generations("a")[0]["ended_at"], Value::Null);
        registry.db.execute_batch("DROP TRIGGER fail_exit").unwrap();
        assert!(machine.mark_exited("a", 1, Some(0), "worker_exit", None));
        assert_eq!(registry.get("a").unwrap().status, "EXITED");
        registry.close();
    }

    /// A respawn whose status write fails reports the failure; it used to read
    /// as "not applied", which the caller reports as a deleted terminal.
    #[test]
    fn a_failed_respawn_write_is_an_error_not_a_missing_row() {
        let home = crate::layout::init_test_home();
        let registry = std::rc::Rc::new(Registry::open(&home.join("respawn-write.db")).unwrap());
        registry.insert(&fresh_row("r"), None).unwrap();
        let machine = crate::state::TerminalStateMachine::new(registry.clone());
        registry.db.execute_batch("CREATE TRIGGER fail_respawn BEFORE UPDATE ON terminals BEGIN SELECT RAISE(FAIL, 'injected'); END").unwrap();
        let error = machine.mark_respawned("r", 2, &[], None).unwrap_err();
        assert!(error.to_string().contains("injected"), "{error}");
        registry.db.execute_batch("DROP TRIGGER fail_respawn").unwrap();
        assert_eq!(registry.get("r").unwrap().generation, 1);
        assert!(machine.mark_respawned("r", 2, &[], None).unwrap());
        assert!(!machine.mark_respawned("missing", 2, &[], None).unwrap(), "a row that is gone is still Ok(false)");
        registry.close();
    }

    #[test]
    fn only_a_name_collision_counts_as_a_unique_violation() {
        let home = crate::layout::init_test_home();
        let registry = Registry::open(&home.join("unique.db")).unwrap();
        registry.insert(&fresh_row("u1"), None).unwrap();
        let mut twin = fresh_row("u2");
        twin.name = "u1".into();
        assert!(is_unique_violation(&registry.insert(&twin, None).unwrap_err()));
        registry.db.execute_batch("CREATE TRIGGER fail_insert BEFORE INSERT ON terminals BEGIN SELECT RAISE(FAIL, 'injected'); END").unwrap();
        assert!(!is_unique_violation(&registry.insert(&fresh_row("u3"), None).unwrap_err()), "any other failure is not NAME_IN_USE");
        registry.close();
    }

    /// F26: a failed audit flush keeps the batch for one retry, without duplicates.
    #[test]
    fn audit_failures_retain_the_batch_for_a_retry_without_duplicates() {
        let home = crate::layout::init_test_home();
        let registry = Registry::open(&home.join("audit-retry.db")).unwrap();
        let event = |action: &str| AuditEvent { client_id: None, terminal_id: None, action: action.into(), argument_digest: None, result_code: None };
        registry.audit(event("first"));
        registry.audit(event("second"));
        registry.db.execute_batch("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'second' BEGIN SELECT RAISE(FAIL, 'injected'); END").unwrap();
        assert!(registry.flush_audit().is_err());
        assert_eq!(registry.audit_status(), serde_json::json!({ "pending": 2, "failures": 1, "dropped": 0 }));
        let written: i64 = registry.db.query_row("SELECT count(*) FROM audit_events", [], |row| row.get(0)).unwrap();
        assert_eq!(written, 0, "a partial batch must not be committed");
        registry.db.execute_batch("DROP TRIGGER fail_audit").unwrap();
        assert_eq!(registry.list_audit(10).len(), 2);
        assert_eq!(registry.audit_status()["pending"], 0);
        registry.close();
    }

    const LEGACY_SCHEMA: &str = r#"
        CREATE TABLE terminals (
          id TEXT PRIMARY KEY, project_root TEXT NOT NULL, project_root_key TEXT NOT NULL,
          worktree_root TEXT, git_common_dir TEXT, name TEXT NOT NULL, shell TEXT NOT NULL,
          cwd TEXT NOT NULL, status TEXT NOT NULL, generation INTEGER NOT NULL,
          pid INTEGER, pid_started_at INTEGER, worker_pid INTEGER, created_at INTEGER NOT NULL,
          last_output_at INTEGER, exit_code INTEGER, latest_seq INTEGER NOT NULL DEFAULT 0,
          oldest_seq INTEGER NOT NULL DEFAULT 1
        );
        CREATE TABLE terminal_generations (
          terminal_id TEXT NOT NULL, generation INTEGER NOT NULL, command TEXT,
          started_at INTEGER NOT NULL, ended_at INTEGER, exit_code INTEGER,
          log_path TEXT, screen_checkpoint_path TEXT, PRIMARY KEY (terminal_id, generation)
        );
    "#;

    #[test]
    fn version_1_migration_preserves_terminals_and_their_commands() {
        let home = crate::layout::init_test_home();
        let file = home.join("v1.db");
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch(LEGACY_SCHEMA).unwrap();
            db.execute_batch(
                r#"
                INSERT INTO terminals VALUES ('legacy', '/p', '/p', NULL, NULL, 'primary', 'zsh', '/p', 'RUNNING', 1, NULL, NULL, NULL, 123, NULL, NULL, 9, 1);
                INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES ('legacy', 1, 'echo kept', 123);
                PRAGMA user_version = 1;
                "#,
            )
            .unwrap();
        }
        let registry = Registry::open(&file).unwrap();
        assert_eq!(registry.schema_version(), REGISTRY_SCHEMA_VERSION);
        let row = registry.get("legacy").unwrap();
        assert_eq!(row.latest_seq, 9);
        assert_eq!(row.status, "RUNNING");
        assert_eq!(row.output_complete, None, "old workers have unknown completeness");
        assert_eq!(row.exit_signal, None);
        assert_eq!(registry.last_command("legacy", Some(1)).as_deref(), Some("echo kept"));
        registry.close();
        // Repeated startup must not repeat ALTER TABLE.
        let again = Registry::open(&file).unwrap();
        assert_eq!(again.get("legacy").unwrap().latest_seq, 9);
        again.close();
    }

    #[test]
    fn schema_3_survives_an_older_daemon_writing_its_version_back() {
        let home = crate::layout::init_test_home();
        let file = home.join("downgraded.db");
        {
            let db = Connection::open(&file).unwrap();
            db.execute_batch(LEGACY_SCHEMA).unwrap();
            db.execute_batch("INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES ('kept', 1, 'echo kept', 5); PRAGMA user_version = 2;").unwrap();
        }
        let registry = Registry::open(&file).unwrap();
        assert_eq!(registry.schema_version(), 3);
        assert_eq!(registry.last_command("kept", Some(1)).as_deref(), Some("echo kept"));
        registry.close();
        {
            let older = Connection::open(&file).unwrap();
            older.execute_batch("PRAGMA user_version = 2").unwrap();
        }
        let registry = Registry::open(&file).unwrap();
        assert_eq!(registry.schema_version(), 3, "the columns already exist; only the version number is rewritten");
        assert_eq!(registry.last_command("kept", Some(1)).as_deref(), Some("echo kept"));
        registry.close();
    }
}
