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

test("shell integration scripts match the golden files both workers are held to", async () => {
  const fs = await import("node:fs");
  const { executionScript, integrationScript } = await import("../../packages/command-runs/shell.js");
  const fixture = (name: string) => fs.readFileSync(new URL(`../fixtures/shell-integration/${name}`, import.meta.url), "utf8");
  const dir = "/tmp/tb state/it's/1";
  const nonce = "5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31";
  assert.equal(integrationScript(dir, nonce, "zsh"), fixture("zsh-integration.sh"));
  assert.equal(integrationScript(dir, nonce, "bash"), fixture("bash-integration.sh"));
  assert.equal(executionScript(dir, "run-1", "zsh"), fixture("posix-execution.sh"));
  assert.equal(executionScript(dir, "run-1", "bash"), fixture("posix-execution.sh"));
});
