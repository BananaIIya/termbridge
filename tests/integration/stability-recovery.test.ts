import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import pty from "node-pty";
import { after, afterEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-stability-recovery-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { IpcSession } = await import("../../packages/ipc-client/index.js");
const { FrameParser, encodeFrame } = await import("../../packages/protocol/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { readWorkerMeta, removeWorkerMeta, writeWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { pipeNameForUser } = await import("../../packages/state-paths/index.js");
const { writePidFile } = await import("../../packages/fs-safe/index.js");
const { processStartTime } = await import("../../packages/process-control/index.js");
const { readTerminalExit } = await import("../../packages/output-store/exit.js");
const cleanups: Array<() => void | Promise<void>> = [];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean, message: string, ms = 10000) {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(25);
  assert.ok(check(), message);
}
function harness() {
  const registry = new Registry(path.join(home, `${randomUUID()}.sqlite`));
  const sessions = new SessionManager(registry);
  cleanups.push(async () => { await sessions.disposeAll(); registry.close(); });
  return { registry, sessions };
}
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("startup preserves a stalled worker and readopts the same generation", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const { registry, sessions } = harness();
  const created = await sessions.create({ name: "stalled", projectRoot: home });
  assert.equal(created.ok, true);
  const id = created.terminal!.id, meta = readWorkerMeta(id)!;
  sessions.disconnectAll();
  clearInterval(sessions.workers.heartbeat);
  process.kill(meta.pid, "SIGSTOP");
  try {
    assert.equal(await sessions.recover(), 0);
    assert.equal(registry.get(id)!.status, "DETACHED");
    assert.equal(processExists(meta.pid), true);
    assert.equal(processExists(meta.ptyPid!), true);
  } finally { process.kill(meta.pid, "SIGCONT"); }
  assert.equal(await sessions.recover(), 1);
  assert.equal(readWorkerMeta(id)!.pid, meta.pid);
  assert.equal(registry.get(id)!.generation, 1);
  const waiting = sessions.wait({ id, projectRoot: home, pattern: `TB_RESUMED_${id}`, timeoutMs: 5000 });
  assert.equal((await sessions.send({ id, generation: 1, text: joinedOutput("TB_RESUMED_", id), submit: true })).ok, true);
  const matched = await waiting;
  assert.equal(matched.matched, true, "output must resume");
});

test("missing metadata does not kill the worker identified in the registry", async () => {
  const { registry, sessions } = harness();
  const result = await sessions.create({ name: "missing-meta", projectRoot: home });
  assert.equal(result.ok, true);
  const id = result.terminal!.id, meta = readWorkerMeta(id)!;
  sessions.disconnectAll(); removeWorkerMeta(id);
  try {
    await sessions.recover();
    assert.equal(registry.get(id)!.status, "DETACHED");
    assert.equal(processExists(meta.pid), true);
    assert.equal(processExists(meta.ptyPid!), true);
  } finally { writeWorkerMeta(meta); }
  assert.equal(await sessions.recover(), 1);
});

