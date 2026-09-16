import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { ActivityEvent, CommandRun } from "../../packages/command-runs/index.js";

export const MAX_PROJECT_EVENTS = 5000;
const cursorScope = (project: string) => createHash("sha256").update(project).digest("hex").slice(0, 16);
export const eventCursor = (project: string, id: number) => `tbe1:${cursorScope(project)}:${id}`;
export function parseEventCursor(project: string, cursor: string | undefined): number {
  if (!cursor) return 0;
  const match = /^tbe1:([a-f0-9]{16}):(\d+)$/.exec(cursor);
  if (!match || match[1] !== cursorScope(project) || !Number.isSafeInteger(Number(match[2]))) throw new Error("Event cursor is invalid or belongs to another project");
  return Number(match[2]);
}

export class ActivityStore {
  /** Creates the activity tables when missing; the registry migration calls this too. */
  static ensureSchema(db: DatabaseSync): void {
    db.exec(`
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
    `);
  }

  constructor(private readonly db: DatabaseSync) {
    ActivityStore.ensureSchema(db);
  }

  reserveRun(project: string, run: CommandRun): CommandRun {
    this.db.prepare("INSERT OR IGNORE INTO command_runs VALUES (?,?,?,?,?,?,?,?)")
      .run(run.run_id, project, run.operation_id, run.terminal_id, run.generation, run.status, run.created_at, JSON.stringify(run));
    return this.runByOperation(project, run.operation_id)!;
  }
  /** Drop a reservation that never reached the worker (e.g. RUN_BUSY) so the operation_id can be retried. */
  forgetReservation(runId: string): void {
    this.db.prepare("DELETE FROM command_runs WHERE run_id = ? AND status IN ('QUEUED','REJECTED')").run(runId);
  }
  runByOperation(project: string, operation: string): CommandRun | null {
    return this.decode(this.db.prepare("SELECT record FROM command_runs WHERE project_key = ? AND operation_id = ?").get(project, operation)) as CommandRun | null;
  }
  run(id: string): CommandRun | null { return this.decode(this.db.prepare("SELECT record FROM command_runs WHERE run_id = ?").get(id)) as CommandRun | null; }
  runs(project: string, options: { id?: string; generation?: number; limit?: number } = {}): Array<CommandRun & { command_truncated: boolean }> {
    const limit = options.limit ?? 50;
    // Bind optional filters as separate statements so sqlite can use
    // runs_terminal / runs_project. `? IS NULL OR col = ?` forces a scan or the
    // wrong index and is ~10x slower at a thousand runs.
    const rows = options.id
      ? options.generation != null
        ? this.db.prepare("SELECT record FROM command_runs WHERE terminal_id = ? AND generation = ? AND project_key = ? ORDER BY created_at DESC, run_id LIMIT ?").all(options.id, options.generation, project, limit)
        : this.db.prepare("SELECT record FROM command_runs WHERE terminal_id = ? AND project_key = ? ORDER BY created_at DESC, run_id LIMIT ?").all(options.id, project, limit)
      : this.db.prepare("SELECT record FROM command_runs WHERE project_key = ? ORDER BY created_at DESC, run_id LIMIT ?").all(project, limit);
    return rows.map(row => {
        const run = this.decode(row) as CommandRun;
        // Bound list/diagnostic frames even when every stored command is 64 KiB.
        // The single-run API retains the full command for inspection and dedup.
        return { ...run, command: run.command.slice(0, 4096), command_truncated: run.command.length > 4096 };
      });
  }
  pendingRuns(): CommandRun[] {
    return this.db.prepare("SELECT record FROM command_runs WHERE status IN ('QUEUED','RUNNING','UNCERTAIN')").all().map(row => this.decode(row) as CommandRun);
  }
  updateRun(run: CommandRun): void {
    const existing = this.run(run.run_id);
    if (!existing || existing.terminal_id !== run.terminal_id || existing.generation !== run.generation) return;
    // A late QUEUED response must not overwrite an earlier completion event.
    const rank = { QUEUED: 0, RUNNING: 1, COMPLETED: 2, INTERRUPTED: 2, REJECTED: 2, UNCERTAIN: 1 };
    if (rank[run.status] < rank[existing.status] || JSON.stringify(run) === JSON.stringify(existing)) return;
    this.db.prepare("UPDATE command_runs SET status = ?, record = ? WHERE run_id = ?").run(run.status, JSON.stringify(run), run.run_id);
    if (run.status !== existing.status) this.terminalEvent(run.terminal_id, `run.${run.status.toLowerCase()}`, { run_id: run.run_id, status: run.status, exit_code: run.exit_code, reason: run.reason }, run.generation);
  }
  terminalEvent(id: string, kind: string, data: Record<string, unknown>, generation?: number): void {
    const terminal = this.db.prepare("SELECT project_root_key, generation FROM terminals WHERE id = ?").get(id);
    if (terminal) this.append(String(terminal.project_root_key), kind, id, generation ?? Number(terminal.generation), data);
  }
  append(project: string, kind: string, id: string | null, generation: number | null, data: Record<string, unknown>): void {
    this.db.prepare("INSERT INTO activity_events(project_key,kind,terminal_id,generation,timestamp,data) VALUES (?,?,?,?,?,?)").run(project, kind, id, generation, Date.now(), JSON.stringify(data));
    // Bound retained event bodies, while preserving a cursor gap watermark.
    const boundary = this.db.prepare("SELECT event_id FROM activity_events WHERE project_key = ? ORDER BY event_id DESC LIMIT 1 OFFSET ?").get(project, MAX_PROJECT_EVENTS);
    if (boundary) {
      this.db.prepare("INSERT INTO event_watermarks VALUES (?,?) ON CONFLICT(project_key) DO UPDATE SET removed_through = MAX(removed_through, excluded.removed_through)").run(project, boundary.event_id!);
      this.db.prepare("DELETE FROM activity_events WHERE project_key = ? AND event_id <= ?").run(project, boundary.event_id!);
    }
  }
  events(project: string, cursor: string | undefined, limit: number): { events: ActivityEvent[]; next_cursor: string; gap: boolean; has_more: boolean } {
    const after = parseEventCursor(project, cursor);
    const removed = Number(this.db.prepare("SELECT removed_through FROM event_watermarks WHERE project_key = ?").get(project)?.removed_through ?? 0);
    const rows = this.db.prepare("SELECT event_id,kind,terminal_id,generation,timestamp,data FROM activity_events WHERE project_key = ? AND event_id > ? ORDER BY event_id LIMIT ?").all(project, after, limit + 1);
    const events = rows.slice(0, limit).map(row => ({ ...row, data: JSON.parse(String(row.data)) })) as ActivityEvent[];
    return { events, next_cursor: eventCursor(project, events.at(-1)?.event_id ?? Math.max(after, removed)), gap: after < removed, has_more: rows.length > limit };
  }
  latestEventCursor(project: string): string {
    return eventCursor(project, Number(this.db.prepare("SELECT MAX(event_id) AS id FROM activity_events WHERE project_key = ?").get(project)?.id ?? 0));
  }
  saveGroup(project: string, operation: string, record: { group_id: string; created_at: number }): void {
    this.db.prepare("INSERT INTO task_groups VALUES (?,?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET record = excluded.record").run(record.group_id, project, operation, record.created_at, JSON.stringify(record));
  }
  groupByOperation(project: string, operation: string): Record<string, unknown> | null {
    return this.decode(this.db.prepare("SELECT record FROM task_groups WHERE project_key = ? AND operation_id = ?").get(project, operation));
  }
  group(id: string): Record<string, unknown> | null { return this.decode(this.db.prepare("SELECT record FROM task_groups WHERE group_id = ?").get(id)); }
  deleteRuns(id: string): void { this.db.prepare("DELETE FROM command_runs WHERE terminal_id = ?").run(id); }
  orphanRuns(): Array<{ run_id: string; terminal_id: string }> {
    return this.db.prepare(
      "SELECT r.run_id AS run_id, r.terminal_id AS terminal_id FROM command_runs r LEFT JOIN terminals t ON t.id = r.terminal_id WHERE t.id IS NULL"
    ).all() as Array<{ run_id: string; terminal_id: string }>;
  }
  activeGroups(): Record<string, unknown>[] {
    return this.db.prepare("SELECT record FROM task_groups WHERE json_extract(record, '$.status') IN ('STARTING','STOPPING','READY')").all().map(row => this.decode(row)!);
  }
  groups(project?: string): Record<string, unknown>[] {
    return this.db.prepare("SELECT record FROM task_groups WHERE (? IS NULL OR project_key = ?) ORDER BY created_at DESC LIMIT 100").all(project ?? null, project ?? null).map(row => this.decode(row)!);
  }
  private decode(row: unknown): Record<string, unknown> | null { return row ? JSON.parse(String((row as { record: string }).record)) : null; }
}
