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

  const deleted = await client.request<{ logs_retained?: boolean }>("terminal.delete", { id: firstId });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(deleted.logs_retained, false);
  assert.ok(!fs.existsSync(path.join(logsRoot(), firstId)), "default delete removes the log directory");
  assert.ok(!fs.existsSync(path.join(screensRoot(), firstId)), "default delete removes the screen checkpoints");

  const afterDelete = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "second",
    project_root: home
  });
  assert.equal(afterDelete.ok, true, afterDelete.message);
  await client.request("terminal.delete", { id: afterDelete.terminal!.id });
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

  const deleted = await client.request<{ logs_retained?: boolean }>("terminal.delete", { id, keep_logs: true });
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
