import "../helpers/shell.js";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { promisify } from "node:util";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-release-boundaries-")));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const exec = promisify(execFile);
const cliArgs = ["--import", import.meta.resolve("tsx"), path.resolve("apps/cli/main.ts")];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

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
  const call = (method: string, params: Record<string, unknown> = {}) => client.request<any>(method, { project_root: dir, ...params });
  return { dir, daemon, client, call };
}

async function cli(dir: string, ...args: string[]) {
  try {
    const result = await exec(process.execPath, [...cliArgs, ...args, "--project", dir], { env: { ...process.env, TERMBRIDGE_HOME: dir }, timeout: 20000 });
    return { ...result, status: 0 };
  } catch (error) {
    // An ok:false daemon result is still a successful round trip. CLI result
    // formatting deliberately exits 1; startup/config exceptions use stderr.
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    if (failure.code === 1 && failure.stdout?.trim().startsWith("{") && failure.stderr === "") {
      return { stdout: failure.stdout, stderr: failure.stderr, status: 1 };
    }
    throw error;
  }
}

async function run(call: (method: string, params?: Record<string, unknown>) => Promise<any>, id: string, command: string) {
  const accepted = await call("terminal.run", { id, generation: 1, command, operation_id: randomUUID() });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const finished = await call("terminal.wait_run", { run_id: accepted.run.run_id, timeout_ms: 10000 });
  assert.equal(finished.ok, true, JSON.stringify(finished));
  assert.equal(finished.run.status, "COMPLETED");
  assert.equal(finished.run.exit_code, 0, JSON.stringify(finished));
  return finished;
}

// A raw peer handles EOF/reset too: rejection before registration need not send
// a JSON-RPC response. The profile allows file/socket access, isolating the
// application's peer check from seatbelt's own access restrictions.
const RAW_CLIENT = `
import net from "node:net";
import fs from "node:fs";
const [pipe, tokenFile, encoded] = process.argv.slice(2);
const auth = fs.readFileSync(tokenFile, "utf8").trim();
const messages = JSON.parse(encoded);
const replies = [];
let buffer = Buffer.alloc(0), settled = false, connected = false;
const finish = (error) => {
  if (settled) return;
  settled = true; clearTimeout(timer); socket.destroy();
  process.stdout.write(JSON.stringify({ connected, replies, error }));
};
const socket = net.connect(pipe, () => {
  connected = true;
  for (const message of messages) {
    const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", auth, ...message }));
    const header = Buffer.alloc(4); header.writeUInt32BE(body.length);
    socket.write(Buffer.concat([header, body]));
  }
});
const timer = setTimeout(() => { finish("timeout"); process.exitCode = 1; }, 5000);
socket.on("data", chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
    const size = buffer.readUInt32BE(0);
    const reply = JSON.parse(buffer.subarray(4, 4 + size).toString());
    buffer = buffer.subarray(4 + size);
    if (reply.id != null) replies.push(reply);
  }
  if (replies.length === messages.filter(message => message.id != null).length) finish(null);
});
socket.on("error", error => finish(error.code));
socket.on("close", () => finish(null));
`;

test("sandboxed peers cannot use worker RPCs or send notifications with a valid token", { timeout: 60000, skip: process.platform !== "darwin" }, async () => {
  const h = await setup();
  const created = await h.call("terminal.create", { name: "sandbox-boundary" });
  assert.equal(created.ok, true, created.message);
  const id: string = created.terminal.id;
  await run(h.call, id, "true");
  const meta = readWorkerMeta(id)!;
  const script = path.join(h.dir, "raw-peer.mjs");
  fs.writeFileSync(script, RAW_CLIENT);
  const probe = async (messages: object[], sandboxed = false, tokenFile = path.join(h.dir, "auth.token")) => {
    const args = [script, meta.pipe, tokenFile, JSON.stringify(messages)];
    const result = sandboxed
      ? await exec("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", process.execPath, ...args], { timeout: 10000 })
      : await exec(process.execPath, args, { timeout: 10000 });
    return JSON.parse(result.stdout);
  };
  const plain = await probe([{ id: 1, method: "ping", params: {} }]);
  assert.equal(plain.replies[0].result.ok, true, JSON.stringify(plain));
  const requestMarker = path.join(h.dir, "sandbox-request-wrote");
  const notificationMarker = path.join(h.dir, "sandbox-notification-wrote");
  const boxed = await probe([
    { id: 1, method: "ping", params: {} },
    { id: 2, method: "send", params: { text: `printf blocked > '${requestMarker}'`, submit: true } },
    { method: "send", params: { text: `printf blocked > '${notificationMarker}'`, submit: true } },
    { id: 3, method: "subscribe", params: {} },
    { id: 4, method: "read", params: { from_seq: 1 } },
    { id: 5, method: "inspect", params: { scrollback_lines: 0 } }
  ], true);
  // The worker drops a sandboxed peer before registration, so it gets no
  // result at all: at most an auth error, then a closed connection.
  assert.deepEqual(boxed.replies.filter((reply: any) => reply.error?.code !== -32001), [], "a sandboxed peer received a worker result");
  assert.ok(boxed.error === null || ["ECONNRESET", "EPIPE"].includes(boxed.error), JSON.stringify(boxed));
  await run(h.call, id, "printf '%s%s\\n' normal control");
  assert.equal(fs.existsSync(requestMarker), false, "sandboxed send executed");
  assert.equal(fs.existsSync(notificationMarker), false, "sandboxed notification executed");
  const again = await probe([{ id: 1, method: "ping", params: {} }]);
  assert.equal(again.replies[0].result.ok, true, "regular worker peers still connect");
  // Rotation still applies on an already running worker and daemon.
  const oldToken = path.join(h.dir, "old-token");
  fs.copyFileSync(path.join(h.dir, "auth.token"), oldToken);
  fs.writeFileSync(path.join(h.dir, "auth.token"), randomUUID().replaceAll("-", "").repeat(2), { mode: 0o600 });
  const rotated = await probe([{ id: 1, method: "ping", params: {} }]);
  assert.equal(rotated.replies[0].result.ok, true, JSON.stringify(rotated));
  const stale = await probe([{ id: 1, method: "ping", params: {} }], false, oldToken);
  assert.equal(stale.replies[0].error.code, -32001, "rotation must invalidate the old token");
});

