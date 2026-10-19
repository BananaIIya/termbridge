import { clampPositiveInt, failResult, okResult, ReasonCode, type Scope } from "../protocol/index.js";
import { createHash } from "node:crypto";
import { openCodexAppServer, type CodexAppServerClient } from "./client.js";
import { isOverbroadProjectRoot } from "../project-scope/index.js";
import {
  classifyThreadScope,
  cwdFilterVariants,
  extractVisibleMessages,
  projectScopeFrom,
  summarizeThread,
  takeLastMessages
} from "./filter.js";
import {
  CODEX_UNTRUSTED_WARNING,
  CodexAppServerError,
  DEFAULT_CODEX_LIST_LIMIT,
  DEFAULT_CODEX_READ_MESSAGES,
  isRecord,
  MAX_CODEX_LIST_LIMIT,
  MAX_CODEX_READ_MESSAGES,
  type CodexListResult,
  type CodexReadResult,
  type CodexThreadSummary
} from "./types.js";

export type CodexConnect = () => Promise<CodexAppServerClient>;

export type CodexServiceDeps = {
  connect?: CodexConnect;
};

export type ListCodexThreadsInput = {
  projectRoot: string;
  limit?: number;
  cursor?: string;
  scanWithoutCwdFilter?: boolean;
};

export type ReadCodexThreadInput = {
  projectRoot: string;
  threadId?: string;
  latest?: boolean;
  limit?: number;
  turnCursor?: string;
  messageCursor?: string;
};

type ReadContinuation = { kind: "turn" | "message"; page: string | null; loadLimit: number; before: number; digest: string; message?: string; older?: number | null };
const CONTINUATION_PREFIX = "tbcp1:";
function continuation(value: ReadContinuation): string {
  return CONTINUATION_PREFIX + Buffer.from(JSON.stringify(value)).toString("base64url");
}
function parseContinuation(value: string | undefined, kind: ReadContinuation["kind"]): ReadContinuation | null {
  if (!value || (!value.startsWith(CONTINUATION_PREFIX) && kind === "turn")) return null;
  try {
    if (value.length > 32768 || !value.startsWith(CONTINUATION_PREFIX)) throw new Error();
    const parsed = JSON.parse(Buffer.from(value.slice(CONTINUATION_PREFIX.length), "base64url").toString("utf8"));
    if (parsed.kind !== kind || !(parsed.page === null || typeof parsed.page === "string") ||
      !Number.isSafeInteger(parsed.before) || parsed.before < 0 || typeof parsed.digest !== "string" ||
      !Number.isSafeInteger(parsed.loadLimit) || parsed.loadLimit < 1 || parsed.loadLimit > MAX_CODEX_READ_MESSAGES ||
      (kind === "message" && (typeof parsed.message !== "string" || !(parsed.older === null || (Number.isSafeInteger(parsed.older) && parsed.older >= 0))))) throw new Error();
    return parsed;
  } catch { throw new CodexAppServerError(ReasonCode.INVALID_CURSOR, "Invalid Codex read continuation"); }
}

function scopeOf(projectRoot: string): Scope {
  const project = projectScopeFrom(projectRoot);
  return {
    project_root: project.display,
    project_root_key: project.key,
    source: "project_root"
  };
}

/** project_root is self-asserted by the caller, so it must at least name a project. */
function assertScopedProjectRoot(projectRoot: string): void {
  if (!isOverbroadProjectRoot(projectRoot)) return;
  throw new CodexAppServerError(
    ReasonCode.PATH_NOT_ALLOWED,
    "project_root must be a project directory, not / or your home directory or a parent of it: that would include every local Codex chat.",
    { recoveries: [{ action: "Pass the project's own directory as project_root", suggested_command: "termbridge codex list --project ." }] }
  );
}

function recoveriesFor(error: unknown): CodexAppServerError {
  if (error instanceof CodexAppServerError) return error;
  return new CodexAppServerError(
    ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
    error instanceof Error ? error.message : String(error)
  );
}

