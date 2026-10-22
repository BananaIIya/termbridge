//! Command runs, project activity events and task groups
//! (formerly apps/daemon/activity-store.ts, removed in S2), in the registry database.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{Map, Value};

use crate::obj;

pub const MAX_PROJECT_EVENTS: i64 = 5000;

pub fn cursor_scope(project: &str) -> String {
    crate::util::sha256_16(project)
}

pub fn event_cursor(project: &str, id: i64) -> String {
    format!("tbe1:{}:{id}", cursor_scope(project))
}

/// The event id after which a cursor resumes; 0 without a cursor.
pub fn parse_event_cursor(project: &str, cursor: Option<&str>) -> Result<i64, String> {
    let Some(cursor) = cursor.filter(|c| !c.is_empty()) else { return Ok(0) };
    let invalid = || "Error: Event cursor is invalid or belongs to another project".to_string();
    let rest = cursor.strip_prefix("tbe1:").ok_or_else(invalid)?;
    let (scope, id) = rest.split_once(':').ok_or_else(invalid)?;
    if scope.len() != 16 || !scope.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()) || scope != cursor_scope(project) || id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err(invalid());
    }
    let value: f64 = id.parse().map_err(|_| invalid())?;
    if value > 9_007_199_254_740_991.0 {
        return Err(invalid());
    }
    Ok(value as i64)
}

pub struct ActivityStore<'a> {
    pub db: &'a Connection,
}

fn status_rank(status: &str) -> i32 {
    match status {
        "QUEUED" => 0,
        "RUNNING" | "UNCERTAIN" => 1,
        _ => 2,
    }
}

fn decode(text: Option<String>) -> Option<Value> {
    text.and_then(|t| serde_json::from_str(&t).ok())
}

