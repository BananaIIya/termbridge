import { jsonTextPrefix } from "../../packages/protocol/text-budget.js";
import { encodeCursor, failResult, okResult, ReasonCode, stripAnsi, type OutputFormat, type ScreenSnapshot, type ToolResult } from "../../packages/protocol/index.js";
import { readScreenCheckpoint } from "../../packages/screen-model/checkpoint.js";

/**
 * Turning journal slices into terminal.read results: the plain, ansi, screen and
 * events formats, their byte and line budgets, and the tb1 cursors that continue
 * them. Pure apart from the screen format's checkpoint read, so a live worker's
 * slice and one read from disk format identically.
 */

export type ReadSliceView = {
  events: Array<{ seq: number; ts: number; bytes: Buffer }>;
  nextSeq: number;
  nextOffset?: number;
  requiredBytes?: number;
  truncated: boolean;
  gap: boolean;
  oldestSeq: number;
  latestSeq: number;
};

export type ReadLimits = { maxBytes: number; maxLines: number; fromSeq: number; fromOffset: number };

export function formatRead(
  row: { id: string; generation: number },
  format: OutputFormat,
  slice: ReadSliceView,
  limits: ReadLimits
): ToolResult<Record<string, unknown>> {
  if (slice.gap) {
    return failResult(ReasonCode.OUTPUT_GAP, "Requested cursor is older than retained output", {
      oldest_available_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.oldestSeq }),
      next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.oldestSeq }),
      generation: row.generation,
      oldest_seq: slice.oldestSeq,
      latest_seq: slice.latestSeq
    });
  }
  if (slice.requiredBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next UTF-8 character", {
    required_bytes: slice.requiredBytes,
    next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.nextSeq, byteOffset: slice.nextOffset })
  });
  const raw = Buffer.concat(slice.events.map((event) => event.bytes)).toString("utf8");
  let content = raw;
  if (format === "plain") content = stripAnsi(raw);
  if (format === "screen") {
    const snap = readScreenCheckpoint(row.id, row.generation);
    content = snap ? snap.visible.join("\n") : stripAnsi(raw);
    if (Buffer.byteLength(content) > limits.maxBytes || content.split("\n").length > limits.maxLines) {
      return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "Screen snapshot exceeds the requested budget; increase the limits or read plain output with pagination", {
        required_bytes: Buffer.byteLength(content), required_lines: content.split("\n").length,
        next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: limits.fromSeq, byteOffset: limits.fromOffset })
      });
    }
  }
  if (format === "events") {
    const events: Array<{ seq: number; ts: number; text: string }> = [];
    for (const event of slice.events) {
      const rawText = event.bytes.toString("utf8");
      const envelope = Buffer.byteLength(JSON.stringify([...events, { seq: event.seq, ts: event.ts, text: "" }]));
      const prefix = jsonTextPrefix(rawText, Math.max(0, limits.maxBytes - envelope));
      if (envelope > limits.maxBytes || prefix.length < rawText.length) {
        if (!prefix && !events.length) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next event and its metadata", {
          required_bytes: Buffer.byteLength(JSON.stringify([{ seq: event.seq, ts: event.ts, text: [...rawText][0] ?? "" }])),
          next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: limits.fromSeq, byteOffset: limits.fromOffset })
        });
        if (prefix) events.push({ seq: event.seq, ts: event.ts, text: prefix });
        slice = { ...slice, truncated: true, nextSeq: event.seq,
          nextOffset: (event.seq === limits.fromSeq ? limits.fromOffset : 0) + Buffer.byteLength(prefix) };
        break;
      }
      events.push({ seq: event.seq, ts: event.ts, text: rawText });
    }
    content = JSON.stringify(events);
    if (Buffer.byteLength(content) > limits.maxBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold an empty events array", { required_bytes: 2 });
  }
  return okResult({
    content,
    format,
    truncated: slice.truncated,
    next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.nextSeq, byteOffset: slice.nextOffset }),
    generation: row.generation,
    latest_seq: slice.latestSeq,
    oldest_seq: slice.oldestSeq
  });
}


/** Keep the newest `lines` rows of a snapshot's scrollback. */
export function capInspectScreen(screen: ScreenSnapshot | null, lines: number): ScreenSnapshot | null {
  if (!screen || !Array.isArray(screen.scrollback)) return screen;
  const keep = Math.max(0, Math.floor(Number(lines) || 0));
  if (screen.scrollback.length <= keep) return screen;
  return { ...screen, scrollback: keep === 0 ? [] : screen.scrollback.slice(-keep) };
}
