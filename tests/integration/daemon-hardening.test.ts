import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-hardening-")));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const DAY_MS = 24 * 60 * 60 * 1000;

/** A home whose config.json holds exactly `configText`, and an old log directory retention would remove. */
async function isolated(configText: string) {
  const dir = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = dir;
  fs.writeFileSync(path.join(dir, "config.json"), configText);
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const oldLogs = path.join(dir, "state", "logs", "old-terminal", "1");
  fs.mkdirSync(oldLogs, { recursive: true });
  const segment = "00000001.tblog";
  fs.writeFileSync(path.join(oldLogs, segment), "0123456789");
  const longAgo = Date.now() - 10 * DAY_MS;
  fs.writeFileSync(path.join(oldLogs, "index.json"), `${JSON.stringify({ oldestSeq: 1, latestSeq: 1, segments: [{ file: segment, firstSeq: 1, lastSeq: 1, bytes: 10, createdAt: longAgo, lastWriteAt: longAgo }] })}\n`);
  const daemon: DaemonProcess = await startDaemon(dir);
  const client = new DaemonClient();
  cleanups.push(async () => {
    client.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); }
  });
  await client.ensureReady();
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: project, ...params }, timeout);
  return { dir, project, daemon, call, oldLogs };
}

test("an invalid config.json fails closed on a fresh daemon: no creates, no retention sweep", { timeout: 60000 }, async () => {
  // A type error: under the old fail-open load this silently became the
  // defaults, which allow every project root.
  const h = await isolated(JSON.stringify({ daemon: { autostart: false, start_mode: "manual" }, security: { allowed_roots: "/nowhere" } }));
  const configFile = path.join(h.dir, "config.json");

  const created = await h.call("terminal.create", { name: "refused" });
  assert.equal(created.ok, false);
  assert.equal(created.code, "CONFIG_INVALID", JSON.stringify(created));
  assert.ok(created.message.includes(configFile), created.message);
  assert.match(created.message, /security\.allowed_roots/);
  assert.equal(created.config_path, configFile);

  const claim = await h.call("terminal.claim_prepare", { name: "refused-claim" });
  assert.equal(claim.code, "CONFIG_INVALID");
  const tasks = await h.call("tasks.start", { operation_id: "op-1" });
  assert.equal(tasks.code, "CONFIG_INVALID");

  // Reads keep working.
  const listed = await h.call("terminal.list");
  assert.equal(listed.code, "NO_MANAGED_TERMINAL");

  // The startup sweep ran with no usable retention: the old log directory stays.
  assert.ok(fs.existsSync(h.oldLogs), "retention swept history under defaults the file did not ask for");

  const doctor = await h.call("terminal.doctor");
  assert.equal(doctor.ok, false);
  assert.equal(doctor.code, "CONFIG_INVALID", doctor.message);
  assert.match(doctor.message, /security\.allowed_roots/);
  const finding = doctor.findings.find((f: { id: string }) => f.id === "configuration");
  assert.equal(finding.ok, false);
  assert.equal(finding.code, "CONFIG_INVALID");
  assert.equal(doctor.config.valid, false);
  assert.equal(doctor.config.path, configFile);

  const diagnostics = await h.call("terminal.diagnostics");
  assert.equal(diagnostics.configuration_valid, false);
  assert.match(diagnostics.configuration_error, /security\.allowed_roots/);
});

test("an unknown config key is a warning, not a reason to refuse or to use the defaults", { timeout: 60000 }, async () => {
  const h = await isolated(JSON.stringify({ daemon: { autostart: false, start_mode: "manual" }, security: { future_option: true }, retention: { max_age_days: 3650 } }));
  // max_age_days from the same file still applies: the old directory survives.
  assert.ok(fs.existsSync(h.oldLogs));
  const doctor = await h.call("terminal.doctor");
  const finding = doctor.findings.find((f: { id: string }) => f.id === "configuration");
  assert.equal(finding.ok, true);
  assert.match(finding.message, /security\.future_option/);
  assert.equal(doctor.config.valid, true);
});

test("a valid config with the default retention does sweep the old directory (control)", { timeout: 60000 }, async () => {
  const h = await isolated(JSON.stringify({ daemon: { autostart: false, start_mode: "manual" } }));
  assert.equal(fs.existsSync(h.oldLogs), false, "the fixture is not old enough to be swept");
  const doctor = await h.call("terminal.doctor");
  // A fresh install has no terminals yet; that alone is not unhealthy.
  const managed = doctor.findings.find((f: { id: string }) => f.id === "managed_terminals");
  assert.equal(managed.ok, true);
  assert.notEqual(doctor.code, "NO_MANAGED_TERMINAL");
  assert.doesNotMatch(JSON.stringify([doctor.message, doctor.findings]), /[\u4e00-\u9fff]/, "user-facing text must be English");
  assert.match(managed.message, /no TermBridge managed terminal/);
});

const PING_CLIENT = `
import net from "node:net";
import fs from "node:fs";
const [pipe, tokenFile] = process.argv.slice(2);
const token = fs.readFileSync(tokenFile, "utf8").trim();
const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: {}, auth: token }));
const header = Buffer.alloc(4); header.writeUInt32BE(body.length, 0);
const socket = net.connect(pipe, () => socket.write(Buffer.concat([header, body])));
let buffer = Buffer.alloc(0);
socket.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  if (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
    process.stdout.write(buffer.subarray(4, 4 + buffer.readUInt32BE(0)).toString("utf8"));
    socket.end(); process.exit(0);
  }
});
socket.on("error", (error) => { process.stdout.write(JSON.stringify({ socket_error: String(error) })); process.exit(0); });
`;

test("a sandboxed process holding the token cannot drive the daemon; an unsandboxed one can", { timeout: 60000, skip: process.platform !== "darwin" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const h = await isolated(JSON.stringify({ daemon: { autostart: false, start_mode: "manual" } }));
  const script = path.join(h.dir, "ping-client.mjs");
  fs.writeFileSync(script, PING_CLIENT);
  const args = [script, h.daemon.pipe, path.join(h.dir, "auth.token")];
  const plain = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" }));
  assert.equal(plain.result?.pong, true, JSON.stringify(plain));
  // sandbox-exec marks the process sandboxed, as Codex's seatbelt does for model commands.
  const boxed = JSON.parse(execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", process.execPath, ...args], { encoding: "utf8" }));
  assert.equal(boxed.error?.code, -32001, JSON.stringify(boxed));
  assert.equal(boxed.error?.data?.code, "AUTH_FAILED");
  assert.match(boxed.error?.message, /Sandboxed processes can't drive TermBridge/);
  // The daemon is unaffected for its regular clients.
  const listed = await h.call("terminal.list");
  assert.equal(listed.code, "NO_MANAGED_TERMINAL");
});
