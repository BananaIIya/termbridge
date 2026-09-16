import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { after, before, test } from "node:test";
import { outputCommand } from "../helpers/shell.js";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-review-fixes-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { buildDoctor } = await import("../../apps/daemon/doctor.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { OutputStore } = await import("../../packages/output-store/index.js");
const { DEFAULT_CONFIG, saveConfig } = await import("../../packages/config/index.js");
const { pipeNameForUser } = await import("../../packages/state-paths/index.js");
const { writePidFile } = await import("../../packages/fs-safe/index.js");
const { normalizePath } = await import("../../packages/project-scope/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
let registry: InstanceType<typeof Registry>; let sessions: InstanceType<typeof SessionManager>; let ipc: InstanceType<typeof IpcServer>;
before(async () => {
  saveConfig({ ...structuredClone(DEFAULT_CONFIG), terminal: { ...DEFAULT_CONFIG.terminal, max_total: 1 } });
  registry = new Registry(); sessions = new SessionManager(registry); ipc = new IpcServer(registry, sessions);
  await ipc.listen(pipeNameForUser()); writePidFile({ pid: process.pid, startedAt: Date.now(), pipe: pipeNameForUser() });
});
after(async () => { await sessions.disposeAll(); killHomeWorkers(); await ipc.close(); registry.close(); });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function cli(args: string[]): Promise<{ code: number | null; result: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("apps/cli/main.ts"), ...args], { cwd: home, env: process.env });
    let out = ""; let err = "";
    child.stdout.on("data", (x) => { out += x; }); child.stderr.on("data", (x) => { err += x; });
    child.on("error", reject); child.on("exit", (code) => { try { resolve({ code, result: JSON.parse(out) }); } catch { reject(Error(out + err)); } });
  });
}

test("CLI resolves relative cwd in its process, releases disconnected leases, and reports failures", async () => {
  fs.mkdirSync(path.join(home, "sub"));
  const created = await cli(["create", "--name", "cli", "--project", ".", "--cwd", "sub"]);
  assert.equal(created.code, 0); assert.equal(created.result.terminal.cwd, normalizePath(path.join(home, "sub")).display);
  const id = created.result.terminal.id;
  for (const word of ["ONE", "TWO"]) {
    const sent = await cli(["send", "--id", id, "--generation", "1", "--text", outputCommand(word)]);
    assert.equal(sent.code, 0); assert.equal(sent.result.ok, true, sent.result.message);
  }
  const inspected = await cli(["inspect", "--name", "cli", "--project", "."]);
  assert.equal(inspected.code, 0); assert.equal(inspected.result.terminal.id, id);
  const failed = await cli(["send", "--id", "missing", "--generation", "1", "--text", "ignored"]);
  assert.equal(failed.code, 1); assert.equal(failed.result.ok, false);
  assert.equal((await cli(["delete", "--id", id, "--generation", "1"])).code, 0);
});

test("respawning a stopped terminal cannot bypass max_total", async () => {
  const client = new DaemonClient();
  try {
    const a = await client.request<any>("terminal.create", { name: "a", project_root: home });
    assert.equal(a.ok, true, a.message);
    assert.equal((await client.request("terminal.stop", { id: a.terminal.id, generation: 1, force: true, project_root: home })).ok, true);
    const b = await client.request<any>("terminal.create", { name: "b", project_root: home });
    assert.equal(b.ok, true, b.message);
    const denied = await client.request("terminal.create", { name: "a", project_root: home });
    assert.equal(denied.code, "TERMINAL_LIMIT"); assert.equal(registry.listActive().length, 1);
    await client.request("terminal.delete", { generation: 1, id: b.terminal.id, project_root: home });
    const revived = await client.request<any>("terminal.create", { name: "a", project_root: home });
    assert.equal(revived.ok, true, revived.message); assert.equal(revived.terminal.generation, 2);
    assert.equal((await client.request("terminal.delete", { generation: 2, id: a.terminal.id, project_root: home })).ok, true);
  } finally { client.close(); }
});

test("ambiguous PTY input is delivered once and never replayed", async () => {
  const manager = sessions as any; const workers = manager.workers; const old = workers.handleConnectionLost;
  let sends = 0; workers.handleConnectionLost = async () => {};
  workers.live.set("ambiguous", { worker: { call: async () => { sends++; throw Error("ack lost after delivery"); } } });
  try {
    await assert.rejects(manager.writeLive("ambiguous", "non-idempotent", true), (e: any) => e.code === "INPUT_UNCONFIRMED");
    assert.equal(sends, 1);
  } finally { workers.live.delete("ambiguous"); workers.handleConnectionLost = old; }
});

