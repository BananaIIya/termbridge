import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, waitForExit, type DaemonProcess } from "../helpers/daemon-process.js";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-release-"));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta, removeWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));

function home(config: object = {}) {
  const dir = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = dir;
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify(config));
  return dir;
}

async function setup() {
  const dir = home({ retention: { max_disk_mb_total: 200 } });
  let daemon: DaemonProcess = await startDaemon(dir);
  const client = new DaemonClient();
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: dir, ...params }, timeout);
  cleanups.push(async () => {
    client.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); }
  });
  const created = await call("terminal.create", { name: "release" });
  assert.equal(created.ok, true, created.message);
  const id: string = created.terminal.id;
  return {
    dir, id, call,
    async disconnect() {
      assert.equal((await call("daemon.shutdown")).ok, true);
      client.close();
      assert.notEqual(await waitForExit(daemon), null);
    },
    async restart() { daemon = await startDaemon(dir); }
  };
}

for (const config of [{ autostart: false, start_mode: "detached" }, { autostart: true, start_mode: "manual" }]) {
  test(`startup policy ${JSON.stringify(config)} prevents automatic spawning but permits explicit start and connection`, async () => {
    const dir = home({ daemon: config });
    const client = new DaemonClient();
    cleanups.push(async () => {
      await client.request("daemon.shutdown", { kill_workers: true });
      client.close();
      const deadline = Date.now() + 5000;
      while (fs.existsSync(path.join(dir, "daemon.pid")) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
      killHomeWorkers();
    });
    await assert.rejects(client.ensureDaemon(), /automatic startup is disabled/);
    assert.equal(fs.existsSync(path.join(dir, "daemon.pid")), false);
    await client.ensureDaemon({ explicitStart: true });
    await client.ensureDaemon();
    assert.equal((await client.request("ping")).ok, true);
  });
}

for (const connection of ["attached", "disconnected", "metadata-missing"] as const) {
  test(`force stop terminates a suspended ${connection} worker and its PTY`, { timeout: 40000 }, async () => {
    const h = await setup();
    const meta = readWorkerMeta(h.id)!;
    if (connection !== "attached") await h.disconnect();
    process.kill(meta.pid, "SIGSTOP");
    cleanups.push(async () => { try { process.kill(meta.pid, "SIGCONT"); } catch { /* terminated */ } });
    if (connection === "metadata-missing") removeWorkerMeta(h.id);
    if (connection !== "attached") await h.restart();
    assert.equal((await h.call("terminal.stop", { id: h.id, generation: 2, force: true })).code, "GENERATION_MISMATCH");
    assert.equal(processExists(meta.pid), true);
    const stopped = await h.call("terminal.stop", { id: h.id, generation: 1, force: true });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.status, "EXITED");
    const inspected = await h.call("terminal.inspect", { id: h.id });
    assert.equal(inspected.terminal.output_complete, null);
    assert.equal(inspected.terminal.termination_reason, "force_stop");
    assert.equal(processExists(meta.pid), false);
    assert.equal(meta.ptyPid != null && processExists(meta.ptyPid), false);
    const next = await h.call("terminal.create", { name: "release" });
    assert.equal(next.ok, true, next.message);
    assert.equal(next.terminal.generation, 2);
  });
}

