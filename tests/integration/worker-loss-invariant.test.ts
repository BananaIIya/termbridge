import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-invariant-"));
process.env.TERMBRIDGE_HOME = home;

const { processExists } = await import("../../packages/process-control/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Row = { id: string; status?: string; generation?: number; latest_seq?: number; reachable?: boolean; connectivity?: string; worker_pid?: number | null };

let daemon: DaemonProcess;
const client = new DaemonClient();

before(async () => {
  daemon = await startDaemon(home);
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function row(id: string): Promise<Row | null> {
  const listed = await client.request<{ terminals?: Row[] }>("terminal.list", { project_root: home });
  return (listed.terminals ?? []).find((entry) => entry.id === id) ?? null;
}

async function untilRow(id: string, check: (row: Row) => boolean, what: string, ms: number): Promise<Row> {
  const deadline = Date.now() + ms;
  let last: Row | null = null;
  while (Date.now() < deadline) {
    last = await row(id);
    if (last && check(last)) return last;
    await sleep(200);
  }
  assert.fail(`timed out waiting for ${what}; last row: ${JSON.stringify(last)}`);
}

async function waitForSeq(id: string, minSeq: number, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  let seq = 0;
  while (Date.now() < deadline) {
    seq = (await row(id))?.latest_seq ?? 0;
    if (seq >= minSeq) return seq;
    await sleep(150);
  }
  return seq;
}

test("severing the worker pipe must not kill a live terminal", { timeout: 90000 }, async () => {
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "invariant",
    project_root: home,
    command: outputCommand("ready-invariant")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  // No attach listeners exist here: latest_seq advancing proves the compact
  // terminal.seq metadata notifications reach the daemon without a body subscription.
  const firstSeq = await waitForSeq(id, 1, 15000);
  assert.ok(firstSeq >= 1, "worker should report output seq without attach listeners");

  const metaBefore = readWorkerMeta(id)!;
  assert.ok(processExists(metaBefore.ptyPid!), "PTY must be alive before the pipe drop");

  // A stopped worker cannot answer heartbeats: after three misses the daemon
  // declares the connection lost, exactly as if the pipe had been severed. The
  // process still exists, so it must be treated as unreachable, never as dead.
  process.kill(metaBefore.pid, "SIGSTOP");
  let severed: Row;
  try {
    severed = await untilRow(id, (r) => r.reachable === false || r.connectivity !== "CONNECTED", "the daemon to notice the lost connection", 25000);
  } finally {
    process.kill(metaBefore.pid, "SIGCONT");
  }
  assert.notEqual(severed.status, "LOST", `a live worker must not be marked LOST: ${JSON.stringify(severed)}`);
  assert.ok(processExists(metaBefore.pid), "worker must survive the pipe drop");
  assert.ok(processExists(metaBefore.ptyPid!), "PTY must survive the pipe drop");

  const readopted = await untilRow(id, (r) => r.reachable === true, "the daemon to re-adopt the worker", 30000);
  assert.notEqual(readopted.status, "LOST");
  assert.equal(readopted.generation, generation, "re-adoption keeps the generation");

  const metaAfter = readWorkerMeta(id)!;
  assert.equal(metaAfter.pid, metaBefore.pid, "worker process must not be restarted");
  assert.ok(processExists(metaAfter.pid), "worker must survive the pipe drop");
  assert.ok(processExists(metaAfter.ptyPid!), "PTY must survive the pipe drop");
  if (readopted.worker_pid != null) assert.equal(readopted.worker_pid, metaBefore.pid);

  const seqBeforeSend = (await row(id))?.latest_seq ?? firstSeq;
  const sent = await client.request("terminal.send", { id, generation, text: outputCommand("after-drop"), submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  const afterSeq = await waitForSeq(id, seqBeforeSend + 1, 15000);
  assert.ok(afterSeq > seqBeforeSend, `output must keep flowing after re-adoption (before=${seqBeforeSend}, after=${afterSeq})`);

  await client.request("terminal.stop", { id, generation, force: true, project_root: home });
  const deleted = await client.request("terminal.delete", { id, generation: (await row(id))?.generation ?? generation, project_root: home });
  assert.equal(deleted.ok, true, deleted.message);
});

test("a hard worker crash marks the terminal lost and cleans up the PTY", { timeout: 60000 }, async () => {
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", { name: "dead-worker", project_root: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  await untilRow(id, (r) => r.reachable === true, "the worker to be adopted", 15000);

  const meta = readWorkerMeta(id)!;
  assert.ok(processExists(meta.ptyPid!), "PTY must be alive before the crash");
  // SIGTERM runs the worker's flush-and-announce path (EXITED + exit.json).
  // A crash is a signal the process cannot handle.
  process.kill(meta.pid, "SIGKILL");

  const lost = await untilRow(id, (r) => r.status === "LOST", "the terminal to be marked LOST after a real worker death", 15000);
  assert.equal(lost.status, "LOST");

  const ptyDeadline = Date.now() + 10000;
  while (Date.now() < ptyDeadline && processExists(meta.ptyPid!)) await sleep(300);
  assert.ok(!processExists(meta.ptyPid!), "PTY tree must be cleaned up after the worker is confirmed dead");

  const health = await new DaemonClient().request<{ ok?: boolean; lost_terminals?: number; workers_unreachable?: number }>("health");
  assert.equal(health.ok, false, "health must not stay ok:true after a live worker is gone");
  assert.ok((health.lost_terminals ?? 0) >= 1 || (health.workers_unreachable ?? 0) >= 1, JSON.stringify(health));

  const deleted = await client.request("terminal.delete", { id, generation: lost.generation ?? created.terminal!.generation, project_root: home });
  assert.equal(deleted.ok, true, deleted.message);
});
