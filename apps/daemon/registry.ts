import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

import { TerminalStatus, type ExitDetails, type TerminalStatus as Status } from "../../packages/protocol/index.js";
import { dbPath, ensureStateDirs, processExists, readWorkerMeta, restrictSqlite } from "../../packages/security/index.js";
import { ActivityStore } from "./activity-store.js";

const AUDIT_FLUSH_MS = 250;
const MAX_AUDIT_QUEUE = 5000;
const REGISTRY_OPEN_TIMEOUT_MS = 15_000;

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
      const pause = Math.min(50, Math.max(10, deadline - Date.now()));
      const spin = Date.now() + pause;
      while (Date.now() < spin) { /* wait for the previous daemon to drop the lock */ }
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
    this.db.exec("PRAGMA user_version = 2");
    restrictSqlite(file);
  }

  private migrate(): void {
    this.db.exec(`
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
        log_path TEXT,
        screen_checkpoint_path TEXT,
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
    `);
    for (const table of ["terminals", "terminal_generations"]) {
      const columns = new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
      for (const [name, type] of Object.entries({ exit_signal: "INTEGER", termination_reason: "TEXT", output_complete: "INTEGER", unpersisted_bytes: "INTEGER" })) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
    }
  }

  insert(row: TerminalRow, command: string | null): void {
    this.transaction(() => {
    this.db
      .prepare(
        `INSERT INTO terminals (
          id, project_root, project_root_key, worktree_root, git_common_dir, name, shell, cwd,
          status, generation, pid, pid_started_at, worker_pid, created_at, last_output_at,
          exit_code, latest_seq, oldest_seq
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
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

  listActive(): TerminalRow[] {
    return this.db
      .prepare("SELECT * FROM terminals WHERE status IN ('RUNNING','CREATING','DETACHED')")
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

  update(id: string, patch: Partial<TerminalRow>): void {
    const previous = patch.status ? this.get(id)?.status : undefined;
    const keys = Object.keys(patch) as (keyof TerminalRow)[];
    if (keys.length === 0) return;
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    this.db.prepare(`UPDATE terminals SET ${assignments} WHERE id = ?`).run(...values, id);
    if (patch.status && previous !== patch.status) this.activity.terminalEvent(id, `terminal.${patch.status.toLowerCase()}`, { status: patch.status, exit_code: patch.exit_code ?? null, reason: patch.termination_reason ?? null });
  }

  /**
   * Compare-and-swap status transition: the patch only applies while the current
   * status is one of `fromStatuses`. Returns whether it applied, so racing
   * writers (stop vs reconnect, lost vs exit) cannot blindly overwrite each
   * other's lifecycle state.
   */
  transitionStatus(id: string, fromStatuses: Status[], patch: Partial<TerminalRow>): boolean {
    const previous = patch.status ? this.get(id)?.status : undefined;
    const keys = Object.keys(patch) as (keyof TerminalRow)[];
    if (keys.length === 0 || fromStatuses.length === 0) return false;
    const assignments = keys.map((key) => `${key} = ?`).join(", ");
    const values = keys.map((key) => patch[key] ?? null);
    const placeholders = fromStatuses.map(() => "?").join(", ");
    const result = this.db
      .prepare(`UPDATE terminals SET ${assignments} WHERE id = ? AND status IN (${placeholders})`)
      .run(...values, id, ...fromStatuses);
    const applied = Number(result.changes ?? 0) > 0;
    if (applied && patch.status && previous !== patch.status) this.activity.terminalEvent(id, `terminal.${patch.status.toLowerCase()}`, { status: patch.status });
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

  markExited(id: string, generation: number, exitCode: number | null, details?: ExitDetails): void {
    this.transaction(() => {
    if (this.get(id)?.generation !== generation) return;
    const now = Date.now();
    const extra = { exit_signal: details?.exit_signal ?? null, termination_reason: details?.termination_reason ?? (exitCode === null ? "unknown" : "exit"), output_complete: details?.output_complete == null ? null : Number(details.output_complete), unpersisted_bytes: details?.unpersisted_bytes ?? null };
    this.update(id, { status: TerminalStatus.EXITED, exit_code: exitCode, pid: null, worker_pid: null, ...extra });
    this.db
      .prepare(
        "UPDATE terminal_generations SET ended_at = ?, exit_code = ?, exit_signal = ?, termination_reason = ?, output_complete = ?, unpersisted_bytes = ? WHERE terminal_id = ? AND generation = ?"
      )
      .run(now, exitCode, extra.exit_signal, extra.termination_reason, extra.output_complete, extra.unpersisted_bytes, id, generation);
    });
  }

  markLost(id: string): void {
    this.transaction(() => {
    const row = this.get(id);
    this.update(id, { status: TerminalStatus.LOST, pid: null, worker_pid: null, exit_code: null, exit_signal: null, termination_reason: "worker_lost", output_complete: 0, unpersisted_bytes: null });
    if (row) this.db.prepare("UPDATE terminal_generations SET ended_at = ?, exit_code = NULL, exit_signal = NULL, termination_reason = 'worker_lost', output_complete = 0, unpersisted_bytes = NULL WHERE terminal_id = ? AND generation = ?")
      .run(Date.now(), id, row.generation);
    });
  }

  markDeleted(id: string): void {
    this.update(id, { status: TerminalStatus.DELETED, pid: null });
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

  reconcile(): TerminalRow[] {
    const lost: TerminalRow[] = [];
    for (const row of this.listActive()) {
      const meta = readWorkerMeta(row.id);
      const workerAlive =
        (meta && processExists(meta.pid)) || (row.worker_pid != null && processExists(row.worker_pid));
      if (workerAlive) continue;
      this.markLost(row.id);
      lost.push({ ...row, status: TerminalStatus.LOST });
    }
    return lost;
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
