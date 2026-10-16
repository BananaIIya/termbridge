import "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { removeHome, startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

// The core promise: a daemon that dies without any chance to clean up (SIGKILL,
// a panic's exit, launchd giving up) leaves every terminal running, and the next
// daemon re-adopts the same worker and shell with no hole in the output.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-sigkill-"));
process.env.TERMBRIDGE_HOME = home;
// The real default grace, not a test override.
delete process.env.TERMBRIDGE_WORKER_ORPHAN_MS;

const { processExists } = await import("../../packages/process-control/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Row = { id: string; status?: string; generation?: number; reachable?: boolean; worker_pid?: number | null; pid?: number | null };

const HEARTBEAT_MS = 3000;
const TICK_MS = 200;
const counterFile = path.join(home, "counter");
let daemon: DaemonProcess | undefined;

after(async () => {
  if (daemon) await stopDaemon(daemon);
  killHomeWorkers();
  removeHome(home);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function counter(): number {
  try { return Number(fs.readFileSync(counterFile, "utf8").trim()) || 0; } catch { return 0; }
}

async function untilCounter(min: number, ms: number): Promise<number> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && counter() < min) await sleep(100);
  return counter();
}

async function row(client: InstanceType<typeof DaemonClient>, id: string): Promise<Row | null> {
  const listed = await client.request<{ terminals?: Row[] }>("terminal.list", { project_root: home });
  return (listed.terminals ?? []).find((entry) => entry.id === id) ?? null;
}

async function readAll(client: InstanceType<typeof DaemonClient>, id: string, generation: number): Promise<string> {
  let cursor = `tb1:${id}:${generation}:1`;
  let output = "";
  for (let page = 0; page < 200; page++) {
    const read = await client.request<{ content: string; next_cursor: string }>("terminal.read", { cursor, format: "events", max_bytes: 1048576, max_lines: 5000, project_root: home });
    assert.equal(read.ok, true, read.message);
    const events = JSON.parse(read.content) as Array<{ seq: number; text: string }>;
    for (const event of events) output += event.text;
    if (!events.length || read.next_cursor === cursor) break;
    cursor = read.next_cursor;
  }
  return output;
}

test("a SIGKILLed daemon's terminal keeps running and is re-adopted with the same processes", { timeout: 90000 }, async () => {
  daemon = await startDaemon(home);
  let client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number; worker_pid?: number; pid?: number } }>("terminal.create", {
    name: "survivor",
    project_root: home,
    command: `i=0; while :; do i=$((i + 1)); printf 'tick-%d\\n' "$i"; printf '%d\\n' "$i" > '${counterFile}'; sleep ${TICK_MS / 1000}; done`
  });
  assert.equal(created.ok, true, created.message);
  const { id, generation } = created.terminal!;
  const workerPid = created.terminal!.worker_pid!;
  const shellPid = created.terminal!.pid!;
  assert.ok(workerPid > 0 && shellPid > 0, JSON.stringify(created.terminal));
  assert.ok((await untilCounter(3, 15000)) >= 3, "the job never started counting");
  const meta = readWorkerMeta(id)!;
  assert.equal(meta.pid, workerPid);

  client.close();
  daemon.child.kill("SIGKILL");
  assert.equal(await daemon.exited, null, "SIGKILL leaves no exit code");
  daemon = undefined;
  const atKill = counter();

  // Several heartbeats with no daemon: nothing may notice and stop the shell.
  await sleep(4 * HEARTBEAT_MS);
  assert.equal(processExists(workerPid), true, "the worker died with the daemon");
  assert.equal(processExists(shellPid), true, "the shell died with the daemon");
  const beforeRestart = counter();
  const expected = (4 * HEARTBEAT_MS) / TICK_MS;
  assert.ok(beforeRestart - atKill >= expected / 3, `the job stalled without a daemon: ${atKill} -> ${beforeRestart}, expected about +${expected}`);

  daemon = await startDaemon(home);
  client = new DaemonClient();
  try {
    const deadline = Date.now() + 20000;
    let current: Row | null = null;
    while (Date.now() < deadline) {
      current = await row(client, id);
      if (current?.status === "RUNNING" && current.reachable) break;
      await sleep(200);
    }
    assert.equal(current?.status, "RUNNING", `not re-adopted: ${JSON.stringify(current)}`);
    assert.equal(current?.reachable, true, `re-adopted but not reachable: ${JSON.stringify(current)}`);
    assert.equal(current?.generation, generation, "re-adoption must not start a new generation");
    assert.equal(current?.worker_pid, workerPid, "a different worker was adopted");
    const metaAfter = readWorkerMeta(id)!;
    assert.equal(metaAfter.pid, workerPid, "worker pid changed across the restart");
    assert.equal(metaAfter.ptyPid, meta.ptyPid, "shell pid changed across the restart");
    assert.equal(processExists(shellPid), true);

    const settled = await untilCounter(beforeRestart + 5, 10000);
    assert.ok(settled >= beforeRestart + 5, "the job stopped counting after re-adoption");

    // Every tick the shell printed, including those while no daemon existed, is in the log.
    const ticks = [...(await readAll(client, id, generation)).matchAll(/tick-(\d+)/g)].map((match) => Number(match[1]));
    assert.ok(ticks.length > 0, "no ticks in the terminal output");
    const seen = new Set(ticks);
    const highest = Math.max(...ticks);
    assert.ok(highest >= beforeRestart, `output stops at tick ${highest}, the job reached ${beforeRestart}`);
    const missing = Array.from({ length: highest }, (_, index) => index + 1).filter((tick) => !seen.has(tick));
    assert.deepEqual(missing, [], `output has gaps (${missing.length} of ${highest} ticks missing)`);
  } finally {
    client.close();
  }
});
