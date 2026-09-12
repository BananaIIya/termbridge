import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-claim-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { pipeNameForUser, writePidFile } = await import("../../packages/security/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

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

test("prepare then complete starts a managed shell without importing history", async () => {
  const client = new DaemonClient();
  const prepared = await client.request<{
    token?: string;
    command?: string;
    history_recoverable?: boolean;
    name?: string;
  }>("terminal.claim_prepare", {
    name: "nested",
    project_root: home,
    command: outputCommand("claim-after")
  });
  assert.equal(prepared.ok, true, prepared.message);
  assert.equal(prepared.history_recoverable, false);
  assert.ok(prepared.token);
  assert.match(String(prepared.command || ""), /claim --token/);
  assert.match(String(prepared.message || ""), /not be imported|not imported/i);

  const completed = await client.request<{
    terminal?: { id: string; name: string; status: string };
    claimed?: boolean;
    history_recoverable?: boolean;
  }>("terminal.claim_complete", {
    token: prepared.token,
    cwd: home
  });
  assert.equal(completed.ok, true, completed.message);
  assert.equal(completed.claimed, true);
  assert.equal(completed.history_recoverable, false);
  assert.equal(completed.terminal?.name, "nested");
  assert.equal(completed.terminal?.status, "RUNNING");

  const deadline = Date.now() + 12000;
  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", {
    id: completed.terminal!.id,
    project_root: home
  });
  while (Date.now() < deadline && !/claim-after/.test(String(inspect.recent_output_plain || ""))) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    inspect = await client.request("terminal.inspect", { id: completed.terminal!.id, project_root: home });
  }
  assert.match(String(inspect.recent_output_plain || ""), /claim-after/);

  const reused = await client.request("terminal.claim_complete", { token: prepared.token, cwd: home });
  assert.equal(reused.ok, false);
  assert.equal(reused.code, ReasonCode.CLAIM_CONSUMED);

  const bogus = await client.request("terminal.claim_complete", { token: "no-such-token", cwd: home });
  assert.equal(bogus.ok, false);
  assert.equal(bogus.code, ReasonCode.CLAIM_INVALID);

  await client.request("terminal.delete", { generation: 1, id: completed.terminal!.id });
});

test("CLI claim --no-attach completes the paste command", async () => {
  const { spawn } = await import("node:child_process");
  const client = new DaemonClient();
  const prepared = await client.request<{ token?: string }>("terminal.claim_prepare", {
    name: "from-cli",
    project_root: home
  });
  assert.equal(prepared.ok, true, prepared.message);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", path.resolve("apps/cli/main.ts"), "claim", "--token", prepared.token!, "--no-attach"],
      {
        env: { ...process.env, TERMBRIDGE_HOME: home },
        cwd: path.resolve(".")
      }
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const body = JSON.parse(result.stdout) as { ok?: boolean; claimed?: boolean; history_recoverable?: boolean; terminal?: { id: string } };
  assert.equal(body.ok, true);
  assert.equal(body.claimed, true);
  assert.equal(body.history_recoverable, false);
  assert.ok(body.terminal?.id);
  await client.request("terminal.delete", { generation: 1, id: body.terminal!.id });
});

test("prepare refuses a name that is already running", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "taken",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const prepared = await client.request("terminal.claim_prepare", {
    name: "taken",
    project_root: home
  });
  assert.equal(prepared.ok, false);
  assert.equal(prepared.code, ReasonCode.NAME_IN_USE);
  await client.request("terminal.delete", { generation: 1, id: created.terminal!.id });
});
