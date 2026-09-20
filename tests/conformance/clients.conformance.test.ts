/**
 * The shipped clients against a daemon in its own process: the CLI starting it
 * (TERMBRIDGE_DAEMON_BIN selects the native daemon), the MCP server's tools,
 * and a claim completed by token.
 */
import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-clients-")));
const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-clients-project-")));
process.env.TERMBRIDGE_HOME = home;

const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readPidFile } = await import("../../packages/fs-safe/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

const run = promisify(execFile);
const cli = async (...args: string[]) => {
  const { stdout } = await run(process.execPath, ["--import", "tsx", path.resolve("apps/cli/main.ts"), ...args], { env: { ...process.env, TERMBRIDGE_HOME: home }, cwd: path.resolve("."), timeout: 60000 });
  return stdout;
};
let mcp: Client;

before(async () => {
  const started = JSON.parse(await cli("daemon", "start"));
  assert.equal(started.runtime?.daemon_impl, "rust");
  // The CLI's health sample can precede its own exit, while it is still the
  // daemon's parent. Check health after the launcher has actually exited.
  const healthClient = new DaemonClient();
  try {
    const deadline = Date.now() + 5000;
    let health = await healthClient.request("health");
    while (!health.ok && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 250));
      health = await healthClient.request("health");
    }
    assert.equal(health.ok, true, JSON.stringify(health));
  } finally {
    healthClient.close();
  }
  mcp = new Client({ name: "termbridge-conformance", version: "0.1.0" });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", path.resolve("apps/mcp-server/main.ts")], cwd: path.resolve("."), env: { ...process.env, TERMBRIDGE_HOME: home } as Record<string, string>, stderr: "pipe" }));
});

after(async () => {
  await mcp?.close().catch(() => undefined);
  const client = new DaemonClient();
  await client.request("daemon.shutdown", { kill_workers: true }, 5000).catch(() => undefined);
  client.close();
  const pid = readPidFile()?.pid;
  const deadline = Date.now() + 8000;
  while (pid && Date.now() < deadline) { try { process.kill(pid, 0); await new Promise((resolve) => setTimeout(resolve, 50)); } catch { break; } }
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

async function tool(name: string, args: Record<string, unknown>): Promise<any> {
  const response = await mcp.callTool({ name, arguments: { project_root: project, ...args } });
  return JSON.parse((response.content as { type: string; text: string }[]).find((item) => item.type === "text")!.text);
}

test("CLI and MCP drive the daemon end to end", async () => {
  const created = await tool("terminal_create", { name: "mcp-term" });
  assert.equal(created.ok, true, JSON.stringify(created));
  const id = created.terminal.id;
  const sent = await tool("terminal_send", { id, generation: 1, text: joinedOutput("MCP_", "SENT"), submit: true });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const waited = await tool("terminal_wait", { id, pattern: "MCP_SENT", timeout_ms: 15000 });
  assert.equal(waited.ok, true, JSON.stringify(waited));
  const inspected = await tool("terminal_inspect", { id });
  assert.match(inspected.recent_output_plain, /MCP_SENT/);
  const read = await tool("terminal_read", { cursor: `tb1:${id}:1:1` });
  assert.equal(read.ok, true);
  const accepted = await tool("terminal_run", { id, generation: 1, command: joinedOutput("MCP_", "RUN"), operation_id: "mcp-conf-run" });
  const finished = await tool("terminal_wait_run", { run_id: accepted.run.run_id, timeout_ms: 15000 });
  assert.equal(finished.run.exit_code, 0, JSON.stringify(finished));
  const found = await tool("terminal_search", { id, query: "MCP_RUN" });
  assert.ok(found.count >= 1, JSON.stringify(found));

  const listed = JSON.parse(await cli("list", "--project", project));
  assert.ok(listed.terminals.some((row: any) => row.id === id));
  const doctor = JSON.parse(await cli("doctor", "--project", project));
  assert.equal(doctor.ok, true, JSON.stringify(doctor.findings?.filter((finding: any) => !finding.ok)));

  const prepared = await tool("terminal_claim_prepare", { name: "claimed-term" });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.match(prepared.command, new RegExp(`claim --token ${prepared.token}`));
  const client = new DaemonClient();
  const claimed = await client.request<any>("terminal.claim_complete", { token: prepared.token, cwd: project });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.terminal.name, "claimed-term");
  assert.equal((await client.request<any>("terminal.claim_complete", { token: prepared.token })).code, "CLAIM_CONSUMED");
  client.close();

  const deleted = await tool("terminal_delete", { id, generation: 1 });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  const previousPid = readPidFile()?.pid;
  assert.ok(previousPid);
  const stopped = await cli("daemon", "stop");
  assert.match(stopped, /shutting down/i);
  const deadline = Date.now() + 8000;
  while (processExists(previousPid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(processExists(previousPid), false, "the old daemon must exit before testing recovery");

  // The stdio MCP session stays open throughout the daemon shutdown. Its next
  // tool call must run startup again and recover the surviving terminal.
  const recovered = await tool("terminal_list", {});
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.ok(recovered.terminals.some((row: any) => row.id === claimed.terminal.id));
  assert.notEqual(readPidFile()?.pid, previousPid);
});