test("delete unlinks terminal-root links in all three stores and reports unsafe ancestors as retained", async () => {
  const h = await setup();
  assert.equal((await h.call("terminal.stop", { id: h.id, generation: 1, force: true })).ok, true);
  const outside = path.join(h.dir, "outside");
  fs.mkdirSync(outside);
  const script = path.join(outside, "script");
  fs.writeFileSync(script, "unchanged", { mode: 0o755 });
  for (const kind of ["logs", "screens", "commands"]) {
    const target = path.join(h.dir, "state", kind, h.id);
    fs.rmSync(target, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(outside, target);
  }
  const deleted = await h.call("terminal.delete", { id: h.id, generation: 1 });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(deleted.logs_retained, false);
  for (const kind of ["logs", "screens", "commands"]) {
    assert.equal(fs.lstatSync(path.join(h.dir, "state", kind, h.id), { throwIfNoEntry: false }), undefined);
  }
  assert.equal(fs.readFileSync(script, "utf8"), "unchanged");
  assert.equal(fs.statSync(script).mode & 0o777, 0o755);

  const next = await h.call("terminal.create", { name: "ancestor" });
  const id = next.terminal.id;
  assert.equal((await h.call("terminal.stop", { id, generation: 1, force: true })).ok, true);
  const commands = path.join(h.dir, "state", "commands");
  fs.rmSync(commands, { recursive: true, force: true });
  fs.symlinkSync(outside, commands);
  fs.mkdirSync(path.join(outside, id));
  fs.writeFileSync(path.join(outside, id, "kept"), "outside");
  const refused = await h.call("terminal.delete", { id, generation: 1 });
  assert.equal(refused.ok, true, refused.message);
  assert.equal(refused.logs_retained, true);
  assert.equal(fs.readFileSync(path.join(outside, id, "kept"), "utf8"), "outside");
  fs.unlinkSync(commands);

  const third = await h.call("terminal.create", { name: "metadata-ancestor" });
  const metadataId = third.terminal.id;
  assert.equal((await h.call("terminal.stop", { id: metadataId, generation: 1, force: true })).ok, true);
  const workers = path.join(h.dir, "state", "workers");
  fs.renameSync(workers, `${workers}.saved`);
  fs.symlinkSync(outside, workers);
  const externalMetadata = path.join(outside, `${metadataId}.json`);
  fs.writeFileSync(externalMetadata, "outside metadata");
  try {
    assert.equal((await h.call("terminal.delete", { id: metadataId, generation: 1 })).ok, true);
    assert.equal(fs.readFileSync(externalMetadata, "utf8"), "outside metadata");
  } finally {
    fs.unlinkSync(workers);
    fs.renameSync(`${workers}.saved`, workers);
  }
});

test("concurrent retained journal scans leave the daemon responsive, including index reconstruction", { timeout: 30000 }, async () => {
  const h = await setup();
  assert.equal((await h.call("terminal.stop", { id: h.id, generation: 1, force: true })).ok, true);
  const dir = path.join(h.dir, "state", "logs", h.id, "1");
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const payload = Buffer.from(("x".repeat(255) + "\n").repeat(256));
  let seq = 1;
  for (let segment = 0; segment < 32; segment++) {
    const fd = fs.openSync(path.join(dir, `${String(segment).padStart(6, "0")}.tblog`), "w");
    try {
      fs.writeSync(fd, Buffer.from("TBL1"));
      for (let record = 0; record < 64; record++) {
        const head = Buffer.alloc(16);
        head.writeUInt32LE(seq++); head.writeBigUInt64LE(BigInt(Date.now()), 4); head.writeUInt32LE(payload.length, 12);
        fs.writeSync(fd, head); fs.writeSync(fd, payload);
      }
    } finally { fs.closeSync(fd); }
  }
  const probe = new DaemonClient();
  try {
    await probe.ensureReady();
    const scans = Array.from({ length: 16 }, (_, index) => h.call(index % 2 ? "terminal.history_search" : "terminal.search", { id: h.id, generation: 1, query: "NO_SUCH_PATTERN" }, 15000));
    let completed = false;
    const all = Promise.all(scans).then(results => { completed = true; return results; });
    let pings = 0;
    while (!completed) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const ping = await probe.request("ping", {}, 1000);
      assert.equal(ping.ok, true, JSON.stringify(ping));
      pings++;
    }
    assert.ok(pings > 0);
    for (const result of await all) {
      assert.ok(result.ok || (result.code === "SEARCH_FAILED" && /budget/.test(result.message)), JSON.stringify(result));
      if (result.ok) assert.deepEqual(result.hits, []);
    }
    const read = await h.call("terminal.history_read", { id: h.id, generation: 1, max_bytes: 1024 });
    assert.equal(read.ok, true, read.message);
    assert.ok(read.content.length > 0);
    assert.equal(fs.existsSync(path.join(dir, "index.json")), false, "read-only reconstruction must not overwrite a worker's index");
  } finally { probe.close(); }
});
