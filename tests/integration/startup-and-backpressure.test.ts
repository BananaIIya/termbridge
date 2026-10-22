// Fail-closed config, bounded input to a stalled worker, and shutdown during
// startup recovery, checked against a real daemon and real workers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { after, afterEach, test } from "node:test";
import { daemonCommand, startDaemon, stopDaemon, waitForExit, type DaemonProcess } from "../helpers/daemon-process.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-startbp-"));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(check: () => boolean | Promise<boolean>, message: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await check()) return; await sleep(25); }
  assert.fail(message);
}

async function setup(config: object | string | null = {}, prepare?: (home: string) => void) {
  const home = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = home;
  const project = path.join(home, "project"); fs.mkdirSync(project);
  const configFile = path.join(home, "config.json");
  if (config !== null) fs.writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
  prepare?.(home);
  const env = { TERMBRIDGE_SHELL: "/bin/zsh", TERMBRIDGE_ZDOTDIR: project };
  let daemon = await startDaemon(home, env);
  const token = fs.readFileSync(path.join(home, "auth.token"), "utf8").trim();
  const client = new DaemonClient(token, daemon.pipe);
  const sessions: InstanceType<typeof IpcSession>[] = [];
  cleanups.push(async () => {
    client.close(); sessions.forEach(session => session.close());
    try { await stopDaemon(daemon, 20000); } finally { process.env.TERMBRIDGE_HOME = home; killHomeWorkers(); }
  });
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: project, ...params }, timeout);
  return {
    home, project, configFile, call, get daemon() { return daemon; },
    meta(id: string) { return JSON.parse(fs.readFileSync(path.join(home, "state/workers", `${id}.json`), "utf8")); },
    config(value: object | string) { fs.writeFileSync(configFile, typeof value === "string" ? value : JSON.stringify(value)); },
    async session() { const session = new IpcSession(token, daemon.pipe); sessions.push(session); await session.connect(); return session; },
    async stop() { assert.equal((await call("daemon.shutdown")).ok, true); assert.equal(await waitForExit(daemon), 0); client.close(); },
    async restart() { daemon = await startDaemon(home, env); },
    async restartDuringRecovery() {
      const { executable, args } = daemonCommand();
      const child = spawn(executable, args, { env: { ...process.env, ...env, TERMBRIDGE_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
      let output = ""; child.stdout!.on("data", chunk => { output += chunk; }); child.stderr!.resume();
      daemon = { child, pid: child.pid!, pipe: daemon.pipe, home, exited: new Promise(resolve => child.once("exit", code => resolve(code))) };
      await until(() => { try { return JSON.parse(fs.readFileSync(path.join(home, "daemon.pid"), "utf8")).pid === child.pid; } catch { return false; } }, "restart never claimed its socket");
      assert.equal(output, "", "must exercise the window before recovery completes");
      return daemon;
    }
  };
}

function retainedLog(home: string) {
  const file = path.join(home, "state/logs/old/1/000001.tblog");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const old = Date.now() - 10 * 86400_000;
  const record = Buffer.alloc(16); record.writeUInt32LE(1); record.writeBigUInt64LE(BigInt(old), 4); record.writeUInt32LE(4, 12);
  fs.writeFileSync(file, Buffer.concat([Buffer.from("TBL1"), record, Buffer.from("kept")]));
  fs.utimesSync(file, old / 1000, old / 1000);
  return file;
}

for (const invalid of ["{broken", { security: { allowed_shells: [] }, retention: { max_age_days: "bad" } }]) {
  test(`invalid initial config fails closed throughout creation and retention: ${JSON.stringify(invalid)}`, async () => {
    let log = "";
    const h = await setup(invalid, home => { log = retainedLog(home); });
    const created = await h.call("terminal.create", { name: "refused" });
    assert.equal(created.code, "CONFIG_INVALID", JSON.stringify(created));
    assert.equal((await h.call("terminal.claim_prepare", { name: "claim" })).code, "CONFIG_INVALID");
    assert.equal(fs.existsSync(log), true, "invalid config must not select default retention and delete logs");
    const health = await h.call("health"); assert.equal(health.ok, false); assert.equal(health.config, null);
    const doctor = await h.call("terminal.doctor");
    assert.equal(doctor.ok, false);
    assert.ok(doctor.findings.some((finding: any) => finding.id === "configuration" && !finding.ok));
    const marker = path.join(h.project, "task-ran");
    fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { bad: { command: `touch '${marker}'` } } }));
    const started = await h.call("tasks.start", { operation_id: "invalid-config" });
    assert.equal(started.code, "CONFIG_INVALID", JSON.stringify(started));
    await sleep(300);
    assert.equal(fs.existsSync(marker), false, "a task must never start under an unparsed config");
    h.config({ security: { allowed_shells: ["zsh"] } });
    assert.equal((await h.call("terminal.create", { name: "repaired" })).ok, true, "repair must take effect without restart");
  });
}

