import { setImmediate as yieldTurn } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";

import { cacheHit, cacheMiss, MAX_SEARCH_HITS, compileUserRegex, rpcTrace } from "../protocol/index.js";
import { atomicWriteFileAsync, atomicWriteFileSync, ensurePrivateDir, restrictToCurrentUser } from "../fs-safe/index.js";
import { logsRoot } from "../state-paths/index.js";
import { WorkerSchemas } from "../worker-protocol/index.js";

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

function segmentWrittenAt(segment: SegmentMeta): number {
  return segment.lastWriteAt ?? segment.createdAt;
}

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
  maxMemoryBytes?: number;
  maxSegmentBytes?: number;
  writable?: boolean;
  /** Load the memory tail on open. Read-only consumers (daemon read/inspect/search) pass false. */
  hydrate?: boolean;
  retention?: { maxDiskBytes: number; maxAgeMs: number };
};

type DiskRecord = {
  seq: number;
  ts: number;
  len: number;
  b64: string;
};

type DiskJob = {
  event: OutputEvent;
  resolve: () => void;
  reject: (error: unknown) => void;
};

export const MAX_RECORD_BYTES = 32 * 1024 * 1024;

const BIN_MAGIC = Buffer.from("TBL1");
const INDEX_FLUSH_MS = 1000;

export class OutputStore {
  /** Live watermark: assigned at appendAsync, visible in memory immediately. */
  latestSeq = 0;
  /** Durable watermark: advanced only after the record reached the disk segment. */
  durableSeq = 0;
  private writeDegraded = false;
  private indexDegraded = false;
  get persistenceState(): "healthy" | "degraded" { return this.writeDegraded || this.indexDegraded ? "degraded" : "healthy"; }
  oldestSeq = 1;
  readonly logDir: string;
  private readonly retention?: { maxDiskBytes: number; maxAgeMs: number };
  private events: OutputEvent[] = [];
  private memBytes = 0;
  private readonly maxMemBytes: number;
  private readonly maxSegmentBytes: number;
  private readonly writable: boolean;
  private index: StoreIndex;
  private currentFile: string | null = null;
  private currentHandle: fs.promises.FileHandle | null = null;
  /** Append offset inside the current segment; explicit positions make failed
   *  writes self-healing (the retry overwrites the same offset). */
  private currentFileSize = 0;
  private format: "bin" | "jsonl" = "bin";
  private closed = false;
  private indexTimer: NodeJS.Timeout | null = null;
  private diskJobs: DiskJob[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: OutputStoreOptions) {
    this.logDir = options.logDir ?? logDirFor(options.terminalId, options.generation);
    this.retention = options.retention;
    this.maxMemBytes = Math.max(64, options.maxMemoryBytes ?? 32 * 1024 * 1024);
    this.maxSegmentBytes = Math.max(256, options.maxSegmentBytes ?? 4 * 1024 * 1024);
    this.writable = options.writable !== false;
    // A read-only store belongs to the daemon looking at a directory some worker
    // owns (or owned): it neither creates, re-permissions nor rewrites anything.
    if (this.writable) ensurePrivateDir(this.logDir);
    this.index = loadOrRebuildIndex(this.logDir, { persist: this.writable });
    this.oldestSeq = this.index.oldestSeq || 1;
    this.latestSeq = this.index.latestSeq || 0;
    this.durableSeq = this.latestSeq;
    if (options.hydrate !== false) this.hydrateMemory();
    if (this.writable) {
      // The active segment is created lazily by the write chain; here we only
      // remember which file/format to continue.
      const last = this.index.segments[this.index.segments.length - 1];
      if (last) {
        this.currentFile = path.join(this.logDir, last.file);
        this.format = detectFormat(this.currentFile);
      }
    }
  }

