import { createHash } from "node:crypto";

import { jsonTextPrefix, utf8Prefix } from "../../packages/protocol/text-budget.js";
import {
  clampSearchHits,
  compileUserRegex,
  DEFAULT_READ_BYTES,
  DEFAULT_READ_LINES,
  encodeCursor,
  failResult,
  MAX_REGEX_BATCH_CHARS,
  MAX_REGEX_BATCH_LINES,
  okResult,
  ReasonCode,
  type OutputFormat,
  type ToolResult
} from "../../packages/protocol/index.js";
import {
  findNativeTerminalAsync,
  INSPECT_SCROLLBACK_LINES as NATIVE_INSPECT_SCROLLBACK_LINES,
  isNativeTerminalId,
  listNativeTerminalsAsync,
  matchesNativeProject,
  nativeDiscoveryEnabled,
  nativeHistoryLines,
  nativeRecentText,
  nativeScreen,
  nativeSeq,
  nativeSnapshotAt,
  nativeSnapshotStatus,
  nativeToSummary,
  retainNativeHistoryAsync,
  type NativeTerminal
} from "../../packages/native-console/index.js";
import { findTranscriptForNative } from "../../packages/session-transcript/index.js";
import type { Registry } from "./registry.js";
import { nativeReadOnlyResult } from "./results.js";

const MAX_WAIT_MS = 30_000;
const NATIVE_RETAIN_MS = 10_000;

export { isNativeTerminalId };

/**
 * Codex's own terminal tabs on Windows, read through console snapshots. They are
 * read-only: inspect, read, wait and search work, every write is refused. The
 * session manager hands any `codex_native` id here and never branches on it
 * further.
 */
export class NativeSessions {
  /** Null wherever native console capture cannot run (everything but Windows). */
  private readonly retain: NodeJS.Timeout | null;

  constructor(private readonly registry: Registry) {
    if (nativeDiscoveryEnabled()) {
      void retainNativeHistoryAsync();
      this.retain = setInterval(() => {
        void retainNativeHistoryAsync();
      }, NATIVE_RETAIN_MS);
      this.retain.unref();
    } else {
      // retainNativeHistoryAsync() returns immediately on macOS and Linux, so the
      // timer would only ever wake the daemon to do nothing.
      this.retain = null;
    }
  }

  dispose(): void {
    if (this.retain) clearInterval(this.retain);
  }

  list(projectDisplay: string): Promise<NativeTerminal[]> {
    return listNativeTerminalsAsync(projectDisplay);
  }

  find(query: { id?: string; name?: string; projectRoot?: string; refresh?: boolean }): Promise<NativeTerminal | null> {
    return findNativeTerminalAsync(query);
  }

  summaries(natives: NativeTerminal[]) {
    return natives.map(nativeToSummary);
  }

  /** AUTH_SCOPE_DENIED or NOT_FOUND for a tab outside `projectRoot`; null when allowed. */
  async denyIfOutOfScope(id: string, projectRoot: string, scopeDenied: (id: string, projectRoot: string, source: string) => ToolResult): Promise<ToolResult | null> {
    const native = await findNativeTerminalAsync({ id });
    if (!native) return failResult(ReasonCode.NOT_FOUND, "Unknown native terminal id");
    if (matchesNativeProject(native, projectRoot)) return null;
    return scopeDenied(native.id, projectRoot, "codex_native");
  }

  async inspect(id: string, projectRoot: string): Promise<ToolResult<Record<string, unknown>>> {
    const native = await findNativeTerminalAsync({ id, projectRoot, refresh: true });
    if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
    return this.inspectTerminal(native, projectRoot);
  }

  async read(input: { id: string; projectRoot?: string; format: OutputFormat; fromSeq: number; offset: number; maxBytes: number; maxLines: number }): Promise<ToolResult<Record<string, unknown>>> {
    const native = await findNativeTerminalAsync({ id: input.id, projectRoot: input.projectRoot ?? process.cwd(), refresh: true });
    if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
    return this.readTerminal(native, input.format, input.fromSeq, input.offset, input.maxBytes, input.maxLines);
  }

