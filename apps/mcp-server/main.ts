#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { resolveClientPaths } from "../../packages/ipc-client/paths.js";

import {
  CODEX_MCP_TOOLS,
  listCodexThreads,
  readCodexThread
} from "../../packages/codex-app-server/index.js";
import { ensureDaemonRunning, IpcSession } from "../../packages/ipc-client/index.js";
import {
  assertInstructionsBudget,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_SEARCH_HITS,
  MCP_INSTRUCTIONS,
  PRODUCT_VERSION
} from "../../packages/protocol/index.js";
import { hasUnsafeDisplayChars, UNSAFE_DISPLAY_MESSAGE } from "../../packages/protocol/display-safety.js";
import { encodeToolResult } from "./result.js";
import { registerExtensionTools } from "./extensions.js";
import { classifyError, recordCall } from "../../packages/diagnostics/index.js";

assertInstructionsBudget();

const optionalId = z.string().optional().describe("Stable TermBridge terminal id");
const projectRoot = z.string().optional().describe("Project root. Defaults to the current working directory.");

function createServer(): McpServer {
  const server = new McpServer(
    { name: "termbridge", version: PRODUCT_VERSION, description: MCP_INSTRUCTIONS },
    { instructions: MCP_INSTRUCTIONS }
  );
  const session = new IpcSession();
  let ready: Promise<void> | null = null;
  // A persistent stdio connection can outlive the daemon. Only the next tool
  // call starts it again; an in-flight request is never replayed.
  session.onClose = () => { ready = null; };

  function ensureReady(): Promise<void> {
    if (!ready) {
      ready = (async () => {
        await ensureDaemonRunning();
        await session.connect();
      })().catch((error: unknown) => {
        ready = null;
        throw error;
      });
    }
    return ready;
  }

  async function call(method: string, params: Record<string, unknown>, timeoutMs?: number) {
    const started = Date.now();
    try {
      await ensureReady();
      const result = await session.request(method, resolveClientPaths(params), timeoutMs);
      recordCall("mcp_call", method, result.ok !== false, String((result as { code?: unknown }).code ?? "OK"), Date.now() - started);
      return encodeToolResult(result, { slimInspect: method === "terminal.inspect" });
    } catch (error) {
      recordCall("mcp_call", method, false, classifyError(error), Date.now() - started);
      ready = null;
      try { session.close(); } catch { /* ignore */ }
      throw error;
    }
  }

  registerExtensionTools(server, call);

  server.registerTool(
    "terminal_inspect",
    {
      title: "Inspect TermBridge terminal",
      description:
        "First tool for a managed zsh or bash session in this project. Returns status, the visible screen, a short scrollback tail, and recent plain output. next_cursor points just after this snapshot: pass it to terminal_wait or terminal_read for output that arrives later. For older output, page forward from history_cursor with terminal_read (or use terminal_history_read). For an agent CLI (Claude Code, Grok, Kimi) running there, read screen; its plain output holds TUI redraws. macOS has no native tab capture; if nothing is managed, use the built-in shell or terminal_create.",
      inputSchema: z.object({
        id: optionalId,
        name: z.string().optional().describe("Terminal name in the current project"),
        project_root: projectRoot
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.inspect", args)
  );

  server.registerTool(
    "terminal_list",
    {
      title: "List TermBridge terminals",
      description: "List managed zsh/bash sessions for one project. macOS has no native tab list. Prefer terminal_inspect when you just want one terminal's status.",
      inputSchema: z.object({ project_root: projectRoot }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.list", args)
  );

  server.registerTool(
    "terminal_create",
    {
      title: "Create TermBridge terminal",
      description: "Create a persistent zsh or bash session that survives this chat. Use for servers, simulations, watches, or an agent CLI the user wants you to read and answer. Returns cursor, the start of the new shell's output: pass it to terminal_wait or terminal_read to see what the first command prints. When an existing terminal is reused (reused=true), cursor is its current end instead.",
      inputSchema: z.object({
        name: z.string().describe("Stable name inside the project, e.g. simulation"),
        project_root: projectRoot,
        cwd: z.string().optional(),
        command: z.string().optional().describe("Optional first command to run"),
        cols: z.number().int().optional(),
        rows: z.number().int().optional(),
        keep_awake: z
          .boolean()
          .optional()
          .describe(
            "macOS only: hold an idle-sleep assertion while this terminal exists, so a long build or watch is not paused by idle sleep. Closing the lid still sleeps the machine, and the display still sleeps normally. Released automatically when the terminal ends."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    async (args) => call("terminal.create", args)
  );

  server.registerTool(
    "terminal_read",
    {
      title: "Read TermBridge output",
      description: "Read output forward from a cursor: next_cursor or history_cursor from terminal_inspect, the cursor from terminal_send, or next_cursor from a previous read or wait. history_cursor starts at the oldest retained output. For a full-screen TUI (an agent CLI, vim, less) use format \"screen\": plain output runs its redraws together.",
      inputSchema: z.object({
        cursor: z.string().describe("Cursor from inspect/read, tb1:<id>:<generation>:<seq>"),
        project_root: projectRoot,
        max_bytes: z.number().int().min(1).max(MAX_READ_BYTES).optional(),
        max_lines: z.number().int().min(1).max(MAX_READ_LINES).optional(),
        format: z.enum(["plain", "ansi", "screen", "events"]).optional()
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.read", args)
  );

  server.registerTool(
    "terminal_send",
    {
      title: "Write to TermBridge terminal",
      description: "Write raw input to a managed session. Returns cursor, the read position from before the write; pass it to terminal_wait so output that arrives before wait is not missed. The terminal echoes what you send, so wait for text only the program prints; a wait whose pattern also matches your sent text is refused. Use terminal_run when you need a tracked exit code (not for agent TUIs). To answer an agent CLI, send one prompt per call. Pass the current generation from inspect.",
      inputSchema: z.object({
        id: z.string(),
        generation: z.number().int(),
        text: z.string().max(65536),
        submit: z
          .boolean()
          .optional()
          .describe(
            "Append Enter after the text. Defaults to true, so the text runs as a command. Pass false only to type raw keystrokes into a prompt the shell is already showing -- the text then sits unexecuted on the command line."
          ),
        project_root: projectRoot
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    // Enter is opt-out, not opt-in: a caller that omits `submit` means "run this",
    // and the old default silently left the text sitting at the prompt.
    async (args) => call("terminal.send", { ...args, submit: args.submit ?? true })
  );

  server.registerTool(
    "terminal_stop",
    {
      title: "Stop TermBridge terminal",
      description:
        "Send Ctrl+C to the foreground job. The shell stays alive. Pass force=true to kill the worker and PTY. Destructive. WORKER_UNREACHABLE with stop_confirmed=false means the interrupt may not have arrived: inspect, then retry or use force.",
      inputSchema: z.object({
        id: z.string(),
        generation: z.number().int(),
        force: z.boolean().optional(),
        project_root: projectRoot
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.stop", args)
  );

  server.registerTool(
    "terminal_doctor",
    {
      title: "Diagnose TermBridge",
      description: "Use only when inspect fails or the user can see a terminal you cannot.",
      inputSchema: z.object({ project_root: projectRoot }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.doctor", args)
  );

  server.registerTool(
    "terminal_delete",
    {
      title: "Delete TermBridge terminal",
      description:
        "Stop the terminal if needed and delete its registry record and logs. Destructive. Set keep_logs to retain the output logs on disk for later inspection (e.g. audits).",
      inputSchema: z.object({
        id: z.string(),
        generation: z.number().int().min(1).describe("Current generation from inspect; missing or stale deletes are rejected."),
        keep_logs: z.boolean().optional().describe("Keep retained output logs on disk after deleting the terminal"),
        project_root: projectRoot
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.delete", args)
  );

  server.registerTool(
    "terminal_wait",
    {
      title: "Wait for TermBridge output",
      description:
        "Block until new output after the current end (or after cursor), a pattern in that new output, or process exit (exit=true also returns when the terminal is LOST). Already-visible text is not rematched unless you pass a cursor from before it; terminal_send returns that cursor. A pattern that also matches text you sent after the cursor is refused, since the echo would match first. On a match, content is the whole output window containing it and match_line the matching line; truncated=true means earlier output was passed over, readable with terminal_read from earlier_cursor; gap=true (on a match, an exit or a timeout) means some of that output was removed by retention, and oldest_available_cursor, also given as earlier_cursor, is the earliest readable point. A timeout returns ok:false with code WAIT_TIMEOUT and a next_cursor: that is normal for a slow program, so call terminal_wait again from next_cursor rather than from an older cursor. Max 30s per call.",
      inputSchema: z.object({
        id: optionalId,
        name: z.string().optional(),
        cursor: z.string().optional().describe("Start after this cursor"),
        project_root: projectRoot,
        pattern: z.string().optional().describe("Substring or regex to match"),
        regex: z.boolean().optional(),
        timeout_ms: z.number().int().optional().describe("Wait budget, max 30000"),
        exit: z.boolean().optional().describe("Also succeed if the process exits")
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => {
      const timeout = Math.max(200, Math.min(30_000, Number(args.timeout_ms ?? 5000)));
      return call("terminal.wait", args, timeout + 5000);
    }
  );

  server.registerTool(
    "terminal_search",
    {
      title: "Search TermBridge output",
      description: "Search the retained output of a managed session for a substring or regex.",
      inputSchema: z.object({
        id: optionalId,
        name: z.string().optional(),
        project_root: projectRoot,
        query: z.string().min(1).max(4096).describe("Substring or regex"),
        regex: z.boolean().optional(),
        max_hits: z.number().int().min(1).max(MAX_SEARCH_HITS).optional()
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => call("terminal.search", args)
  );

  server.registerTool(
    "terminal_claim_prepare",
    {
      title: "Prepare nested terminal claim",
      description:
        "Prepare a one-time paste command that starts a nested managed shell in a terminal the user already has open. Use it when the user runs, or wants to run, an agent CLI in a terminal you cannot see; an agent already running there is not adopted. Earlier scrollback is not imported. macOS cannot read a Codex tab's screen. A command, if given, is spelled out in the paste line and the user must confirm it before it runs; tell them what it does.",
      inputSchema: z.object({
        name: z.string().describe("Name for the new managed terminal, e.g. simulation"),
        project_root: projectRoot,
        cwd: z.string().optional(),
        // The user confirms this command by reading it; nothing may hide or reorder what they see.
        command: z.string().refine((value) => !hasUnsafeDisplayChars(value), `command ${UNSAFE_DISPLAY_MESSAGE}`).optional().describe("Optional first command after the nested shell starts"),
        cols: z.number().int().optional(),
        rows: z.number().int().optional()
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    async (args) => call("terminal.claim_prepare", args)
  );

  const listSpec = CODEX_MCP_TOOLS[0];
  server.registerTool(
    listSpec.name,
    {
      title: listSpec.title,
      description: listSpec.description,
      inputSchema: z.object({
        project_root: z
          .string()
          .optional()
          .describe("Project root. Defaults to the current working directory. Only threads for this project are listed."),
        limit: z.number().int().min(1).max(100).optional().describe("Max threads to return (default 20)"),
        cursor: z.string().max(8192).optional(),
        scan_without_cwd_filter: z.boolean().optional().describe("Resume a page marked scanned_without_cwd_filter; returned threads are still scope checked")
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => {
      const result = await listCodexThreads({
        projectRoot: args.project_root || process.cwd(),
        cursor: args.cursor,
        scanWithoutCwdFilter: args.scan_without_cwd_filter,
        limit: args.limit
      });
      return encodeToolResult(result);
    }
  );

  const readSpec = CODEX_MCP_TOOLS[1];
  server.registerTool(
    readSpec.name,
    {
      title: readSpec.title,
      description: readSpec.description,
      inputSchema: z.object({
        thread_id: z.string().optional().describe("Codex thread id from codex_thread_list"),
        latest: z.boolean().optional().describe("Read the most recently updated in-project thread"),
        project_root: z
          .string()
          .optional()
          .describe("Project root used for scope checks. Defaults to the current working directory."),
        limit: z.number().int().min(1).max(200).optional().describe("Max visible messages; encoded message pages also have a 128 KiB budget"),
        turn_cursor: z.string().max(32768).optional().describe("next_turn_cursor to read older turns"),
        message_cursor: z.string().max(32768).optional().describe("next_message_cursor to continue the same message page; keep the same thread")
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async (args) => {
      const result = await readCodexThread({
        projectRoot: args.project_root || process.cwd(),
        threadId: args.thread_id,
        turnCursor: args.turn_cursor,
        messageCursor: args.message_cursor,
        latest: args.latest,
        limit: args.limit
      });
      return encodeToolResult(result);
    }
  );

  server.registerTool(
    "terminal_lease",
    {
      title: "Claim or release write lease",
      description: "Reserve the terminal for your writes: other clients (other agents, the CLI) get CONTROL_CONFLICT until the lease expires or is released. Writing does not need a lease. A person attached to the terminal can always type, and an attach started with --exclusive holds the lease itself. TTL defaults to 15s, max 60s.",
      inputSchema: z.object({
        id: z.string(),
        generation: z.number().int().optional().describe("Current generation from inspect; required to take a lease, ignored with release"),
        release: z.boolean().optional(),
        ttl_ms: z.number().int().optional(),
        project_root: projectRoot
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
    },
    async (args) => call("terminal.lease", args)
  );

  return server;
}

void serveStdio(createServer);
console.error("termbridge-mcp running on stdio");