  static open(terminalId: string, generation: number, maxMemoryBytes?: number): OutputStore | null {
    const dir = path.join(logsRoot(), terminalId, String(generation));
    if (!fs.existsSync(dir)) return null;
    rpcTrace({ src: "output-store", kind: "open", terminalId, generation });
    return new OutputStore({ terminalId, generation, maxMemoryBytes, writable: false, hydrate: false });
  }

  /**
   * Journal append. The event is sequenced immediately (live watermark); the
   * returned promise resolves once the record is durable in its segment and
   * visible in the memory tail. A rejected promise means the bytes were NOT
   * persisted — the caller must keep the data and retry (the next write retries
   * at the same offset, healing partial writes; the seq is rewound so the retry
   * reuses it instead of leaving a hole).
   */
  appendAsync(data: Buffer): Promise<OutputEvent> {
    if (this.closed || !this.writable) return Promise.reject(new Error("OutputStore is closed"));
    if (data.length > MAX_RECORD_BYTES) return Promise.reject(new Error(`Output record exceeds ${MAX_RECORD_BYTES} bytes`));
    const event: OutputEvent = { seq: this.latestSeq + 1, ts: Date.now(), bytes: data };
    this.latestSeq = event.seq;
    const durable = new Promise<void>((resolve, reject) => {
      this.diskJobs.push({ event, resolve, reject });
    });
    this.writeChain = this.writeChain.then(() => this.drainDiskJobs());
    return durable.then(() => event);
  }

  read(options: ReadOptions): ReadSlice {
    rpcTrace({ src: "output-store", kind: "read", fromSeq: options.fromSeq, maxBytes: options.maxBytes, maxLines: options.maxLines });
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
    const memOldest = this.events[0]?.seq ?? this.latestSeq + 1;
    if (start >= memOldest) {
      for (const event of this.events) if (event.seq >= start) yield event;
      return;
    }
    for (const segment of this.index.segments) {
      if (segment.lastSeq < start) continue;
      for (const event of iterateSegmentFile(path.join(this.logDir, segment.file), start, segment)) if (event.seq >= start) yield event;
    }
  }

