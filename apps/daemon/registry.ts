import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

import { TerminalStatus, type ExitDetails, type TerminalStatus as Status } from "../../packages/protocol/index.js";
import { dbPath } from "../../packages/state-paths/index.js";
import { ensureStateDirs, restrictSqlite } from "../../packages/fs-safe/index.js";
import { ActivityStore } from "./activity-store.js";

const AUDIT_FLUSH_MS = 250;
const MAX_AUDIT_QUEUE = 5000;
const REGISTRY_OPEN_TIMEOUT_MS = 15_000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function isBusyLock(error: unknown): boolean {
  const code = Number((error as { errcode?: number; code?: string }).errcode ?? (error as { code?: string }).code);
  return code === 5 || /database is locked|SQLITE_BUSY/i.test(String(error));
}

/** Node's DatabaseSync defaults timeout to 0, so the constructor throws
 *  SQLITE_BUSY before PRAGMA busy_timeout can run. Wait out a shutting-down
 *  peer instead of fatal-exiting and leaving a 10s launchd hole. */
export function openRegistryDatabase(file: string, timeoutMs = REGISTRY_OPEN_TIMEOUT_MS): DatabaseSync {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() <= deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    try {
      const db = new DatabaseSync(file, { timeout: Math.min(remaining, 5_000) });
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec(`PRAGMA busy_timeout = ${Math.min(remaining, 5_000)}`);
      db.exec("PRAGMA temp_store = MEMORY");
      db.exec("PRAGMA foreign_keys = ON");
      return db;
    } catch (error) {
      last = error;
      if (!isBusyLock(error) || Date.now() >= deadline) break;
      // Wait for the previous daemon to drop the lock. The open is synchronous by
      // design (nothing else runs before the registry exists), but it sleeps
      // instead of spinning a core for up to the whole timeout.
      Atomics.wait(SLEEP_CELL, 0, 0, Math.min(50, Math.max(10, deadline - Date.now())));
    }
  }
  throw Object.assign(
    new Error(`Registry sqlite is still locked after ${timeoutMs}ms; previous daemon may still be shutting down`),
    { cause: last }
  );
}

export type TerminalRow = {
  id: string;
  project_root: string;
  project_root_key: string;
  worktree_root: string | null;
  git_common_dir: string | null;
  name: string;
  shell: string;
  cwd: string;
  status: Status;
  generation: number;
  pid: number | null;
  pid_started_at: number | null;
  worker_pid: number | null;
  /** The worker's process start time: with worker_pid, its identity (schema 3). */
  worker_started_at?: number | null;
  created_at: number;
  last_output_at: number | null;
  exit_code: number | null;
  exit_signal?: number | null;
  termination_reason?: string | null;
  output_complete?: number | null;
  unpersisted_bytes?: number | null;
  latest_seq: number;
  oldest_seq: number;
};

/** Every column but the lifecycle status, which only TerminalStateMachine writes. */
export type TerminalPatch = Partial<Omit<TerminalRow, "id" | "status">>;
/** A status change and the columns that change with it. */
export type StatusPatch = TerminalPatch & { status: Status };

/** PRAGMA user_version this build migrates the registry to. */
export const REGISTRY_SCHEMA_VERSION = 3;

/** Columns that end a generation, as terminals and terminal_generations store them. */
export function exitColumns(exitCode: number | null, details?: ExitDetails): {
  exit_signal: number | null;
  termination_reason: string;
  output_complete: number | null;
  unpersisted_bytes: number | null;
} {
  return {
    exit_signal: details?.exit_signal ?? null,
    termination_reason: details?.termination_reason ?? (exitCode === null ? "unknown" : "exit"),
    output_complete: details?.output_complete == null ? null : Number(details.output_complete),
    unpersisted_bytes: details?.unpersisted_bytes ?? null
  };
}

const BASE_SCHEMA = `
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
`;

const EXIT_COLUMNS = { exit_signal: "INTEGER", termination_reason: "TEXT", output_complete: "INTEGER", unpersisted_bytes: "INTEGER" };

export class Registry {
  private readonly db: DatabaseSync;
  readonly activity: ActivityStore;
  private auditQueue: Array<{
    timestamp: number;
    client_id: string | null;
    terminal_id: string | null;
    action: string;
    argument_digest: string | null;
    result_code: string | null;
  }> = [];
  private auditTimer: NodeJS.Timeout | null = null;
  private savepointId = 0;
  private auditFailures = 0;
  private auditDropped = 0;

