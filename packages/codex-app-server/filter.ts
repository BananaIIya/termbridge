import { normalizePath, cwdInProject } from "../project-scope/index.js";
import { createHash } from "node:crypto";
import { jsonTextPrefix } from "../protocol/text-budget.js";
import {
  asFiniteNumber,
  asString,
  isRecord,
  type CodexOmittedCounts,
  type CodexThreadSummary,
  type CodexVisibleMessage
} from "./types.js";

const TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "webSearch",
  "fileChange",
  "imageGeneration",
  "subAgentActivity"
]);

export type ProjectScope = {
  display: string;
  key: string;
};

export function projectScopeFrom(projectRoot: string): ProjectScope {
  const normalized = normalizePath(projectRoot);
  return { display: normalized.display, key: normalized.key };
}

export function cwdFilterVariants(projectRoot: string): string[] {
  const { display, key } = projectScopeFrom(projectRoot);
  const variants = new Set<string>();
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed) variants.add(trimmed);
  };
  add(display);
  add(key);
  add(display.replaceAll("\\", "/"));
  add(key.replaceAll("\\", "/"));
  add(display.replaceAll("/", "\\"));
  add(key.replaceAll("/", "\\"));
  return [...variants];
}

export function threadCwdValue(thread: unknown): string | null {
  if (!isRecord(thread)) return null;
  return asString(thread.cwd);
}

export function pathsShareProject(threadCwd: string, projectRoot: string): boolean {
  return cwdInProject(threadCwd, projectRoot);
}

export type ScopeDecision = "in" | "out" | "unknown";

export function classifyThreadScope(thread: unknown, projectRoot: string): ScopeDecision {
  const cwd = threadCwdValue(thread);
  if (!cwd) return "unknown";
  return pathsShareProject(cwd, projectRoot) ? "in" : "out";
}

export function serializeThreadStatus(status: unknown): string | null {
  if (typeof status === "string") return status;
  if (!isRecord(status)) return null;
  return asString(status.type);
}

export function serializeThreadSource(source: unknown): string | null {
  if (typeof source === "string") return source;
  if (!isRecord(source)) return null;
  if (typeof source.custom === "string") return `custom:${source.custom}`;
  if (source.subAgent != null) return "subAgent";
  return null;
}

export function summarizeThread(thread: unknown): CodexThreadSummary | null {
  if (!isRecord(thread)) return null;
  const threadId = asString(thread.id);
  if (!threadId) return null;
  const git = isRecord(thread.gitInfo)
    ? {
        branch: asString(thread.gitInfo.branch),
        sha: asString(thread.gitInfo.sha)
      }
    : null;
  const summary: CodexThreadSummary = {
    thread_id: threadId,
    name: asString(thread.name),
    preview: typeof thread.preview === "string" ? thread.preview : "",
    cwd: asString(thread.cwd),
    created_at: asFiniteNumber(thread.createdAt),
    updated_at: asFiniteNumber(thread.updatedAt),
    recency_at: asFiniteNumber(thread.recencyAt),
    source: serializeThreadSource(thread.source),
    status: serializeThreadStatus(thread.status),
    model_provider: asString(thread.modelProvider),
    git
  };
  let clipped = false;
  const bound = (value: string | null, bytes = 256) => {
    if (value === null) return value;
    const result = jsonTextPrefix(value, bytes);
    clipped ||= result !== value;
    return result;
  };
  // Identifiers must remain usable; invalid metadata is a protocol error.
  if (Buffer.byteLength(threadId) > 512) throw new Error("Codex thread id exceeds 512 bytes");
  summary.name = bound(summary.name);
  summary.preview = bound(summary.preview, 1024)!;
  summary.cwd = bound(summary.cwd, 4096);
  summary.source = bound(summary.source);
  summary.status = bound(summary.status);
  summary.model_provider = bound(summary.model_provider);
  if (summary.git) summary.git = { branch: bound(summary.git.branch), sha: bound(summary.git.sha) };
  if (clipped) summary.metadata_truncated = true;
  return summary;
}