impl<'a> ActivityStore<'a> {
    pub fn ensure_schema(db: &Connection) -> rusqlite::Result<()> {
        db.execute_batch(
            r#"
      CREATE TABLE IF NOT EXISTS command_runs (
        run_id TEXT PRIMARY KEY, project_key TEXT NOT NULL, operation_id TEXT NOT NULL,
        terminal_id TEXT NOT NULL, generation INTEGER NOT NULL, status TEXT NOT NULL,
        created_at INTEGER NOT NULL, record TEXT NOT NULL, UNIQUE(project_key, operation_id)
      );
      CREATE INDEX IF NOT EXISTS runs_terminal ON command_runs(terminal_id, generation, created_at);
      CREATE INDEX IF NOT EXISTS runs_project ON command_runs(project_key, created_at);
      CREATE INDEX IF NOT EXISTS runs_status ON command_runs(status);
      CREATE TABLE IF NOT EXISTS activity_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT, project_key TEXT NOT NULL,
        kind TEXT NOT NULL, terminal_id TEXT, generation INTEGER, timestamp INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_project ON activity_events(project_key, event_id);
      CREATE TABLE IF NOT EXISTS event_watermarks (project_key TEXT PRIMARY KEY, removed_through INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS task_groups (
        group_id TEXT PRIMARY KEY, project_key TEXT NOT NULL, operation_id TEXT NOT NULL,
        created_at INTEGER NOT NULL, record TEXT NOT NULL, UNIQUE(project_key, operation_id)
      );
    "#,
        )
    }

    fn record(&self, sql: &str, args: impl rusqlite::Params) -> Option<Value> {
        decode(self.db.query_row(sql, args, |row| row.get::<_, String>(0)).optional().ok().flatten())
    }

    /// A reservation must be persisted and readable before its command can be sent.
    pub fn reserve_run(&self, project: &str, run: &Value) -> Result<Value, String> {
        let text = serde_json::to_string(run).map_err(|error| error.to_string())?;
        self.db.execute(
            "INSERT OR IGNORE INTO command_runs VALUES (?,?,?,?,?,?,?,?)",
            params![run["run_id"].as_str(), project, run["operation_id"].as_str(), run["terminal_id"].as_str(), run["generation"].as_i64(), run["status"].as_str(), run["created_at"].as_i64(), text],
        ).map_err(|error| error.to_string())?;
        let saved: String = self.db.query_row(
            "SELECT record FROM command_runs WHERE project_key = ? AND operation_id = ?",
            params![project, run["operation_id"].as_str().unwrap_or("")],
            |row| row.get(0),
        ).map_err(|error| error.to_string())?;
        serde_json::from_str(&saved).map_err(|error| error.to_string())
    }

    pub fn forget_reservation(&self, run_id: &str) {
        let _ = self.db.execute("DELETE FROM command_runs WHERE run_id = ? AND status IN ('QUEUED','REJECTED')", [run_id]);
    }

    pub fn run_by_operation(&self, project: &str, operation: &str) -> Option<Value> {
        self.record("SELECT record FROM command_runs WHERE project_key = ? AND operation_id = ?", params![project, operation])
    }

    pub fn run(&self, run_id: &str) -> Option<Value> {
        self.record("SELECT record FROM command_runs WHERE run_id = ?", [run_id])
    }

    pub fn runs(&self, project: &str, id: Option<&str>, generation: Option<i64>, limit: i64) -> Vec<Value> {
        let texts: Vec<String> = match (id, generation) {
            (Some(id), Some(generation)) => self.texts("SELECT record FROM command_runs WHERE terminal_id = ? AND generation = ? AND project_key = ? ORDER BY created_at DESC, run_id LIMIT ?", params![id, generation, project, limit]),
            (Some(id), None) => self.texts("SELECT record FROM command_runs WHERE terminal_id = ? AND project_key = ? ORDER BY created_at DESC, run_id LIMIT ?", params![id, project, limit]),
            _ => self.texts("SELECT record FROM command_runs WHERE project_key = ? ORDER BY created_at DESC, run_id LIMIT ?", params![project, limit]),
        };
        texts
            .into_iter()
            .filter_map(|t| serde_json::from_str::<Value>(&t).ok())
            .map(|mut run| {
                let command = run["command"].as_str().unwrap_or("").to_string();
                let truncated = crate::util::utf16_len(&command) > 4096;
                if let Some(map) = run.as_object_mut() {
                    map.insert("command".into(), Value::from(crate::util::utf16_prefix(&command, 4096)));
                    map.insert("command_truncated".into(), Value::Bool(truncated));
                }
                run
            })
            .collect()
    }

    fn texts(&self, sql: &str, args: impl rusqlite::Params) -> Vec<String> {
        let Ok(mut statement) = self.db.prepare_cached(sql) else { return Vec::new() };
        statement.query_map(args, |row| row.get::<_, String>(0)).map(|rows| rows.filter_map(Result::ok).collect()).unwrap_or_default()
    }

    pub fn pending_runs(&self) -> Vec<Value> {
        self.texts("SELECT record FROM command_runs WHERE status IN ('QUEUED','RUNNING','UNCERTAIN')", []).into_iter().filter_map(|t| serde_json::from_str(&t).ok()).collect()
    }

    /// Advance a run; a late lower-ranked status never overwrites a later one.
    pub fn update_run(&self, run: &Value) {
        let Some(run_id) = run["run_id"].as_str() else { return };
        let Some(existing) = self.run(run_id) else { return };
        if existing["terminal_id"] != run["terminal_id"] || existing["generation"] != run["generation"] {
            return;
        }
        let status = run["status"].as_str().unwrap_or("");
        let previous = existing["status"].as_str().unwrap_or("");
        let same = serde_json::to_string(run).ok() == serde_json::to_string(&existing).ok();
        if status_rank(status) < status_rank(previous) || same {
            return;
        }
        let Ok(text) = serde_json::to_string(run) else { return };
        let _ = self.db.execute("UPDATE command_runs SET status = ?, record = ? WHERE run_id = ?", params![status, text, run_id]);
        if status != previous {
            let data = obj! { "run_id" => run_id, "status" => status, "exit_code" => run["exit_code"].clone(), "reason" => run["reason"].clone() };
            self.terminal_event(run["terminal_id"].as_str().unwrap_or(""), &format!("run.{}", status.to_lowercase()), Value::Object(data), run["generation"].as_i64());
        }
    }

    pub fn terminal_event(&self, id: &str, kind: &str, data: Value, generation: Option<i64>) {
        let terminal: Option<(String, i64)> = self.db.query_row("SELECT project_root_key, generation FROM terminals WHERE id = ?", [id], |row| Ok((row.get(0)?, row.get(1)?))).optional().ok().flatten();
        if let Some((project, current)) = terminal {
            self.append(&project, kind, Some(id), Some(generation.unwrap_or(current)), data);
        }
    }

    pub fn append(&self, project: &str, kind: &str, id: Option<&str>, generation: Option<i64>, data: Value) {
        let text = serde_json::to_string(&data).unwrap_or_else(|_| "{}".into());
        let _ = self.db.execute("INSERT INTO activity_events(project_key,kind,terminal_id,generation,timestamp,data) VALUES (?,?,?,?,?,?)", params![project, kind, id, generation, termbridge_common::util::now_ms() as i64, text]);
        let boundary: Option<i64> = self.db.query_row("SELECT event_id FROM activity_events WHERE project_key = ? ORDER BY event_id DESC LIMIT 1 OFFSET ?", params![project, MAX_PROJECT_EVENTS], |row| row.get(0)).optional().ok().flatten();
        if let Some(boundary) = boundary {
            let _ = self.db.execute("INSERT INTO event_watermarks VALUES (?,?) ON CONFLICT(project_key) DO UPDATE SET removed_through = MAX(removed_through, excluded.removed_through)", params![project, boundary]);
            let _ = self.db.execute("DELETE FROM activity_events WHERE project_key = ? AND event_id <= ?", params![project, boundary]);
        }
    }

    pub fn events(&self, project: &str, after: i64, limit: i64) -> Map<String, Value> {
        let removed: i64 = self.db.query_row("SELECT removed_through FROM event_watermarks WHERE project_key = ?", [project], |row| row.get(0)).optional().ok().flatten().unwrap_or(0);
        let mut events = Vec::new();
        let mut count = 0i64;
        if let Ok(mut statement) = self.db.prepare_cached("SELECT event_id,kind,terminal_id,generation,timestamp,data FROM activity_events WHERE project_key = ? AND event_id > ? ORDER BY event_id LIMIT ?") {
            if let Ok(rows) = statement.query_map(params![project, after, limit + 1], |row| {
                Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, Option<i64>>(3)?, row.get::<_, i64>(4)?, row.get::<_, String>(5)?))
            }) {
                for row in rows.flatten() {
                    count += 1;
                    if count > limit {
                        continue;
                    }
                    let data: Value = serde_json::from_str(&row.5).unwrap_or(Value::Null);
                    events.push(Value::Object(obj! { "event_id" => row.0, "kind" => row.1, "terminal_id" => row.2, "generation" => row.3, "timestamp" => row.4, "data" => data }));
                }
            }
        }
        let last = events.last().and_then(|e| e["event_id"].as_i64()).unwrap_or(after.max(removed));
        obj! { "events" => events, "next_cursor" => event_cursor(project, last), "gap" => after < removed, "has_more" => count > limit }
    }

    pub fn latest_event_cursor(&self, project: &str) -> String {
        let max: Option<i64> = self.db.query_row("SELECT MAX(event_id) AS id FROM activity_events WHERE project_key = ?", [project], |row| row.get(0)).ok().flatten();
        event_cursor(project, max.unwrap_or(0))
    }

    pub fn save_group(&self, project: &str, operation: &str, record: &Value) -> Result<(), String> {
        let text = serde_json::to_string(record).map_err(|error| error.to_string())?;
        self.db.execute("INSERT INTO task_groups VALUES (?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET record = excluded.record", params![record["group_id"].as_str(), project, operation, record["created_at"].as_i64(), text]).map_err(|error| error.to_string())?;
        let saved: String = self.db.query_row("SELECT record FROM task_groups WHERE project_key = ? AND operation_id = ?", params![project, operation], |row| row.get(0)).map_err(|error| error.to_string())?;
        if saved != text {
            return Err("Task group write was not applied".into());
        }
        Ok(())
    }

    pub fn group_by_operation(&self, project: &str, operation: &str) -> Option<Value> {
        self.record("SELECT record FROM task_groups WHERE project_key = ? AND operation_id = ?", params![project, operation])
    }

    pub fn group(&self, id: &str) -> Option<Value> {
        self.record("SELECT record FROM task_groups WHERE group_id = ?", [id])
    }

    pub fn orphan_runs(&self) -> usize {
        self.db.query_row("SELECT COUNT(*) FROM command_runs r LEFT JOIN terminals t ON t.id = r.terminal_id WHERE t.id IS NULL", [], |row| row.get::<_, i64>(0)).unwrap_or(0) as usize
    }

    /// Forget task groups that finished (STOPPED, COMPLETED or FAILED) before
    /// `cutoff_ms` and have no task terminal still running. NEEDS_ATTENTION
    /// groups are kept: a stop that failed may have left terminals behind.
    pub fn prune_finished_groups(&self, cutoff_ms: i64) -> usize {
        self.db
            .execute(
                "DELETE FROM task_groups WHERE json_extract(record, '$.status') IN ('STOPPED','COMPLETED','FAILED') \
                 AND COALESCE(json_extract(record, '$.updated_at'), created_at) < ? \
                 AND NOT EXISTS (SELECT 1 FROM json_each(task_groups.record, '$.tasks') task JOIN terminals t ON t.id = json_extract(task.value, '$.terminal_id') WHERE t.status IN ('RUNNING','DETACHED'))",
                [cutoff_ms],
            )
            .unwrap_or(0)
    }

    pub fn active_groups(&self) -> Vec<Value> {
        self.texts("SELECT record FROM task_groups WHERE json_extract(record, '$.status') IN ('STARTING','STOPPING','READY')", []).into_iter().filter_map(|t| serde_json::from_str(&t).ok()).collect()
    }

    pub fn groups(&self, project: Option<&str>) -> Vec<Value> {
        self.texts("SELECT record FROM task_groups WHERE (? IS NULL OR project_key = ?) ORDER BY created_at DESC LIMIT 100", params![project, project]).into_iter().filter_map(|t| serde_json::from_str(&t).ok()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reservation_requires_a_persisted_record() {
        let db = Connection::open_in_memory().unwrap();
        ActivityStore::ensure_schema(&db).unwrap();
        let store = ActivityStore { db: &db };
        let run = serde_json::json!({ "run_id": "run-1", "operation_id": "op-1", "terminal_id": "t-1", "generation": 1, "status": "QUEUED", "created_at": 1 });
        for failure in ["RAISE(ABORT, 'storage failed')", "RAISE(IGNORE)"] {
            db.execute_batch(&format!("CREATE TRIGGER fail_insert BEFORE INSERT ON command_runs BEGIN SELECT {failure}; END;")).unwrap();
            assert!(store.reserve_run("/project", &run).is_err(), "a failed or ignored insert must not authorize execution");
            db.execute_batch("DROP TRIGGER fail_insert").unwrap();
        }
        assert_eq!(store.reserve_run("/project", &run).unwrap(), run);
        let mut retry = run.clone();
        retry["run_id"] = Value::from("run-2");
        assert_eq!(store.reserve_run("/project", &retry).unwrap(), run, "a retry must return the original reservation");
    }

    fn memory_store() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        ActivityStore::ensure_schema(&db).unwrap();
        db
    }

    #[test]
    fn event_cursors_resume_stay_project_scoped_and_expose_expired_prefixes() {
        let db = memory_store();
        let store = ActivityStore { db: &db };
        store.append("a", "run.completed", Some("t1"), Some(1), serde_json::json!({ "exit_code": 0 }));
        store.append("b", "run.completed", Some("private"), Some(1), serde_json::json!({ "secret": "fixture" }));
        let first = store.events("a", 0, 1);
        let first_events = first["events"].as_array().unwrap();
        assert_eq!(first_events.len(), 1);
        assert_eq!(first_events[0]["terminal_id"], "t1");
        let first_id = first_events[0]["event_id"].as_i64().unwrap();
        let cursor = first["next_cursor"].as_str().unwrap().to_string();
        assert_eq!(cursor, event_cursor("a", first_id));
        let error = parse_event_cursor("b", Some(&cursor)).unwrap_err();
        assert!(error.contains("another project"), "{error}");
        assert_eq!(parse_event_cursor("a", Some(&cursor)).unwrap(), first_id);
        assert!(store.events("a", first_id, 10)["events"].as_array().unwrap().is_empty());

        db.execute_batch("BEGIN").unwrap();
        for i in 0..(MAX_PROJECT_EVENTS + 2) {
            store.append("a", "output.ready", Some("t1"), Some(1), serde_json::json!({ "latest_seq": i }));
        }
        db.execute_batch("COMMIT").unwrap();
        let next = store.events("a", first_id, 2);
        assert_eq!(next["gap"], true, "the cursor points before the retention boundary");
        assert_eq!(next["has_more"], true);
        assert!(next["events"].as_array().unwrap().iter().all(|event| event["event_id"].as_i64().unwrap() > first_id));
        let kept: i64 = db.query_row("SELECT COUNT(*) FROM activity_events WHERE project_key = 'a'", [], |row| row.get(0)).unwrap();
        assert_eq!(kept, MAX_PROJECT_EVENTS);
        let other: i64 = db.query_row("SELECT COUNT(*) FROM activity_events WHERE project_key = 'b'", [], |row| row.get(0)).unwrap();
        assert_eq!(other, 1, "retention is per project");
        let end = parse_event_cursor("a", Some(&event_cursor("a", 9_007_199_254_740_991))).unwrap();
        assert!(store.events("a", end, 1)["events"].as_array().unwrap().is_empty());
    }

    #[test]
    fn event_cursor_parsing_rejects_malformed_and_foreign_cursors() {
        assert_eq!(parse_event_cursor("a", None).unwrap(), 0);
        assert_eq!(parse_event_cursor("a", Some("")).unwrap(), 0);
        for bad in ["tbe0:0000000000000000:1", "tbe1:short:1", "tbe1:0000000000000000:", "tbe1:0000000000000000:x1", &event_cursor("a", 1).to_uppercase(), &event_cursor("a", 9_007_199_254_740_992)] {
            assert!(parse_event_cursor("a", Some(bad)).is_err(), "{bad} must be rejected");
        }
        assert!(parse_event_cursor("b", Some(&event_cursor("a", 1))).is_err());
        assert_eq!(parse_event_cursor("a", Some(&event_cursor("a", 42))).unwrap(), 42);
    }

    fn queued(run_id: &str, operation: &str, command: &str) -> Value {
        serde_json::json!({
            "run_id": run_id, "operation_id": operation, "terminal_id": "t", "generation": 1, "command": command, "status": "QUEUED",
            "created_at": 1, "started_at": null, "ended_at": null, "cwd_start": null, "cwd_end": null, "exit_code": null, "reason": null, "start_seq": 1, "end_seq": null
        })
    }

    #[test]
    fn duplicate_operation_keeps_the_first_reservation_and_forgetting_frees_a_queued_row() {
        let db = memory_store();
        let store = ActivityStore { db: &db };
        let a = queued("run-a", "op", "true");
        let b = queued("run-b", "op", "true");
        assert_eq!(store.reserve_run("project", &a).unwrap()["run_id"], "run-a");
        assert_eq!(store.reserve_run("project", &b).unwrap()["run_id"], "run-a");
        store.forget_reservation("run-a");
        assert_eq!(store.run("run-a"), None);
        assert_eq!(store.reserve_run("project", &b).unwrap()["run_id"], "run-b");
        // A run that started is history, not a reservation, and stays.
        let mut started = b.clone();
        started["status"] = Value::from("RUNNING");
        store.update_run(&started);
        store.forget_reservation("run-b");
        assert_eq!(store.run("run-b").unwrap()["status"], "RUNNING");
    }

    #[test]
    fn large_command_previews_are_truncated_in_lists_but_kept_in_full() {
        let db = memory_store();
        let store = ActivityStore { db: &db };
        let command = "\n".repeat(65000);
        store.reserve_run("project", &queued("run-large", "large", &command)).unwrap();
        let preview = &store.runs("project", None, None, 10)[0];
        assert_eq!(preview["command_truncated"], true);
        assert_eq!(preview["command"].as_str().unwrap().len(), 4096);
        assert_eq!(store.run_by_operation("project", "large").unwrap()["command"].as_str().unwrap(), command);
        store.reserve_run("project", &queued("run-small", "small", "true")).unwrap();
        let small = store.runs("project", Some("t"), Some(1), 10).into_iter().find(|run| run["run_id"] == "run-small").unwrap();
        assert_eq!(small["command_truncated"], false);
        assert_eq!(small["command"], "true");
    }
}
