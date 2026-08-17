import fs from "node:fs";
import path from "node:path";

import { MAX_SEARCH_HITS } from "../protocol/index.js";
import { atomicWriteFileAsync, atomicWriteFileSync, logsRoot } from "../security/index.js";

export type OutputEvent = {
  seq: number;
  ts: number;
  bytes: Buffer;
};

export type ReadOptions = {
  fromSeq: number;
  maxBytes: number;
  maxLines: number;
};

export type ReadSlice = {
  events: OutputEvent[];
  nextSeq: number;
  truncated: boolean;
  gap: boolean;
  oldestSeq: number;
  latestSeq: number;
};

export type SegmentMeta = {
  file: string;
  firstSeq: number;
  lastSeq: number;
  bytes: number;
  createdAt: number;
};

export type StoreIndex = {
  oldestSeq: number;
  latestSeq: number;
  segments: SegmentMeta[];
};

export type OutputStoreOptions = {
  terminalId: string;
  generation: number;
  maxMemoryBytes?: number;
  maxSegmentBytes?: number;
  writable?: boolean;
  /** Load the memory tail on open. Read-only consumers (daemon read/inspect/search) pass false. */
  hydrate?: boolean;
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

const BIN_MAGIC = Buffer.from("TBL1");
const INDEX_FLUSH_MS = 1000;

export class OutputStore {
  /** Live watermark: assigned at appendAsync, visible in memory immediately. */
  latestSeq = 0;
  /** Durable watermark: advanced only after the record reached the disk segment. */
  durableSeq = 0;
  persistenceState: "healthy" | "degraded" = "healthy";
  oldestSeq = 1;
  readonly logDir: string;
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
    this.logDir = path.join(logsRoot(), options.terminalId, String(options.generation));
    this.maxMemBytes = Math.max(64, options.maxMemoryBytes ?? 32 * 1024 * 1024);
    this.maxSegmentBytes = Math.max(256, options.maxSegmentBytes ?? 4 * 1024 * 1024);
    this.writable = options.writable !== false;
    fs.mkdirSync(this.logDir, { recursive: true });
    this.index = loadOrRebuildIndex(this.logDir);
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
    const event: OutputEvent = { seq: this.latestSeq + 1, ts: Date.now(), bytes: data };
    this.latestSeq = event.seq;
    const durable = new Promise<void>((resolve, reject) => {
      this.diskJobs.push({ event, resolve, reject });
    });
    this.writeChain = this.writeChain.then(() => this.drainDiskJobs());
    return durable.then(() => event);
  }

  read(options: ReadOptions): ReadSlice {
    const gap = options.fromSeq < this.oldestSeq;
    const start = gap ? this.oldestSeq : options.fromSeq;
    const memOldest = this.events[0]?.seq ?? this.latestSeq + 1;
    const collected =
      start >= memOldest ? this.collectFromMemory(start, options) : this.collectFromDisk(start, options);
    const nextSeq = collected.events.length ? collected.events[collected.events.length - 1]!.seq + 1 : start;
    return {
      events: collected.events,
      nextSeq,
      truncated: collected.truncated,
      gap,
      oldestSeq: this.oldestSeq,
      latestSeq: this.latestSeq
    };
  }

  recentText(maxBytes: number): string {
    if (this.events.length) {
      let total = 0;
      const parts: Buffer[] = [];
      for (let i = this.events.length - 1; i >= 0; i -= 1) {
        const event = this.events[i]!;
        parts.push(event.bytes);
        total += event.bytes.length;
        if (total >= maxBytes) break;
      }
      parts.reverse();
      const buf = Buffer.concat(parts);
      return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
    }
    // Read-only stores skip hydration; collect the newest bytes from disk instead.
    const parts: Buffer[] = [];
    let total = 0;
    outer: for (let i = this.index.segments.length - 1; i >= 0; i -= 1) {
      const segment = this.index.segments[i]!;
      const events = readSegmentFile(path.join(this.logDir, segment.file));
      for (let j = events.length - 1; j >= 0; j -= 1) {
        parts.push(events[j]!.bytes);
        total += events[j]!.bytes.length;
        if (total >= maxBytes) break outer;
      }
    }
    parts.reverse();
    const buf = Buffer.concat(parts);
    return buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
  }

  lastEventTs(): number | null {
    return this.events.length ? this.events[this.events.length - 1]!.ts : null;
  }

  search(input: { query: string; regex?: boolean; fromSeq?: number; maxHits?: number; matcher?: (text: string) => boolean }): Array<{
    seq: number;
    ts: number;
    text: string;
  }> {
    const maxHits = Math.max(1, Math.min(MAX_SEARCH_HITS, input.maxHits ?? 20));
    const start = input.fromSeq ?? this.oldestSeq;
    const matcher = input.matcher ?? defaultMatcher(input.query, input.regex);
    const hits: Array<{ seq: number; ts: number; text: string }> = [];
    const visit = (event: OutputEvent): boolean => {
      if (event.seq < start) return false;
      const text = event.bytes.toString("utf8");
      if (!matcher(text)) return false;
      hits.push({ seq: event.seq, ts: event.ts, text: snippetAround(text, input.query, input.regex) });
      return hits.length >= maxHits;
    };
    const memOldest = this.events[0]?.seq ?? this.latestSeq + 1;
    if (start >= memOldest) {
      for (const event of this.events) {
        if (visit(event)) return hits;
      }
      return hits;
    }
    for (const segment of this.index.segments) {
      if (segment.lastSeq < start) continue;
      for (const event of iterateSegmentFile(path.join(this.logDir, segment.file))) {
        if (visit(event)) return hits;
      }
    }
    return hits;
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
    this.index = loadOrRebuildIndex(this.logDir);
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

  private collectFromMemory(start: number, options: ReadOptions): { events: OutputEvent[]; truncated: boolean } {
    const collected: OutputEvent[] = [];
    let bytes = 0;
    let lines = 0;
    let truncated = false;
    for (const event of this.events) {
      if (event.seq < start) continue;
      const added = takeEvent(collected, event, bytes, lines, options);
      if (added === "stop") {
        truncated = true;
        break;
      }
      bytes += event.bytes.length;
      lines += countLines(event.bytes);
    }
    return { events: collected, truncated };
  }

  private collectFromDisk(start: number, options: ReadOptions): { events: OutputEvent[]; truncated: boolean } {
    const collected: OutputEvent[] = [];
    let bytes = 0;
    let lines = 0;
    let truncated = false;
    for (const segment of this.index.segments) {
      if (segment.lastSeq < start) continue;
      for (const event of iterateSegmentFile(path.join(this.logDir, segment.file))) {
        if (event.seq < start) continue;
        const added = takeEvent(collected, event, bytes, lines, options);
        if (added === "stop") {
          truncated = true;
          return { events: collected, truncated };
        }
        bytes += event.bytes.length;
        lines += countLines(event.bytes);
      }
    }
    return { events: collected, truncated };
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
        current.bytes = this.currentFileSize;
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
      this.persistenceState = "degraded";
      for (let i = written; i < jobs.length; i += 1) jobs[i]!.reject(error);
      // When the failed suffix is still the newest live seqs (the common
      // single-writer case), rewind so the retry reuses the same seq numbers
      // instead of leaving a permanent hole in the journal.
      if (written < jobs.length && this.latestSeq === jobs[jobs.length - 1]!.event.seq) {
        this.latestSeq = jobs[written]!.event.seq - 1;
      }
      return;
    }
    this.persistenceState = "healthy";
    void this.persistIndexAsync(false);
  }

  private encodeRecord(event: OutputEvent): Buffer {
    if (this.format === "bin") {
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
    const handle = await fs.promises.open(file, "w");
    await handle.write(BIN_MAGIC, 0, BIN_MAGIC.length, 0);
    this.currentHandle = handle;
    this.currentFile = file;
    this.currentFileSize = BIN_MAGIC.length;
    this.format = "bin";
    this.index.segments.push({
      file: path.basename(file),
      firstSeq: 0,
      lastSeq: 0,
      bytes: BIN_MAGIC.length,
      createdAt: Date.now()
    });
    // Persist before any record lands so a crash can never orphan a data segment.
    await this.persistIndexAsync(true);
  }

  private nextSegmentPath(): string {
    const next = this.index.segments.length + 1;
    return path.join(this.logDir, `segment-${String(next).padStart(6, "0")}.tblog`);
  }

  /** Async index persist used by the journal chain; serialized via persistChain. */
  private persistIndexAsync(force: boolean): Promise<void> {
    if (!this.writable) return Promise.resolve();
    const run = (async () => {
      if (!force) {
        if (this.indexTimer) return;
        this.indexTimer = setTimeout(() => {
          this.indexTimer = null;
          void this.persistIndexAsync(true);
        }, INDEX_FLUSH_MS);
        this.indexTimer.unref();
        return;
      }
      if (this.indexTimer) {
        clearTimeout(this.indexTimer);
        this.indexTimer = null;
      }
      if (this.closed && !fs.existsSync(this.logDir)) return;
      try {
        await atomicWriteFileAsync(indexPath(this.logDir), `${JSON.stringify(this.index)}\n`);
      } catch {
        // directory may already have been deleted
      }
    })();
    this.persistChain = this.persistChain.then(() => run);
    return this.persistChain;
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
      atomicWriteFileSync(indexPath(this.logDir), `${JSON.stringify(this.index)}\n`);
    } catch {
      // directory may already have been deleted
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
    const index = loadOrRebuildIndex(dir);
    indexes.set(dir, index);
    return index;
  };

  for (const dir of dirs) {
    if (protect.has(dir)) continue;
    const index = indexFor(dir);
    const newest = index.segments[index.segments.length - 1]?.createdAt ?? 0;
    if (newest && now - newest > options.maxAgeMs) {
      fs.rmSync(dir, { recursive: true, force: true });
      indexes.delete(dir);
      deletedDirs += 1;
    }
  }

  type Candidate = { dir: string; segment: SegmentMeta; createdAt: number };
  const candidates: Candidate[] = [];
  let total = 0;
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    const index = indexFor(dir);
    for (const segment of index.segments) {
      total += segment.bytes;
      candidates.push({ dir, segment, createdAt: segment.createdAt });
    }
  }
  candidates.sort((a, b) => a.createdAt - b.createdAt);
  // Delete segments first, then rewrite each directory index exactly once.
  const removedByDir = new Map<string, Set<string>>();
  for (const candidate of candidates) {
    if (total <= options.maxDiskBytes) break;
    if (protect.has(candidate.dir)) continue;
    const index = indexFor(candidate.dir);
    const last = index.segments[index.segments.length - 1];
    if (last && last.file === candidate.segment.file) continue;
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
      atomicWriteFileSync(indexPath(dir), `${JSON.stringify(index)}\n`);
    } catch {
      // directory may have been removed concurrently
    }
  }
  return { deletedSegments, deletedDirs, bytes: Math.max(0, total) };
}

