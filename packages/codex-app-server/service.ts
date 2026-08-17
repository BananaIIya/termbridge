import { clampPositiveInt, failResult, okResult, ReasonCode, type Scope } from "../protocol/index.js";
import { openCodexAppServer, type CodexAppServerClient } from "./client.js";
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
};

export type ReadCodexThreadInput = {
  projectRoot: string;
  threadId?: string;
  latest?: boolean;
  limit?: number;
};

function scopeOf(projectRoot: string): Scope {
  const project = projectScopeFrom(projectRoot);
  return {
    project_root: project.display,
    project_root_key: project.key,
    source: "project_root"
  };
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
  if (!isRecord(result) || !Array.isArray(result.data)) {
    return { data: [], nextCursor: null };
  }
  return {
    data: result.data,
    nextCursor: typeof result.nextCursor === "string" ? result.nextCursor : null
  };
}

function inScopeThreads(rows: unknown[], projectRoot: string): unknown[] {
  return rows.filter((row) => classifyThreadScope(row, projectRoot) === "in");
}

async function listRawThreads(
  client: CodexAppServerClient,
  projectRoot: string,
  limit: number
): Promise<{ rows: unknown[]; scannedWithoutCwdFilter: boolean }> {
  const variants = cwdFilterVariants(projectRoot);
  const collected: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 8 && collected.length < limit; page += 1) {
    const result = await client.request("thread/list", {
      cursor,
      limit: Math.min(50, Math.max(limit, 20)),
      sortKey: "updated_at",
      sortDirection: "desc",
      archived: false,
      cwd: variants
    });
    const pageData = threadListData(result);
    collected.push(...inScopeThreads(pageData.data, projectRoot));
    if (!pageData.nextCursor) break;
    cursor = pageData.nextCursor;
  }
  if (collected.length > 0) return { rows: collected, scannedWithoutCwdFilter: false };

  cursor = null;
  for (let page = 0; page < 5 && collected.length < limit; page += 1) {
    const result = await client.request("thread/list", {
      cursor,
      limit: 50,
      sortKey: "updated_at",
      sortDirection: "desc",
      archived: false
    });
    const pageData = threadListData(result);
    collected.push(...inScopeThreads(pageData.data, projectRoot));
    if (!pageData.nextCursor) break;
    cursor = pageData.nextCursor;
  }
  return { rows: collected, scannedWithoutCwdFilter: true };
}

async function loadTurns(client: CodexAppServerClient, threadId: string, existing: unknown): Promise<unknown[]> {
  if (Array.isArray(existing) && existing.length > 0) return existing;
  const turns: unknown[] = [];
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 20; page += 1) {
      const result = await client.request("thread/turns/list", {
        threadId,
        cursor,
        limit: 50,
        sortDirection: "asc",
        itemsView: "full"
      });
      if (!isRecord(result) || !Array.isArray(result.data)) break;
      turns.push(...result.data);
      cursor = typeof result.nextCursor === "string" ? result.nextCursor : null;
      if (!cursor) break;
    }
  } catch {
    return Array.isArray(existing) ? existing : [];
  }
  return turns;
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
    const { rows, scannedWithoutCwdFilter } = await withClient(deps, (client) =>
      listRawThreads(client, projectRoot, limit)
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
        truncated: rows.length > limit,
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
      if (decision === "unknown" && !explicit) {
        return failResult(
          ReasonCode.CODEX_THREAD_METADATA_INSUFFICIENT,
          "App Server did not return a cwd for this thread. Pass an explicit --thread id to read it.",
          { ...emptyReadFields, thread: summarizeThread(threadObj) },
          [{ action: "Read with an explicit thread id", suggested_command: `termbridge codex read --thread ${threadId}` }],
          scope
        );
      }

      const turns = await loadTurns(client, threadId, threadObj.turns);
      const withTurns = { ...threadObj, turns };
      const extracted = extractVisibleMessages(withTurns);
      const sliced = takeLastMessages(extracted.messages, limit);
      return okResult(
        {
          untrusted: true as const,
          warning: CODEX_UNTRUSTED_WARNING,
          thread: summarizeThread(withTurns),
          messages: sliced.messages,
          omitted: extracted.omitted,
          truncated: sliced.truncated,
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