  recentText(maxBytes: number): string {
    rpcTrace({ src: "output-store", kind: "recentText", maxBytes });
    if (this.events.length) {
      cacheHit("output.recentText");
      let total = 0;
      const parts: Buffer[] = [];
      for (let i = this.events.length - 1; i >= 0; i -= 1) {
        const event = this.events[i]!;
        parts.push(event.bytes);
        total += event.bytes.length;
        if (total >= maxBytes) break;
      }
      return decodeRecentTail(parts, maxBytes);
    }
    cacheMiss("output.recentText");
    // Read-only stores skip hydration; walk segments from the end and, inside
    // each one, start at a sparse-index position near the tail so an 8 KiB
    // inspect does not parse a multi-megabyte segment from byte 0.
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

  lastEventTs(): number | null {
    return this.events.length ? this.events[this.events.length - 1]!.ts : null;
  }

  async search(input: { query: string; regex?: boolean; fromSeq?: number; maxHits?: number; timeoutMs?: number }): Promise<Array<{ seq: number; ts: number; text: string }>> {
    rpcTrace({ src: "output-store", kind: "search", queryBytes: Buffer.byteLength(input.query || ""), regex: Boolean(input.regex) });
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
      pending += buf.subarray(0, split).toString("utf8");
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
    if (carry.length) pending += carry.toString("utf8");
    if (pending) {
      const hit = emit(seq, ts, pending, offset);
      if (hit) yield hit;
    }
  }

  /** Called by the owning worker; never race a daemon against its writable index. */
  sweepRetained(): Promise<void> {
    this.writeChain = this.writeChain.then(() => this.pruneRetainedSegments());
    return this.writeChain;
  }

  private async pruneRetainedSegments(): Promise<void> {
    if (!this.retention || this.closed) return;
    await this.persistChain;
    let bytes = this.index.segments.reduce((sum, segment) => sum + segment.bytes, 0);
    const now = Date.now();
    const active = this.index.segments.at(-1);
    if (this.currentFile && active && now - segmentWrittenAt(active) > this.retention.maxAgeMs) {
      await this.closeHandle();
      this.currentFile = null;
    }
    if (!this.index.segments.some((s) => path.join(this.logDir, s.file) !== this.currentFile && (bytes > this.retention!.maxDiskBytes || now - segmentWrittenAt(s) > this.retention!.maxAgeMs))) return;
    this.dropSegments((segment) => {
      if (bytes <= this.retention!.maxDiskBytes && now - segmentWrittenAt(segment) <= this.retention!.maxAgeMs) return false;
      bytes -= segment.bytes;
      return true;
    });
  }

  stats(): { oldestSeq: number; latestSeq: number; durableSeq: number; memEvents: number; diskBytes: number; segments: number; persistenceState: string } {
    return {
      oldestSeq: this.oldestSeq,
      latestSeq: this.latestSeq,
      durableSeq: this.durableSeq,
      memEvents: this.events.length,
      diskBytes: this.index.segments.reduce((sum, segment) => sum + segment.bytes, 0),
      segments: this.index.segments.length,
      persistenceState: this.persistenceState
    };
  }

  dropSegments(predicate: (segment: SegmentMeta) => boolean): number {
    let removed = 0;
    const kept: SegmentMeta[] = [];
    for (const segment of this.index.segments) {
      const full = path.join(this.logDir, segment.file);
      if (predicate(segment) && full !== this.currentFile) {
        try {
          fs.rmSync(full, { force: true });
          removed += 1;
          continue;
        } catch {
          kept.push(segment);
        }
      } else {
        kept.push(segment);
      }
    }
    this.index.segments = kept;
    this.index.oldestSeq = kept[0]?.firstSeq ?? this.latestSeq + 1;
    this.oldestSeq = this.index.oldestSeq;
    this.persistIndexSync();
    this.events = this.events.filter((event) => event.seq >= this.oldestSeq);
    this.memBytes = this.events.reduce((sum, event) => sum + event.bytes.length, 0);
    return removed;
  }

  /**
   * Re-read the on-disk index for read-only stores. A polling consumer (e.g.
   * daemon waitByPolling while the worker pipe is down) must observe segments
   * the still-running worker keeps appending; the index captured at open time
   * would otherwise freeze latestSeq forever.
   */
  refreshIndex(): void {
    if (this.writable || this.closed) return;
    this.index = loadOrRebuildIndex(this.logDir, { persist: false });
    this.oldestSeq = this.index.oldestSeq || 1;
    this.latestSeq = this.index.latestSeq || 0;
    this.durableSeq = this.latestSeq;
  }

  flush(): void {
    void this.persistIndexAsync(true);
  }

  close(): void {
    this.closed = true;
    for (const job of this.diskJobs) job.reject(new Error("OutputStore closed before the write completed"));
    this.diskJobs = [];
    if (this.indexTimer) {
      clearTimeout(this.indexTimer);
      this.indexTimer = null;
    }
    void this.closeHandle();
    this.persistIndexSync();
    this.currentFile = null;
  }

  /** Graceful close: drain queued writes, persist the index, then close. */
  async closeAsync(): Promise<void> {
    await this.writeChain;
    await this.persistChain;
    this.close();
  }

  private hydrateMemory(): void {
    if (this.latestSeq === 0) return;
    const tail: OutputEvent[] = [];
    let bytes = 0;
    for (let i = this.index.segments.length - 1; i >= 0; i -= 1) {
      const events = readSegmentFile(path.join(this.logDir, this.index.segments[i]!.file));
      for (let j = events.length - 1; j >= 0; j -= 1) {
        tail.push(events[j]!);
        bytes += events[j]!.bytes.length;
        if (bytes >= this.maxMemBytes) break;
      }
      if (bytes >= this.maxMemBytes) break;
    }
    tail.reverse();
    this.events = [];
    this.memBytes = 0;
    for (const event of tail) this.pushMemory(event);
  }

  private pushMemory(event: OutputEvent): void {
    this.events.push(event);
    this.memBytes += event.bytes.length;
    if (this.memBytes > this.maxMemBytes && this.events.length > 1) {
      let dropTo = 0;
      while (dropTo < this.events.length - 1 && this.memBytes > this.maxMemBytes) {
        this.memBytes -= this.events[dropTo]!.bytes.length;
        dropTo += 1;
      }
      if (dropTo > 0) this.events.splice(0, dropTo);
    }
  }

  /**
   * Serial journal drain. Exactly one batch is in flight at a time so record
   * ordering on disk matches seq ordering, and every write uses an explicit
   * position — a failed or short write never advances the offset, so the retry
   * simply overwrites the same offset instead of corrupting the segment.
   */
  private async drainDiskJobs(): Promise<void> {
    if (this.closed || !this.diskJobs.length) return;
    const jobs = this.diskJobs;
    this.diskJobs = [];
    let written = 0;
    try {
      const handle = await this.ensureWritableSegment();
      for (; written < jobs.length; written += 1) {
        const job = jobs[written]!;
        const rec = this.encodeRecord(job.event);
        const { bytesWritten } = await handle.write(rec, 0, rec.length, this.currentFileSize);
        if (bytesWritten !== rec.length) throw new Error(`short journal write (${bytesWritten}/${rec.length})`);
        this.currentFileSize += rec.length;
        const current = this.index.segments[this.index.segments.length - 1]!;
        if (current.firstSeq === 0) current.firstSeq = job.event.seq;
        current.lastSeq = job.event.seq;
        current.lastWriteAt = job.event.ts;
        current.bytes = this.currentFileSize;
        if (this.format === "bin") recordPosition(current.positions ??= [], job.event.seq, this.currentFileSize - rec.length);
        this.index.latestSeq = job.event.seq;
        if (this.index.oldestSeq < 1 || (this.index.segments.length === 1 && current.firstSeq === job.event.seq)) {
          this.index.oldestSeq = this.index.segments[0]?.firstSeq || job.event.seq;
          this.oldestSeq = this.index.oldestSeq;
        }
        this.durableSeq = job.event.seq;
        // Memory tail only ever contains durable events: a rejected append never
        // duplicates in memory, and the caller's retry is the only copy.
        this.pushMemory(job.event);
        job.resolve();
      }
    } catch (error) {
      // Durable only up to the last resolved job; the rest is the caller's to
      // retry (the next drain rewrites the same offset).
      this.writeDegraded = true;
      for (let i = written; i < jobs.length; i += 1) jobs[i]!.reject(error);
      // When the failed suffix is still the newest live seqs (the common
      // single-writer case), rewind so the retry reuses the same seq numbers
      // instead of leaving a permanent hole in the journal.
      if (written < jobs.length && this.latestSeq === jobs[jobs.length - 1]!.event.seq) {
        this.latestSeq = jobs[written]!.event.seq - 1;
      }
      return;
    }
    this.writeDegraded = false;
    try { await this.pruneRetainedSegments(); } catch { this.indexDegraded = true; }
    void this.persistIndexAsync(false);
  }

  private encodeRecord(event: OutputEvent): Buffer {
    if (this.format === "bin") {
      if (event.seq > 0xfffffff0) {
        this.writeDegraded = true;
        throw new Error("Output sequence number is near the journal limit; rotate the terminal generation");
      }
      const rec = Buffer.allocUnsafe(16 + event.bytes.length);
      rec.writeUInt32LE(event.seq, 0);
      rec.writeBigUInt64LE(BigInt(event.ts), 4);
      rec.writeUInt32LE(event.bytes.length, 12);
      event.bytes.copy(rec, 16);
      return rec;
    }
    return Buffer.from(
      `${JSON.stringify({
        seq: event.seq,
        ts: event.ts,
        len: event.bytes.length,
        b64: event.bytes.toString("base64")
      } satisfies DiskRecord)}\n`,
      "utf8"
    );
  }

  private async ensureWritableSegment(): Promise<fs.promises.FileHandle> {
    if (!this.currentFile) await this.openNewSegmentAsync();
    const last = this.index.segments[this.index.segments.length - 1];
    if (last && last.bytes >= this.maxSegmentBytes) await this.openNewSegmentAsync();
    if (!this.currentHandle || !this.currentFile) {
      try {
        this.currentHandle = await fs.promises.open(this.currentFile!, "r+");
        // Stat the real file, not the index: after a crash the on-disk index can
        // lag the segment, and appending must continue at the true end.
        this.currentFileSize = (await this.currentHandle.stat()).size;
      } catch {
        // Segment vanished (retention race, deleted dir): start a fresh one.
        await this.openNewSegmentAsync();
      }
    }
    return this.currentHandle!;
  }

  private async closeHandle(): Promise<void> {
    const handle = this.currentHandle;
    this.currentHandle = null;
    if (handle) await handle.close().catch(() => {});
  }

  private async openNewSegmentAsync(): Promise<void> {
    await this.closeHandle();
    const file = this.nextSegmentPath();
    // "w" truncates a possible empty orphan from a crash between creation and
    // index persist (records are only written after the index knows the segment).
    const handle = await fs.promises.open(file, "w", 0o600);
    restrictToCurrentUser(file, "file");
    try {
      await handle.write(BIN_MAGIC, 0, BIN_MAGIC.length, 0);
    } catch (error) {
      await handle.close().catch(() => {});
      throw error;
    }
    this.currentHandle = handle;
    this.currentFile = file;
    this.currentFileSize = BIN_MAGIC.length;
    this.format = "bin";
    const now = Date.now();
    this.index.segments.push({
      file: path.basename(file),
      firstSeq: 0,
      lastSeq: 0,
      bytes: BIN_MAGIC.length,
      createdAt: now,
      lastWriteAt: now,
      positions: []
    });
    // Register eagerly. If the index cannot be persisted, keep the journal
    // writable in degraded mode; recovery also enumerates unindexed segments.
    await this.persistIndexAsync(true);
  }

  private nextSegmentPath(): string {
    const next = Math.max(0, ...this.index.segments.map((segment) => Number(/segment-(\d+)/.exec(segment.file)?.[1]) || 0)) + 1;
    return path.join(this.logDir, `segment-${String(next).padStart(6, "0")}.tblog`);
  }

  /** Async index persist used by the journal chain; serialized via persistChain. */
  private persistIndexAsync(force: boolean): Promise<void> {
    if (!this.writable) return Promise.resolve();
    const run = async () => {
      if (!force) {
        this.scheduleIndexFlush();
        return;
      }
      if (this.indexTimer) {
        clearTimeout(this.indexTimer);
        this.indexTimer = null;
      }
      if (this.closed && !fs.existsSync(this.logDir)) return;
      try {
        await atomicWriteFileAsync(indexPath(this.logDir), `${JSON.stringify(this.index)}\n`, { fsync: false });
        this.indexDegraded = false;
      } catch {
        this.indexDegraded = true;
        if (!this.closed) this.scheduleIndexFlush();
      }
    };
    this.persistChain = this.persistChain.then(run, run);
    return this.persistChain;
  }

  private scheduleIndexFlush(): void {
    if (this.indexTimer || this.closed) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      void this.persistIndexAsync(true);
    }, INDEX_FLUSH_MS);
    this.indexTimer.unref();
  }

  /** Sync index persist for non-hot paths (dropSegments, close fallback). */
  private persistIndexSync(): void {
    if (!this.writable) return;
    if (this.indexTimer) {
      clearTimeout(this.indexTimer);
      this.indexTimer = null;
    }
    if (this.closed && !fs.existsSync(this.logDir)) return;
    try {
      atomicWriteFileSync(indexPath(this.logDir), `${JSON.stringify(this.index)}\n`, { fsync: false });
      this.indexDegraded = false;
    } catch {
      this.indexDegraded = true;
      if (!this.closed) this.scheduleIndexFlush();
    }
  }
}