export function diskUsageBytes(): { bytes: number; segments: number } {
  let bytes = 0;
  let segments = 0;
  for (const dir of listLogDirs()) {
    const index = loadOrRebuildIndex(dir);
    segments += index.segments.length;
    bytes += index.segments.reduce((sum, segment) => sum + segment.bytes, 0);
  }
  return { bytes, segments };
}

function snippetAround(text: string, query: string, regex?: boolean): string {
  let idx = query ? text.indexOf(query) : 0;
  if (idx < 0 && regex) {
    try {
      const match = new RegExp(query, "m").exec(text);
      idx = match?.index ?? 0;
    } catch {
      idx = 0;
    }
  }
  if (idx < 0) idx = 0;
  const start = Math.max(0, idx - 80);
  return text.slice(start, start + 500);
}

function defaultMatcher(query: string, regex?: boolean): (text: string) => boolean {
  if (regex) {
    const re = new RegExp(query, "m");
    return (text) => re.test(text);
  }
  return (text) => text.includes(query);
}

function indexPath(dir: string): string {
  return path.join(dir, "index.json");
}

function loadOrRebuildIndex(dir: string): StoreIndex {
  const file = indexPath(dir);
  if (fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as StoreIndex;
      if (Array.isArray(parsed.segments)) {
        const stale = parsed.segments.some((segment) => {
          const full = path.join(dir, segment.file);
          return fs.existsSync(full) && fs.statSync(full).size > segment.bytes;
        });
        const hasUnindexed = parsed.latestSeq === 0 && fs.readdirSync(dir).some((name) => {
          return name.endsWith(".tblog") && fs.statSync(path.join(dir, name)).size > 0;
        });
        if (!stale && !hasUnindexed) return parsed;
        if (parsed.segments.length) return refreshStaleIndex(dir, parsed);
      }
    } catch {
      // rebuild
    }
  }
  return rebuildIndex(dir);
}

