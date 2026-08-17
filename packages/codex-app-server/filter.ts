import { normalizePath } from "../security/index.js";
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
  const thread = normalizePath(threadCwd);
  const project = normalizePath(projectRoot);
  if (!thread.key || !project.key) return false;
  return (
    thread.key === project.key ||
    thread.key.startsWith(`${project.key}\\`) ||
    thread.key.startsWith(`${project.key}/`) ||
    project.key.startsWith(`${thread.key}\\`) ||
    project.key.startsWith(`${thread.key}/`)
  );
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
  return {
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
  limit: number
): { messages: CodexVisibleMessage[]; truncated: boolean } {
  if (messages.length <= limit) return { messages, truncated: false };
  return { messages: messages.slice(messages.length - limit), truncated: true };
}