export function logDirFor(terminalId: string, generation: number): string {
  return path.join(logsRoot(), terminalId, String(generation));
}

export function listLogDirs(): string[] {
  const root = logsRoot();
  if (!fs.existsSync(root)) return [];
  const dirs: string[] = [];
  for (const terminalId of fs.readdirSync(root)) {
    const terminalDir = path.join(root, terminalId);
    if (!fs.statSync(terminalDir).isDirectory()) continue;
    for (const generation of fs.readdirSync(terminalDir)) {
      const dir = path.join(terminalDir, generation);
      if (fs.statSync(dir).isDirectory()) dirs.push(dir);
    }
  }
  return dirs;
}

export function sweepRetention(options: { maxDiskBytes: number; maxAgeMs: number; protectDirs?: string[] }): {
  deletedSegments: number;
  deletedDirs: number;
  bytes: number;
} {
  const protect = new Set(options.protectDirs ?? []);
  let deletedSegments = 0;
  let deletedDirs = 0;
  const now = Date.now();
  const dirs = listLogDirs();
  const indexes = new Map<string, StoreIndex>();
  const indexFor = (dir: string): StoreIndex => {
    const cached = indexes.get(dir);
    if (cached) return cached;
    // Only directories no live worker owns get here (see protectDirs below), so
    // the sweep may put a repaired index back on disk.
    const index = loadOrRebuildIndex(dir, { persist: true });
    indexes.set(dir, index);
    return index;
  };

  for (const dir of dirs) {
    if (protect.has(dir)) continue;
    const index = indexFor(dir);
    const newest = index.segments[index.segments.length - 1] ? segmentWrittenAt(index.segments[index.segments.length - 1]!) : 0;
    if (newest && now - newest > options.maxAgeMs) {
      fs.rmSync(dir, { recursive: true, force: true });
      indexes.delete(dir);
      deletedDirs += 1;
    }
  }

  type Candidate = { dir: string; segment: SegmentMeta; writtenAt: number };
  const candidates: Candidate[] = [];
  let total = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    if (protect.has(dir)) {
      // A live worker owns this directory and its segments are never deletion
      // candidates. Its active segment is also permanently ahead of index.json,
      // so loadOrRebuildIndex would re-read and re-parse the whole segment on
      // every sweep. The bytes still count toward the global cap, so measure
      // them with stat() instead.
      total += segmentBytesOnDisk(dir);
      continue;
    }
    const index = indexFor(dir);
    for (const segment of index.segments) {
      total += segment.bytes;
      candidates.push({ dir, segment, writtenAt: segmentWrittenAt(segment) });
    }
  }
  candidates.sort((a, b) => a.writtenAt - b.writtenAt);
  // Delete segments first, then rewrite each directory index exactly once.
  const removedByDir = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (total <= options.maxDiskBytes) break;
    if (protect.has(candidate.dir)) continue;
    const full = path.join(candidate.dir, candidate.segment.file);
    try {
      fs.rmSync(full, { force: true });
      total -= candidate.segment.bytes;
      deletedSegments += 1;
      let removed = removedByDir.get(candidate.dir);
      if (!removed) {
        removed = new Set<string>();
        removedByDir.set(candidate.dir, removed);
      }
      removed.add(candidate.segment.file);
    } catch {
      // keep going
    }
  }
  for (const [dir, files] of removedByDir) {
    const index = indexFor(dir);
    index.segments = index.segments.filter((segment) => !files.has(segment.file));
    index.oldestSeq = index.segments[0]?.firstSeq ?? index.latestSeq + 1;
    try {
      atomicWriteFileSync(indexPath(dir), `${JSON.stringify(index)}\n`, { fsync: false });
    } catch {
      // directory may have been removed concurrently
    }
  }
  return { deletedSegments, deletedDirs, bytes: Math.max(0, total) };
}

