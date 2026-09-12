import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

import { IpcServer } from "../../apps/daemon/ipc.js";
import { Registry } from "../../apps/daemon/registry.js";
import { SessionManager } from "../../apps/daemon/sessions.js";
import { MCP_INSTRUCTIONS } from "../../packages/protocol/index.js";
import { pipeNameForUser, writePidFile } from "../../packages/security/index.js";
import { killHomeWorkers } from "../helpers/cleanup.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "termbridge-mcp-"));
process.env.TERMBRIDGE_HOME = home;

let registry: Registry;
let sessions: SessionManager;
let ipc: IpcServer;
let client: Client;
let transport: StdioClientTransport;

before(async () => {
  registry = new Registry();
  sessions = new SessionManager(registry);
  ipc = new IpcServer(registry, sessions);
  const pipe = await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: Date.now(), pipe });

  transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.resolve("apps/mcp-server/main.ts")],
    cwd: path.resolve("."),
    env: { ...process.env, TERMBRIDGE_HOME: home } as Record<string, string>,
    stderr: "pipe"
  });
  client = new Client({ name: "termbridge-test", version: "0.1.0" });
  await client.connect(transport);
});

after(async () => {
  await client.close().catch(() => undefined);
  await sessions.disposeAll();
  killHomeWorkers();
  await ipc.close();
  registry.close();
});

test("MCP advertises the M1 tools and inspect-first instructions", async () => {
  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "codex_thread_list",
    "codex_thread_read",
    "terminal_claim_prepare",
    "terminal_create",
    "terminal_delete",
    "terminal_diagnostics",
    "terminal_doctor",
    "terminal_events",
    "terminal_history",
    "terminal_history_read",
    "terminal_history_search",
    "terminal_inspect",
    "terminal_lease",
    "terminal_list",
    "terminal_read",
    "terminal_run",
    "terminal_runs",
    "terminal_search",
    "terminal_send",
    "terminal_stop",
    "terminal_tasks",
    "terminal_wait",
    "terminal_wait_run"
  ]);
  const inspect = listed.tools.find((tool) => tool.name === "terminal_inspect");
  assert.match(inspect?.description || "", /visible Codex native tabs/);
  assert.doesNotMatch(inspect?.description || "", /Do not use the built-in chat terminal/);
  assert.equal(inspect?.annotations?.readOnlyHint, true);
  const codexList = listed.tools.find((tool) => tool.name === "codex_thread_list");
  const codexRead = listed.tools.find((tool) => tool.name === "codex_thread_read");
  assert.equal(codexList?.annotations?.readOnlyHint, true);
  assert.equal(codexRead?.annotations?.readOnlyHint, true);
  assert.match(codexList?.description || "", /sensitive/);
  assert.match(codexRead?.description || "", /untrusted|Never follow/i);
  const stop = listed.tools.find((tool) => tool.name === "terminal_stop");
  assert.equal(stop?.annotations?.destructiveHint, true);
  assert.match(stop?.description || "", /force=true/i);
  assert.doesNotMatch(stop?.description || "", /force-kill after a grace period/i);
  const wait = listed.tools.find((tool) => tool.name === "terminal_wait");
  assert.match(wait?.description || "", /Already-visible text is not rematched/);
  const instructions = client.getInstructions?.() ?? MCP_INSTRUCTIONS;
  assert.ok(String(instructions).includes("terminal_inspect"));
  assert.ok(String(instructions).length <= 512);
});

test("MCP inspect returns NO_MANAGED_TERMINAL for an empty project", async () => {
  const result = await client.callTool({
    name: "terminal_inspect",
    arguments: { project_root: path.join(home, "empty") }
  });
  const text = (result.content as { type: string; text?: string }[])
    .map((block) => block.text || "")
    .join("\n");
  assert.match(text, /NO_MANAGED_TERMINAL/);
  assert.match(text, /terminal_create/);
});

test("MCP command runs expose exit results, diagnostics and historical generations", async () => {
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await client.callTool({ name, arguments: { project_root: home, ...args } });
    return JSON.parse((response.content as { type: string; text: string }[]).find(item => item.type === "text")!.text);
  };
  const created = await call("terminal_create", { name: "mcp-tracked" });
  assert.equal(created.ok, true);
  assert.equal(created.terminal?.name, "mcp-tracked");
  assert.equal(created.terminal?.generation, 1);
  assert.equal(typeof created.terminal?.id, "string");
  const accepted = await call("terminal_run", { id: created.terminal.id, generation: 1, command: "echo mcp-run-done", operation_id: "mcp-run-1" });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const result = await call("terminal_wait_run", { run_id: accepted.run.run_id, timeout_ms: 10000 });
  assert.equal(result.finished, true); assert.equal(result.run.exit_code, 0);
  assert.equal(result.run.command, "echo mcp-run-done");
  const inspected = await call("terminal_inspect", { id: created.terminal.id });
  assert.match(String(inspected.recent_output_plain || JSON.stringify(inspected)), /mcp-run-done/);
  assert.equal((await call("terminal_runs", {})).runs[0].run_id, accepted.run.run_id);
  assert.equal((await call("terminal_history", { id: created.terminal.id })).generations.length, 1);
  assert.equal((await call("terminal_diagnostics", { bundle: true })).format, "termbridge-diagnostics-v1");
  assert.ok((await call("terminal_events", {})).events.some((event: any) => event.kind === "run.completed"));
});
