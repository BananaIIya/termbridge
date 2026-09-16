import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-invariant-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { pipeNameForUser } = await import("../../packages/state-paths/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { writePidFile } = await import("../../packages/fs-safe/index.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

let registry: Registry;
let sessions: SessionManager;
let ipc: IpcServer;

before(async () => {
  registry = new Registry();
  sessions = new SessionManager(registry);
  ipc = new IpcServer(registry, sessions);
  await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: Date.now(), pipe: pipeNameForUser() });
});

after(async () => {
  await sessions.disposeAll();
  killHomeWorkers();
  await ipc.close();
  registry.close();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForSeq(id: string, minSeq: number, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  let seq = 0;
  while (Date.now() < deadline) {
    seq = registry.get(id)?.latest_seq ?? 0;
    if (seq >= minSeq) return seq;
    await sleep(150);
  }
  return seq;
}

test("severing the worker pipe must not kill a live terminal", async () => {
  const created = await sessions.create({
    name: "invariant",
    projectRoot: home,
    command: outputCommand("ready-invariant")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;

  // No attach listeners exist here: latest_seq advancing proves the compact
  // terminal.seq metadata notifications reach the daemon without a body subscription.
  const firstSeq = await waitForSeq(id, 1, 15000);
  assert.ok(firstSeq >= 1, "worker should report output seq without attach listeners");

  const metaBefore = readWorkerMeta(id)!;
  assert.ok(processExists(metaBefore.ptyPid!), "PTY must be alive before the pipe drop");

  const internals = sessions.workers as unknown as {
    live: Map<string, { worker: { socket: net.Socket | null } }>;
  };
  const socket = internals.live.get(id)?.worker.socket;
  assert.ok(socket, "daemon must hold an active worker socket");
  socket.destroy();

  const reconnectDeadline = Date.now() + 10000;
  while (Date.now() < reconnectDeadline && !sessions.hasLive(id)) await sleep(200);
  assert.ok(sessions.hasLive(id), "daemon must re-adopt the worker after a pipe drop");

  const metaAfter = readWorkerMeta(id)!;
  assert.equal(metaAfter.pid, metaBefore.pid, "worker process must not be restarted");
  assert.ok(processExists(metaAfter.pid), "worker must survive the pipe drop");
  assert.ok(processExists(metaAfter.ptyPid!), "PTY must survive the pipe drop");
  assert.notEqual(registry.get(id)?.status, "LOST");

  const sent = await sessions.send({ id, generation: 1, text: outputCommand("after-drop"), submit: true });
  assert.equal(sent.ok, true, sent.message);
  const afterSeq = await waitForSeq(id, firstSeq + 1, 15000);
  assert.ok(afterSeq > firstSeq, `output must keep flowing after re-adoption (before=${firstSeq}, after=${afterSeq})`);

  await sessions.stop({ id, generation: 1, force: true });
  await sessions.delete({ id, generation: registry.get(id)!.generation });
});

test("a hard worker crash marks the terminal lost and cleans up the PTY", async () => {
  const created = await sessions.create({ name: "dead-worker", projectRoot: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const liveDeadline = Date.now() + 15000;
  while (Date.now() < liveDeadline && !sessions.hasLive(id)) await sleep(200);
  assert.ok(sessions.hasLive(id), "worker must be adopted first");

  const meta = readWorkerMeta(id)!;
  assert.ok(processExists(meta.ptyPid!), "PTY must be alive before the crash");
  // SIGTERM now runs the worker's flush-and-announce path (EXITED + exit.json).
  // A crash is a signal the process cannot handle.
  process.kill(meta.pid, "SIGKILL");

  const lostDeadline = Date.now() + 15000;
  while (Date.now() < lostDeadline && registry.get(id)?.status !== "LOST") await sleep(300);
  assert.equal(registry.get(id)?.status, "LOST", "terminal must be marked LOST after a real worker death");

  const ptyDeadline = Date.now() + 10000;
  while (Date.now() < ptyDeadline && processExists(meta.ptyPid!)) await sleep(300);
  assert.ok(!processExists(meta.ptyPid!), "PTY tree must be cleaned up after the worker is confirmed dead");

  const health = await new DaemonClient().request<{
    ok?: boolean;
    lost_terminals?: number;
    workers_unreachable?: number;
  }>("health");
  assert.equal(health.ok, false, "health must not stay ok:true after a live worker is gone");
  assert.ok(
    (health.lost_terminals ?? 0) >= 1 || (health.workers_unreachable ?? 0) >= 1,
    JSON.stringify(health)
  );

  await sessions.delete({ id, generation: registry.get(id)!.generation });
});
