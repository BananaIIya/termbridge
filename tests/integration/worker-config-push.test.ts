// Workers never read config.json: a retention change reaches a running
// terminal only because the daemon pushes it (docs/WORKER_PROTOCOL.md §6).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-config-push-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";

const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DEFAULT_CONFIG, saveConfig } = await import("../../packages/config/index.js");
const { resolveWorkerConfig } = await import("../../packages/worker-protocol/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

const registry = new Registry();
const sessions = new SessionManager(registry);

after(async () => {
  await sessions.disposeAll();
  killHomeWorkers();
  registry.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

async function until(check: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("a retention change reaches a live worker on the next heartbeat, once", { timeout: 30000 }, async () => {
  saveConfig(structuredClone(DEFAULT_CONFIG));
  const created = await sessions.create({ name: "config-push", projectRoot: home });
  assert.equal(created.ok, true, created.message);
  const manager = sessions as any;
  const live = manager.workers.live.get(created.terminal!.id);
  assert.ok(live.capabilities.has("config.update"), "a protocol-2 worker advertises config.update");

  const pushed: unknown[] = [];
  const call = live.worker.call.bind(live.worker);
  live.worker.call = async (method: string, params: any, timeout?: number) => {
    if (method === "config.update") pushed.push(params.config);
    return call(method, params, timeout);
  };
  // Adoption pushes the current config without waiting for it.
  await until(() => live.configPushed !== null, "the adoption push");
  // One round of our own: a periodic heartbeat already in progress would make beat() a no-op.
  const beat = async () => {
    await until(() => !manager.workers.beating, "the heartbeat in progress");
    await manager.workers.beat();
  };

  const changed = structuredClone(DEFAULT_CONFIG);
  changed.retention.max_disk_mb_total = 64;
  changed.retention.max_age_days = 5;
  saveConfig(changed);
  await beat();
  assert.equal(pushed.length, 1, "the changed config is pushed");
  assert.deepEqual(pushed[0], resolveWorkerConfig(changed));

  await beat();
  assert.equal(pushed.length, 1, "an unchanged config is not pushed again");

  const deleted = await sessions.delete({ id: created.terminal!.id, generation: created.terminal!.generation, projectRoot: home });
  assert.equal(deleted.ok, true, deleted.message);
});