/** Segment bytes for a directory whose index cannot be trusted (a live worker is
 *  still appending to it), without reading or parsing any segment contents. */
function segmentBytesOnDisk(dir: string): number {
  let bytes = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".tblog")) continue;
      try {
        bytes += fs.statSync(path.join(dir, name)).size;
      } catch {
        // raced with the owning worker; skip this segment
      }
    }
  } catch {
    // directory disappeared between listing and reading
  }
  return bytes;
}

export function diskUsageBytes(): { bytes: number; segments: number } {
  rpcTrace({ src: "output-store", kind: "diskUsage" });
  let bytes = 0;
  let segments = 0;
  for (const dir of listLogDirs()) {
    const index = loadOrRebuildIndex(dir, { persist: false });
    segments += index.segments.length;
    bytes += index.segments.reduce((sum, segment) => sum + segment.bytes, 0);
  }
  return { bytes, segments };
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
 * The directory's index, repaired from its segment files when it is missing,
 * off-contract (packages/worker-protocol disk.index) or disagrees with them.
 *
 * `persist` writes a repaired index back. Only the directory's owner may do
 * that: the worker writing it, or the daemon's retention sweep once no live
 * worker owns it. A reader racing a live worker would otherwise overwrite the
 * worker's newer index with its own view.
 */
function loadOrRebuildIndex(dir: string, options: { persist: boolean }): StoreIndex {
  const file = indexPath(dir);
  if (fs.existsSync(file)) {
    try {
      const checked = WorkerSchemas.disk.index.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
      if (checked.success) {
        const parsed: StoreIndex = checked.data;
        const actual = new Set(fs.readdirSync(dir).filter((name) => name.endsWith(".tblog")));
        const indexed = new Set(parsed.segments.map((segment) => segment.file));
        if (actual.size !== indexed.size || [...actual].some((name) => !indexed.has(name))) return rebuildIndex(dir, options, parsed);
        const changed = parsed.segments.filter((segment) => fs.statSync(path.join(dir, segment.file)).size !== segment.bytes);
        if (!changed.length) return parsed;
        const last = parsed.segments.at(-1);
        if (changed.length === 1 && changed[0] === last && fs.statSync(path.join(dir, last.file)).size > last.bytes) return refreshStaleIndex(dir, parsed);
        return rebuildIndex(dir, options, parsed);
      }
    } catch {
      // rebuild
    }
  }
  return rebuildIndex(dir, options);
}

/** Index files hold integer milliseconds (disk.index); stat mtimes are fractional. */
function mtimeMillis(stat: fs.Stats): number {
  return Math.floor(stat.mtimeMs);
}

function refreshStaleIndex(dir: string, parsed: StoreIndex): StoreIndex {
  const last = parsed.segments[parsed.segments.length - 1];
  if (!last) return rebuildIndex(dir, { persist: false });
  const full = path.join(dir, last.file);
  if (!fs.existsSync(full)) return rebuildIndex(dir, { persist: false });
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

function rebuildIndex(dir: string, options: { persist: boolean }, previous?: StoreIndex): StoreIndex {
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
  const index: StoreIndex = { oldestSeq: oldestSeq || latestSeq + 1, latestSeq, segments };
  if (options.persist) {
    try {
      atomicWriteFileSync(indexPath(dir), `${JSON.stringify(index)}\n`);
    } catch {
      // read-only fs
    }
  }
  return index;
}

function detectFormat(file: string): "bin" | "jsonl" {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) return "bin";
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    fs.closeSync(fd);
    return buf.equals(BIN_MAGIC) ? "bin" : "jsonl";
  } catch {
    return "bin";
  }
}

// Legacy journals gain an in-memory sparse index while read. Bound this cache
// and validate file identity so retention/recreation never reuses stale offsets.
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
