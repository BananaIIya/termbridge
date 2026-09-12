import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ActivityStore, MAX_PROJECT_EVENTS, eventCursor } from "../../apps/daemon/activity-store.js";

test("event cursors resume, stay project-scoped and expose expired prefixes", () => {
  const db = new DatabaseSync(":memory:"), store = new ActivityStore(db);
  try {
    store.append("a", "run.completed", "t1", 1, { exit_code: 0 });
    store.append("b", "run.completed", "private", 1, { secret: "fixture" });
    const first = store.events("a", undefined, 1);
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0]!.terminal_id, "t1");
    assert.throws(() => store.events("b", first.next_cursor, 10), /another project/);
    assert.equal(store.events("a", first.next_cursor, 10).events.length, 0);
    db.exec("BEGIN");
    for (let i = 0; i < MAX_PROJECT_EVENTS + 2; i++) store.append("a", "output.ready", "t1", 1, { latest_seq: i });
    db.exec("COMMIT");
    const next = store.events("a", first.next_cursor, 2);
    assert.equal(next.gap, true);
    assert.equal(next.has_more, true);
    assert.ok(next.events.every(event => event.event_id > first.events[0]!.event_id));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activity_events WHERE project_key = 'a'").get()!.n, MAX_PROJECT_EVENTS);
    assert.equal(store.events("a", eventCursor("a", Number.MAX_SAFE_INTEGER), 1).events.length, 0);
  } finally { db.close(); }
});

test("duplicate operation_id keeps the first reservation and forgetReservation frees a unused QUEUED row", () => {
  const db = new DatabaseSync(":memory:"), store = new ActivityStore(db);
  try {
    const a = { run_id: "run-a", operation_id: "op", terminal_id: "t", generation: 1, command: "true", status: "QUEUED" as const, created_at: 1, started_at: null, ended_at: null, cwd_start: null, cwd_end: null, exit_code: null, reason: null, start_seq: 1, end_seq: null };
    const b = { ...a, run_id: "run-b" };
    assert.equal(store.reserveRun("project", a).run_id, "run-a");
    assert.equal(store.reserveRun("project", b).run_id, "run-a");
    store.forgetReservation("run-a");
    assert.equal(store.run("run-a"), null);
    assert.equal(store.reserveRun("project", b).run_id, "run-b");
  } finally { db.close(); }
});

test("large command previews cannot overflow list frames and keep full operation records", () => {
  const db = new DatabaseSync(":memory:"), store = new ActivityStore(db);
  try {
    const run = { run_id: "run-large", operation_id: "large", terminal_id: "terminal", generation: 1, command: "\n".repeat(65000), status: "QUEUED" as const, created_at: 1, started_at: null, ended_at: null, cwd_start: null, cwd_end: null, exit_code: null, reason: null, start_seq: 1, end_seq: null };
    store.reserveRun("project", run);
    const preview = store.runs("project")[0]!;
    assert.equal(preview.command_truncated, true); assert.equal(preview.command.length, 4096);
    assert.equal(store.runByOperation("project", "large")!.command, run.command);
  } finally { db.close(); }
});