test("a dangling config link is invalid, while a genuinely missing config uses defaults", async () => {
  const h = await setup(null, home => fs.symlinkSync(path.join(home, "missing-target"), path.join(home, "config.json")));
  assert.equal((await h.call("terminal.create", { name: "dangling" })).code, "CONFIG_INVALID");
  fs.unlinkSync(h.configFile);
  assert.equal((await h.call("terminal.create", { name: "default" })).ok, true);
});

test("hot config corruption retains root and shell policy for create, respawn and claims", async () => {
  const h = await setup();
  h.config({ security: { allowed_roots: [h.project], allowed_shells: ["zsh"] } });
  const made = await h.call("terminal.create", { name: "same" }); assert.equal(made.ok, true);
  const claim = await h.call("terminal.claim_prepare", { name: "claim" }); assert.equal(claim.ok, true);
  h.config({ security: { allowed_roots: [h.project], allowed_shells: [] } });
  assert.equal((await h.call("terminal.create", { name: "blocked" })).code, "UNSUPPORTED_SHELL");
  h.config("{broken");
  assert.equal((await h.call("terminal.create", { name: "blocked" })).code, "UNSUPPORTED_SHELL");
  assert.equal((await h.call("terminal.create", { name: "outside", project_root: h.home })).code, "PATH_NOT_ALLOWED");
  assert.equal((await h.call("terminal.create", { name: "cwd", cwd: h.home })).code, "PATH_NOT_ALLOWED");
  assert.equal((await h.call("terminal.claim_complete", { token: claim.token })).code, "UNSUPPORTED_SHELL");
  assert.equal((await h.call("terminal.send", { id: made.terminal.id, generation: 1, text: "true", submit: true })).ok, true, "existing terminals remain usable");
  assert.equal((await h.call("terminal.stop", { id: made.terminal.id, generation: 1, force: true })).ok, true);
  assert.equal((await h.call("terminal.create", { name: "same" })).code, "UNSUPPORTED_SHELL");
  h.config({ security: { allowed_roots: [h.project], allowed_shells: ["zsh"] } });
  const respawned = await h.call("terminal.create", { name: "same" }); assert.equal(respawned.ok, true); assert.equal(respawned.terminal.generation, 2);
  assert.equal((await h.call("terminal.claim_complete", { token: claim.token })).ok, true, "a refused claim must remain retryable");
});

test("restart with invalid config preserves recovered worker configuration", { timeout: 30000 }, async () => {
  const h = await setup({ retention: { max_age_days: 20, max_disk_mb_total: 96 } });
  const made = await h.call("terminal.create", { name: "survivor" }); assert.equal(made.ok, true);
  const details = async () => (await h.call("terminal.diagnostics")).terminals.find((entry: any) => entry.id === made.terminal.id)?.worker;
  let before: any;
  await until(async () => { before = await details(); return before?.config_updates >= 1; }, "initial worker config was not pushed");
  await h.stop(); h.config("{broken"); await h.restart();
  await sleep(3500); // Cover adoption plus the next heartbeat push.
  const after = await details();
  assert.deepEqual(after.retention, before.retention);
  assert.equal(after.config_updates, before.config_updates);
  assert.equal((await h.call("terminal.create", { name: "refused" })).code, "CONFIG_INVALID");
  assert.equal((await h.call("terminal.stop", { id: made.terminal.id, generation: 1, force: true })).ok, true);
});