function row(id: string, project: string, status = "LOST") {
  return { id, project_root: project, project_root_key: normalizePath(project).key, worktree_root: null, git_common_dir: null, name: id, shell: "zsh", cwd: project, status, generation: 1, pid: null, pid_started_at: null, worker_pid: null, created_at: Date.now(), last_output_at: null, exit_code: null, latest_seq: 0, oldest_seq: 1 };
}

test("doctor recovery and lifecycle diagnostics use the same project scope", async () => {
  const a = path.join(home, "project-a"); const b = path.join(home, "project-b");
  registry.insert(row("foreign", b) as any, "SYNTHETIC_PRIVATE_B");
  const stub = { list: async () => ({ ok: true, terminals: [] }), workerHealth: async () => [], stateTransitions: () => [{ id: "foreign" }] } as any;
  const denied = await buildDoctor(a, registry, stub, true);
  assert.doesNotMatch(JSON.stringify(denied), /SYNTHETIC_PRIVATE_B|foreign/);
  registry.insert(row("local", a) as any, "LEGITIMATE_A");
  const allowed = await buildDoctor(a, registry, stub, true);
  assert.match(JSON.stringify(allowed.recoveries), /LEGITIMATE_A/); assert.doesNotMatch(JSON.stringify(allowed), /SYNTHETIC_PRIVATE_B/);
});

test("wait scans all existing pages including partial event cursors", async () => {
  const store = new OutputStore({ terminalId: "backlog", generation: 1 });
  for (let i = 0; i < 5; i++) await store.appendAsync(Buffer.from("x".repeat(48000) + (i === 4 ? "READY_MARKER" : "") + "\n"));
  registry.insert({ ...row("backlog", home, "RUNNING"), latest_seq: 5 } as any, null);
  let reads = 0; const manager = sessions as any;
  manager.workers.live.set("backlog", { worker: { call: async (_method: string, params: any) => {
    reads++; const slice = store.read({ fromSeq: params.from_seq, fromOffset: params.from_offset, maxBytes: params.max_bytes, maxLines: params.max_lines });
    return { ...slice, events: slice.events.map((e) => ({ seq: e.seq, ts: e.ts, b64: e.bytes.toString("base64") })) };
  } } });
  try {
    const result = await sessions.wait({ projectRoot: home, cursor: "tb1:backlog:1:1", pattern: "READY_MARKER", timeoutMs: 500 });
    assert.equal(result.ok, true, result.message); assert.ok(reads >= 4);
  } finally { manager.workers.live.delete("backlog"); manager.states.markExited("backlog", 1, 0, "worker_exit"); await store.closeAsync(); }
  await pause(1);
});

test("wait wakes on compact output notifications and removes its listener", async () => {
  const store = new OutputStore({ terminalId: "event-wait", generation: 1 });
  registry.insert(row("event-wait", home, "RUNNING") as any, null);
  const manager = sessions as any; let reads = 0;
  manager.workers.live.set("event-wait", { worker: { call: async (_method: string, params: any) => {
    reads++;
    const slice = store.read({ fromSeq: params.from_seq, fromOffset: params.from_offset, maxBytes: params.max_bytes, maxLines: params.max_lines });
    return { ...slice, events: slice.events.map((e) => ({ seq: e.seq, ts: e.ts, b64: e.bytes.toString("base64") })) };
  } } });
  try {
    const waiting = sessions.wait({ projectRoot: home, cursor: "tb1:event-wait:1:1", pattern: "READY", timeoutMs: 1000 });
    while (!manager.outputWaiters.has("event-wait")) await pause(1);
    await store.appendAsync(Buffer.from("READY\n"));
    manager.noteOutput("event-wait", store.durableSeq);
    const result = await waiting;
    assert.equal(result.ok, true, result.message);
    assert.equal(reads, 2);
    assert.equal(manager.outputWaiters.has("event-wait"), false);
    // A notification that precedes subscription must also avoid a missed wakeup.
    await manager.waitForOutput("event-wait", 1, 1000);
    assert.equal(manager.outputWaiters.has("event-wait"), false);
  } finally {
    manager.workers.live.delete("event-wait"); manager.flushSeq("event-wait");
    manager.states.markExited("event-wait", 1, 0, "worker_exit"); await store.closeAsync();
  }
});
