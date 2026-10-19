/**
 * Test-only reference reader for the worker's on-disk journal (TBL1 binary
 * segments plus index.json, and the legacy jsonl segment format). Derived from
 * the former packages/output-store, read path only: tests use it to check what
 * the Rust worker wrote and as the search oracle. It never writes to disk — a
 * missing or stale index.json is rebuilt in memory only.
 */
import { setImmediate as yieldTurn } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";

import { MAX_SEARCH_HITS, compileUserRegex } from "../../../packages/protocol/index.js";
import { logsRoot } from "../../../packages/state-paths/index.js";
import { WorkerSchemas } from "../../../packages/worker-protocol/index.js";
import { AnsiStripper } from "./ansi-stripper.js";
import { logDirFor } from "./disk.js";

export { logDirFor };

export type OutputEvent = {
  seq: number;
  ts: number;
  bytes: Buffer;
};

export type ReadOptions = {
  fromSeq: number;
  fromOffset?: number;
  maxBytes: number;
  maxLines: number;
};

export type ReadSlice = {
  events: OutputEvent[];
  nextSeq: number;
  nextOffset?: number;
  requiredBytes?: number;
  truncated: boolean;
  gap: boolean;
  oldestSeq: number;
  latestSeq: number;
};

type RecordPosition = { seq: number; offset: number };
const POSITION_STRIDE = 16 * 1024;

export type SegmentMeta = {
  positions?: RecordPosition[];
  file: string;
  firstSeq: number;
  lastSeq: number;
  bytes: number;
  createdAt: number;
  lastWriteAt?: number;
};

export type StoreIndex = {
  oldestSeq: number;
  latestSeq: number;
  segments: SegmentMeta[];
};

export type OutputStoreOptions = {
  terminalId: string;
  generation: number;
  /** The worker's boot-assigned paths.log_dir; defaults to the daemon's layout. */
  logDir?: string;
  /** Accepted for signature compatibility; the reader never hydrates a memory tail. */
  maxMemoryBytes?: number;
};

type DiskRecord = {
  seq: number;
  ts: number;
  len: number;
  b64: string;
};

const MAX_RECORD_BYTES = 32 * 1024 * 1024;

const BIN_MAGIC = Buffer.from("TBL1");

export class OutputStore {
  latestSeq = 0;
  /** Durable watermark: for a reader everything the index knows about is durable. */
  durableSeq = 0;
  oldestSeq = 1;
  readonly logDir: string;
  /** The nonce the journal's echo markers carry (native/common/src/store.rs ECHO_NONCE_FILE). */
  readonly echoNonce: string | null;
  private index: StoreIndex;
  private closed = false;

  constructor(options: OutputStoreOptions) {
    this.logDir = options.logDir ?? logDirFor(options.terminalId, options.generation);
    // A read-only store looks at a directory some worker owns (or owned): it
    // neither creates, re-permissions nor rewrites anything.
    this.index = loadOrRebuildIndex(this.logDir);
    let nonce: string | null = null;
    try { nonce = fs.readFileSync(path.join(this.logDir, "echo-nonce"), "utf8").trim(); } catch { /* none recorded */ }
    this.echoNonce = nonce;
    this.oldestSeq = this.index.oldestSeq || 1;
    this.latestSeq = this.index.latestSeq || 0;
    this.durableSeq = this.latestSeq;
  }

  static open(terminalId: string, generation: number, maxMemoryBytes?: number): OutputStore | null {
    const dir = path.join(logsRoot(), terminalId, String(generation));
    if (!fs.existsSync(dir)) return null;
    return new OutputStore({ terminalId, generation, maxMemoryBytes });
  }