test("stalled worker input stays bounded and rejects requests and notifications without breaking other terminals", { timeout: 40000 }, async () => {
  const h = await setup();
  const made = await h.call("terminal.create", { name: "stalled" }); assert.equal(made.ok, true);
  const other = await h.call("terminal.create", { name: "other" }); assert.equal(other.ok, true);
  const session = await h.session(); const notes: any[] = []; session.onNotification = note => notes.push(note);
  await sleep(300);
  process.kill(h.meta(made.terminal.id).pid, "SIGSTOP");
  const rss = () => Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(h.daemon.pid)], { encoding: "utf8" }).trim());
  const before = rss();
  const input = { id: made.terminal.id, generation: 1, text: "x".repeat(65536), submit: false, project_root: h.project };
  for (let i = 0; i < 768; i++) { session.notify("terminal.send", input); if (i % 16 === 0) await sleep(3); }
  await until(() => notes.some(note => note.method === "terminal.input_rejected" && note.params.code === "RESOURCE_EXHAUSTED"), "input overload was silently dropped");
  await sleep(500);
  assert.ok(rss() - before < 24 * 1024, `48 MiB input grew daemon RSS by ${(rss() - before) / 1024} MiB`);
  const refused = await session.request("terminal.send", input, 2000);
  assert.equal(refused.code, "RESOURCE_EXHAUSTED", JSON.stringify(refused));
  assert.equal((await h.call("ping", {}, 1000)).ok, true);
  assert.equal((await h.call("terminal.send", { id: other.terminal.id, generation: 1, text: "true", submit: true }, 2000)).ok, true);
  // Do not resume the worker and replay queued bytes. Force-stop it and its PTY.
});

test("notification input reports validation failures and the worker's full PTY queue", { timeout: 30000 }, async () => {
  const h = await setup();
  const made = await h.call("terminal.create", { name: "pty-full" }); assert.equal(made.ok, true);
  const session = await h.session(); const notes: any[] = []; session.onNotification = note => notes.push(note);
  const input = { id: made.terminal.id, generation: 1, submit: false, project_root: h.project };
  session.notify("terminal.send", { ...input, text: "x", generation: "invalid" });
  await until(() => notes.some(note => note.method === "terminal.input_rejected" && note.params.code === "INVALID_ARGUMENT"), "validation refusal was silently dropped");
  await sleep(350);
  process.kill(h.meta(made.terminal.id).ptyPid, "SIGSTOP");
  for (let i = 0; i < 96; i++) { session.notify("terminal.send", { ...input, text: "x".repeat(65536) }); await sleep(10); }
  await until(() => notes.some(note => note.method === "terminal.input_rejected" && /PTY input queue/.test(note.params.message)), "worker capacity refusal did not reach the client");
});

for (const mode of ["keep", "kill", "SIGTERM", "SIGINT"] as const) {
  test(`shutdown during worker recovery (${mode}) is consumed and preserves its worker policy`, { timeout: 40000 }, async () => {
    const h = await setup();
    const made = await h.call("terminal.create", { name: "recovering" }); assert.equal(made.ok, true);
    const meta = h.meta(made.terminal.id);
    await h.stop(); process.kill(meta.pid, "SIGSTOP");
    cleanups.push(() => { try { process.kill(meta.pid, "SIGCONT"); } catch { /* already killed */ } });
    const restarting = await h.restartDuringRecovery();
    if (mode === "keep" || mode === "kill") {
      const result = await h.call("daemon.shutdown", { kill_workers: mode === "kill" }, 2000);
      assert.equal(result.ok, true, JSON.stringify(result));
    } else {
      restarting.child.kill(mode);
    }
    assert.equal(await waitForExit(restarting, mode === "kill" ? 12000 : 2000), 0, "shutdown must complete without a recovery timeout or SIGKILL fallback");
    assert.equal(alive(meta.pid), mode !== "kill");
    if (mode === "kill") {
      assert.equal(alive(meta.ptyPid), false);
    } else {
      process.kill(meta.pid, "SIGCONT");
      await h.restart();
      const inspected = await h.call("terminal.inspect", { id: made.terminal.id });
      assert.equal(inspected.terminal.worker_pid, meta.pid);
      assert.equal(inspected.terminal.generation, 1);
    }
  });
}
