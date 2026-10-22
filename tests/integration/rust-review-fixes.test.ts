import "../helpers/shell.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { daemonCommand, startDaemon, stopDaemon, waitForExit, type DaemonProcess } from "../helpers/daemon-process.js";

// Fixes from the 2026-10-21 release review (Rust core): a sandboxed daemon,
// a deleted state root, wait across an output gap, the create cursor, attach
// resize restore, doctor's ok/code and autostart, and worker log cleanup.

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-rust-review-")));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function home(config: object = { daemon: { autostart: false, start_mode: "manual" } }) {
  const dir = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = dir;
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  return dir;
}

async function setup(config?: object) {
  const dir = home(config);
  const daemon = await startDaemon(dir);
  const client = new DaemonClient();
  cleanups.push(async () => {
    client.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); }
  });
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: dir, ...params }, timeout);
  return { dir, daemon, client, call };
}

async function until<T>(probe: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last = await probe();
  while (!done(last) && Date.now() < deadline) {
    await sleep(100);
    last = await probe();
  }
  assert.ok(done(last), `${what}: ${JSON.stringify(last)}`);
  return last;
}

test("a daemon started inside a sandbox refuses to run with exit status 77 and creates nothing", { skip: process.platform !== "darwin" }, async () => {
  const dir = home();
  const { executable } = daemonCommand();
  const started = Date.now();
  const child = spawn("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", executable], { env: { ...process.env, TERMBRIDGE_HOME: dir }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  // A daemon that does not refuse would run until killed.
  const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
  const code = await new Promise<number | null>((resolve) => child.once("exit", (status) => resolve(status)));
  clearTimeout(timer);
  assert.equal(code, 77, stderr);
  assert.ok(Date.now() - started < 5000, "the refusal is immediate, not a handshake timeout");
  assert.match(stderr, /sandbox/);
  assert.match(fs.readFileSync(path.join(dir, "daemon.log"), "utf8"), /refuses to run inside a sandbox/);
  for (const created of ["auth.token", "daemon.pid", "run", "state", "diagnostics.jsonl"]) {
    assert.equal(fs.existsSync(path.join(dir, created)), false, `${created} must not be created by a sandboxed daemon`);
  }
});

test("deleting the state root under a running daemon ends it without recreating the root or a token", async () => {
  const dir = home();
  const daemon: DaemonProcess = await startDaemon(dir);
  const client = new DaemonClient();
  cleanups.push(async () => {
    client.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const created = await client.request<any>("terminal.create", { name: "doomed", project_root: dir });
  assert.equal(created.ok, true, created.message);
  const meta = readWorkerMeta(created.terminal.id)!;
  client.close();
  fs.rmSync(dir, { recursive: true, force: true });
  const code = await waitForExit(daemon, 10000);
  assert.equal(code, 0, "the daemon must exit by itself, cleanly");
  assert.equal(fs.existsSync(dir), false, "the deleted state root was recreated");
  await until(() => processExists(meta.pid), (alive) => !alive, 5000, "the worker outlived its deleted state root");
  assert.equal(fs.existsSync(path.join(dir, "auth.token")), false);
});

test("terminal.create returns a cursor that reaches its command's output, and a reuse returns the current end", async () => {
  const { call } = await setup();
  const created = await call("terminal.create", { name: "cursor", command: "echo CREATED_$((40+2))" });
  assert.equal(created.ok, true, created.message);
  assert.equal(created.reused, false);
  assert.equal(typeof created.cursor, "string");
  assert.match(created.cursor, new RegExp(`^tb1:${created.terminal.id}:1:1(:|$)`));
  const waited = await call("terminal.wait", { cursor: created.cursor, pattern: "CREATED_42", timeout_ms: 15000 });
  assert.equal(waited.ok, true, JSON.stringify(waited));
  assert.equal(waited.matched, true);
  const read = await call("terminal.read", { cursor: created.cursor, format: "plain" });
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.match(read.content, /CREATED_42/);

  const reused = await call("terminal.create", { name: "cursor" });
  assert.equal(reused.ok, true, reused.message);
  assert.equal(reused.reused, true);
  const [, , generation, seq] = String(reused.cursor).split(":");
  assert.equal(Number(generation), 1);
  assert.ok(Number(seq) > 1, `a reuse returns the end cursor, not the start: ${reused.cursor}`);
});

test("terminal.wait from a cursor older than retained output reports the gap", { timeout: 60000 }, async () => {
  // About 10 KB of disk for the one terminal: segments of ~2.5 KB, so 100 KB
  // of output leaves only the newest few.
  const { call } = await setup({ daemon: { autostart: false, start_mode: "manual" }, terminal: { max_total: 1 }, retention: { max_disk_mb_total: 0.01 } });
  const created = await call("terminal.create", { name: "gap" });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal.id;
  const start = `tb1:${id}:1:1`;
  const sent = await call("terminal.send", { id, generation: 1, text: "for i in $(seq 1 400); do printf 'line %04d %0200d\\n' $i 0; done; printf 'GAP_%s\\n' DONE42", submit: true });
  assert.equal(sent.ok, true, sent.message);
  // Let the output finish and retention drop its start, so the wait below
  // reads through a settled gap rather than racing the writer.
  await until(async () => JSON.stringify((await call("terminal.inspect", { id })).screen ?? null), (screen) => screen.includes("GAP_DONE42"), 30000, "the output never finished");
  await until(() => call("terminal.read", { cursor: start, format: "plain", max_bytes: 1024 }), (read) => read.code === "OUTPUT_GAP", 30000, "retention never dropped the oldest output");
  const waited = await call("terminal.wait", { cursor: start, pattern: "GAP_DONE42", timeout_ms: 15000 }, 30000);
  assert.equal(waited.ok, true, JSON.stringify(waited));
  assert.equal(waited.matched, true);
  assert.equal(waited.gap, true, "lost output must not be skipped silently");
  assert.equal(waited.truncated, true);
  assert.equal(typeof waited.oldest_available_cursor, "string");
  assert.equal(waited.earlier_cursor, waited.oldest_available_cursor);
  const oldest = await call("terminal.read", { cursor: waited.oldest_available_cursor, format: "plain", max_bytes: 1024 });
  assert.equal(oldest.ok, true, `the oldest available cursor must be readable: ${JSON.stringify(oldest)}`);
});

test("the shared PTY returns to its size once the last attached client that resized it leaves", async () => {
  const { dir, call } = await setup();
  const created = await call("terminal.create", { name: "sizes" });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal.id;
  const size = async () => {
    const inspected = await call("terminal.inspect", { id });
    return `${inspected.screen?.cols}x${inspected.screen?.rows}`;
  };
  const original = await size();
  assert.equal(original, "120x40");
  const attach = async (cols: number, rows: number) => {
    const session = new IpcSession();
    await session.connect();
    const attached = await session.request<any>("terminal.attach", { id, generation: 1, project_root: dir });
    assert.equal(attached.ok, true, attached.message);
    const resized = await session.request<any>("terminal.resize", { id, generation: 1, cols, rows, project_root: dir });
    assert.equal(resized.ok, true, resized.message);
    return session;
  };
  const first = await attach(90, 24);
  assert.equal(await size(), "90x24");
  const second = await attach(100, 30);
  assert.equal(await size(), "100x30");
  assert.equal((await first.request<any>("terminal.detach", { id })).ok, true);
  await sleep(300);
  assert.equal(await size(), "100x30", "another attached client still has its size");
  second.close();
  await until(size, (value) => value === original, 5000, "the size was not restored when the last attached client disconnected");
  first.close();

  // A read-only observer (no resize) changes nothing on its way out.
  const observer = new IpcSession();
  await observer.connect();
  assert.equal((await observer.request<any>("terminal.attach", { id, generation: 1, project_root: dir })).ok, true);
  observer.close();
  await sleep(300);
  assert.equal(await size(), original);
});

test("doctor's ok agrees with its code and autostart reports how the daemon really starts", async () => {
  const manual = await setup();
  const doctor = await manual.call("terminal.doctor");
  assert.equal(doctor.ok, doctor.code === "OK", JSON.stringify({ ok: doctor.ok, code: doctor.code, message: doctor.message }));
  assert.equal(doctor.capabilities.autostart, "manual");
  for (const finding of doctor.findings) {
    if (finding.id === "tcc") assert.equal(finding.ok, true, "a HOME without Application Support is not a privacy denial");
  }
  // The default start mode on macOS is launch_agent, but this test home's
  // LaunchAgent is not loaded: clients start the daemon on demand.
  const defaults = await setup({});
  const report = await defaults.call("terminal.doctor");
  assert.equal(report.ok, report.code === "OK");
  assert.equal(report.daemon.start_mode, process.platform === "darwin" ? "launch_agent" : "detached");
  assert.equal(report.capabilities.autostart, "detached");
  assert.match(report.findings.find((f: { id: string }) => f.id === "launchd").message, /not loaded/);
});

test("deleting a terminal removes its worker log", async () => {
  const { dir, call } = await setup();
  const created = await call("terminal.create", { name: "logs" });
  assert.equal(created.ok, true, created.message);
  const workerLog = path.join(dir, "state", "workers", `${created.terminal.id}.log`);
  assert.equal(fs.existsSync(workerLog), true, `expected the worker log at ${workerLog}`);
  const deleted = await call("terminal.delete", { id: created.terminal.id, generation: 1 });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(fs.existsSync(workerLog), false);
});
