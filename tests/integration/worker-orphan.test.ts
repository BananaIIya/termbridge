import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-orphan-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
process.env.TERMBRIDGE_WORKER_ORPHAN_MS = "1500";

const { spawnWorkerProcess, waitForWorker } = await import("../../apps/daemon/worker-spawn.js");
const { WorkerClient } = await import("../../apps/daemon/worker-client.js");
const { processExists } = await import("../../packages/security/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

after(() => {
  killHomeWorkers();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a worker with no daemon reconnect exits after the orphan grace and reaps its PTY", { timeout: 20000 }, async () => {
  const id = randomUUID();
  const spawned = spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 80, rows: 24 });
  assert.ok(spawned.pid && processExists(spawned.pid));
  const meta = await waitForWorker(id, 15000, 1, spawned.child);
  const client = new WorkerClient(meta.pipe);
  try {
    await client.connect(4000);
    const ping = await client.request<{ ok?: boolean }>("ping", {}, 2000);
    assert.equal(ping.ok, true);
  } finally {
    client.close();
  }
  assert.equal(processExists(meta.pid), true, "worker must stay up through a brief disconnect");
  assert.equal(processExists(meta.ptyPid!), true);
  await sleep(400);
  assert.equal(processExists(meta.pid), true, "400ms is inside the 1500ms grace");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && processExists(meta.pid)) await sleep(100);
  assert.equal(processExists(meta.pid), false, "worker must self-exit once the orphan grace elapses");
  const ptyDeadline = Date.now() + 3000;
  while (Date.now() < ptyDeadline && processExists(meta.ptyPid!)) await sleep(100);
  assert.equal(processExists(meta.ptyPid!), false, "orphan exit must reap the PTY, not leave a shell on pid 1");
});

test("removing TERMBRIDGE_HOME makes the worker exit without waiting the full grace", { timeout: 15000 }, async () => {
  const id = randomUUID();
  const spawned = spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 80, rows: 24 });
  const meta = await waitForWorker(id, 15000, 1, spawned.child);
  const client = new WorkerClient(meta.pipe);
  await client.connect(4000);
  await client.request("ping", {}, 2000);
  client.close();
  fs.rmSync(home, { recursive: true, force: true });
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && processExists(meta.pid)) await sleep(100);
  assert.equal(processExists(meta.pid), false, "gone HOME must terminate the worker");
});
