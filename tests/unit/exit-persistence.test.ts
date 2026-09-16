import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-exit-persistence-"));
process.env.TERMBRIDGE_HOME = home;
const { Registry } = await import("../../apps/daemon/registry.js");
const { TerminalStateMachine } = await import("../../apps/daemon/terminal-state.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("version 1 registry migration preserves terminals and persists nullable exit results", () => {
  const file = path.join(home, "legacy.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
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
    INSERT INTO terminals VALUES ('legacy', '/p', '/p', NULL, NULL, 'primary', 'zsh', '/p', 'RUNNING', 1, NULL, NULL, NULL, 123, NULL, NULL, 9, 1);
    INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES ('legacy', 1, 'echo kept', 123);
    PRAGMA user_version = 1;
  `);
  legacy.close();
  let registry = new Registry(file);
  assert.equal(registry.get("legacy")!.latest_seq, 9);
  assert.equal(registry.get("legacy")!.output_complete, null, "old workers have unknown completeness");
  assert.equal(registry.lastCommand("legacy", 1), "echo kept");
  const state = new TerminalStateMachine(registry);
  assert.equal(state.markExited("legacy", 2, 0, "worker_exit"), false, "stale generation cannot change results");
  assert.equal(state.markExited("legacy", 1, null, "worker_exit", { exit_signal: 9, termination_reason: "signal", output_complete: false, unpersisted_bytes: 27 }), true);
  registry.close();
  registry = new Registry(file); // Repeated startup must not repeat ALTER TABLE.
  const row = registry.get("legacy")!;
  assert.equal(row.status, "EXITED");
  assert.equal(row.exit_code, null);
  assert.equal(row.exit_signal, 9);
  assert.equal(row.output_complete, 0);
  assert.equal(row.unpersisted_bytes, 27);
  registry.close();
  const disk = new DatabaseSync(file);
  const generation = disk.prepare("SELECT * FROM terminal_generations").get()!;
  assert.equal(generation.exit_code, null);
  assert.equal(generation.exit_signal, 9);
  assert.equal(generation.termination_reason, "signal");
  assert.equal(generation.unpersisted_bytes, 27);
  assert.equal(generation.command, "echo kept");
  assert.equal(disk.prepare("PRAGMA user_version").get()!.user_version, 3);
  disk.close();
});

test("worker loss records an unknown exit and incomplete output for its generation", () => {
  const file = path.join(home, "lost.sqlite");
  const registry = new Registry(file);
  registry.insert({ id: "lost", project_root: home, project_root_key: home, worktree_root: null, git_common_dir: null, name: "lost", shell: "zsh", cwd: home, status: "RUNNING", generation: 1, pid: null, pid_started_at: null, worker_pid: null, created_at: 123, last_output_at: null, exit_code: null, latest_seq: 0, oldest_seq: 1 }, null);
  assert.equal(new TerminalStateMachine(registry).markLost("lost"), true);
  const row = registry.get("lost")!;
  assert.equal(row.exit_code, null);
  assert.equal(row.termination_reason, "worker_lost");
  assert.equal(row.output_complete, 0);
  assert.equal(row.unpersisted_bytes, null);
  registry.close();
  const disk = new DatabaseSync(file);
  const generation = disk.prepare("SELECT * FROM terminal_generations").get()!;
  assert.equal(generation.termination_reason, "worker_lost");
  assert.equal(generation.output_complete, 0);
  assert.ok(Number(generation.ended_at) > 0);
  disk.close();
});

test("schema 3 drops the never-written generation columns and survives an older daemon's version number", () => {
  const file = path.join(home, "schema3.sqlite");
  const legacy = new DatabaseSync(file);
  legacy.exec(`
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
    INSERT INTO terminal_generations (terminal_id, generation, command, started_at) VALUES ('kept', 1, 'echo kept', 5);
    PRAGMA user_version = 2;
  `);
  legacy.close();
  const columns = (table: string) => {
    const db = new DatabaseSync(file);
    try { return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name); }
    finally { db.close(); }
  };
  let registry = new Registry(file);
  assert.equal(registry.schemaVersion(), 3);
  assert.equal(registry.lastCommand("kept", 1), "echo kept");
  registry.close();
  assert.ok(!columns("terminal_generations").includes("log_path"));
  assert.ok(!columns("terminal_generations").includes("screen_checkpoint_path"));
  assert.ok(columns("terminals").includes("worker_started_at"));
  // An older build reopens the file and writes its own version back.
  const older = new DatabaseSync(file);
  older.exec("PRAGMA user_version = 2");
  older.close();
  registry = new Registry(file);
  assert.equal(registry.schemaVersion(), 3);
  registry.close();
});
