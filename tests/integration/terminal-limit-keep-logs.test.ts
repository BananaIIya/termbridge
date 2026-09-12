import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-limit-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const {
  DEFAULT_CONFIG,
  logsRoot,
  pipeNameForUser,
  saveConfig,
  screensRoot,
  writePidFile
} = await import("../../packages/security/index.js");
const { writeScreenCheckpoint, checkpointPath } = await import("../../packages/screen-model/checkpoint.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

// Cap the home at a single active terminal before any manager is constructed.
saveConfig({
  ...structuredClone(DEFAULT_CONFIG),
  terminal: { ...DEFAULT_CONFIG.terminal, max_total: 1 }
});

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

test("creating past terminal.max_total fails with TERMINAL_LIMIT and frees after delete", async () => {
  const client = new DaemonClient();
  const first = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "first",
    project_root: home
  });
  assert.equal(first.ok, true, first.message);
  const firstId = first.terminal!.id;

  const blocked = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "second",
    project_root: home
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, ReasonCode.TERMINAL_LIMIT);
  assert.ok(blocked.recoveries?.some((item) => item.tool === "terminal_delete"));

  const listed = await client.request<{ terminals?: { id: string }[] }>("terminal.list", { project_root: home });
  assert.deepEqual(
    (listed.terminals ?? []).map((row) => row.id),
    [firstId],
    "the rejected create must not leave a registry row or spawn a worker"
  );

  // Hitting the cap with the same name must still reuse the running terminal.
  const reused = await client.request<{ reused?: boolean }>("terminal.create", {
    name: "first",
    project_root: home
  });
  assert.equal(reused.ok, true, reused.message);
  assert.equal(reused.reused, true);

  const deleted = await client.request<{ logs_retained?: boolean }>("terminal.delete", { generation: 1, id: firstId });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(deleted.logs_retained, false);
  assert.ok(!fs.existsSync(path.join(logsRoot(), firstId)), "default delete removes the log directory");
  assert.ok(!fs.existsSync(path.join(screensRoot(), firstId)), "default delete removes the screen checkpoints");

  const afterDelete = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "second",
    project_root: home
  });
  assert.equal(afterDelete.ok, true, afterDelete.message);
  await client.request("terminal.delete", { generation: 1, id: afterDelete.terminal!.id });
});

test("delete with keep_logs retains the output logs and screen checkpoints on disk", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "kept",
    project_root: home,
    command: outputCommand("kept-evidence")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;

  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && !String(inspect.recent_output_plain || "").includes("kept-evidence")) {
    await sleep(200);
    inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
  }
  assert.match(String(inspect.recent_output_plain || ""), /kept-evidence/);

  const deleted = await client.request<{ logs_retained?: boolean }>("terminal.delete", { generation: 1, id, keep_logs: true });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(deleted.logs_retained, true);

  const logDir = path.join(logsRoot(), id);
  assert.ok(fs.existsSync(logDir), "keep_logs must keep the log directory");
  const segments = fs.readdirSync(path.join(logDir, "1")).filter((name) => name.endsWith(".tblog"));
  assert.ok(segments.length >= 1, "at least one segment must remain");
  const raw = fs.readFileSync(path.join(logDir, "1", segments[0]!), "utf8");
  assert.ok(raw.includes("kept-evidence"), "the retained segment must still contain the output");

  assert.ok(fs.existsSync(path.join(screensRoot(), id)), "keep_logs must keep the screen checkpoints");

  const gone = await client.request("terminal.inspect", { id, project_root: home });
  assert.equal(gone.ok, false);
  assert.equal(gone.code, ReasonCode.NOT_FOUND);
});

test("raising terminal.max_total on a live daemon applies without reconstructing SessionManager", async () => {
  const client = new DaemonClient();
  const previous = structuredClone(DEFAULT_CONFIG);
  previous.terminal.max_total = 1;
  saveConfig({
    ...structuredClone(DEFAULT_CONFIG),
    terminal: { ...DEFAULT_CONFIG.terminal, max_total: 2 }
  });
  try {
    const a = await client.request<{ terminal?: { id: string } }>("terminal.create", { name: "live-a", project_root: home });
    assert.equal(a.ok, true, a.message);
    const b = await client.request<{ terminal?: { id: string } }>("terminal.create", { name: "live-b", project_root: home });
    assert.equal(b.ok, true, b.message);
    saveConfig({
      ...structuredClone(DEFAULT_CONFIG),
      terminal: { ...DEFAULT_CONFIG.terminal, max_total: 1 }
    });
    const blocked = await client.request("terminal.create", { name: "live-c", project_root: home });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, ReasonCode.TERMINAL_LIMIT);
    await client.request("terminal.delete", { generation: 1, id: a.terminal!.id });
    await client.request("terminal.delete", { generation: 1, id: b.terminal!.id });
  } finally {
    saveConfig(previous);
  }
});

test("forty parallel waits on one socket reject extras with RESOURCE_EXHAUSTED", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "inflight",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  try {
    // Inspect returns in a few ms, so 40 Promise.all inspects never sit at the
    // cap. wait with a miss pattern holds the handler until timeout.
    const results = await Promise.all(
      Array.from({ length: 40 }, () =>
        client.request(
          "terminal.wait",
          { id, project_root: home, pattern: "TB19-INFLIGHT-MISS", timeout_ms: 800 },
          8000
        )
      )
    );
    const exhausted = results.filter((row) => row.code === ReasonCode.RESOURCE_EXHAUSTED);
    const waited = results.filter((row) => row.code === ReasonCode.WAIT_TIMEOUT);
    assert.equal(results.length, 40);
    assert.equal(exhausted.length, 8, JSON.stringify(results.map((row) => row.code)));
    assert.equal(waited.length, 32);
  } finally {
    await client.request("terminal.stop", { id, generation: 1, force: true }).catch(() => undefined);
    await client.request("terminal.delete", { generation: 1, id }).catch(() => undefined);
  }
});

test("sweepLogs keeps EXITED checkpoints that still have a registry row", async () => {
  const client = new DaemonClient();
  const listed = await client.request<{ terminals?: { id: string; generation: number }[] }>("terminal.list", { project_root: home });
  for (const row of listed.terminals ?? []) {
    await client.request("terminal.delete", { id: row.id, generation: row.generation }).catch(() => undefined);
  }
  const created = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "exit-screen",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  try {
    await client.request("terminal.stop", { id, generation: 1, force: true });
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && registry.get(id)?.status !== "EXITED") await sleep(50);
    assert.equal(registry.get(id)?.status, "EXITED");
    const snap = { cols: 80, rows: 24, cursor: { x: 0, y: 0 }, alt_screen: false, visible: ["KEEP-CHECKPOINT"], scrollback: [], version: 1 };
    await writeScreenCheckpoint(id, 1, snap);
    assert.equal(fs.existsSync(checkpointPath(id, 1)), true);
    sessions.sweepLogs();
    assert.equal(fs.existsSync(checkpointPath(id, 1)), true, "EXITED checkpoints must survive sweep");
    const orphan = "00000000-0000-4000-8000-000000000099";
    await writeScreenCheckpoint(orphan, 1, snap);
    assert.equal(fs.existsSync(checkpointPath(orphan, 1)), true);
    sessions.sweepLogs();
    assert.equal(fs.existsSync(checkpointPath(orphan, 1)), false, "checkpoints with no terminals row are garbage");
  } finally {
    await client.request("terminal.delete", { generation: 1, id }).catch(() => undefined);
  }
});
