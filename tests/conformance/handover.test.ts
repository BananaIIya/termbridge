/**
 * Switching implementations on a live state tree: a terminal started under one
 * daemon keeps running and is re-adopted by the other, in both directions.
 * Needs the native daemon built (npm run build:native); skipped otherwise.
 */
import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const native = path.resolve("native/target/release/termbridged");
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-handover-")));
process.env.TERMBRIDGE_HOME = home;
const inherited = { bin: process.env.TERMBRIDGE_DAEMON_BIN, impl: process.env.TERMBRIDGE_DAEMON_IMPL };

const { startDaemon, waitForExit } = await import("../helpers/daemon-process.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Impl = "typescript" | "rust";
let running: Awaited<ReturnType<typeof startDaemon>> | null = null;

async function start(impl: Impl) {
  if (impl === "rust") {
    process.env.TERMBRIDGE_DAEMON_BIN = native;
    delete process.env.TERMBRIDGE_DAEMON_IMPL;
  } else {
    delete process.env.TERMBRIDGE_DAEMON_BIN;
    process.env.TERMBRIDGE_DAEMON_IMPL = "typescript";
  }
  running = await startDaemon(home);
  const client = new DaemonClient();
  const health = await client.request<any>("health");
  assert.equal(health.runtime?.daemon_impl ?? "typescript", impl);
  return client;
}

async function stop(client: InstanceType<typeof DaemonClient>, killWorkers = false) {
  await client.request("daemon.shutdown", { kill_workers: killWorkers });
  client.close();
  assert.equal(await waitForExit(running!), 0);
  running = null;
}

async function echo(client: InstanceType<typeof DaemonClient>, id: string, generation: number, left: string, right: string) {
  const sent = await client.request<any>("terminal.send", { project_root: home, id, generation, text: joinedOutput(left, right), submit: true });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const waited = await client.request<any>("terminal.wait", { project_root: home, id, pattern: `${left}${right}`, timeout_ms: 15000 });
  assert.equal(waited.ok, true, JSON.stringify(waited));
}

after(async () => {
  if (running) {
    const client = new DaemonClient();
    await client.request("daemon.shutdown", { kill_workers: true }, 5000).catch(() => undefined);
    client.close();
    await waitForExit(running, 8000);
  }
  if (inherited.bin === undefined) delete process.env.TERMBRIDGE_DAEMON_BIN; else process.env.TERMBRIDGE_DAEMON_BIN = inherited.bin;
  if (inherited.impl === undefined) delete process.env.TERMBRIDGE_DAEMON_IMPL; else process.env.TERMBRIDGE_DAEMON_IMPL = inherited.impl;
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
});

test("terminals survive a switch between the TypeScript and native daemons in both directions", { skip: !fs.existsSync(native) }, async () => {
  let client = await start("typescript");
  const fromTs = (await client.request<any>("terminal.create", { project_root: home, name: "from-ts" })).terminal;
  await echo(client, fromTs.id, 1, "TS_", "BORN");
  await stop(client);

  client = await start("rust");
  const adopted = await client.request<any>("terminal.inspect", { project_root: home, id: fromTs.id });
  assert.equal(adopted.terminal.reachable, true, JSON.stringify(adopted).slice(0, 400));
  assert.equal(adopted.terminal.worker_pid, fromTs.worker_pid);
  assert.match(adopted.recent_output_plain, /TS_BORN/);
  await echo(client, fromTs.id, 1, "RUST_", "ADOPTED");
  const fromRust = (await client.request<any>("terminal.create", { project_root: home, name: "from-rust" })).terminal;
  await echo(client, fromRust.id, 1, "RUST_", "BORN");
  const run = await client.request<any>("terminal.run", { project_root: home, id: fromRust.id, generation: 1, command: joinedOutput("HAND_", "RUN"), operation_id: "handover-run" });
  assert.equal((await client.request<any>("terminal.wait_run", { project_root: home, run_id: run.run.run_id, timeout_ms: 15000 })).run.exit_code, 0);
  await stop(client);

  client = await start("typescript");
  for (const [terminal, left, right] of [[fromTs, "BACK_", "TS"], [fromRust, "TS_", "ADOPTED"]] as const) {
    const inspected = await client.request<any>("terminal.inspect", { project_root: home, id: terminal.id });
    assert.equal(inspected.terminal.reachable, true, JSON.stringify(inspected).slice(0, 400));
    await echo(client, terminal.id, 1, left, right);
  }
  const runs = await client.request<any>("terminal.runs", { project_root: home, id: fromRust.id });
  assert.equal(runs.runs[0].status, "COMPLETED");
  await stop(client, true);
});