  read(options: ReadOptions): ReadSlice {
    let gap = options.fromSeq < this.oldestSeq;
    const start = gap ? this.oldestSeq : options.fromSeq;
    const events: OutputEvent[] = [];
    let bytesLeft = options.maxBytes;
    let linesLeft = options.maxLines;
    let nextSeq = start;
    let nextOffset = gap ? 0 : (options.fromOffset ?? 0);
    let truncated = false;
    let requiredBytes: number | undefined;
    for (const event of this.iterateEvents(start)) {
      if (event.seq > nextSeq) { gap = true; nextSeq = event.seq; nextOffset = 0; }
      const offset = event.seq === start ? nextOffset : 0;
      let end = Math.min(event.bytes.length, offset + bytesLeft);
      // Never return half a UTF-8 code point, even with a one-byte limit.
      while (end > offset && end < event.bytes.length && (event.bytes[end]! & 0xc0) === 0x80) end--;
      if (end === offset && offset < event.bytes.length) {
        if (!events.length) {
          let boundary = offset + 1;
          while (boundary < event.bytes.length && (event.bytes[boundary]! & 0xc0) === 0x80) boundary++;
          requiredBytes = boundary - offset;
        }
        truncated = true; break;
      }
      for (let i = offset; i < end; i++) {
        if (linesLeft <= 0) { end = i; break; }
        if (event.bytes[i] === 10) linesLeft--;
      }
      if (end > offset) {
        const part = event.bytes.subarray(offset, end);
        events.push({ ...event, bytes: part });
        bytesLeft -= part.length;
      }
      if (end < event.bytes.length) {
        nextSeq = event.seq; nextOffset = end; truncated = true; break;
      }
      nextSeq = event.seq + 1; nextOffset = 0;
      if (bytesLeft <= 0 || linesLeft <= 0) { truncated = nextSeq <= this.durableSeq; break; }
    }
    if (!truncated && nextSeq <= this.durableSeq) { gap = true; nextSeq = this.durableSeq + 1; nextOffset = 0; }
    return { events, nextSeq, nextOffset, requiredBytes, truncated, gap, oldestSeq: this.oldestSeq, latestSeq: this.durableSeq };
  }

  private *iterateEvents(start: number): Generator<OutputEvent> {
    // The former store consulted its (never hydrated) memory tail here: with an
    // empty tail its oldest seq is latestSeq + 1, so anything at or past that
    // yields nothing without touching the segments.
    if (start >= this.latestSeq + 1) return;
    for (const segment of this.index.segments) {
      if (segment.lastSeq < start) continue;
      for (const event of iterateSegmentFile(path.join(this.logDir, segment.file), start, segment)) if (event.seq >= start) yield event;
    }
  }

  recentText(maxBytes: number): string {
    // Walk segments from the end and, inside each one, start at a sparse-index
    // position near the tail so an 8 KiB inspect does not parse a
    // multi-megabyte segment from byte 0.
    const parts: Buffer[] = [];
    let total = 0;
    outer: for (let i = this.index.segments.length - 1; i >= 0; i -= 1) {
      const segment = this.index.segments[i]!;
      const events = readSegmentTail(path.join(this.logDir, segment.file), segment, maxBytes - total);
      for (let j = events.length - 1; j >= 0; j -= 1) {
        parts.push(events[j]!.bytes);
        total += events[j]!.bytes.length;
        if (total >= maxBytes) break outer;
      }
    }
    return decodeRecentTail(parts, maxBytes);
  }

  async search(input: { query: string; regex?: boolean; fromSeq?: number; maxHits?: number; timeoutMs?: number }): Promise<Array<{ seq: number; ts: number; text: string }>> {
    const maxHits = Math.max(1, Math.min(MAX_SEARCH_HITS, input.maxHits ?? 20));
    const regex = input.regex ? compileUserRegex(input.query) : null;
    const deadline = Date.now() + (input.timeoutMs ?? 5000);
    const hits: Array<{ seq: number; ts: number; text: string }> = [];
    let batch: Array<{ seq: number; ts: number; text: string }> = [];
    let chars = 0;
    const flush = async () => {
      if (Date.now() >= deadline) throw new Error("Search query exceeded its execution budget");
      const matches = regex
        ? await regex.batch(batch.map((line) => line.text), deadline - Date.now())
        : batch.flatMap((line, i) => line.text.includes(input.query) ? [i] : []);
      for (const i of matches) {
        const line = batch[i]!;
        hits.push({ ...line, text: snippetAround(line.text, input.query, input.regex) });
        if (hits.length >= maxHits) break;
      }
      batch = []; chars = 0;
      await yieldTurn(); // disk and literal scans yield too, not just regex work
    };
    for (const line of this.searchLines(input.fromSeq ?? this.oldestSeq, input.query.length)) {
      batch.push(line); chars += line.text.length;
      if (chars >= 256 * 1024 || batch.length >= 4096) {
        await flush();
        if (hits.length >= maxHits) return hits;
      }
    }
    if (batch.length && hits.length < maxHits) await flush();
    return hits;
  }

