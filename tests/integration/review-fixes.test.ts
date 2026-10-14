import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { joinedOutput, outputCommand } from "../helpers/shell.js";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

// Two daemons: `home` runs with terminal.max_total = 1 for the limit tests; `scoped`
// has room for several terminals across two projects (doctor scope, wait tests).
const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-review-fixes-"));
const home = path.join(base, "limited"); fs.mkdirSync(home);
const scoped = path.join(base, "scoped"); fs.mkdirSync(scoped);
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { DEFAULT_CONFIG, saveConfig } = await import("../../packages/config/index.js");
const { normalizePath } = await import("../../packages/project-scope/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Client = InstanceType<typeof DaemonClient>;
const daemons: Array<{ home: string; daemon: DaemonProcess; client: Client }> = [];
let client: Client; let scopedClient: Client;

/** The config must be on disk before the daemon starts; DaemonClient binds the
 *  socket/token of whatever TERMBRIDGE_HOME is current when constructed. */
async function startHome(target: string, maxTotal: number): Promise<Client> {
  process.env.TERMBRIDGE_HOME = target;
  saveConfig({ ...structuredClone(DEFAULT_CONFIG), terminal: { ...DEFAULT_CONFIG.terminal, max_total: maxTotal } });
  const daemon = await startDaemon(target);
  const started = new DaemonClient();
  daemons.push({ home: target, daemon, client: started });
  return started;
}

before(async () => {
  client = await startHome(home, 1);
  scopedClient = await startHome(scoped, 4);
});
after(async () => {
  while (daemons.length) {
    const entry = daemons.pop()!;
    process.env.TERMBRIDGE_HOME = entry.home;
    entry.client.close();
    try { await stopDaemon(entry.daemon); } finally { killHomeWorkers(); }
  }
  process.env.TERMBRIDGE_HOME = base;
  fs.rmSync(base, { recursive: true, force: true });
});
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function cli(args: string[]): Promise<{ code: number | null; result: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("apps/cli/main.ts"), ...args], { cwd: home, env: { ...process.env, TERMBRIDGE_HOME: home } });
    let out = ""; let err = "";
    child.stdout.on("data", (x) => { out += x; }); child.stderr.on("data", (x) => { err += x; });
    child.on("error", reject); child.on("exit", (code) => { try { resolve({ code, result: JSON.parse(out) }); } catch { reject(Error(out + err)); } });
  });
}
type Row = { id: string; status: string; reachable: boolean; generation: number };
async function rows(via: Client, project: string): Promise<Row[]> {
  // terminal.list answers NO_MANAGED_TERMINAL (ok:false, terminals: []) for an empty project.
  return ((await via.request<any>("terminal.list", { project_root: project })).terminals ?? []) as Row[];
}
async function untilStatus(via: Client, project: string, id: string, status: string, timeoutMs = 15000): Promise<Row> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = (await rows(via, project)).find((entry) => entry.id === id);
    if (row?.status === status) return row;
    if (Date.now() >= deadline) assert.fail(`terminal ${id} did not reach ${status}: ${JSON.stringify(row)}`);
    await pause(200);
  }
}
async function createIn(via: Client, project: string, name: string): Promise<string> {
  fs.mkdirSync(project, { recursive: true });
  const created = await via.request<any>("terminal.create", { name, project_root: project });
  assert.equal(created.ok, true, created.message);
  return created.terminal.id as string;
}
async function runToCompletion(via: Client, project: string, id: string, command: string): Promise<void> {
  const started = await via.request<any>("terminal.run", { id, generation: 1, command, operation_id: randomUUID(), project_root: project });
  assert.equal(started.ok, true, JSON.stringify(started));
  const done = await via.request<any>("terminal.wait_run", { run_id: started.run.run_id, timeout_ms: 15000, project_root: project }, 20000);
  assert.equal(done.finished, true, JSON.stringify(done));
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
  const a = await client.request<any>("terminal.create", { name: "a", project_root: home });
  assert.equal(a.ok, true, a.message);
  assert.equal((await client.request("terminal.stop", { id: a.terminal.id, generation: 1, force: true, project_root: home })).ok, true);
  const b = await client.request<any>("terminal.create", { name: "b", project_root: home });
  assert.equal(b.ok, true, b.message);
  const denied = await client.request("terminal.create", { name: "a", project_root: home });
  assert.equal(denied.code, "TERMINAL_LIMIT");
  assert.equal((await rows(client, home)).filter((row) => row.status === "RUNNING" || row.status === "DETACHED").length, 1);
  await client.request("terminal.delete", { generation: 1, id: b.terminal.id, project_root: home });
  const revived = await client.request<any>("terminal.create", { name: "a", project_root: home });
  assert.equal(revived.ok, true, revived.message); assert.equal(revived.terminal.generation, 2);
  assert.equal((await client.request("terminal.delete", { generation: 2, id: a.terminal.id, project_root: home })).ok, true);
});

/** A terminal created with `command` whose worker is then SIGKILLed: the daemon
 *  marks it LOST and doctor suggests pruning the record. */