function userMessageText(item: Record<string, unknown>): string {
  const content = item.content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (!isRecord(entry)) continue;
    if (entry.type === "text" && typeof entry.text === "string") {
      parts.push(entry.text);
    }
  }
  return parts.join("");
}

export function extractVisibleMessages(thread: unknown): {
  messages: CodexVisibleMessage[];
  omitted: CodexOmittedCounts;
} {
  const omitted: CodexOmittedCounts = { reasoning: 0, tools: 0, other: 0 };
  const messages: CodexVisibleMessage[] = [];
  if (!isRecord(thread) || !Array.isArray(thread.turns)) {
    return { messages, omitted };
  }
  for (const turn of thread.turns) {
    if (!isRecord(turn)) {
      omitted.other += 1;
      continue;
    }
    const turnId = asString(turn.id) ?? "unknown-turn";
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (!isRecord(item) || typeof item.type !== "string") {
        omitted.other += 1;
        continue;
      }
      if (item.type === "userMessage") {
        const text = userMessageText(item);
        if (text.length > 0) {
          messages.push({
            turn_id: turnId,
            item_id: asString(item.id) ?? "unknown-item",
            role: "user",
            text,
            phase: null,
            untrusted: true
          });
        } else {
          omitted.other += 1;
        }
        continue;
      }
      if (item.type === "agentMessage") {
        if (typeof item.text === "string" && item.text.length > 0) {
          messages.push({
            turn_id: turnId,
            item_id: asString(item.id) ?? "unknown-item",
            role: "assistant",
            text: item.text,
            phase: asString(item.phase),
            untrusted: true
          });
        } else {
          omitted.other += 1;
        }
        continue;
      }
      if (item.type === "reasoning") {
        omitted.reasoning += 1;
        continue;
      }
      if (TOOL_ITEM_TYPES.has(item.type)) {
        omitted.tools += 1;
        continue;
      }
      omitted.other += 1;
    }
  }
  return { messages, omitted };
}

export function takeLastMessages(
  messages: CodexVisibleMessage[],
  limit: number,
  cursor?: string,
  endIndex = messages.length
): { messages: CodexVisibleMessage[]; truncated: boolean; nextCursor: string | null; previousIndex: number | null; digest: string } {
  const digest = createHash("sha256").update(JSON.stringify(messages)).digest("hex");
  if (!Number.isSafeInteger(endIndex) || endIndex < 0 || endIndex > messages.length) throw new Error("Invalid message page boundary");
  let index = Math.max(0, endIndex - limit), offset = 0;
  if (cursor) {
    const saved = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (saved.digest !== digest || !Number.isSafeInteger(saved.index) || saved.index < 0 || saved.index >= endIndex || !Number.isSafeInteger(saved.offset) || saved.offset < 0 || saved.offset > messages[saved.index]!.text.length) throw new Error("Message cursor is invalid or the conversation changed; read again without it");
    index = saved.index; offset = saved.offset;
  }
  let budget = 128 * 1024 - 2; // Include the enclosing JSON array brackets.
  const result: CodexVisibleMessage[] = [];
  const startedAt = index;
  for (; index < endIndex && result.length < limit; index++) {
    const original = messages[index]!;
    const message = { ...original, turn_id: jsonTextPrefix(original.turn_id, 512), item_id: jsonTextPrefix(original.item_id, 512), phase: original.phase === null ? null : jsonTextPrefix(original.phase, 128), text: "" };
    const overhead = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (budget - overhead < 6) break;
    const remaining = original.text.slice(offset);
    message.text = jsonTextPrefix(remaining, budget - overhead);
    result.push(message);
    budget -= Buffer.byteLength(JSON.stringify(message)) + 1;
    if (message.text.length < remaining.length) { offset += message.text.length; break; }
    offset = 0;
  }
  const nextCursor = index < endIndex ? Buffer.from(JSON.stringify({ digest, index, offset })).toString("base64url") : null;
  return { messages: result, truncated: startedAt > 0 || Boolean(nextCursor), nextCursor, previousIndex: startedAt > 0 ? startedAt : null, digest };
}