  private *searchLines(start: number, queryLength: number): Generator<{ seq: number; ts: number; text: string }> {
    let pending = "";
    let seq = start;
    let ts = 0;
    let offset = 0;
    let carry = Buffer.alloc(0);
    const window = Math.max(64 * 1024, queryLength * 2);
    const overlap = Math.max(4096, queryLength);
    const seen = new Set<string>();
    const parser = new AnsiStripper(this.echoNonce);
    const emit = (nextSeq: number, nextTs: number, text: string, at: number): { seq: number; ts: number; text: string } | null => {
      const key = `${nextSeq}:${at}`;
      if (seen.has(key)) return null;
      seen.add(key);
      return { seq: nextSeq, ts: nextTs, text };
    };
    for (const event of this.iterateEvents(start)) {
      if (!pending && !carry.length) { seq = event.seq; ts = event.ts; offset = 0; }
      // Hold incomplete UTF-8 so a code point split across records still searches.
      const buf = carry.length ? Buffer.concat([carry, event.bytes]) : event.bytes;
      const split = utf8CompletePrefix(buf);
      pending += parser.push(buf.subarray(0, split).toString("utf8"));
      carry = split < buf.length ? Buffer.from(buf.subarray(split)) : Buffer.alloc(0);
      while (pending) {
        const end = pending.indexOf("\n");
        if (end >= 0 && end <= window) {
          const hit = emit(seq, ts, pending.slice(0, end), offset);
          offset += end + 1;
          pending = pending.slice(end + 1); seq = event.seq; ts = event.ts;
          if (hit) yield hit;
        } else if (pending.length > window) {
          const cut = utf16SafeEnd(pending, window);
          if (cut <= 0) break;
          const hit = emit(seq, ts, pending.slice(0, cut), offset);
          const keep = utf16SafeStart(pending, Math.max(0, cut - overlap));
          pending = pending.slice(keep);
          offset += keep;
          seq = event.seq; ts = event.ts;
          if (hit) yield hit;
        } else break;
      }
    }
    if (carry.length) pending += parser.push(carry.toString("utf8"));
    if (pending) {
      const hit = emit(seq, ts, pending, offset);
      if (hit) yield hit;
    }
  }

  stats(): { oldestSeq: number; latestSeq: number; durableSeq: number; diskBytes: number; segments: number } {
    return {
      oldestSeq: this.oldestSeq,
      latestSeq: this.latestSeq,
      durableSeq: this.durableSeq,
      diskBytes: this.index.segments.reduce((sum, segment) => sum + segment.bytes, 0),
      segments: this.index.segments.length
    };
  }

  /**
   * Re-read the on-disk index. A polling consumer must observe segments the
   * still-running worker keeps appending; the index captured at open time
   * would otherwise freeze latestSeq forever.
   */
  refreshIndex(): void {
    if (this.closed) return;
    this.index = loadOrRebuildIndex(this.logDir);
    this.oldestSeq = this.index.oldestSeq || 1;
    this.latestSeq = this.index.latestSeq || 0;
    this.durableSeq = this.latestSeq;
  }

  close(): void {
    this.closed = true;
  }
}

function snippetAround(text: string, query: string, regex?: boolean): string {
  let idx = 0;
  if (query) {
    if (regex) {
      // The query is a pattern, not a literal; indexOf would miss and the
      // snippet would fall back to the start of a (possibly long) line.
      try {
        idx = new RegExp(query, "m").exec(text)?.index ?? 0;
      } catch {
        idx = 0;
      }
    } else {
      idx = text.indexOf(query);
      if (idx < 0) idx = 0;
    }
  }
  // Whole characters only: a cut through a surrogate pair would hand clients a
  // lone surrogate, which no UTF-8 consumer can represent.
  const start = utf16SafeStart(text, Math.max(0, idx - 80));
  return text.slice(start, utf16SafeEnd(text, start + 500));
}

function indexPath(dir: string): string {
  return path.join(dir, "index.json");
}

/**
 * The directory's index, repaired (in memory only) from its segment files when
 * it is missing, off-contract (packages/worker-protocol disk.index) or
 * disagrees with them. A reader racing a live worker must never write the
 * repaired index back, or it would overwrite the worker's newer index.
 */
