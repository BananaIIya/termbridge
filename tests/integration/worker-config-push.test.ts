// Workers never read config.json: a retention change reaches a running
// terminal only because the daemon pushes it (docs/WORKER_PROTOCOL.md §6).
// Black-box: the worker's own diagnostics (config_updates, retention) are
// surfaced through terminal.diagnostics, so the push is observable from outside.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-config-push-"));
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { DEFAULT_CONFIG, saveConfig } = await import("../../packages/config/index.js");
const { resolveWorkerConfig } = await import("../../packages/worker-protocol/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type WorkerDiagnostics = { config_updates?: number; retention?: { max_disk_bytes: number; max_age_ms: number } } | null;
type Diagnostics = { terminals?: Array<{ id: string; reachable?: boolean; worker?: WorkerDiagnostics }> };

let daemon: DaemonProcess;

before(async () => {
  saveConfig(structuredClone(DEFAULT_CONFIG));
  daemon = await startDaemon(home);
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function workerDiagnostics(client: InstanceType<typeof DaemonClient>, id: string): Promise<NonNullable<WorkerDiagnostics> | null> {
  const result = await client.request<Diagnostics>("terminal.diagnostics", { project_root: home });
  assert.equal(result.ok, true, result.message);
  const entry = (result.terminals ?? []).find((terminal) => terminal.id === id);
  return entry?.worker ?? null;
}

async function untilWorker(client: InstanceType<typeof DaemonClient>, id: string, check: (worker: NonNullable<WorkerDiagnostics>) => boolean, what: string, timeoutMs: number): Promise<NonNullable<WorkerDiagnostics>> {
  const deadline = Date.now() + timeoutMs;
  let last: WorkerDiagnostics = null;
  while (Date.now() < deadline) {
    last = await workerDiagnostics(client, id);
    if (last && check(last)) return last;
    await sleep(200);
  }
  assert.fail(`timed out waiting for ${what}; last worker diagnostics: ${JSON.stringify(last)}`);
}

test("a retention change reaches a live worker on the next heartbeat, once", { timeout: 60000 }, async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", { name: "config-push", project_root: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;

  // Adoption pushes the current config without waiting for it.
  const adopted = await untilWorker(client, id, (worker) => (worker.config_updates ?? 0) >= 1, "the adoption push", 10000);
  const baselineUpdates = adopted.config_updates!;
  const initial = resolveWorkerConfig(DEFAULT_CONFIG);
  assert.deepEqual(adopted.retention, { max_disk_bytes: initial.retention_max_disk_bytes, max_age_ms: initial.retention_max_age_ms });

  const changed = structuredClone(DEFAULT_CONFIG);
  changed.retention.max_disk_mb_total = 64;
  changed.retention.max_age_days = 5;
  saveConfig(changed);
  const resolved = resolveWorkerConfig(changed);
  const expected = { max_disk_bytes: resolved.retention_max_disk_bytes, max_age_ms: resolved.retention_max_age_ms };
  assert.notDeepEqual(expected, adopted.retention, "the test config must actually change the worker quota");
  // The daemon re-reads config.json within ~2 s and pushes on the next heartbeat (3 s).
  const pushed = await untilWorker(client, id, (worker) => JSON.stringify(worker.retention) === JSON.stringify(expected), "the changed retention to reach the worker", 12000);
  assert.deepEqual(pushed.retention, expected);
  assert.equal(pushed.config_updates, baselineUpdates + 1, "exactly one push carries the change");

  // Two more heartbeats: an unchanged config is not pushed again.
  await sleep(7000);
  const settled = await workerDiagnostics(client, id);
  assert.ok(settled, "worker must stay reachable");
  assert.equal(settled.config_updates, baselineUpdates + 1, "an unchanged config is not pushed again");
  assert.deepEqual(settled.retention, expected);

  const deleted = await client.request("terminal.delete", { id, generation: created.terminal!.generation, project_root: home });
  assert.equal(deleted.ok, true, deleted.message);
});
