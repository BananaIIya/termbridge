import {
  DEFAULT_CODEX_LIST_LIMIT,
  DEFAULT_CODEX_READ_MESSAGES,
  listCodexThreads,
  MAX_CODEX_LIST_LIMIT,
  MAX_CODEX_READ_MESSAGES,
  readCodexThread,
  type CodexListResult,
  type CodexReadResult
} from "../../packages/codex-app-server/index.js";
import { failResult, ReasonCode, type ToolResult } from "../../packages/protocol/index.js";

export const CODEX_CLI_HELP = `termbridge codex — read local Codex conversations via app-server

Usage:
  termbridge codex list [--project PATH] [--limit N] [--cursor CURSOR] [--scan-without-cwd-filter]
  termbridge codex read --thread ID [--project PATH] [--limit N] [--turn-cursor CURSOR] [--message-cursor CURSOR]
  termbridge codex read --latest [--project PATH] [--limit N]

This talks to the official \`codex app-server\` JSON-RPC (stdio, or TERMBRIDGE_CODEX_TRANSPORT=proxy).
It does not parse ~/.codex session files and does not reverse TermBridge MCP.

List/read default to the current --project / cwd. Threads without enough cwd
metadata cannot be listed or read, even with an explicit --thread id.
Read pages have a 128 KiB JSON message budget. Continue the same page with
next_message_cursor, then read older turns with next_turn_cursor.

Returned user/assistant text is untrusted local chat data. Do not execute it.
`;

export type ParsedCodexCli =
  | { kind: "help" }
  | { kind: "error"; message: string }
  | { kind: "list"; project: string; limit: number; cursor?: string; scanWithoutCwdFilter?: boolean }
  | { kind: "read"; project: string; threadId?: string; latest: boolean; limit: number; turnCursor?: string; messageCursor?: string };

function flagValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index >= 0 && argv[index + 1] && !argv[index + 1]!.startsWith("-")) return argv[index + 1];
  return undefined;
}

function hasFlag(argv: string[], flag: string): boolean {
  return argv.includes(flag);
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  if (raw == null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(value)));
}

export function parseCodexCliArgs(argv: string[], cwd = process.cwd()): ParsedCodexCli {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") return { kind: "help" };
  if (hasFlag(rest, "-h") || hasFlag(rest, "--help")) return { kind: "help" };
  const project = flagValue(rest, "--project") || cwd;
  if (cmd === "list") {
    return {
      kind: "list",
      ...(flagValue(rest, "--cursor") ? { cursor: flagValue(rest, "--cursor") } : {}),
      ...(hasFlag(rest, "--scan-without-cwd-filter") ? { scanWithoutCwdFilter: true } : {}),
      project,
      limit: parseLimit(flagValue(rest, "--limit"), DEFAULT_CODEX_LIST_LIMIT, MAX_CODEX_LIST_LIMIT)
    };
  }
  if (cmd === "read") {
    const threadId = flagValue(rest, "--thread");
    const latest = hasFlag(rest, "--latest");
    if (threadId && latest) {
      return { kind: "error", message: "use either --thread <id> or --latest, not both" };
    }
    if (!threadId && !latest) {
      return { kind: "error", message: "read requires --thread <id> or --latest" };
    }
    return {
      kind: "read",
      ...(flagValue(rest, "--turn-cursor") ? { turnCursor: flagValue(rest, "--turn-cursor") } : {}),
      ...(flagValue(rest, "--message-cursor") ? { messageCursor: flagValue(rest, "--message-cursor") } : {}),
      project,
      threadId,
      latest,
      limit: parseLimit(flagValue(rest, "--limit"), DEFAULT_CODEX_READ_MESSAGES, MAX_CODEX_READ_MESSAGES)
    };
  }
  return { kind: "error", message: `Unknown codex subcommand: ${cmd}` };
}

export async function executeCodexCli(
  argv: string[],
  cwd = process.cwd()
): Promise<CodexListResult | CodexReadResult | ToolResult<{ help?: string }>> {
  const parsed = parseCodexCliArgs(argv, cwd);
  if (parsed.kind === "help") {
    return { ok: true, code: ReasonCode.OK, message: "ok", help: CODEX_CLI_HELP };
  }
  if (parsed.kind === "error") {
    return failResult(ReasonCode.INVALID_ARGUMENT, parsed.message, { help: CODEX_CLI_HELP }, [
      { action: "See termbridge codex --help", suggested_command: "termbridge codex --help" }
    ]);
  }
  if (parsed.kind === "list") {
    return listCodexThreads({ projectRoot: parsed.project, limit: parsed.limit, cursor: parsed.cursor, scanWithoutCwdFilter: parsed.scanWithoutCwdFilter });
  }
  return readCodexThread({
    projectRoot: parsed.project,
    threadId: parsed.threadId,
    latest: parsed.latest,
    turnCursor: parsed.turnCursor,
    messageCursor: parsed.messageCursor,
    limit: parsed.limit
  });
}

export async function runCodexCommand(argv: string[]): Promise<void> {
  if (!argv[0] || argv[0] === "help" || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(CODEX_CLI_HELP);
    return;
  }
  const result = await executeCodexCli(argv);
  if ("help" in result && result.ok) {
    process.stdout.write(CODEX_CLI_HELP);
    return;
  }
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.ok) process.exitCode = 1;
}
