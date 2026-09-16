import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-state-"));
process.env.TERMBRIDGE_HOME = home;
after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

const { Registry } = await import("../../apps/daemon/registry.js");
const { TerminalStateMachine } = await import("../../apps/daemon/terminal-state.js");
const { TerminalStatus } = await import("../../packages/protocol/index.js");

function freshRow(id: string) {
  return {
    id,
    project_root: "D:/p",
    project_root_key: "d:/p",
    worktree_root: null,
    git_common_dir: null,
    name: `n-${id}`,
    shell: "powershell",
    cwd: "D:/p",
    status: TerminalStatus.RUNNING as const,
    generation: 1,
    pid: 4242,
    pid_started_at: null,
    worker_pid: 4243,
    created_at: Date.now(),
    last_output_at: null,
    exit_code: null,
    latest_seq: 0,
    oldest_seq: 1
  };
}

test("illegal transitions are rejected instead of overwriting", () => {
  const registry = new Registry(path.join(home, "a.db"));
  registry.insert(freshRow("t1"), null);
  const machine = new TerminalStateMachine(registry);

  // RUNNING → DETACHED is legal (pipe lost, worker alive).
  assert.equal(machine.markConnectionLost("t1"), true);
  assert.equal(registry.get("t1")!.status, TerminalStatus.DETACHED);

  // DETACHED → RUNNING via readopt is legal.
  assert.equal(machine.markReadopted("t1"), true);
  assert.equal(registry.get("t1")!.status, TerminalStatus.RUNNING);

  // RUNNING → EXITED is legal.
  assert.equal(machine.markExited("t1", 1, 0, "worker_exit"), true);
  assert.equal(registry.get("t1")!.status, TerminalStatus.EXITED);

  // EXITED → DETACHED must be rejected: a racing connection-lost path cannot
  // resurrect a dead terminal.
  assert.equal(machine.markConnectionLost("t1"), false);
  assert.equal(machine.markDetached("t1"), false);
  assert.equal(registry.get("t1")!.status, TerminalStatus.EXITED);

  // LOST rows equally refuse to become DETACHED.
  registry.insert(freshRow("t2"), null);
  assert.equal(machine.markLost("t2"), true);
  assert.equal(machine.markConnectionLost("t2"), false);
  assert.equal(registry.get("t2")!.status, TerminalStatus.LOST);
  registry.close();
});

test("transitions are recorded with monotonic revisions", () => {
  const registry = new Registry(path.join(home, "b.db"));
  registry.insert(freshRow("t3"), null);
  const machine = new TerminalStateMachine(registry);
  machine.markConnectionLost("t3");
  machine.markReadopted("t3");
  machine.markConnectionLost("t3");
  const history = machine.recentTransitions(10).filter((entry) => entry.id === "t3");
  assert.equal(history.length, 3);
  assert.deepEqual(
    history.map((entry) => `${entry.from}->${entry.to}`),
    ["RUNNING->DETACHED", "DETACHED->RUNNING", "RUNNING->DETACHED"]
  );
  assert.deepEqual(
    history.map((entry) => entry.revision),
    [1, 2, 3]
  );
  registry.close();
});

test("synchronized serializes concurrent sections per terminal", async () => {
  const registry = new Registry(path.join(home, "c.db"));
  registry.insert(freshRow("t4"), null);
  const machine = new TerminalStateMachine(registry);
  const order: string[] = [];
  const work = (label: string, ms: number) =>
    machine.synchronized("t4", async () => {
      order.push(`${label}:start`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      order.push(`${label}:end`);
    });
  await Promise.all([work("a", 60), work("b", 10), work("c", 5)]);
  // Sections on the same terminal never interleave.
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end", "c:start", "c:end"]);
  registry.close();
});

test("nested synchronized on the same terminal does not deadlock", async () => {
  const registry = new Registry(path.join(home, "d.db"));
  registry.insert(freshRow("t5"), null);
  const machine = new TerminalStateMachine(registry);
  const order: string[] = [];
  await machine.synchronized("t5", async () => {
    order.push("outer:start");
    await machine.synchronized("t5", async () => {
      order.push("inner");
    });
    order.push("outer:end");
  });
  assert.deepEqual(order, ["outer:start", "inner", "outer:end"]);
  registry.close();
});

test("the state machine is the only writer of terminal status", () => {
  const registry = new Registry(path.join(home, "only-writer.db"));
  registry.insert(freshRow("t-only"), null);
  assert.throws(() => registry.update("t-only", { status: TerminalStatus.EXITED } as never), /TerminalStateMachine/);
  // Outside the registry itself, only terminal-state.ts may change a status.
  const root = path.resolve(import.meta.dirname, "../..");
  const offenders: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith(".ts") && !/registry\.ts$|terminal-state\.ts$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/\.transitionStatus\(|registry\.insert\(|registry\.recordGenerationEnd\(/.test(text)) offenders.push(path.relative(root, full));
      }
    }
  };
  visit(path.join(root, "apps"));
  visit(path.join(root, "packages"));
  assert.deepEqual(offenders, []);
  registry.close();
});