  transaction<T>(run: () => T): T {
    const name = `registry_${++this.savepointId}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const result = run();
      this.db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.db.exec(`ROLLBACK TO ${name}`);
      this.db.exec(`RELEASE ${name}`);
      throw error;
    }
  }

  auditStatus() { return { pending: this.auditQueue.length, failures: this.auditFailures, dropped: this.auditDropped }; }

  constructor(file = dbPath()) {
    ensureStateDirs();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = openRegistryDatabase(file);
    restrictSqlite(file);
    this.migrate();
    this.activity = new ActivityStore(this.db);
    restrictSqlite(file);
  }

  schemaVersion(): number {
    return Number((this.db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0);
  }

  /**
   * Bring the schema to REGISTRY_SCHEMA_VERSION. Each step checks what is
   * already there instead of trusting user_version alone: a daemon from an
   * older build may open this database again and write its own lower version
   * back, and the next start must still succeed.
   *
   * 1. base tables and indexes
   * 2. exit result columns on terminals and terminal_generations; activity tables
   * 3. terminals.worker_started_at; drop terminal_generations.log_path and
   *    screen_checkpoint_path, which no build ever wrote
   */
  private migrate(): void {
    const from = this.schemaVersion();
    this.transaction(() => {
      this.db.exec(BASE_SCHEMA);
      this.addMissingColumns("terminals", EXIT_COLUMNS);
      this.addMissingColumns("terminal_generations", EXIT_COLUMNS);
      ActivityStore.ensureSchema(this.db);
      this.addMissingColumns("terminals", { worker_started_at: "INTEGER" });
      this.dropColumnsIfPresent("terminal_generations", ["log_path", "screen_checkpoint_path"]);
    });
    if (from < REGISTRY_SCHEMA_VERSION) this.db.exec(`PRAGMA user_version = ${REGISTRY_SCHEMA_VERSION}`);
  }

  private columns(table: string): Set<string> {
    return new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
  }

  private addMissingColumns(table: string, columns: Record<string, string>): void {
    const present = this.columns(table);
    for (const [name, type] of Object.entries(columns)) {
      if (!present.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }

  private dropColumnsIfPresent(table: string, names: string[]): void {
    const present = this.columns(table);
    for (const name of names) {
      if (present.has(name)) this.db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
    }
  }

  /** A new terminal row. TerminalStateMachine.markCreated is the only caller. */
  insert(row: TerminalRow & { status: typeof TerminalStatus.RUNNING }, command: string | null): void {
    this.transaction(() => {
    this.db
      .prepare(
        `INSERT INTO terminals (
          id, project_root, project_root_key, worktree_root, git_common_dir, name, shell, cwd,
          status, generation, pid, pid_started_at, worker_pid, worker_started_at, created_at, last_output_at,
          exit_code, latest_seq, oldest_seq
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        row.id,
        row.project_root,
        row.project_root_key,
        row.worktree_root,
        row.git_common_dir,
        row.name,
        row.shell,
        row.cwd,
        row.status,
        row.generation,
        row.pid,
        row.pid_started_at,
        row.worker_pid,
        row.worker_started_at ?? null,
        row.created_at,
        row.last_output_at,
        row.exit_code,
        row.latest_seq,
        row.oldest_seq
      );
    this.db
      .prepare(
        `INSERT INTO terminal_generations (terminal_id, generation, command, started_at)
         VALUES (?,?,?,?)`
      )
      .run(row.id, row.generation, command, row.created_at);
    });
  }

  get(id: string): TerminalRow | undefined {
    return this.db.prepare("SELECT * FROM terminals WHERE id = ?").get(id) as TerminalRow | undefined;
  }

  findByName(projectRootKey: string, name: string): TerminalRow | undefined {
    return this.db
      .prepare("SELECT * FROM terminals WHERE project_root_key = ? AND name = ? AND status != 'DELETED'")
      .get(projectRootKey, name) as TerminalRow | undefined;
  }

  listByProject(projectRootKey: string): TerminalRow[] {
    return this.db
      .prepare("SELECT * FROM terminals WHERE project_root_key = ? AND status != 'DELETED' ORDER BY last_output_at DESC, created_at DESC")
      .all(projectRootKey) as TerminalRow[];
  }

  listByGitCommonDir(gitCommonDir: string, excludeKey: string): TerminalRow[] {
    return this.db
      .prepare(
        "SELECT * FROM terminals WHERE git_common_dir = ? AND project_root_key != ? AND status != 'DELETED'"
      )
      .all(gitCommonDir, excludeKey) as TerminalRow[];
  }

  /** Terminals whose worker should be alive: RUNNING or DETACHED. */
  listActive(): TerminalRow[] {
    return this.db
      .prepare("SELECT * FROM terminals WHERE status IN ('RUNNING','DETACHED')")
      .all() as TerminalRow[];
  }

  listAll(): TerminalRow[] {
    return this.db.prepare("SELECT * FROM terminals WHERE status != 'DELETED'").all() as TerminalRow[];
  }

  allIds(): string[] {
    return (this.db.prepare("SELECT id FROM terminals").all() as Array<{ id: string }>).map((row) => row.id);
  }

  orphanGenerations(): Array<{ terminal_id: string; generation: number }> {
    return this.db.prepare(
      "SELECT g.terminal_id AS terminal_id, g.generation AS generation FROM terminal_generations g LEFT JOIN terminals t ON t.id = g.terminal_id WHERE t.id IS NULL"
    ).all() as Array<{ terminal_id: string; generation: number }>;
  }

  lastCommand(id: string, generation?: number): string | null {
    const row = generation
      ? this.db
          .prepare("SELECT command FROM terminal_generations WHERE terminal_id = ? AND generation = ?")
          .get(id, generation)
      : this.db
          .prepare(
            "SELECT command FROM terminal_generations WHERE terminal_id = ? ORDER BY generation DESC LIMIT 1"
          )
          .get(id);
    const command = (row as { command?: string | null } | undefined)?.command;
    return command ?? null;
  }

  generations(id: string): Record<string, unknown>[] {
    return this.db.prepare("SELECT * FROM terminal_generations WHERE terminal_id = ? ORDER BY generation DESC").all(id);
  }
  historyTerminals(project: string): Record<string, unknown>[] {
    return this.db.prepare("SELECT id,name,status,generation FROM terminals WHERE project_root_key = ? ORDER BY created_at DESC LIMIT 500").all(project);
  }

  /** Any columns but the status. A status change goes through TerminalStateMachine. */
  update(id: string, patch: TerminalPatch): void {
    if ("status" in patch) throw new Error("terminal status changes go through TerminalStateMachine");
    const keys = Object.keys(patch) as (keyof TerminalPatch)[];
    if (keys.length === 0) return;
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    this.db.prepare(`UPDATE terminals SET ${assignments} WHERE id = ?`).run(...values, id);
  }

  /**
   * Compare-and-swap status transition: the patch only applies while the current
   * status is one of `fromStatuses`. Returns whether it applied, so racing
   * writers (stop vs reconnect, lost vs exit) cannot blindly overwrite each
   * other's lifecycle state. TerminalStateMachine is the only caller.
   *
   * A change of status appends a `terminal.<status>` activity event, carrying
   * the exit code and reason when the patch sets them.
   */
  transitionStatus(id: string, fromStatuses: Status[], patch: StatusPatch): boolean {
    const previous = this.get(id)?.status;
    const keys = Object.keys(patch) as (keyof StatusPatch)[];
    if (fromStatuses.length === 0) return false;
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    const placeholders = fromStatuses.map(() => "?").join(", ");
    const result = this.db
      .prepare(`UPDATE terminals SET ${assignments} WHERE id = ? AND status IN (${placeholders})`)
      .run(...values, id, ...fromStatuses);
    const applied = Number(result.changes ?? 0) > 0;
    if (applied && previous !== patch.status) {
      this.activity.terminalEvent(id, `terminal.${patch.status.toLowerCase()}`, {
        status: patch.status,
        ...("exit_code" in patch ? { exit_code: patch.exit_code ?? null } : {}),
        ...("termination_reason" in patch ? { reason: patch.termination_reason ?? null } : {})
      });
    }
    return applied;
  }

  insertGeneration(terminalId: string, generation: number, command: string | null): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO terminal_generations (terminal_id, generation, command, started_at)
         VALUES (?,?,?,?)`
      )
      .run(terminalId, generation, command, Date.now());
  }

  /** Record how a generation ended. TerminalStateMachine calls this inside its transition. */
  recordGenerationEnd(id: string, generation: number, exitCode: number | null, columns: ReturnType<typeof exitColumns> | {
    exit_signal: null; termination_reason: "worker_lost"; output_complete: 0; unpersisted_bytes: null;
  }): void {
    this.db
      .prepare(
        "UPDATE terminal_generations SET ended_at = ?, exit_code = ?, exit_signal = ?, termination_reason = ?, output_complete = ?, unpersisted_bytes = ? WHERE terminal_id = ? AND generation = ?"
      )
      .run(Date.now(), exitCode, columns.exit_signal, columns.termination_reason, columns.output_complete, columns.unpersisted_bytes, id, generation);
  }

  listAudit(limit = 50): Array<{
    id: number;
    timestamp: number;
    client_id: string | null;
    terminal_id: string | null;
    action: string;
    argument_digest: string | null;
    result_code: string | null;
  }> {
    // Reads must see everything already accepted by audit().
    this.flushAudit();
    return this.db
      .prepare(
        "SELECT id, timestamp, client_id, terminal_id, action, argument_digest, result_code FROM audit_events ORDER BY id DESC LIMIT ?"
      )
      .all(limit) as Array<{
      id: number;
      timestamp: number;
      client_id: string | null;
      terminal_id: string | null;
      action: string;
      argument_digest: string | null;
      result_code: string | null;
    }>;
  }

  audit(event: {
    clientId?: string;
    terminalId?: string;
    action: string;
    argumentDigest?: string;
    resultCode?: string;
  }): void {
    if (this.auditQueue.length >= MAX_AUDIT_QUEUE) { this.auditDropped++; return; }
    // Audit rows come from the hot path (every send/resize); batch them into one
    // transaction per interval instead of one synchronous insert per action.
    this.auditQueue.push({
      timestamp: Date.now(),
      client_id: event.clientId ?? null,
      terminal_id: event.terminalId ?? null,
      action: event.action,
      argument_digest: event.argumentDigest ?? null,
      result_code: event.resultCode ?? null
    });
    if (event.action === "create" || event.action === "delete" || event.action === "stop") {
      try { this.flushAudit(); }
      catch { this.scheduleAudit(); }
      return;
    }
    this.scheduleAudit();
  }

  private scheduleAudit(): void {
    if (!this.auditTimer) {
      this.auditTimer = setTimeout(() => {
        this.auditTimer = null;
        try {
          this.flushAudit();
        } catch {
          // Audit is best-effort; never crash the daemon over it.
        }
      }, Math.min(5000, AUDIT_FLUSH_MS * 2 ** Math.min(this.auditFailures, 4)));
      this.auditTimer.unref();
    }
  }

  /** Insert queued audit rows; also called before every read and on close. */
  flushAudit(): void {
    if (!this.auditQueue.length) return;
    const batch = this.auditQueue.slice();
    try {
    const stmt = this.db.prepare(
      `INSERT INTO audit_events (timestamp, client_id, terminal_id, action, argument_digest, result_code)
       VALUES (?,?,?,?,?,?)`
    );
    this.transaction(() => {
      for (const row of batch) {
        stmt.run(row.timestamp, row.client_id, row.terminal_id, row.action, row.argument_digest, row.result_code);
      }
    });
      this.auditQueue.splice(0, batch.length);
    } catch (error) {
      this.auditFailures++;
      this.scheduleAudit();
      throw error;
    }
  }

  pruneAudit(maxAgeMs = 7 * 24 * 60 * 60 * 1000, maxRows = 5000): number {
    this.flushAudit();
    const cutoff = Date.now() - maxAgeMs;
    const aged = this.db.prepare("DELETE FROM audit_events WHERE timestamp < ?").run(cutoff);
    const keep = this.db
      .prepare("SELECT id FROM audit_events ORDER BY id DESC LIMIT 1 OFFSET ?")
      .get(maxRows) as { id?: number } | undefined;
    let extraChanges = 0;
    if (keep?.id != null) {
      extraChanges = Number(this.db.prepare("DELETE FROM audit_events WHERE id < ?").run(keep.id).changes ?? 0);
    }
    return Number(aged.changes ?? 0) + extraChanges;
  }

  close(): void {
    if (this.auditTimer) {
      clearTimeout(this.auditTimer);
      this.auditTimer = null;
    }
    try { this.flushAudit(); }
    finally {
      if (this.auditTimer) clearTimeout(this.auditTimer);
      this.auditTimer = null;
      this.db.close();
    }
  }
}
