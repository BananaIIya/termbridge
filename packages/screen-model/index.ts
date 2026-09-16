import { createRequire } from "node:module";

import type { ScreenSnapshot } from "../protocol/index.js";
import { cacheHit, cacheMiss } from "../protocol/cache-stats.js";
import { MAX_SCREEN_HISTORY_LINES, SNAPSHOT_SCROLLBACK_LINES } from "../protocol/constants.js";

export { SNAPSHOT_SCROLLBACK_LINES };
export const XTERM_SCROLLBACK = 1000;

/** A snapshot as sampled, before the model stamps its dropped_bytes onto it. */
type RawSnapshot = Omit<ScreenSnapshot, "dropped_bytes">;
// Hard cap on PTY data waiting for the (single-threaded) xterm parser. The durable log
// is the source of truth; the screen model drops oldest chunks beyond this bound
// instead of growing an unbounded promise chain. Count UTF-8 bytes, not JS string
// length: CJK and other BMP characters are 1 UTF-16 unit but 3 UTF-8 bytes.
const MAX_PENDING_WRITE_BYTES = 8 * 1024 * 1024;

function utf8Bytes(data: string): number {
  return Buffer.byteLength(data, "utf8");
}

const require = createRequire(import.meta.url);

type HeadlessTerminal = {
  cols: number;
  rows: number;
  buffer: {
    active: {
      cursorX: number;
      cursorY: number;
      viewportY: number;
      baseY: number;
      length: number;
      getLine(y: number): { translateToString(trim: boolean): string } | undefined;
    };
    normal: { length: number };
    alternate?: { length: number };
  };
  write(data: string, cb?: () => void): void;
  resize(cols: number, rows: number): void;
  reset?(): void;
  dispose?(): void;
};

export class ScreenModel {
  version = 0;
  private term: HeadlessTerminal | null = null;
  private fallback: string[] = [];
  private pendingChunks: Array<{ data: string; version: number; bytes: number }> = [];
  private parsedVersion = 0;
  private cached: ScreenSnapshot | null = null;
  // One waiter per snapshotReady() call, each capturing this.version at enqueue
  // time. Reusing a single waiter lets a timed-out snapshotWithin() satisfy a
  // later request with a version from before the writes that arrived in between.
  private snapshotWaiters: Array<{ target: number; resolve: (value: ScreenSnapshot) => void }> = [];
  private pendingBytes = 0;
  private droppedBytes = 0;
  // Seq of the last hole-free parse. Cleared after a drop so later complete
  // parses can advance again after a terminal reset.
  private trustedVersion: number | null = null;
  private pumpScheduled = false;
  private writeChain = Promise.resolve();
  cols: number;
  rows: number;

  constructor(cols: number, rows: number, scrollback = XTERM_SCROLLBACK) {
    this.cols = cols;
    this.rows = rows;
    this.term = createHeadless(cols, rows, scrollback);
  }

  write(data: string, version = this.version + 1): void {
    this.version = version;
    if (this.term) {
      const bytes = utf8Bytes(data);
      this.pendingChunks.push({ data, version, bytes });
      this.pendingBytes += bytes;
      let dropped = false;
      while (this.pendingBytes > MAX_PENDING_WRITE_BYTES && this.pendingChunks.length > 1) {
        const lost = this.pendingChunks.shift()!;
        this.pendingBytes -= lost.bytes;
        this.droppedBytes += lost.bytes;
        dropped = true;
      }
      if (dropped) {
        this.term.reset?.();
        this.trustedVersion = null;
      }
      this.schedulePump();
      return;
    }
    this.parsedVersion = version;
    const normalized = data.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (const chunk of normalized.split("\n")) {
      if (this.fallback.length === 0) this.fallback.push("");
      this.fallback[this.fallback.length - 1] += chunk;
      this.fallback.push("");
    }
    if (this.fallback.length > this.rows + SNAPSHOT_SCROLLBACK_LINES) {
      this.fallback = this.fallback.slice(-(this.rows + SNAPSHOT_SCROLLBACK_LINES));
    }
  }

  async flush(): Promise<void> { await this.snapshotReady(); }

  stats(): { pendingChunks: number; pendingBytes: number; droppedBytes: number } {
    return {
      pendingChunks: this.pendingChunks.length,
      pendingBytes: this.pendingBytes,
      droppedBytes: this.droppedBytes
    };
  }

