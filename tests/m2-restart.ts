import { outputCommand } from "./helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-restart-"));
process.env.TERMBRIDGE_HOME = home;

const { DaemonClient, startDaemonDetached } = await import("../packages/ipc-client/index.js");
const { processExists } = await import("../packages/process-control/index.js");
const { readPidFile } = await import("../packages/fs-safe/index.js");

async function waitFor(client: DaemonClient, id: string, project: string, pattern: RegExp) {
  const deadline = Date.now() + 12000;
  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", {
    id,
    project_root: project
  });
  while (Date.now() < deadline && !pattern.test(String(inspect.recent_output_plain || ""))) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    inspect = await client.request("terminal.inspect", { id, project_root: project });
  }
  return inspect;
}

async function main(): Promise<void> {
  startDaemonDetached();
  const client = new DaemonClient();
  await client.ensureReady(15000);
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "persist",
    project_root: home,
    command: outputCommand("restart-中文")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  await waitFor(client, id, home, /restart-中文/);
  const before = readPidFile();
  assert.ok(before && processExists(before.pid));
  process.kill(before.pid);
  const diedAt = Date.now();
  while (processExists(before.pid) && Date.now() - diedAt < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  startDaemonDetached();
  await client.ensureReady(15000);
  const listed = await client.request<{ terminals?: { status: string; reachable?: boolean }[] }>("terminal.list", {
    project_root: home
  });
  assert.equal(listed.ok, true, listed.message);
  assert.equal(listed.terminals?.[0]?.status, "RUNNING");
  const inspect = await client.request<{
    ok: boolean;
    recent_output_plain?: string;
    terminal?: { status?: string };
  }>("terminal.inspect", { id, project_root: home });
  assert.equal(inspect.ok, true, inspect.message);
  assert.equal(inspect.terminal?.status, "RUNNING");
  assert.match(String(inspect.recent_output_plain || ""), /restart-中文/);
  const read = await client.request<{ content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "plain"
  });
  assert.equal(read.ok, true, read.message);
  assert.match(String(read.content || ""), /restart-中文/);
  const sent = await client.request("terminal.send", {
    id,
    generation,
    text: outputCommand("after-restart"),
    submit: true
  });
  assert.equal(sent.ok, true, sent.message);
  await waitFor(client, id, home, /after-restart/);
  await client.request("terminal.stop", { id, generation, force: true });
  await client.request("terminal.delete", { generation: 1, id });
  const pid = readPidFile();
  if (pid && processExists(pid.pid)) process.kill(pid.pid);
  console.log(JSON.stringify({ ok: true, id, status: listed.terminals?.[0]?.status }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