test("CLI recovery commands reach an existing daemon despite invalid config", { timeout: 60000 }, async () => {
  const h = await setup();
  const created = await h.call("terminal.create", { name: "config-recovery" });
  assert.equal(created.ok, true, created.message);
  const id: string = created.terminal.id;
  await run(h.call, id, "printf '%s%s\\n' saved output");
  const inspected = await h.call("terminal.inspect", { id });
  fs.writeFileSync(path.join(h.dir, "config.json"), "{invalid json");
  const diagnostic = await cli(h.dir, "doctor");
  assert.equal(diagnostic.status, 1, "invalid configuration remains a diagnostic failure");
  const doctor = JSON.parse(diagnostic.stdout);
  assert.equal(doctor.config.valid, false, JSON.stringify(doctor));
  assert.equal(doctor.code, "CONFIG_INVALID");
  const read = JSON.parse((await cli(h.dir, "read", "--cursor", inspected.history_cursor)).stdout);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.match(read.content, /savedoutput/);
  const stopped = JSON.parse((await cli(h.dir, "stop", "--id", id, "--generation", "1", "--force")).stdout);
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  const deleted = JSON.parse((await cli(h.dir, "delete", "--id", id, "--generation", "1")).stdout);
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
});

test("fresh clients can diagnose a daemon with no valid config without bypassing creation policy", { timeout: 60000 }, async () => {
  const h = await setup({ security: { allowed_roots: "/invalid-type" } });
  // Socket reachability, rather than a pid file, decides whether startup is needed.
  fs.rmSync(path.join(h.dir, "daemon.pid"), { force: true });
  await h.client.ensureDaemon();
  const diagnostic = await cli(h.dir, "doctor");
  assert.equal(diagnostic.status, 1, "invalid configuration remains a diagnostic failure");
  const doctor = JSON.parse(diagnostic.stdout);
  assert.equal(doctor.code, "CONFIG_INVALID");
  const listed = JSON.parse((await cli(h.dir, "list", "--json")).stdout);
  assert.equal(listed.code, "NO_MANAGED_TERMINAL");
  const created = JSON.parse((await cli(h.dir, "create", "--name", "must-be-refused")).stdout);
  assert.equal(created.ok, false);
  assert.equal(created.code, "CONFIG_INVALID");
});

test("CLI refuses startup with invalid config when no daemon is reachable", { timeout: 15000 }, async () => {
  const dir = home();
  fs.writeFileSync(path.join(dir, "config.json"), "{invalid json");
  await assert.rejects(cli(dir, "doctor"), (error: any) => {
    assert.match(error.stderr, /Invalid TermBridge configuration/);
    return true;
  });
  assert.equal(fs.existsSync(path.join(dir, "daemon.pid")), false);
});

for (const mode of ["foreground", "detached"] as const) test(`${mode} CLI daemon startup excludes caller secrets from managed shells`, { timeout: 60000 }, async () => {
  const dir = home({ daemon: { autostart: true, start_mode: "detached" } });
  const env = { ...process.env, TERMBRIDGE_HOME: dir, RELEASE_TEST_API_KEY: "must-not-reach-shell", TERMBRIDGE_TEST_ALLOWED: "kept", LANG: "C.UTF-8" };
  let daemon: DaemonProcess | undefined;
  const client = new DaemonClient();
  cleanups.push(async () => {
    if (daemon) await stopDaemon(daemon);
    else {
      await client.request("daemon.shutdown", { kill_workers: true });
      const deadline = Date.now() + 5000;
      while (fs.existsSync(path.join(dir, "daemon.pid")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    }
    client.close();
    killHomeWorkers();
  });
  if (mode === "foreground") {
    const child = spawn(process.execPath, [...cliArgs, "daemon", "start", "--foreground"], { env, stdio: ["ignore", "pipe", "pipe"] });
    const exited = new Promise<number | null>(resolve => { child.once("exit", resolve); child.once("error", () => resolve(null)); });
    daemon = { child, pid: child.pid!, pipe: "", home: dir, exited };
    let stderr = "";
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const startup = await new Promise<{ pid: number; pipe: string }>((resolve, reject) => {
      let stdout = "";
      const timer = setTimeout(() => reject(new Error(`foreground start timeout: ${stderr}`)), 15000);
      child.once("exit", code => { clearTimeout(timer); reject(new Error(`foreground exited ${code}: ${stderr}`)); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.stdout!.on("data", chunk => {
        stdout += chunk;
        if (!stdout.includes("\n")) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(stdout.split("\n")[0])); } catch (error) { reject(error); }
      });
    });
    daemon.pipe = startup.pipe;
  } else {
    await exec(process.execPath, [...cliArgs, "daemon", "start"], { env, timeout: 20000 });
  }
  await client.ensureReady();
  const call = (method: string, params: Record<string, unknown> = {}) => client.request<any>(method, { project_root: dir, ...params });
  const created = await call("terminal.create", { name: mode });
  assert.equal(created.ok, true, created.message);
  await run(call, created.terminal.id, 'test "${RELEASE_TEST_API_KEY-unset}" = unset && test "$TERMBRIDGE_TEST_ALLOWED" = kept && test "$LANG" = C.UTF-8');
});
