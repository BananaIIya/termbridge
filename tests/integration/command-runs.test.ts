import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import type { CommandRun } from "../../packages/command-runs/index.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-command-runs-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { normalizePath } = await import("../../packages/security/index.js");
const { readSavedRun } = await import("../../packages/command-runs/index.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(home, { recursive: true, force: true }));

async function setup() {
  const registry = new Registry(path.join(home, randomUUID() + ".sqlite"));
  const sessions = new SessionManager(registry);
  cleanups.push(async () => { await sessions.disposeAll(); registry.close(); });
  const created = await sessions.create({ name: randomUUID(), projectRoot: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  async function start(command: string) {
    const run: CommandRun = { run_id: randomUUID(), operation_id: randomUUID(), terminal_id: id, generation: 1, command, status: "QUEUED", created_at: Date.now(), started_at: null, ended_at: null, cwd_start: null, cwd_end: null, exit_code: null, reason: null, start_seq: 1, end_seq: null };
    registry.activity.reserveRun(normalizePath(home).key, run);
    const accepted = await sessions.runCommand({ id, generation: 1, projectRoot: home, run });
    return { run, accepted };
  }
  async function finish(run: CommandRun) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const saved = readSavedRun(id, 1, run.run_id);
      if (saved) registry.activity.updateRun(saved);
      if (!["QUEUED", "RUNNING"].includes(registry.activity.run(run.run_id)!.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const result = registry.activity.run(run.run_id)!;
    assert.equal(result.status, "COMPLETED", JSON.stringify(result));
    return result;
  }
  return { registry, sessions, id, start, finish };
}

for (const shell of process.platform === "win32" ? ["powershell"] : ["zsh", "bash"]) test(`${shell} tracked commands preserve exit status, Unicode and real cwd`, async () => {
  const previous = process.env.TERMBRIDGE_SHELL;
  if (process.platform !== "win32") process.env.TERMBRIDGE_SHELL = `/bin/${shell}`;
  try {
    const h = await setup();
    const first = await h.start(joinedOutput("命令", "完成") + (process.platform === "win32" ? "; Set-Location ..; Write-Error 'expected failure'" : "; cd ..; false"));
    assert.equal(first.accepted.ok, true, JSON.stringify(first.accepted));
    const result = await h.finish(first.run);
    assert.equal(result.exit_code, 1);
    assert.equal(fs.realpathSync(result.cwd_start!), fs.realpathSync(home));
    assert.equal(fs.realpathSync(result.cwd_end!), fs.realpathSync(path.dirname(home)));
    assert.ok(result.started_at && result.ended_at! >= result.started_at);
    const second = await h.start(joinedOutput("第二", "次"));
    assert.equal(second.accepted.ok, true, JSON.stringify(second.accepted));
    assert.equal((await h.finish(second.run)).exit_code, 0);
    assert.equal(readSavedRun(h.id, 1, second.run.run_id)!.status, "COMPLETED");
    const repeated = await h.sessions.runCommand({ id: h.id, generation: 1, projectRoot: home, run: second.run });
    assert.equal(repeated.run!.ended_at, readSavedRun(h.id, 1, second.run.run_id)!.ended_at);
  } finally { if (previous === undefined) delete process.env.TERMBRIDGE_SHELL; else process.env.TERMBRIDGE_SHELL = previous; }
});

test("a running command rejects another run and Ctrl+C records completion", { timeout: 20000 }, async () => {
  const h = await setup();
  const first = await h.start(process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60");
  assert.equal(first.accepted.ok, true);
  const started = Date.now() + 5000;
  while (Date.now() < started) {
    const saved = readSavedRun(h.id, 1, first.run.run_id);
    if (saved) h.registry.activity.updateRun(saved);
    if (h.registry.activity.run(first.run.run_id)!.status !== "QUEUED") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(h.registry.activity.run(first.run.run_id)!.status, "RUNNING", "Ctrl+C is only meaningful once the tracked command has started");
  const next = await h.start("echo must-not-execute");
  assert.equal(next.accepted.code, "RUN_BUSY");
  await h.sessions.stop({ id: h.id, generation: 1, projectRoot: home });
  const result = await h.finish(first.run);
  assert.notEqual(result.exit_code, 0);
  assert.notEqual(h.registry.get(h.id)!.status, "EXITED");
});

test("soft stop on a queued run settles and does not leak RUN_BUSY", { timeout: 20000 }, async () => {
  const h = await setup();
  const first = await h.start("sleep 60");
  assert.equal(first.accepted.ok, true);
  await h.sessions.stop({ id: h.id, generation: 1, projectRoot: home });
  const deadline = Date.now() + 5000;
  let status = h.registry.activity.run(first.run.run_id)!.status;
  while (Date.now() < deadline && ["QUEUED", "RUNNING"].includes(status)) {
    const saved = readSavedRun(h.id, 1, first.run.run_id);
    if (saved) h.registry.activity.updateRun(saved);
    status = h.registry.activity.run(first.run.run_id)!.status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.notEqual(status, "QUEUED", `soft stop left the run ${status}; it must not stay QUEUED`);
  const next = await h.start("printf ok");
  assert.equal(next.accepted.ok, true, next.accepted.message);
  assert.notEqual(next.accepted.code, "RUN_BUSY");
  await h.finish(next.run);
});

test("zsh prompt hooks still execute after a failed tracked command", { skip: process.platform === "win32" }, async () => {
  const old = process.env.TERMBRIDGE_SHELL; process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  try {
    const h = await setup();
    const prepared = await h.start("__tb_test_hook() { printf '%s%s\\n' 'CUSTOM_' 'HOOK'; }; precmd_functions+=(__tb_test_hook)");
    await h.finish(prepared.run);
    const failed = await h.start("false"); assert.equal((await h.finish(failed.run)).exit_code, 1);
    const deadline = Date.now() + 3000;
    const { OutputStore } = await import("../../packages/output-store/index.js");
    const store = OutputStore.open(h.id, 1)!;
    try {
      let hits = [];
      do { hits = await store.search({ query: "CUSTOM_HOOK", maxHits: 10 }); if (hits.length >= 2) break; await new Promise(r => setTimeout(r, 75)); } while (Date.now() < deadline);
      assert.ok(hits.length >= 2, "Custom hook should run after setup and after failure");
    } finally { store.close(); }
  } finally { if (old === undefined) delete process.env.TERMBRIDGE_SHELL; else process.env.TERMBRIDGE_SHELL = old; }
});

test("a command exiting its shell preserves the exit code without inventing a final cwd", async () => {
  const h = await setup();
  const first = await h.start(process.platform === "win32" ? "Set-Location ..; exit 13" : "cd ..; exit 13");
  assert.equal(first.accepted.ok, true, JSON.stringify(first.accepted));
  const result = await h.finish(first.run);
  assert.equal(result.exit_code, 13); assert.equal(result.cwd_end, null);
});
