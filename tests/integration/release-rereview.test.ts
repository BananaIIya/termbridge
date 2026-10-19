import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import net from "node:net";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-rereview-"));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitForFile(file: string, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!fs.existsSync(file) && Date.now() < deadline) await sleep(25);
  assert.ok(fs.existsSync(file), `${file} never appeared`);
  return fs.readFileSync(file, "utf8");
}

async function isolated(env: Record<string, string> = {}, config: object = {}) {
  const dir = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = dir;
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ daemon: { autostart: false, start_mode: "manual" }, ...config }));
  const project = path.join(dir, "project");
  fs.mkdirSync(project);
  const daemon: DaemonProcess = await startDaemon(dir, env);
  const client = new DaemonClient();
  const probe = new DaemonClient();
  cleanups.push(async () => {
    client.close(); probe.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); }
  });
  await client.ensureReady();
  await probe.ensureReady();
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: project, ...params }, timeout);
  return { dir, project, daemon, client, probe, call };
}

/** Kill a pid this test wrote down, whatever the daemon did. */
function reapLater(file: string) {
  cleanups.push(() => {
    if (!fs.existsSync(file)) return;
    const pid = Number(fs.readFileSync(file, "utf8"));
    if (pid > 1) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  });
}

// R1: the daemon's force-stop fallback must take the PTY's whole session, as
// the worker's own cleanup does, and not report EXITED while a member lives.
for (const scenario of ["reparented", "forked-on-sigterm"] as const) {
  test(`force stop of a suspended worker kills a ${scenario} session member`, { timeout: 40000 }, async () => {
    const h = await isolated();
    const childFile = path.join(h.project, "child");
    const ready = path.join(h.project, "ready");
    const code = path.join(h.project, "job.py");
    reapLater(childFile);
    reapLater(ready);
    fs.writeFileSync(code, scenario === "reparented"
      ? `import os,signal,time\nif os.fork(): os._exit(0)\nsignal.signal(signal.SIGHUP,signal.SIG_IGN)\nopen(${JSON.stringify(childFile)},'w').write(str(os.getpid()))\ntime.sleep(60)\n`
      : `import os,signal,time\nsignal.signal(signal.SIGHUP,signal.SIG_IGN)\ndef stopped(sig,frame):\n if os.fork(): os._exit(0)\n signal.signal(signal.SIGTERM,signal.SIG_IGN)\n open(${JSON.stringify(childFile)},'w').write(str(os.getpid()))\n time.sleep(60)\n os._exit(0)\nsignal.signal(signal.SIGTERM,stopped)\nopen(${JSON.stringify(ready)},'w').write(str(os.getpid()))\nwhile True: time.sleep(0.1)\n`);
    const created = await h.call("terminal.create", { name: scenario, command: `/usr/bin/python3 '${code}'` });
    assert.equal(created.ok, true, JSON.stringify(created));
    const id = created.terminal.id;
    const meta = readWorkerMeta(id)!;
    cleanups.push(() => { try { process.kill(meta.pid, "SIGCONT"); } catch { /* gone */ } });
    if (scenario === "reparented") await waitForFile(childFile); else await waitForFile(ready);
    await sleep(200);
    process.kill(meta.pid, "SIGSTOP");
    const stopped = await h.call("terminal.stop", { id, generation: 1, force: true }, 30000);
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.status, "EXITED");
    if (fs.existsSync(childFile)) {
      const pid = Number(fs.readFileSync(childFile, "utf8"));
      assert.equal(alive(pid), false, `session member ${pid} survived a successful force stop`);
    }
    if (fs.existsSync(ready)) assert.equal(alive(Number(fs.readFileSync(ready, "utf8"))), false);
  });
}

// R2: shutdown must cancel a worker that is still between spawn and handshake;
// its create already failed, so its command must never run.
for (const killWorkers of [true, false]) {
  test(`shutdown (kill_workers=${killWorkers}) cancels a worker that is still starting`, { timeout: 40000 }, async () => {
    const dir = fs.mkdtempSync(path.join(base, "spawn-"));
    const spawnedFile = path.join(dir, "spawned");
    const wrapper = path.join(dir, "delayed-worker");
    const worker = path.resolve(process.env.TERMBRIDGE_WORKER_BIN ?? "native/target/release/termbridge-worker");
    fs.writeFileSync(wrapper, `#!/bin/sh\nprintf "%s" "$$" > '${spawnedFile}'\n/bin/sleep 2\nexec '${worker}' "$@"\n`, { mode: 0o755 });
    reapLater(spawnedFile);
    const h = await isolated({ TERMBRIDGE_WORKER_BIN: wrapper });
    const marker = path.join(h.project, "ran-after-shutdown");
    const creating = h.call("terminal.create", { name: "starting", command: `touch '${marker}'; sleep 30` }, 10000);
    const spawned = Number(await waitForFile(spawnedFile));
    const shutdown = await h.probe.request<any>("daemon.shutdown", { kill_workers: killWorkers }, 5000);
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    const created = await creating;
    assert.equal(created.ok, false, JSON.stringify(created));
    await sleep(3000);
    assert.equal(fs.existsSync(marker), false, "the cancelled create's command ran after shutdown");
    assert.equal(alive(spawned), false, "the spawned worker outlived the daemon");
  });
}

