import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-orphan-"));
process.env.TERMBRIDGE_HOME = home;
// Only the grace test shortens the orphan grace. The others run with the
// default (24 h), so a worker that exits there was ended by home_gone alone.
delete process.env.TERMBRIDGE_WORKER_ORPHAN_MS;
const SHORT_GRACE = { TERMBRIDGE_WORKER_ORPHAN_MS: "1500" };

const { startDaemon, waitForExit } = await import("../helpers/daemon-process.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

after(() => {
  killHomeWorkers();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("a worker with no daemon reconnect exits after the orphan grace and reaps its PTY", { timeout: 20000 }, async () => {
  const daemon = await startDaemon(home, SHORT_GRACE);
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; worker_pid?: number; pid?: number } }>("terminal.create", {
    name: "orphan",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const workerPid = created.terminal!.worker_pid!;
  const ptyPid = created.terminal!.pid!;
  assert.equal(processExists(workerPid), true);
  assert.equal(processExists(ptyPid), true);
  await client.request("daemon.shutdown", {});
  client.close();
  assert.equal(await waitForExit(daemon), 0);
  assert.equal(processExists(workerPid), true, "worker must stay up through a brief disconnect");
  await sleep(400);
  assert.equal(processExists(workerPid), true, "400ms is inside the 1500ms grace");
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && processExists(workerPid)) await sleep(100);
  assert.equal(processExists(workerPid), false, "worker must self-exit once the orphan grace elapses");
  const ptyDeadline = Date.now() + 3000;
  while (Date.now() < ptyDeadline && processExists(ptyPid)) await sleep(100);
  assert.equal(processExists(ptyPid), false, "orphan exit must reap the PTY, not leave a shell on pid 1");
});

test("removing TERMBRIDGE_HOME makes the worker exit without waiting the full grace", { timeout: 15000 }, async () => {
  const doomed = fs.mkdtempSync(path.join(os.tmpdir(), "tb-orphan-rm-"));
  const previous = process.env.TERMBRIDGE_HOME;
  process.env.TERMBRIDGE_HOME = doomed;
  try {
    const daemon = await startDaemon(doomed);
    const client = new DaemonClient();
    const created = await client.request<{ terminal?: { worker_pid?: number } }>("terminal.create", {
      name: "gone-home",
      project_root: doomed
    });
    assert.equal(created.ok, true, created.message);
    const workerPid = created.terminal!.worker_pid!;
    await client.request("daemon.shutdown", {});
    client.close();
    await waitForExit(daemon);
    fs.rmSync(doomed, { recursive: true, force: true });
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline && processExists(workerPid)) await sleep(100);
    assert.equal(processExists(workerPid), false, "gone HOME must terminate the worker");
  } finally {
    process.env.TERMBRIDGE_HOME = previous;
  }
});

test("a worker never recreates a deleted TERMBRIDGE_HOME on its way out", { timeout: 20000 }, async () => {
  const doomed = fs.mkdtempSync(path.join(os.tmpdir(), "tb-orphan-recreate-"));
  const previousHome = process.env.TERMBRIDGE_HOME;
  const previousDiagnostics = process.env.TERMBRIDGE_DIAGNOSTICS_FILE;
  process.env.TERMBRIDGE_HOME = doomed;
  delete process.env.TERMBRIDGE_DIAGNOSTICS_FILE;
  try {
    const daemon = await startDaemon(doomed);
    const client = new DaemonClient();
    const created = await client.request<{ terminal?: { worker_pid?: number } }>("terminal.create", {
      name: "no-recreate",
      project_root: doomed
    });
    assert.equal(created.ok, true, created.message);
    const workerPid = created.terminal!.worker_pid!;
    await client.request("daemon.shutdown", {});
    client.close();
    await waitForExit(daemon);
    fs.rmSync(doomed, { recursive: true, force: true });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && processExists(workerPid)) await sleep(100);
    assert.equal(processExists(workerPid), false, "gone HOME must terminate the worker");
    await sleep(500);
    assert.equal(fs.existsSync(doomed), false, `worker recreated the deleted state root: ${fs.existsSync(doomed) ? fs.readdirSync(doomed).join(",") : ""}`);
  } finally {
    process.env.TERMBRIDGE_HOME = previousHome;
    if (previousDiagnostics === undefined) delete process.env.TERMBRIDGE_DIAGNOSTICS_FILE;
    else process.env.TERMBRIDGE_DIAGNOSTICS_FILE = previousDiagnostics;
    fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});
