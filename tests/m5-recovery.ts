import { outputCommand } from "./helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-"));
process.env.TERMBRIDGE_HOME = home;

const { DaemonClient, startDaemonDetached } = await import("../packages/ipc-client/index.js");
const { processExists } = await import("../packages/process-control/index.js");
const { readPidFile } = await import("../packages/fs-safe/index.js");
const { workersDir } = await import("../packages/state-paths/index.js");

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

function killStrayWorkers(): void {
  const dir = workersDir();
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { pid?: number };
      if (meta.pid && processExists(meta.pid)) process.kill(meta.pid);
    } catch {
      // ignore
    }
  }
}

async function main(): Promise<void> {
  startDaemonDetached();
  const client = new DaemonClient();
  await client.ensureReady(15000);
  const created = await client.request<{ terminal?: { id: string; generation: number; worker_pid?: number } }>(
    "terminal.create",
    {
      name: "recover",
      project_root: home,
      command: outputCommand("m5-中文")
    }
  );
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  await waitFor(client, id, home, /m5-中文/);
  const health = await client.request<{
    pid?: number;
    workers?: { id: string; worker_pid: number; ok: boolean }[];
  }>("health");
  const workerPid = health.workers?.find((worker) => worker.id === id)?.worker_pid;
  assert.ok(workerPid && processExists(workerPid), "worker must be alive before daemon crash");
  const before = readPidFile();
  assert.ok(before && processExists(before.pid));
  process.kill(before.pid);
  const diedAt = Date.now();
  while (processExists(before.pid) && Date.now() - diedAt < 5000) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(processExists(workerPid), "worker must survive daemon death");
  startDaemonDetached();
  await client.ensureReady(15000);
  const inspect = await client.request<{
    terminal?: { status?: string; reachable?: boolean };
    recent_output_plain?: string;
  }>("terminal.inspect", { id, project_root: home });
  assert.equal(inspect.ok, true, inspect.message);
  assert.equal(inspect.terminal?.status, "RUNNING");
  assert.equal(inspect.terminal?.reachable, true);
  assert.match(String(inspect.recent_output_plain || ""), /m5-中文/);
  assert.ok(processExists(workerPid), "same worker should still be running after recover");
  const sent = await client.request("terminal.send", {
    id,
    generation,
    text: outputCommand("still-alive"),
    submit: true
  });
  assert.equal(sent.ok, true, sent.message);
  await waitFor(client, id, home, /still-alive/);
  await client.request("terminal.stop", { id, generation, force: true });
  await client.request("terminal.delete", { generation: 1, id });
  const pid = readPidFile();
  if (pid && processExists(pid.pid)) process.kill(pid.pid);
  killStrayWorkers();
  console.log(JSON.stringify({ ok: true, id, workerPid }, null, 2));
}

main().catch((error: unknown) => {
  try {
    killStrayWorkers();
    const pid = readPidFile();
    if (pid && processExists(pid.pid)) process.kill(pid.pid);
  } catch {
    // ignore
  }
  console.error(error);
  process.exit(1);
});
