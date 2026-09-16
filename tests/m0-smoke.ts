import { outputCommand } from "./helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DaemonClient, startDaemonDetached } from "../packages/ipc-client/index.js";
import { independenceReport } from "../packages/process-control/ancestry.js";
import { processExists } from "../packages/process-control/index.js";
import { readPidFile } from "../packages/fs-safe/index.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "termbridge-m0-"));
process.env.TERMBRIDGE_HOME = home;

async function main(): Promise<void> {
  startDaemonDetached();
  const client = new DaemonClient();
  await client.ensureReady(15000);
  const health = await client.request<{ pid?: number; independent?: boolean; ppid?: number }>("health");
  assert.equal(health.ok, true, health.message);
  assert.equal(health.independent, true, "daemon must break away from the Codex process tree");
  const pid = health.pid;
  assert.ok(pid && processExists(pid), "daemon pid must be alive");

  const report = await independenceReport(pid);
  if (!report.independent) {
    console.error("independence warning:", report.reason);
  }

  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "m0",
    project_root: home,
    command: outputCommand("M0 中文 ok")
  });
  assert.equal(created.ok, true, created.message);

  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", {
    id: created.terminal!.id,
    project_root: home
  });
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !String(inspect.recent_output_plain || "").includes("M0")) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    inspect = await client.request("terminal.inspect", { id: created.terminal!.id, project_root: home });
  }
  assert.match(String(inspect.recent_output_plain || ""), /M0/);
  assert.ok(
    (String(inspect.recent_output_plain || "").match(/Write-Output '/g)?.length ?? 0) <= 1,
    "initial commands must not leak PSReadLine redraw frames"
  );

  const pidFile = readPidFile();
  assert.ok(pidFile && processExists(pidFile.pid), "pid file must still point at a live daemon after client work");
  console.log(JSON.stringify({ ok: true, home, pid, independent: report.independent, inspect: inspect.recent_output_plain }, null, 2));

  await client.request("terminal.stop", { id: created.terminal!.id, generation: created.terminal!.generation, force: true });
  await client.request("terminal.delete", { generation: 1, id: created.terminal!.id });
  if (pidFile) process.kill(pidFile.pid);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
