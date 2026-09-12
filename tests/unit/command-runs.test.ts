import assert from "node:assert/strict";
import { test } from "node:test";

import { preferRunSnapshot, runFinished, type CommandRun } from "../../packages/command-runs/index.js";

function run(status: CommandRun["status"], extra: Partial<CommandRun> = {}): CommandRun {
  return {
    run_id: "r1",
    operation_id: "op",
    terminal_id: "t1",
    generation: 1,
    command: "true",
    status,
    created_at: 1,
    started_at: null,
    ended_at: status === "COMPLETED" ? 2 : null,
    cwd_start: null,
    cwd_end: null,
    exit_code: status === "COMPLETED" ? 0 : null,
    reason: null,
    start_seq: 1,
    end_seq: status === "COMPLETED" ? 2 : null,
    ...extra
  };
}

test("preferRunSnapshot keeps a finished memory row over a stale unfinished sidecar", () => {
  const memory = run("COMPLETED");
  const disk = run("QUEUED");
  assert.equal(preferRunSnapshot(memory, disk), memory);
  assert.equal(preferRunSnapshot(memory, null), memory);
  assert.equal(preferRunSnapshot(run("QUEUED"), run("RUNNING")).status, "RUNNING");
  assert.equal(preferRunSnapshot(run("RUNNING"), run("COMPLETED")).status, "COMPLETED");
  assert.equal(runFinished(memory), true);
  assert.equal(runFinished(disk), false);
});