function loadOrRebuildIndex(dir: string): StoreIndex {
  const file = indexPath(dir);
  if (fs.existsSync(file)) {
    try {
      const checked = WorkerSchemas.disk.index.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
      if (checked.success) {
        const parsed: StoreIndex = checked.data;
        const actual = new Set(fs.readdirSync(dir).filter((name) => name.endsWith(".tblog")));
        const indexed = new Set(parsed.segments.map((segment) => segment.file));
        if (actual.size !== indexed.size || [...actual].some((name) => !indexed.has(name))) return rebuildIndex(dir, parsed);
        const changed = parsed.segments.filter((segment) => fs.statSync(path.join(dir, segment.file)).size !== segment.bytes);
        if (!changed.length) return parsed;
        const last = parsed.segments.at(-1);
        if (changed.length === 1 && changed[0] === last && fs.statSync(path.join(dir, last.file)).size > last.bytes) return refreshStaleIndex(dir, parsed);
        return rebuildIndex(dir, parsed);
      }
    } catch {
      // rebuild
    }
  }
  return rebuildIndex(dir);
}

/** Index files hold integer milliseconds (disk.index); stat mtimes are fractional. */
function mtimeMillis(stat: fs.Stats): number {
  return Math.floor(stat.mtimeMs);
}

function refreshStaleIndex(dir: string, parsed: StoreIndex): StoreIndex {
  const last = parsed.segments[parsed.segments.length - 1];
  if (!last) return rebuildIndex(dir);
  const full = path.join(dir, last.file);
  if (!fs.existsSync(full)) return rebuildIndex(dir);
  const events = readSegmentFile(full);
  const stat = fs.statSync(full);
  last.bytes = stat.size;
  last.lastWriteAt = mtimeMillis(stat);
  if (events.length) {
    last.firstSeq = events[0]!.seq;
    last.lastSeq = events[events.length - 1]!.seq;
    parsed.latestSeq = last.lastSeq;
    parsed.oldestSeq = parsed.segments[0]?.firstSeq || parsed.oldestSeq;
  }
  return parsed;
}

function rebuildIndex(dir: string, previous?: StoreIndex): StoreIndex {
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".tblog"))
    .sort();
  const segments: SegmentMeta[] = [];
  let oldestSeq = 0;
  let latestSeq = previous?.latestSeq ?? 0;
  for (const name of files) {
    const full = path.join(dir, name);
    const events = readSegmentFile(full);
    const stat = fs.statSync(full);
    if (!events.length && stat.size <= BIN_MAGIC.length) continue;
    const first = events[0];
    const last = events[events.length - 1];
    segments.push({
      file: name,
      firstSeq: first?.seq ?? 0,
      lastSeq: last?.seq ?? 0,
      bytes: stat.size,
      createdAt: mtimeMillis(stat),
      lastWriteAt: mtimeMillis(stat)
    });
    if (first && (!oldestSeq || first.seq < oldestSeq)) oldestSeq = first.seq;
    if (last && last.seq > latestSeq) latestSeq = last.seq;
  }
  return { oldestSeq: oldestSeq || latestSeq + 1, latestSeq, segments };
}

// Journals without a persisted sparse index gain an in-memory one while read.
// Bound this cache and validate file identity so retention/recreation never
// reuses stale offsets.
const legacyPositions = new Map<string, { identity: string; size: number; positions: RecordPosition[] }>();

function recordPosition(positions: RecordPosition[], seq: number, offset: number): void {
  const last = positions.at(-1);
  if (!last || (seq > last.seq && offset - last.offset >= POSITION_STRIDE)) positions.push({ seq, offset });
}

function decodeRecentTail(parts: Buffer[], maxBytes: number): string {
  parts.reverse();
  const buf = Buffer.concat(parts);
  let start = Math.max(0, buf.length - maxBytes);
  // A byte-budget cut can land on a continuation; skip it so the string never
  // starts with a truncated UTF-8 sequence (and never exceeds maxBytes).
  while (start > 0 && start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/** Bytes at the start of `buf` that form complete UTF-8 sequences. */
function utf8CompletePrefix(buf: Buffer): number {
  if (!buf.length) return 0;
  let i = buf.length;
  while (i > 0 && (buf[i - 1]! & 0xc0) === 0x80) i -= 1;
  if (i === 0) return 0;
  const lead = buf[i - 1]!;
  const needed = (lead & 0x80) === 0 ? 1
    : (lead & 0xe0) === 0xc0 ? 2
    : (lead & 0xf0) === 0xe0 ? 3
    : (lead & 0xf8) === 0xf0 ? 4
    : 1;
  return buf.length - (i - 1) < needed ? i - 1 : buf.length;
}

function utf16SafeEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  const prev = text.charCodeAt(end - 1);
  return prev >= 0xd800 && prev <= 0xdbff ? end - 1 : end;
}

function utf16SafeStart(text: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= text.length) return text.length;
  const next = text.charCodeAt(start);
  return next >= 0xdc00 && next <= 0xdfff ? start + 1 : start;
}