// R3: project metadata I/O (task plan, git) must not stall other connections.
test("a FIFO .termbridge.json neither hangs tasks.plan nor blocks other connections", { timeout: 30000 }, async () => {
  const h = await isolated();
  const file = path.join(h.project, ".termbridge.json");
  execFileSync("/usr/bin/mkfifo", [file]);
  const plan = h.call("tasks.plan", {}, 8000);
  await sleep(100);
  const ping = await h.probe.request<any>("ping", {}, 1000);
  assert.equal(ping.ok, true, JSON.stringify(ping));
  const result = await plan;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.match(result.message, /not a regular file/);
});

test("a git query that hangs on .git/config does not block other connections", { timeout: 30000 }, async () => {
  const h = await isolated();
  execFileSync("/usr/bin/git", ["init", "-q", h.project]);
  const config = path.join(h.project, ".git", "config");
  fs.unlinkSync(config);
  execFileSync("/usr/bin/mkfifo", [config]);
  const listing = h.call("terminal.list", {}, 15000);
  await sleep(200);
  const started = Date.now();
  const ping = await h.probe.request<any>("ping", {}, 1000);
  assert.equal(ping.ok, true, JSON.stringify(ping));
  assert.ok(Date.now() - started < 1000);
  // The listing itself still answers once git is given up on.
  assert.equal(typeof (await listing).code, "string");
  fs.unlinkSync(config);
});

// R4: a delete whose DELETED write fails must not report success, erase
// commands or remove logs.
test("delete keeps the record, commands and logs when the DELETED write fails", { timeout: 30000 }, async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const h = await isolated();
  const created = await h.call("terminal.create", { name: "delete", command: "printf DELETE_MARKER" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.terminal.id;
  await sleep(300);
  assert.equal((await h.call("terminal.stop", { id, generation: 1, force: true })).ok, true);
  const db = new DatabaseSync(path.join(h.dir, "state", "terminals.db"));
  cleanups.push(() => db.close());
  const command = () => db.prepare("SELECT command FROM terminal_generations WHERE terminal_id = ?").get(id) as { command: string | null } | undefined;
  assert.ok(command()?.command, "the initial command was recorded");
  db.exec("CREATE TRIGGER fail_deleted BEFORE UPDATE OF status ON terminals WHEN NEW.status = 'DELETED' BEGIN SELECT RAISE(FAIL, 'injected'); END");
  const refused = await h.call("terminal.delete", { id, generation: 1, keep_logs: false });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.code, "RESOURCE_EXHAUSTED");
  assert.equal((db.prepare("SELECT status FROM terminals WHERE id = ?").get(id) as { status: string }).status, "EXITED");
  assert.ok(command()?.command, "commands were erased although the delete was not recorded");
  assert.equal(fs.existsSync(path.join(h.dir, "state", "logs", id)), true, "logs were removed although the delete was not recorded");
  assert.equal((await h.call("terminal.history", { id })).deleted, false);

  db.exec("DROP TRIGGER fail_deleted");
  const deleted = await h.call("terminal.delete", { id, generation: 1, keep_logs: false });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.logs_retained, false);
  assert.equal(fs.existsSync(path.join(h.dir, "state", "logs", id)), false);
  assert.equal(command()?.command ?? null, null);
});

// R6: replies a client never reads (here, auth errors that echo a 32 KiB id)
// must not grow the daemon without bound.
test("a client that never reads its replies cannot grow daemon memory", { timeout: 30000 }, async () => {
  const { encodeFrame } = await import("../../packages/protocol/index.js");
  const h = await isolated();
  const rss = () => Number(execFileSync("/bin/ps", ["-o", "rss=", "-p", String(h.daemon.pid)], { encoding: "utf8" }).trim());
  const socket = net.connect(h.daemon.pipe);
  cleanups.push(() => { socket.destroy(); });
  socket.on("error", () => { /* disconnected by the daemon is fine */ });
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.pause();
  const frame = encodeFrame({ jsonrpc: "2.0", method: "ping", id: "r".repeat(32 * 1024), auth: "wrong" });
  const baseline = rss();
  for (let i = 0; i < 1024 && !socket.destroyed; i++) socket.write(frame);
  await sleep(1500);
  const grown = rss() - baseline;
  assert.ok(grown < 8 * 1024, `daemon RSS grew by ${grown} KiB for replies nobody read`);
  const ping = await h.probe.request<any>("ping", {}, 1000);
  assert.equal(ping.ok, true, JSON.stringify(ping));
});
