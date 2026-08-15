import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { IpcServer } from "../../apps/daemon/ipc.js";
import { Registry } from "../../apps/daemon/registry.js";
import { SessionManager } from "../../apps/daemon/sessions.js";
import { DaemonClient } from "../../packages/ipc-client/index.js";
import { ReasonCode } from "../../packages/protocol/index.js";
import { pipeNameForUser, writePidFile } from "../../packages/security/index.js";
import { killHomeWorkers } from "../helpers/cleanup.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "termbridge-it-"));
process.env.TERMBRIDGE_HOME = home;

let registry: Registry;
let sessions: SessionManager;
let ipc: IpcServer;

before(async () => {
  registry = new Registry();
  sessions = new SessionManager(registry);
  ipc = new IpcServer(registry, sessions);
  const pipe = await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: Date.now(), pipe });
});

after(async () => {
  await sessions.disposeAll();
  killHomeWorkers();
  await ipc.close();
  registry.close();
});

test("create, send Chinese output, inspect and read", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "simulation",
    project_root: home,
    command: "Write-Output '你好 TermBridge'"
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  let inspect = await client.request<{ recent_output_plain?: string; next_cursor?: string }>("terminal.inspect", {
    id,
    project_root: home
  });
  const deadline = Date.now() + 12000;
  while (
    Date.now() < deadline &&
    !/你好|TermBridge/.test(String(inspect.recent_output_plain || ""))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    inspect = await client.request("terminal.inspect", { id, project_root: home });
  }
  assert.equal(inspect.ok, true, inspect.message);
  assert.match(String(inspect.recent_output_plain || ""), /你好|TermBridge/);
  assert.ok(inspect.next_cursor);

  const read = await client.request<{ content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "plain"
  });
  assert.equal(read.ok, true, read.message);
  assert.match(String(read.content || ""), /你好|TermBridge/);

  const listed = await client.request<{ terminals?: { name: string }[] }>("terminal.list", { project_root: home });
  assert.equal(listed.ok, true);
  assert.equal(listed.terminals?.[0]?.name, "simulation");

  const stopped = await client.request("terminal.stop", { id, generation, force: true });
  assert.equal(stopped.ok, true, stopped.message);

  const deleted = await client.request("terminal.delete", { id });
  assert.equal(deleted.ok, true, deleted.message);
});

test("missing terminal returns NO_MANAGED_TERMINAL", async () => {
  const client = new DaemonClient();
  const result = await client.request("terminal.inspect", {
    project_root: path.join(home, "empty-project")
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, ReasonCode.NO_MANAGED_TERMINAL);
  assert.equal(result.recoveries?.[0]?.tool, "terminal_create");
});