function seqNearEnd(segment: SegmentMeta, neededPayload: number): number {
  const positions = segment.positions;
  if (!positions?.length) return segment.firstSeq || 1;
  // One stride of extra file bytes covers record headers so a dense run of
  // tiny records still fills `neededPayload` without scanning from seq 1.
  const want = neededPayload + POSITION_STRIDE;
  for (let i = positions.length - 1; i >= 0; i -= 1) {
    const pos = positions[i]!;
    if (i === 0 || segment.bytes - pos.offset >= want) return pos.seq;
  }
  return positions[0]!.seq;
}

function readSegmentTail(file: string, segment: SegmentMeta, neededPayload: number): OutputEvent[] {
  let want = neededPayload;
  for (;;) {
    const startSeq = seqNearEnd(segment, want);
    const events = [...iterateSegmentFile(file, startSeq, segment)];
    let got = 0;
    for (const event of events) got += event.bytes.length;
    if (got >= neededPayload || startSeq <= (segment.firstSeq || 1) || want >= segment.bytes) return events;
    want += POSITION_STRIDE;
  }
}

function* iterateSegmentFile(file: string, fromSeq = 1, segment?: SegmentMeta): Generator<OutputEvent> {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    const n = fs.readSync(fd, magic, 0, 4, 0);
    if (n >= 4 && magic.equals(BIN_MAGIC)) {
      const stat = fs.fstatSync(fd);
      let positions = segment?.positions;
      if (!positions?.length) {
        const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
        let entry = legacyPositions.get(file);
        if (!entry || entry.identity !== identity || stat.size < entry.size) {
          entry = { identity, size: stat.size, positions: [] };
        }
        legacyPositions.delete(file);
        if (legacyPositions.size >= 64) legacyPositions.delete(legacyPositions.keys().next().value!);
        legacyPositions.set(file, entry);
        entry.size = stat.size;
        positions = entry.positions;
        if (segment) segment.positions = positions;
      }
      let lo = 0, hi = positions.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (positions[mid]!.seq <= fromSeq) lo = mid + 1; else hi = mid;
      }
      const position = positions[Math.max(0, lo - 1)];
      const offset = position && position.seq <= fromSeq && Number.isSafeInteger(position.offset) && position.offset >= 4 && position.offset < stat.size ? position.offset : 4;
      yield* iterateBinaryFd(fd, fromSeq, offset, stat.size, positions);
      return;
    }
  } finally {
    fs.closeSync(fd);
  }
  for (const event of readJsonlSegment(fs.readFileSync(file, "utf8"))) if (event.seq >= fromSeq) yield event;
}

function* iterateBinaryFd(fd: number, fromSeq: number, offset: number, size: number, positions: RecordPosition[]): Generator<OutputEvent> {
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let base = -1, used = 0;
  const readAt = (position: number, length: number): Buffer | null => {
    if (position + length > size) return null;
    if (length > buffer.length) {
      const bytes = Buffer.allocUnsafe(length);
      return fs.readSync(fd, bytes, 0, length, position) === length ? bytes : null;
    }
    if (position < base || position + length > base + used) {
      base = position;
      used = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - base), base);
    }
    return position + length <= base + used ? buffer.subarray(position - base, position - base + length) : null;
  };
  while (offset + 16 <= size) {
    const head = readAt(offset, 16);
    if (!head) return;
    const seq = head.readUInt32LE(0);
    const ts = Number(head.readBigUInt64LE(4));
    const len = head.readUInt32LE(12);
    if (len > MAX_RECORD_BYTES || offset + 16 + len > size) return;
    recordPosition(positions, seq, offset);
    if (seq >= fromSeq) {
      const bytes = readAt(offset + 16, len);
      if (!bytes) return;
      // Copies must outlive the reusable read buffer and the next iterator page.
      yield { seq, ts, bytes: Buffer.from(bytes) };
    }
    offset += 16 + len;
  }
}

function readSegmentFile(file: string): OutputEvent[] {
  return [...iterateSegmentFile(file)];
}

function readJsonlSegment(text: string): OutputEvent[] {
  const events: OutputEvent[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line) as DiskRecord;
      events.push({ seq: rec.seq, ts: rec.ts, bytes: Buffer.from(rec.b64, "base64") });
    } catch {
      // skip corrupt line
    }
  }
  return events;
}
