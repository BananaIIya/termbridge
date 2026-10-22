import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

/** Stopping a task group waits for each terminal to stop; the installed MCP
 *  client timeout (MCP_TOOL_TIMEOUT_SEC in apps/cli/install.ts) must exceed it. */
export const TASKS_STOP_TIMEOUT_MS = 120_000;

type Call = (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<{ content: [{ type: "text"; text: string }] }>;
export function registerExtensionTools(server: McpServer, call: Call): void {
  const project = z.string().optional().describe("Project root; defaults to the client's working directory.");
  const operation = z.string().min(1).max(128).describe("Stable unique operation ID. Reuse only when querying/retrying the exact same request; never generate another ID after an uncertain response.");
  server.registerTool("terminal_run", {
    title: "Run a tracked shell command", description: "Execute at a confirmed idle shell prompt and return run_id. Records actual command exit status and cwd independently of shell lifetime. The same operation_id never replays input; ordinary terminal_send remains for raw interactive input. INPUT_UNCONFIRMED means the command may have started: query terminal_wait_run or retry with the same operation_id. RESOURCE_EXHAUSTED or WORKER_UNREACHABLE means the worker refused it and nothing ran.",
    inputSchema: z.object({ project_root: project, id: z.string(), generation: z.number().int().positive(), command: z.string().min(1).max(65536), operation_id: operation }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }, args => call("terminal.run", args, 15000));
  server.registerTool("terminal_wait_run", {
    title: "Wait for a command result", description: "Query or wait up to 30 seconds for a tracked command. Returns run.status, run.exit_code, output_cursor, and output (the plain tail). finished does not imply success. timeout_ms=0 returns immediately.",
    inputSchema: z.object({ project_root: project, run_id: z.string(), timeout_ms: z.number().int().min(0).max(30000).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.wait_run", args, (args.timeout_ms ?? 5000) + 5000));
  server.registerTool("terminal_prune", {
    title: "Delete LOST terminals", description: "Delete LOST terminal records in this project. doctor stays unhealthy while those records remain. Their logs are deleted too unless keep_logs is true; kept logs stay readable with terminal_history. This does not stop a RUNNING session.",
    inputSchema: z.object({ project_root: project, keep_logs: z.boolean().optional().describe("Keep output logs of the pruned terminals on disk") }), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }, args => call("terminal.prune", args, 30000));
  server.registerTool("terminal_runs", {
    title: "List tracked command runs", description: "List recent command records in this project, optionally by terminal and generation, including results retained across daemon restarts.",
    inputSchema: z.object({ project_root: project, id: z.string().optional(), generation: z.number().int().positive().optional(), limit: z.number().int().min(1).max(200).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.runs", args));
  server.registerTool("terminal_events", {
    title: "Read resumable terminal events", description: "Read project events with persistent IDs and a resumable next_cursor. Long poll up to 30 seconds. A gap means older events expired; consumers deduplicate by event_id. from_now starts after current events.",
    inputSchema: z.object({ project_root: project, cursor: z.string().optional(), from_now: z.boolean().optional(), timeout_ms: z.number().int().min(0).max(30000).optional(), limit: z.number().int().min(1).max(500).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.events", args, (args.timeout_ms ?? 0) + 5000));
  server.registerTool("terminal_diagnostics", {
    title: "Inspect runtime diagnostics", description: "Read output backlog, storage state, reconnect diagnostics and daemon/worker build identities. bundle=true returns a shareable allowlisted report that omits commands, output, environment values, paths, names, tokens and raw error text.",
    inputSchema: z.object({ project_root: project, bundle: z.boolean().optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.diagnostics", args, 15000));
  server.registerTool("terminal_history", {
    title: "Browse retained terminal generations", description: "List a terminal's historical generations and history cursors, including a deleted terminal when its logs were retained. This does not revive the old process.",
    inputSchema: z.object({ project_root: project, id: z.string() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.history", args));
  server.registerTool("terminal_history_read", {
    title: "Read a historical generation", description: "Read retained output using a history cursor or id plus generation. This separate API intentionally permits old generations; ordinary live cursors keep their stale-generation protection.",
    inputSchema: z.object({ project_root: project, id: z.string().optional(), generation: z.number().int().positive().optional(), cursor: z.string().optional(), format: z.enum(["plain", "ansi", "events"]).optional(), max_bytes: z.number().int().min(1).max(1048576).optional(), max_lines: z.number().int().min(1).max(5000).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.history_read", args));
  server.registerTool("terminal_history_search", {
    title: "Search a historical generation", description: "Search retained output from a selected terminal generation. Historical output can contain command text and secrets; project scope still applies.",
    inputSchema: z.object({ project_root: project, id: z.string(), generation: z.number().int().positive(), query: z.string().min(1).max(4096), regex: z.boolean().optional(), max_hits: z.number().int().min(1).max(100).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => call("terminal.history_search", args));
  server.registerTool("terminal_tasks", {
    title: "Plan and manage project task groups", description: "Load .termbridge.json. plan validates and returns dependency order without executing. start requires operation_id and launches selected tasks once; poll status for readiness. stop force-stops only the group's original terminal generations. start refuses (AUTH_SCOPE_DENIED) until the user has reviewed this exact .termbridge.json with `termbridge tasks trust` in their own terminal; tell them the returned trust_command and never run it yourself. Failed startup keeps owned terminals available for diagnosis and explicit stop.",
    inputSchema: z.object({ project_root: project, action: z.enum(["plan", "start", "status", "stop"]), group: z.string().optional(), tasks: z.array(z.string()).optional(), group_id: z.string().optional(), operation_id: operation.optional() }), annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }, args => call(`tasks.${args.action}`, args, args.action === "stop" ? TASKS_STOP_TIMEOUT_MS : 20000));
}