async function withClient<T>(
  deps: CodexServiceDeps,
  fn: (client: CodexAppServerClient) => Promise<T>
): Promise<T> {
  const connect = deps.connect ?? openCodexAppServer;
  const client = await connect();
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function threadListData(result: unknown): { data: unknown[]; nextCursor: string | null } {
  if (!isRecord(result) || !Array.isArray(result.data) || (result.nextCursor != null && (typeof result.nextCursor !== "string" || result.nextCursor.length > 8192))) {
    throw new CodexAppServerError(ReasonCode.CODEX_PROTOCOL_ERROR, "Invalid Codex pagination response");
  }
  return { data: result.data, nextCursor: typeof result.nextCursor === "string" ? result.nextCursor : null };
}

async function listRawThreads(
  client: CodexAppServerClient, projectRoot: string, limit: number,
  input: Pick<ListCodexThreadsInput, "cursor" | "scanWithoutCwdFilter"> = {}
): Promise<{ rows: unknown[]; scannedWithoutCwdFilter: boolean; nextCursor: string | null; partial: boolean; error: string | null }> {
  const rows: unknown[] = [];
  let unfiltered = Boolean(input.scanWithoutCwdFilter);
  for (;;) {
    let cursor = input.cursor ?? null;
    const seen = new Set<string>();
    for (let page = 0; page < (unfiltered ? 5 : 8) && rows.length < limit; page++) {
      try {
        const result = threadListData(await client.request("thread/list", {
          cursor, limit: Math.min(50, limit - rows.length), sortKey: "updated_at", sortDirection: "desc", archived: false,
          ...(unfiltered ? {} : { cwd: cwdFilterVariants(projectRoot) })
        }));
        rows.push(...result.data.filter(row => classifyThreadScope(row, projectRoot) === "in"));
        const next = result.nextCursor;
        if (next && (next === cursor || seen.has(next))) throw new Error("Codex returned a repeated pagination cursor");
        cursor = next;
        if (!cursor) break;
        seen.add(cursor);
      } catch (error) {
        if (!rows.length) throw error;
        return { rows, scannedWithoutCwdFilter: unfiltered, nextCursor: cursor, partial: true, error: error instanceof Error ? error.message : "Pagination failed" };
      }
    }
    if (rows.length || cursor || unfiltered || input.cursor) return { rows, scannedWithoutCwdFilter: unfiltered, nextCursor: cursor, partial: false, error: null };
    unfiltered = true;
  }
}

async function loadTurns(client: CodexAppServerClient, threadId: string, existing: unknown, limit: number, initialCursor?: string) {
  if (!initialCursor && Array.isArray(existing) && existing.length > 0) return { turns: existing, nextCursor: null, partial: false, error: null };
  const turns: unknown[] = [];
  let cursor = initialCursor ?? null;
  const seen = new Set<string>();
  let visible = 0;
  for (let page = 0; page < 20; page++) {
    try {
      const result = threadListData(await client.request("thread/turns/list", { threadId, cursor, limit: 50, sortDirection: "desc", itemsView: "full" }));
      turns.push(...result.data);
      visible += extractVisibleMessages({ turns: result.data }).messages.length;
      const next = result.nextCursor;
      if (next && (next === cursor || seen.has(next))) throw new Error("Codex returned a repeated turn cursor");
      cursor = next;
      if (!cursor || visible >= limit) break;
      seen.add(cursor);
    } catch (error) {
      if (!turns.length) throw error;
      return { turns: turns.reverse(), nextCursor: cursor, partial: true, error: error instanceof Error ? error.message : "Turn pagination failed" };
    }
  }
  return { turns: turns.reverse(), nextCursor: cursor, partial: false, error: null };
}

const emptyReadFields = {
  untrusted: true as const,
  warning: CODEX_UNTRUSTED_WARNING,
  thread: null,
  messages: [] as CodexReadResult["messages"],
  omitted: { reasoning: 0, tools: 0, other: 0 },
  truncated: false,
  explicit_thread_id: false
};

const emptyListFields = {
  untrusted: true as const,
  warning: CODEX_UNTRUSTED_WARNING,
  threads: [] as CodexListResult["threads"],
  truncated: false,
  scanned_without_cwd_filter: false
};

function failList(error: unknown, projectRoot: string): CodexListResult {
  const wrapped = recoveriesFor(error);
  return failResult(
    wrapped.code,
    wrapped.message,
    emptyListFields,
    wrapped.recoveries,
    wrapped.scope ?? scopeOf(projectRoot)
  );
}

function failRead(error: unknown, projectRoot: string): CodexReadResult {
  const wrapped = recoveriesFor(error);
  return failResult(
    wrapped.code,
    wrapped.message,
    emptyReadFields,
    wrapped.recoveries,
    wrapped.scope ?? scopeOf(projectRoot)
  );
}

export async function listCodexThreads(
  input: ListCodexThreadsInput,
  deps: CodexServiceDeps = {}
): Promise<CodexListResult> {
  const projectRoot = input.projectRoot || process.cwd();
  const limit = clampPositiveInt(input.limit, DEFAULT_CODEX_LIST_LIMIT, MAX_CODEX_LIST_LIMIT);
  const scope = scopeOf(projectRoot);
  try {
    assertScopedProjectRoot(projectRoot);
    const { rows, scannedWithoutCwdFilter, nextCursor, partial, error } = await withClient(deps, (client) =>
      listRawThreads(client, projectRoot, limit, input)
    );
    const summaries: CodexThreadSummary[] = [];
    for (const row of rows) {
      const summary = summarizeThread(row);
      if (summary) summaries.push(summary);
      if (summaries.length >= limit) break;
    }
    return okResult(
      {
        untrusted: true as const,
        warning: CODEX_UNTRUSTED_WARNING,
        threads: summaries,
        truncated: rows.length > limit || Boolean(nextCursor) || partial,
        pagination_exhausted: !nextCursor && !partial,
        next_cursor: nextCursor,
        partial,
        pagination_error: error,
        scanned_without_cwd_filter: scannedWithoutCwdFilter,
        scope
      },
      summaries.length ? "ok" : "no Codex threads in this project"
    );
  } catch (error) {
    return failList(error, projectRoot);
  }
}

export async function readCodexThread(
  input: ReadCodexThreadInput,
  deps: CodexServiceDeps = {}
): Promise<CodexReadResult> {
  const projectRoot = input.projectRoot || process.cwd();
  const limit = clampPositiveInt(input.limit, DEFAULT_CODEX_READ_MESSAGES, MAX_CODEX_READ_MESSAGES);
  const scope = scopeOf(projectRoot);
  const explicit = Boolean(input.threadId && !input.latest);
  if (!input.threadId && !input.latest) {
    return failResult(
      ReasonCode.INVALID_ARGUMENT,
      "read requires --thread <id> or --latest",
      emptyReadFields,
      [{ action: "List project threads first", suggested_command: "termbridge codex list --project ." }],
      scope
    );
  }
  try {
    assertScopedProjectRoot(projectRoot);
    return await withClient(deps, async (client) => {
      let threadId = input.threadId;
      if (input.latest || !threadId) {
        const listed = await listRawThreads(client, projectRoot, 1);
        const first = listed.rows[0];
        const summary = summarizeThread(first);
        if (!summary) {
          return failResult(
            ReasonCode.CODEX_THREAD_NOT_FOUND,
            "No Codex thread in this project. Create or open a Codex chat in this directory first.",
            emptyReadFields,
            [{ action: "Open a Codex chat in this project, then retry", suggested_command: "termbridge codex list --project ." }],
            scope
          );
        }
        threadId = summary.thread_id;
      }

      const raw = await client.request("thread/read", { threadId, includeTurns: true });
      const threadObj = isRecord(raw) && isRecord(raw.thread) ? raw.thread : isRecord(raw) ? raw : null;
      if (!threadObj) {
        return failResult(
          ReasonCode.CODEX_THREAD_NOT_FOUND,
          `Codex thread ${threadId} was not found.`,
          { ...emptyReadFields, explicit_thread_id: explicit },
          [{ action: "List threads in this project", suggested_command: "termbridge codex list --project ." }],
          scope
        );
      }

      const decision = classifyThreadScope(threadObj, projectRoot);
      if (decision === "out") {
        return failResult(
          ReasonCode.CODEX_THREAD_OUT_OF_SCOPE,
          "That Codex thread belongs to another project. List/read stay scoped to the current project_root.",
          { ...emptyReadFields, explicit_thread_id: explicit },
          [
            {
              action: "Pass the project that owns the thread, or pick an id from this project's list",
              suggested_command: "termbridge codex list --project ."
            }
          ],
          scope
        );
      }
      if (decision === "unknown") {
        return failResult(
          ReasonCode.CODEX_THREAD_METADATA_INSUFFICIENT,
          "App Server did not return a cwd for this thread, so its project scope cannot be verified.",
          { ...emptyReadFields, explicit_thread_id: explicit },
          [{ action: "Open the thread in Codex and restore its project metadata before reading" }],
          scope
        );
      }

      const saved = parseContinuation(input.messageCursor, "message") ?? parseContinuation(input.turnCursor, "turn");
      const pageCursor = saved ? saved.page ?? undefined : input.turnCursor;
      const loadLimit = saved?.loadLimit ?? limit;
      const loaded = await loadTurns(client, threadId, threadObj.turns, loadLimit, pageCursor);
      const withTurns = { ...threadObj, turns: loaded.turns };
      const extracted = extractVisibleMessages(withTurns);
      if (saved && createHash("sha256").update(JSON.stringify(extracted.messages)).digest("hex") !== saved.digest) {
        throw new CodexAppServerError(ReasonCode.INVALID_CURSOR, "Conversation changed during pagination; restart the read");
      }
      const endIndex = saved?.before ?? extracted.messages.length;
      const sliced = takeLastMessages(extracted.messages, limit, saved?.kind === "message" ? saved.message : undefined, endIndex);
      const base = { page: pageCursor ?? null, loadLimit, digest: sliced.digest };
      const older = saved?.kind === "message" ? saved.older! : sliced.previousIndex;
      const nextTurnCursor = older === null ? loaded.nextCursor : continuation({ ...base, kind: "turn", before: older });
      const nextMessageCursor = sliced.nextCursor ? continuation({ ...base, kind: "message", before: endIndex, older, message: sliced.nextCursor }) : null;
      return okResult(
        {
          untrusted: true as const,
          warning: CODEX_UNTRUSTED_WARNING,
          thread: summarizeThread(withTurns),
          messages: sliced.messages,
          omitted: extracted.omitted,
          truncated: sliced.truncated || Boolean(loaded.nextCursor) || loaded.partial,
          pagination_exhausted: !nextTurnCursor && !nextMessageCursor && !loaded.partial,
          next_turn_cursor: nextTurnCursor,
          next_message_cursor: nextMessageCursor,
          partial: loaded.partial,
          pagination_error: loaded.error,
          explicit_thread_id: explicit,
          scope
        },
        "ok"
      );
    });
  } catch (error) {
    return failRead(error, projectRoot);
  }
}
