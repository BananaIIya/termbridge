import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-uninstall-check-"));
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { stopForUninstall } = await import("../../apps/cli/uninstall-cleanup.js");
const { readPidFile } = await import("../../packages/fs-safe/index.js");
const { listWorkerMetas } = await import("../../packages/worker-meta/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("uninstall cleanup re-adopts orphaned workers and confirms termination before returning", { timeout: 45000 }, async () => {
  const client = new DaemonClient();
  try {
    await client.ensureDaemon();
    const created = await client.request<any>("terminal.create", { name: "orphan", project_root: home });
    assert.equal(created.ok, true, created.message);
    const workers = listWorkerMetas(); assert.equal(workers.length, 1);
    const daemon = readPidFile()!;
    await client.request("daemon.shutdown", {}); client.close();
    const deadline = Date.now() + 5000;
    while (processExists(daemon.pid) && Date.now() < deadline) await sleep(50);
    assert.equal(processExists(daemon.pid), false);
    assert.equal(processExists(workers[0]!.pid), true, "normal daemon stop preserves worker");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { autostart: false, start_mode: "manual" } }));
    await stopForUninstall();
    assert.equal(processExists(workers[0]!.pid), false);
    if (workers[0]!.ptyPid) assert.equal(processExists(workers[0]!.ptyPid!), false);
    assert.ok(fs.existsSync(home), "cleanup test must not invoke config removal or purge");
  } finally {
    client.close(); killHomeWorkers();
    const daemon = readPidFile(); if (daemon && processExists(daemon.pid)) process.kill(daemon.pid);
  }
});