async function loseAfter(via: Client, project: string, name: string, command: string, marker: string): Promise<string> {
  fs.mkdirSync(project, { recursive: true });
  const created = await via.request<any>("terminal.create", { name, command, project_root: project });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal.id as string;
  const printed = await via.request<any>("terminal.wait", { cursor: `tb1:${id}:1:1`, pattern: marker, timeout_ms: 10000, project_root: project }, 15000);
  assert.equal(printed.ok, true, printed.message);
  const meta = readWorkerMeta(id);
  assert.ok(meta, `worker meta for ${id}`);
  process.kill(meta.pid, "SIGKILL");
  await untilStatus(via, project, id, "LOST");
  return id;
}

test("doctor recovery and lifecycle diagnostics use the same project scope", { timeout: 60000 }, async () => {
  const a = path.join(scoped, "project-a"); const b = path.join(scoped, "project-b");
  const foreign = await loseAfter(scopedClient, b, "foreign", outputCommand("SYNTHETIC_PRIVATE_B"), "SYNTHETIC_PRIVATE_B");
  const denied = await scopedClient.request<any>("terminal.doctor", { project_root: a });
  assert.doesNotMatch(JSON.stringify(denied), /SYNTHETIC_PRIVATE_B/);
  assert.ok(!JSON.stringify(denied).includes(foreign), `doctor for A leaked B's terminal: ${JSON.stringify(denied)}`);
  const local = await loseAfter(scopedClient, a, "local", outputCommand("LEGITIMATE_A"), "LEGITIMATE_A");
  const allowed = await scopedClient.request<any>("terminal.doctor", { project_root: a });
  assert.ok(allowed.recoveries.some((recovery: any) => recovery.action === "prune" && recovery.tool === "terminal_prune"), JSON.stringify(allowed.recoveries));
  assert.doesNotMatch(JSON.stringify(allowed), /SYNTHETIC_PRIVATE_B/);
  assert.ok(!JSON.stringify(allowed).includes(foreign), `doctor for A leaked B's terminal: ${JSON.stringify(allowed)}`);
  const pruned = await scopedClient.request<any>("terminal.prune", { project_root: a, keep_logs: true });
  assert.deepEqual(pruned.removed.map((row: any) => row.id), [local], "prune stays inside project A");
  const history = await scopedClient.request<any>("terminal.history", { id: local, project_root: a });
  assert.equal(history.ok, true, "kept logs stay readable after prune");
  const healed = await scopedClient.request<any>("terminal.doctor", { project_root: a });
  assert.ok(!healed.findings.some((finding: any) => finding.id === "lost_terminals"), JSON.stringify(healed.findings));
  const stillLost = await scopedClient.request<any>("terminal.doctor", { project_root: b });
  assert.ok(stillLost.findings.some((finding: any) => finding.id === "lost_terminals"), "B's record is untouched");
});

test("wait scans all existing pages including partial event cursors", { timeout: 60000 }, async () => {
  const project = path.join(scoped, "backlog");
  const id = await createIn(scopedClient, project, "backlog");
  // ~240 KB over several journal pages; the marker sits in the middle, so a
  // wait that only looked at the tail page could never find it.
  const line = "head -c 48000 /dev/zero | tr '\\0' x; echo";
  const command = `for i in 1 2; do ${line}; done; ${joinedOutput("READY_", "MARKER")}; for i in 1 2 3; do ${line}; done`;
  await runToCompletion(scopedClient, project, id, command);
  const result = await scopedClient.request<any>("terminal.wait", { cursor: `tb1:${id}:1:1`, pattern: "READY_MARKER", timeout_ms: 500, project_root: project }, 10000);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.matched, true, JSON.stringify(result));
  // The three padding lines after the marker are still unread from the match cursor.
  const remaining = await scopedClient.request<any>("terminal.read", { cursor: result.next_cursor, format: "plain", max_bytes: 65536, max_lines: 2000, project_root: project });
  assert.equal(remaining.ok, true, remaining.message);
  assert.match(String(remaining.content ?? ""), /x{1000}/, `wait should stop at the match, not the tail: ${result.next_cursor}`);
  await scopedClient.request("terminal.stop", { id, generation: 1, force: true, project_root: project });
});

test("wait wakes on compact output notifications", { timeout: 30000 }, async () => {
  const project = path.join(scoped, "event-wait");
  const id = await createIn(scopedClient, project, "event-wait");
  const startedAt = Date.now();
  const waiting = scopedClient.request<any>("terminal.wait", { id, pattern: "READY", timeout_ms: 5000, project_root: project }, 10000);
  await pause(200);
  const sent = await scopedClient.request<any>("terminal.send", { id, generation: 1, text: joinedOutput("RE", "ADY"), submit: true, project_root: project });
  assert.equal(sent.ok, true, sent.message);
  const result = await waiting;
  const elapsed = Date.now() - startedAt;
  assert.equal(result.ok, true, result.message);
  assert.equal(result.matched, true, JSON.stringify(result));
  assert.ok(elapsed < 3000, `wait took ${elapsed}ms; it should wake on the output notification, not on its timeout`);
  await scopedClient.request("terminal.stop", { id, generation: 1, force: true, project_root: project });
});