function refreshStaleIndex(dir: string, parsed: StoreIndex): StoreIndex {
  const last = parsed.segments[parsed.segments.length - 1];
  if (!last) return rebuildIndex(dir);
  const full = path.join(dir, last.file);
  if (!fs.existsSync(full)) return rebuildIndex(dir);
  const events = readSegmentFile(full);
  last.bytes = fs.statSync(full).size;
  if (events.length) {
    last.firstSeq = events[0]!.seq;
    last.lastSeq = events[events.length - 1]!.seq;
    parsed.latestSeq = last.lastSeq;
    parsed.oldestSeq = parsed.segments[0]?.firstSeq || parsed.oldestSeq;
  }
  return parsed;
}

function rebuildIndex(dir: string): StoreIndex {
  const files = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".tblog"))
    .sort();
  const segments: SegmentMeta[] = [];
  let oldestSeq = 0;
  let latestSeq = 0;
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
      createdAt: stat.mtimeMs
    });
    if (first && (!oldestSeq || first.seq < oldestSeq)) oldestSeq = first.seq;
    if (last && last.seq > latestSeq) latestSeq = last.seq;
  }
  const index: StoreIndex = { oldestSeq: oldestSeq || 1, latestSeq, segments };
  try {
    atomicWriteFileSync(indexPath(dir), `${JSON.stringify(index)}\n`);
  } catch {
    // read-only fs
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

function* iterateSegmentFile(file: string): Generator<OutputEvent> {
  if (!fs.existsSync(file)) return;
  const fd = fs.openSync(file, "r");
  try {
    const magic = Buffer.alloc(4);
    const n = fs.readSync(fd, magic, 0, 4, 0);
    if (n >= 4 && magic.equals(BIN_MAGIC)) {
      yield* iterateBinaryFd(fd);
      return;
    }
  } finally {
    fs.closeSync(fd);
  }
  yield* readJsonlSegment(fs.readFileSync(file, "utf8"));
}

function* iterateBinaryFd(fd: number): Generator<OutputEvent> {
  const head = Buffer.alloc(16);
  let offset = 4;
  while (true) {
    const n = fs.readSync(fd, head, 0, 16, offset);
    if (n < 16) return;
    const seq = head.readUInt32LE(0);
    const ts = Number(head.readBigUInt64LE(4));
    const len = head.readUInt32LE(12);
    if (len < 0 || len > 32 * 1024 * 1024) return;
    const bytes = Buffer.alloc(len);
    if (len > 0) {
      const got = fs.readSync(fd, bytes, 0, len, offset + 16);
      if (got < len) return;
    }
    yield { seq, ts, bytes };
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

function takeEvent(
  collected: OutputEvent[],
  event: OutputEvent,
  bytes: number,
  lines: number,
  options: ReadOptions
): "ok" | "stop" {
  const eventLines = countLines(event.bytes);
  if (collected.length > 0 && (bytes + event.bytes.length > options.maxBytes || lines + eventLines > options.maxLines)) {
    return "stop";
  }
  collected.push(event);
  return "ok";
}

function countLines(buf: Buffer): number {
  if (buf.length === 0) return 1;
  let n = 1;
  for (let i = 0; i < buf.length; i += 1) {
    const c = buf[i]!;
    if (c === 10) {
      n += 1;
    } else if (c === 13) {
      n += 1;
      if (buf[i + 1] === 10) i += 1;
    }
  }
  return n;
}