  private schedulePump(): void {
    if (this.pumpScheduled || !this.term) return;
    this.pumpScheduled = true;
    const term = this.term;
    this.writeChain = this.writeChain
      .then(async () => {
        while (this.pendingChunks.length > 0) {
          const batches: Array<{ data: string; version: number }> = [];
          let bytes = 0;
          // Queue at most 1 MiB inside xterm. Its parser time budget is checked
          // between writes, so keep each write small without awaiting a timer
          // turn between every pair of writes.
          while (this.pendingChunks.length && bytes < 1024 * 1024) {
            const parts: string[] = [];
            let size = 0;
            let version = this.parsedVersion;
            while (this.pendingChunks.length && size < 64 * 1024) {
              const chunk = this.pendingChunks.shift()!;
              parts.push(chunk.data); size += chunk.bytes; version = chunk.version;
            }
            bytes += size;
            batches.push({ data: parts.join(""), version });
          }
          this.pendingBytes -= bytes;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              this.term?.reset?.();
              this.pumpScheduled = false;
              resolve();
            }, 1500);
            timer.unref();
            for (const [i, batch] of batches.entries()) term.write(batch.data, () => {
              this.parsedVersion = batch.version;
              this.resolveWaiters(term, batch.version);
              if (i === batches.length - 1) {
                clearTimeout(timer);
                resolve();
              }
            });
          });
        }
      })
      .catch(() => {})
      .finally(() => {
        this.pumpScheduled = false;
        if (this.pendingChunks.length > 0) this.schedulePump();
      });
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.term?.resize(cols, rows);
    this.cached = null;
  }

  async snapshotReady(): Promise<ScreenSnapshot> {
    if (!this.term || this.parsedVersion >= this.version) return this.snapshot();
    const target = this.version;
    const promise = new Promise<ScreenSnapshot>((resolve) => {
      this.snapshotWaiters.push({ target, resolve });
    });
    this.schedulePump();
    return promise;
  }

  async snapshotWithin(ms: number): Promise<ScreenSnapshot> {
    let timer: NodeJS.Timeout | undefined;
    let timedOut = false;
    let waiter: { target: number; resolve: (value: ScreenSnapshot) => void } | undefined;
    const ready = (!this.term || this.parsedVersion >= this.version)
      ? this.snapshot()
      : new Promise<ScreenSnapshot>((resolve) => {
          waiter = { target: this.version, resolve };
          this.snapshotWaiters.push(waiter);
          this.schedulePump();
        });
    const snapshot = await Promise.race([
      ready,
      new Promise<ScreenSnapshot>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve(this.cached ?? this.emptySnapshot());
        }, ms);
      })
    ]);
    if (timer) clearTimeout(timer);
    // Dropping the waiter on timeout means a later snapshotReady() cannot
    // observe this target; it captures whatever has been written since.
    if (timedOut && waiter) this.snapshotWaiters = this.snapshotWaiters.filter((entry) => entry !== waiter);
    return snapshot;
  }

  private snapshotVersion(): number {
    return this.trustedVersion ?? this.parsedVersion;
  }

  private stamp(snapshot: RawSnapshot): ScreenSnapshot {
    return Object.assign(snapshot, { dropped_bytes: this.droppedBytes });
  }

  private resolveWaiters(term: HeadlessTerminal, parsedVersion: number): void {
    if (!this.snapshotWaiters.some((waiter) => parsedVersion >= waiter.target)) return;
    this.cached = this.stamp(snapshotHeadless(term, this.snapshotVersion()));
    const remaining: typeof this.snapshotWaiters = [];
    for (const waiter of this.snapshotWaiters) {
      if (parsedVersion >= waiter.target) waiter.resolve(this.cached);
      else remaining.push(waiter);
    }
    this.snapshotWaiters = remaining;
  }

  private emptySnapshot(): ScreenSnapshot {
    return this.stamp({ cols: this.cols, rows: this.rows, cursor: { x: 0, y: 0 }, alt_screen: false, visible: Array(this.rows).fill(""), scrollback: [], version: this.trustedVersion ?? 0 });
  }

  snapshot(): ScreenSnapshot {
    if (this.term) {
      if (this.parsedVersion < this.version) {
        cacheHit("screen.snapshot");
        return this.cached ?? this.emptySnapshot();
      }
      const version = this.snapshotVersion();
      if (
        this.cached &&
        this.cached.version === version &&
        this.cached.dropped_bytes === this.droppedBytes
      ) {
        cacheHit("screen.snapshot");
        return this.cached;
      }
      cacheMiss("screen.snapshot");
      this.cached = this.stamp(snapshotHeadless(this.term, version));
      return this.cached;
    }
    const visible = this.fallback.slice(-this.rows);
    while (visible.length < this.rows) visible.push("");
    return this.stamp({
      cols: this.cols,
      rows: this.rows,
      cursor: { x: 0, y: Math.max(0, visible.length - 1) },
      alt_screen: false,
      visible,
      scrollback: this.fallback.slice(0, Math.max(0, this.fallback.length - this.rows)).slice(-SNAPSHOT_SCROLLBACK_LINES),
      version: this.version
    });
  }

  dispose(): void {
    const leftover = this.snapshotWaiters;
    this.snapshotWaiters = [];
    const snap = this.cached ?? this.emptySnapshot();
    for (const waiter of leftover) waiter.resolve(snap);
    this.term?.dispose?.();
    this.term = null;
  }
}

function createHeadless(cols: number, rows: number, scrollback: number): HeadlessTerminal | null {
  try {
    // Lazy require keeps daemon boot working if the native-less module fails to load.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = loadXterm();
    const Terminal = mod.Terminal;
    return new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: Math.max(SNAPSHOT_SCROLLBACK_LINES, Math.min(MAX_SCREEN_HISTORY_LINES, scrollback)),
      disableStdin: true
    }) as unknown as HeadlessTerminal;
  } catch {
    return null;
  }
}

function loadXterm(): { Terminal: new (options: Record<string, unknown>) => unknown } {
  return require("@xterm/headless") as { Terminal: new (options: Record<string, unknown>) => unknown };
}

function snapshotHeadless(term: HeadlessTerminal, version: number): RawSnapshot {
  const buf = term.buffer.active;
  const visible: string[] = [];
  for (let i = 0; i < term.rows; i += 1) {
    const line = buf.getLine(buf.viewportY + i);
    visible.push(line ? line.translateToString(true) : "");
  }
  const scrollback: string[] = [];
  const scrollLimit = Math.min(buf.baseY, SNAPSHOT_SCROLLBACK_LINES);
  const start = Math.max(0, buf.baseY - scrollLimit);
  for (let i = start; i < buf.baseY; i += 1) {
    const line = buf.getLine(i);
    if (line) scrollback.push(line.translateToString(true));
  }
  return {
    cols: term.cols,
    rows: term.rows,
    cursor: { x: buf.cursorX, y: buf.cursorY },
    alt_screen: term.buffer.alternate !== undefined && buf !== (term.buffer.normal as unknown),
    visible,
    scrollback,
    version
  };
}