  send(input: { id: string; generation: number; text: string; clientId?: string }): ToolResult {
    if (input.generation !== 1) {
      return failResult(ReasonCode.GENERATION_MISMATCH, "Native Codex tabs always use generation 1");
    }
    this.registry.audit({
      clientId: input.clientId,
      terminalId: input.id,
      action: "send",
      argumentDigest: createHash("sha256").update(input.text, "utf8").digest("hex").slice(0, 16),
      resultCode: ReasonCode.NATIVE_TERMINAL_READ_ONLY
    });
    return nativeReadOnlyResult();
  }

  /** Leases are for writers; native tabs have none. */
  lease(): ToolResult {
    return nativeReadOnlyResult();
  }

  async search(input: { id: string; projectRoot: string; query: string; regex?: boolean; maxHits?: number }): Promise<ToolResult<{ hits?: unknown[]; count?: number }>> {
    const native = await findNativeTerminalAsync({ id: input.id, projectRoot: input.projectRoot, refresh: true });
    if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
    const lines = nativeHistoryLines(native);
    const maxHits = clampSearchHits(input.maxHits);
    let hits: Array<{ line: number; text: string }>;
    if (input.regex) {
      let re: ReturnType<typeof compileUserRegex>;
      try {
        re = compileUserRegex(input.query);
      } catch (error) {
        return failResult(ReasonCode.INVALID_NAME, error instanceof Error ? error.message : "Invalid regular expression");
      }
      try {
        hits = await regexHits(re, lines, maxHits);
      } catch (error) {
        return failResult(ReasonCode.SEARCH_FAILED, error instanceof Error ? error.message : "Search failed");
      }
    } else {
      hits = [];
      for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
        if (lines[i]!.includes(input.query)) hits.push({ line: i + 1, text: lines[i]! });
      }
    }
    return okResult(
      { hits, count: hits.length, source: "codex_native", transcript: false },
      hits.length ? "Matches found" : "No matches"
    );
  }

  async wait(
    id: string,
    input: { projectRoot: string; pattern?: string; regex?: boolean; timeoutMs?: number },
    fromSeq = 0
  ): Promise<ToolResult<Record<string, unknown>>> {
    const timeout = Math.max(200, Math.min(MAX_WAIT_MS, input.timeoutMs ?? 5000));
    let matcher: ((text: string) => boolean | Promise<boolean>) | null = null;
    if (input.pattern) {
      if (input.regex) {
        try {
          const re = compileUserRegex(input.pattern);
          matcher = (text) => re.test(text);
        } catch (error) {
          return failResult(ReasonCode.INVALID_NAME, error instanceof Error ? error.message : "Invalid regular expression");
        }
      } else {
        matcher = (text) => text.includes(input.pattern!);
      }
    }
    const deadline = Date.now() + timeout;
    let last = "";
    // fromSeq 0 means "take the current screen as the baseline"; patterns only match
    // on screens that changed after that baseline.
    let baseline = fromSeq > 0 ? fromSeq : 0;
    while (Date.now() <= deadline) {
      const native = await findNativeTerminalAsync({ id, projectRoot: input.projectRoot, refresh: true });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
      last = native.screen_text;
      const seq = nativeSeq(native);
      if (!baseline) baseline = seq;
      const changed = seq !== baseline;
      if (changed && (!matcher || await matcher(last))) {
        return okResult({
          matched: true,
          reason: matcher ? "pattern" : "output",
          content: last.slice(-4000),
          next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq }),
          source: "codex_native"
        });
      }
      await sleep(500);
    }
    return failResult(ReasonCode.WAIT_TIMEOUT, "Timed out waiting for native terminal output", {
      content: last.slice(-4000),
      source: "codex_native"
    });
  }

  inspectTerminal(native: NativeTerminal, projectRoot: string): ToolResult<Record<string, unknown>> {
    const seq = nativeSeq(native);
    const transcript = findTranscriptForNative({
      projectRoot,
      name: native.name,
      childName: native.child_name,
      cwd: native.cwd,
      screenText: native.screen_text
    });
    const recent = nativeRecentText(native);
    const scrollbackLines = native.scrollback.length;
    const truncated = native.scrollback_truncated || scrollbackLines > NATIVE_INSPECT_SCROLLBACK_LINES;
    return okResult({
      terminal: nativeToSummary(native),
      screen: nativeScreen(native),
      recent_output: recent,
      recent_output_plain: recent,
      generation: 1,
      latest_seq: seq,
      oldest_seq: 1,
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq }),
      encoding: "utf-16",
      shell: native.shell,
      source: "codex_native",
      native_read_only: true,
      capabilities: { read: true, write: false, lease: false, stop: false },
      history_recoverable: scrollbackLines > 0,
      scrollback_lines: scrollbackLines,
      scrollback_truncated: truncated,
      last_command: native.child_name,
      transcript: null,
      transcript_candidate: transcript
        ? {
            source: transcript.source,
            association: "unverified_cwd_match",
            session_id: transcript.session_id,
            title: transcript.title,
            cwd: transcript.cwd,
            updated_at: transcript.updated_at,
            turn_count: transcript.turn_count,
            truncated: transcript.truncated,
            path: transcript.path
          }
        : null,
      message: scrollbackLines
          ? `Live Codex native tab. Off-screen history is in screen.scrollback and recent_output (${scrollbackLines} line(s)${truncated ? ", truncated" : ""}).`
          : "Live Codex native tab. Only the current screen is available; the console buffer has no extra scrollback yet."
    });
  }

  readTerminal(native: NativeTerminal, format: OutputFormat, fromSeq: number, offset = 0, maxBytes = DEFAULT_READ_BYTES, maxLines = DEFAULT_READ_LINES): ToolResult<Record<string, unknown>> {
    const seq = nativeSeq(native);
    if (offset && fromSeq !== seq) return failResult(ReasonCode.OUTPUT_GAP, "Native snapshot changed during pagination; inspect and read the new snapshot", {
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq === 1 ? 2 : 1 })
    });
    const full = format === "screen" ? nativeHistoryLines(native).join("\n") : nativeRecentText(native);
    const bytes = Buffer.from(full);
    if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)) return failResult(ReasonCode.INVALID_CURSOR, "Invalid native snapshot offset");
    const unchanged = fromSeq === seq && offset === 0;
    const remaining = unchanged ? "" : bytes.subarray(offset).toString("utf8");
    let page = utf8Prefix(remaining, maxBytes, maxLines);
    const event = (text: string) => JSON.stringify([{ seq, ts: nativeSnapshotAt(), text }]);
    if (format === "events") page = jsonTextPrefix(page, Math.max(0, maxBytes - Buffer.byteLength(event(""))));
    if (remaining && !page) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next character and format metadata", { next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: fromSeq, byteOffset: offset }), required_bytes: format === "events" ? Buffer.byteLength(event([...remaining][0]!)) : Buffer.byteLength([...remaining][0]!) });
    const more = Buffer.byteLength(page) < Buffer.byteLength(remaining);
    const content = format === "events" ? (page ? event(page) : "[]") : page;
    if (Buffer.byteLength(content) > maxBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold an empty events array", { required_bytes: 2 });
    return okResult({
      content, format,
      truncated: more || native.scrollback_truncated || (format !== "screen" && native.screen_text.trimEnd().length > full.length),
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq, byteOffset: more ? offset + Buffer.byteLength(page) : 0 }),
      generation: 1, latest_seq: seq, oldest_seq: 1, source: "codex_native", snapshot: nativeSnapshotStatus()
    }, unchanged ? "No new output" : "ok");
  }
}

async function regexHits(
  re: { batch(texts: string[], timeoutMs?: number): Promise<number[]> },
  lines: string[],
  maxHits: number
): Promise<Array<{ line: number; text: string }>> {
  const hits: Array<{ line: number; text: string }> = [];
  for (let offset = 0; offset < lines.length && hits.length < maxHits; ) {
    let end = Math.min(lines.length, offset + MAX_REGEX_BATCH_LINES);
    let chars = 0;
    for (let i = offset; i < end; i += 1) {
      chars += lines[i]!.length;
      if (chars > MAX_REGEX_BATCH_CHARS) {
        end = i > offset ? i : offset + 1;
        break;
      }
    }
    const chunk = lines.slice(offset, end);
    const indexes = await re.batch(chunk);
    for (const index of indexes) {
      hits.push({ line: offset + index + 1, text: chunk[index]! });
      if (hits.length >= maxHits) break;
    }
    offset = end;
  }
  return hits;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