for (const failPing of [1, 2]) test(`failed adoption ping ${failPing} releases every socket and tentative live entry`, async () => {
  const { sessions } = harness();
  const pipe = process.platform === "win32" ? `\\\\.\\pipe\\tb-adopt-${randomUUID()}` : path.join(home, `ping-${failPing}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    const parser = new FrameParser(); let pings = 0;
    socket.on("data", data => {
      for (const req of parser.push(data) as any[]) {
        pings++;
        socket.write(encodeFrame(pings === failPing
          ? { jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "handshake failed" } }
          : { jsonrpc: "2.0", id: req.id, result: { ok: true, pid: 99999999, worker_started_at: null, generation: 1, durable_seq: 0, keep_awake: false, command_runs: true, degraded: false, exited: null } }));
      }
    });
  });
  cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(sessions.workers.adopt({ id: "fake", generation: 1 }, { pipe, pid: 99999999, encoding: "utf-8", shellKind: "zsh", startedAt: null }), /handshake failed/);
    await until(() => sockets.size === 0, "failed handshake socket must close");
    assert.equal(sessions.liveIds().length, 0);
  }
});

for (const code of [0, 7, null]) test(`terminal exit preserves ${code === null ? "signal" : `code ${code}`} across persistence and inspect`, { skip: code === null && process.platform === "win32" }, async () => {
  const { registry, sessions } = harness();
  const result = await sessions.create({ name: "exit-result", projectRoot: home });
  assert.equal(result.ok, true);
  const id = result.terminal!.id;
  assert.equal((await sessions.send({ id, generation: 1, text: code === null ? "kill -KILL $$" : `exit ${code}`, submit: true })).ok, true);
  await until(() => registry.get(id)!.status === "EXITED", "shell must exit");
  const row = registry.get(id)!;
  assert.equal(row.exit_code, code);
  assert.equal(row.exit_signal, code === null ? 9 : null);
  assert.equal(row.termination_reason, code === null ? "signal" : "exit");
  const inspected = await sessions.inspect({ id, projectRoot: home });
  assert.equal(inspected.exit_code, code);
  assert.equal((inspected.terminal as any).exit_code, code);
  assert.equal(readTerminalExit(id, 1)!.exit_code, code);
});

test("a shell that exits while the daemon is disconnected recovers its final result", async () => {
  const { registry, sessions } = harness();
  const result = await sessions.create({ name: "offline-exit", projectRoot: home });
  const id = result.terminal!.id, meta = readWorkerMeta(id)!;
  const { WorkerClient } = await import("../../apps/daemon/worker-client.js");
  const worker = new WorkerClient(meta.pipe);
  sessions.disconnectAll(); clearInterval(sessions.workers.heartbeat);
  try { await worker.request("send", { text: "exit 7", submit: true }); } finally { worker.close(); }
  await until(() => !processExists(meta.pid), "worker must finish");
  await sessions.recover();
  assert.equal(registry.get(id)!.status, "EXITED");
  assert.equal(registry.get(id)!.exit_code, 7);
});

test("a successful shell exit reports incomplete output when its journal cannot be written", async () => {
  const { registry, sessions } = harness();
  const oldOptions = process.env.NODE_OPTIONS;
  const preload = pathToFileURL(path.resolve("tests/fixtures/fail-worker-journal.mjs")).href;
  let created;
  try {
    // The Node preload faults the TypeScript worker; the native worker reads
    // the equivalent test-only switch. Each ignores the other's.
    process.env.NODE_OPTIONS = `${oldOptions ?? ""} --import=${preload}`;
    process.env.TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN = "1";
    created = await sessions.create({ name: "storage-full", projectRoot: home });
  } finally {
    if (oldOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = oldOptions;
    delete process.env.TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN;
  }
  assert.equal(created.ok, true);
  const id = created.terminal!.id;
  assert.equal((await sessions.send({ id, generation: 1, text: "exit 0", submit: true })).ok, true);
  await until(() => registry.get(id)!.status === "EXITED", "worker must announce exit despite disk failure");
  const row = registry.get(id)!;
  assert.equal(row.exit_code, 0);
  assert.equal(row.output_complete, 0);
  assert.ok(row.unpersisted_bytes! > 0);
  const waited = await sessions.wait({ id, projectRoot: home, exit: true, timeoutMs: 1000 });
  assert.equal(waited.output_complete, false);
  assert.equal(waited.unpersisted_bytes, row.unpersisted_bytes);
  const completion = readTerminalExit(id, 1)!;
  assert.equal(completion.output_complete, false);
  assert.equal(completion.unpersisted_bytes, row.unpersisted_bytes);
});

test("force stop records its explicit cause and respawn clears the previous result", async () => {
  const { registry, sessions } = harness();
  const created = await sessions.create({ name: "force-result", projectRoot: home });
  assert.equal(created.ok, true);
  const id = created.terminal!.id;
  assert.equal((await sessions.stop({ id, generation: 1, force: true })).ok, true);
  await until(() => registry.get(id)!.status === "EXITED", "force stop must finish");
  assert.equal(registry.get(id)!.termination_reason, "force_stop");
  const next = await sessions.create({ name: "force-result", projectRoot: home });
  assert.equal(next.ok, true);
  const row = registry.get(id)!;
  assert.equal(row.generation, 2);
  assert.equal(row.exit_code, null);
  assert.equal(row.exit_signal, null);
  assert.equal(row.termination_reason, null);
  assert.equal(row.output_complete, null);
  assert.equal(row.unpersisted_bytes, null);
  assert.equal(readTerminalExit(id, 1)!.termination_reason, "force_stop");
});

async function ipcHarness() {
  const h = harness();
  const ipc = new IpcServer(h.registry, h.sessions);
  await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: processStartTime(process.pid)!, pipe: pipeNameForUser() });
  cleanups.push(() => ipc.close());
  const a = new IpcSession(), b = new IpcSession();
  cleanups.push(() => { a.close(); b.close(); });
  const result = await a.request<any>("terminal.create", { name: "control", project_root: home });
  assert.equal(result.ok, true);
  return { ...h, a, b, id: result.terminal.id as string, common: { id: result.terminal.id, generation: 1, project_root: home } };
}

test("rejected notification input reports the lease conflict and never reaches the PTY", async () => {
  const { sessions, a, b, common, id } = await ipcHarness();
  await a.request("terminal.lease", common);
  assert.equal((await b.request("terminal.resize", { ...common, cols: 80, rows: 24 })).code, "CONTROL_CONFLICT");
  assert.equal((await b.request("terminal.attach", common)).ok, true);
  let rejected: any;
  b.onNotification = note => { if (note.method === "terminal.input_rejected") rejected = note.params; };
  let forwarded = 0;
  const worker = (sessions.workers.live.get(id) as any).worker, notify = worker.notify.bind(worker);
  worker.notify = (method: string, params: unknown) => { if (method === "send") forwarded++; notify(method, params); };
  b.notify("terminal.send", { ...common, text: "must-not-run\r" });
  await until(() => Boolean(rejected), "input rejection must be visible");
  assert.equal(rejected.code, "CONTROL_CONFLICT");
  assert.equal(forwarded, 0);
  await a.request("terminal.lease", { ...common, release: true });
  assert.equal((await b.request("terminal.lease", common)).ok, true);
  await b.request("terminal.detach", { id });
  assert.equal((await a.request("terminal.lease", common)).ok, true, "detach releases its control lease");
});

function attachCli(id: string, readOnly = false) {
  const terminal = pty.spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("apps/cli/main.ts"), "attach", "--id", id, "--project", home, ...(readOnly ? ["--read-only"] : [])], { name: "xterm-256color", cols: 80, rows: 24, cwd: home, env: process.env });
  let output = "", code: number | undefined;
  terminal.onData(data => { output += data; });
  terminal.onExit(event => { code = event.exitCode; });
  cleanups.push(() => { if (code === undefined) { try { terminal.kill(); } catch {} } });
  return { terminal, output: () => output, code: () => code };
}

test("CLI attach refuses a conflicting writer and read-only Ctrl+C detaches", { timeout: 20000 }, async () => {
  const { a, common, id } = await ipcHarness();
  await a.request("terminal.lease", common);
  const writer = attachCli(id);
  await until(() => writer.code() !== undefined, "conflicting attach must exit");
  assert.equal(writer.code(), 1);
  assert.match(writer.output(), /read-only/);
  assert.doesNotMatch(writer.output(), /Attached to/);
  const reader = attachCli(id, true);
  await until(() => reader.output().includes("Attached to"), "read-only attach must connect");
  reader.terminal.write("\u0003");
  await until(() => reader.code() !== undefined, "read-only Ctrl+C must detach");
  assert.equal(reader.code(), 0);
});

test("CLI renews an idle lease and reports later control loss", { timeout: 20000 }, async () => {
  const { sessions, b, common, id } = await ipcHarness();
  const writer = attachCli(id);
  await until(() => writer.output().includes("Attached to"), "writer must attach");
  const initial = (sessions as any).leases.get(id);
  await until(() => (sessions as any).leases.get(id)?.until > initial.until + 3000, "idle attach must renew its lease", 8000);
  sessions.releaseClient(initial.clientId);
  assert.equal((await b.request("terminal.lease", common)).ok, true);
  writer.terminal.write("must-not-run\r");
  await until(() => writer.code() !== undefined, "lost control must end writable attachment");
  assert.equal(writer.code(), 1);
  assert.match(writer.output(), /control lost/);
});
