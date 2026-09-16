import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { after, afterEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-daemon-singleton-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
delete process.env.TERMBRIDGE_LAUNCHD;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { daemonLaunch } = await import("../../packages/entrypoints/index.js");
const { pipeNameForUser } = await import("../../packages/state-paths/index.js");
const children: ChildProcess[] = [];
const clients: InstanceType<typeof DaemonClient>[] = [];
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function launch(extraEnv: Record<string, string> = {}) {
  const { executable, args } = daemonLaunch();
  const child = spawn(executable, args, { env: { ...process.env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "", err = "";
  const ended = new Promise<void>(resolve => child.once("exit", () => resolve()));
  const ready = new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`startup timeout: ${out} ${err}`)), 20000);
    child.stdout!.on("data", chunk => {
      out += chunk.toString();
      if (out.includes("\n")) { clearTimeout(timer); try { resolve(JSON.parse(out.trim().split("\n")[0]!)); } catch (error) { reject(error); } }
    });
    child.stderr!.on("data", chunk => { err += chunk.toString(); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", (code, signal) => { clearTimeout(timer); reject(Error(`early exit ${code}/${signal}: ${err}`)); });
  });
  return { child, ready, ended, get out() { return out; }, get err() { return err; } };
}

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  for (const child of children) if (child.exitCode === null && child.signalCode === null) {
    try { if (process.platform !== "win32") child.kill("SIGCONT"); child.kill("SIGTERM"); } catch {}
  }
  const deadline = Date.now() + 2000;
  while (children.some(child => child.exitCode === null && child.signalCode === null) && Date.now() < deadline) await sleep(25);
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} }
  if (process.platform !== "win32") fs.rmSync(pipeNameForUser(), { force: true });
});
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("a paused daemon retains its singleton lock and existing connection", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const first = launch();
  const running = await first.ready;
  const client = new DaemonClient(); clients.push(client);
  await client.ensureReady();
  first.child.kill("SIGSTOP");
  try {
    const second = launch();
    const refused = await second.ready;
    await second.ended;
    assert.equal(refused.ok, false);
    assert.equal(refused.already_running, true);
    assert.equal(second.child.exitCode, 1);
  } finally { first.child.kill("SIGCONT"); }
  const health = await client.request<any>("health");
  assert.equal(health.pid, running.pid);
  assert.equal(first.child.exitCode, null);
});

test("simultaneous startup elects one daemon and a crash releases its lock", { timeout: 30000 }, async () => {
  const first = launch(), second = launch();
  const results = await Promise.all([first.ready, second.ready]);
  assert.equal(results.filter(result => result.ok && !result.already_running).length, 1, JSON.stringify(results));
  const winner = results[0].already_running ? second : first;
  const loser = winner === first ? second : first;
  await loser.ended;
  winner.child.kill("SIGKILL");
  await winner.ended;
  const replacement = launch();
  const ready = await replacement.ready;
  assert.equal(ready.ok, true);
  assert.ok(!ready.already_running);
  assert.notEqual(ready.pid, winner.child.pid);
  const client = new DaemonClient(); clients.push(client);
  assert.equal((await client.request<any>("health")).pid, replacement.child.pid);
});

test("launchd takeover waits for the previous daemon to release ownership", { skip: process.platform !== "darwin", timeout: 30000 }, async () => {
  const first = launch();
  await first.ready;
  const takeover = launch({ TERMBRIDGE_LAUNCHD: "1" });
  const ready = await takeover.ready;
  await first.ended;
  assert.equal(first.child.exitCode, 0);
  assert.equal(ready.ok, true);
  assert.ok(!ready.already_running);
  const client = new DaemonClient(); clients.push(client);
  assert.equal((await client.request<any>("health")).pid, takeover.child.pid);
});

test("launchd takeover waits out a slow registry close instead of fatal sqlite lock", { skip: process.platform !== "darwin", timeout: 30000 }, async () => {
  const first = launch({ TERMBRIDGE_SHUTDOWN_HOLD_MS: "1500" });
  await first.ready;
  const started = Date.now();
  const takeover = launch({ TERMBRIDGE_LAUNCHD: "1" });
  const ready = await takeover.ready;
  await first.ended;
  assert.equal(first.child.exitCode, 0, first.err);
  assert.equal(ready.ok, true, takeover.err);
  assert.ok(!ready.already_running);
  assert.doesNotMatch(takeover.err, /database is locked|Registry sqlite is still locked/);
  assert.ok(Date.now() - started >= 1400, `takeover returned too fast (${Date.now() - started}ms); did not wait for the old registry`);
  const client = new DaemonClient(); clients.push(client);
  const health = await client.request<any>("health");
  assert.equal(health.pid, takeover.child.pid);
  assert.equal(health.ok, true);
});
