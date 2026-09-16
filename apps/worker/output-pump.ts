/** Serial, bounded PTY journal pump. Pause the producer while storage catches up. */
export class OutputPump {
  private queue: Buffer[] = [];
  private head = 0;
  private headOffset = 0;
  private retryBatch: Buffer | null = null;
  private bytes = 0;
  private task: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retryAt = 0;
  private delay = 250;
  private paused = false;
  private closed = false;
  private dropped = 0;
  private failure: string | null = null;
  static readonly CHUNK_BYTES = 16 * 1024;
  static readonly HIGH_WATER_BYTES = 64 * 1024;
  // Normal PTYs stop at HIGH_WATER_BYTES. This cap also bounds already queued
  // callbacks and forced-exit draining if the producer cannot be paused.
  static readonly MAX_PENDING_BYTES = 8 * 1024 * 1024;
  /** Small output waits this long for the rest of its burst... */
  static readonly QUICK_FLUSH_MS = 2;
  /** ...unless output is sustained, where records coalesce over this window. */
  static readonly COALESCE_MS = 50;
  private recentFlushes: number[] = [];

  constructor(private readonly io: {
    append: (data: Buffer) => Promise<unknown>;
    durable: (data: string) => void;
    pause: () => void;
    resume: () => void;
    error?: (error: unknown) => void;
  }) {}

  get pendingBytes(): number { return this.bytes; }
  get degraded(): boolean { return this.retryAt > 0; }
  get droppedBytes(): number { return this.dropped; }
  get lastError(): string | null { return this.failure; }

  push(text: string): void {
    if (this.closed || !text) return;
    let data = Buffer.from(text, "utf8");
    let accepted = Math.min(data.length, OutputPump.MAX_PENDING_BYTES - this.bytes);
    while (accepted > 0 && accepted < data.length && (data[accepted]! & 0xc0) === 0x80) accepted--;
    this.dropped += data.length - accepted;
    if (accepted < data.length) data = Buffer.from(data.subarray(0, accepted));
    // Split at UTF-8 character boundaries; every record decodes independently.
    for (let start = 0; start < data.length;) {
      let end = Math.min(data.length, start + OutputPump.CHUNK_BYTES);
      while (end < data.length && (data[end]! & 0xc0) === 0x80) end--;
      this.queue.push(data.subarray(start, end));
      start = end;
    }
    this.bytes += data.length;
    if (this.bytes >= OutputPump.HIGH_WATER_BYTES && !this.paused) {
      this.paused = true;
      this.io.pause();
    }
    if (this.bytes >= OutputPump.CHUNK_BYTES) void this.flush();
    else this.schedule(this.sustained() ? OutputPump.COALESCE_MS : OutputPump.QUICK_FLUSH_MS);
  }

  flush(force = false): Promise<void> {
    if (this.closed && !force) return Promise.resolve();
    if (this.retryAt && Date.now() + 60_000 < this.retryAt) this.retryAt = 0;
    if (!force && Date.now() < this.retryAt) return Promise.resolve();
    if (force) this.retryAt = 0;
    if (this.task) return this.task;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const task = Promise.resolve().then(() => this.drain());
    this.task = task;
    void task.finally(() => { if (this.task === task) this.task = null; });
    return task;
  }

  /** Reads remain responsive even if a filesystem operation never completes. */
  async flushWithin(ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([this.flush(), new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
    if (timer) clearTimeout(timer);
  }

  /** Exit path: ignore backoff and keep retrying until idle or the budget expires. */
  async flushUntilIdle(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    const wasClosed = this.closed;
    this.closed = false;
    this.retryAt = 0;
    this.delay = 20;
    try {
      while (this.bytes > 0 && Date.now() < deadline) {
        this.retryAt = 0;
        await this.flush(true);
        if (this.bytes > 0) await new Promise((resolve) => setTimeout(resolve, 15));
      }
    } finally {
      this.closed = wasClosed;
    }
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /**
   * A command's echo and its output arrive a few milliseconds apart; holding
   * both for a fixed 50 ms made every interactive step (attach echo, wait,
   * inspect) lag by that much. Coalesce only when records are already being
   * written back to back: four or more within the last 100 ms.
   */
  private sustained(): boolean {
    const since = Date.now() - 100;
    this.recentFlushes = this.recentFlushes.filter((at) => at >= since);
    return this.recentFlushes.length >= 4;
  }

  private schedule(ms: number): void {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => { this.timer = null; this.retryAt = 0; void this.flush(); }, ms);
    this.timer.unref();
  }

  private takeBatch(): Buffer {
    const parts: Buffer[] = [];
    let size = 0;
    while (this.head < this.queue.length && size < OutputPump.CHUNK_BYTES) {
      const chunk = this.queue[this.head]!;
      let end = Math.min(chunk.length, this.headOffset + OutputPump.CHUNK_BYTES - size);
      while (end < chunk.length && end > this.headOffset && (chunk[end]! & 0xc0) === 0x80) end--;
      if (end === this.headOffset) break;
      parts.push(chunk.subarray(this.headOffset, end));
      size += end - this.headOffset;
      this.headOffset = end;
      if (end === chunk.length) { this.head++; this.headOffset = 0; }
    }
    if (this.head === this.queue.length) { this.queue = []; this.head = 0; }
    else if (this.head > 1024) { this.queue = this.queue.slice(this.head); this.head = 0; }
    return parts.length === 1 ? parts[0]! : Buffer.concat(parts, size);
  }

  private async drain(): Promise<void> {
    while ((this.retryBatch || this.head < this.queue.length) && !this.closed) {
      const data = this.retryBatch ?? this.takeBatch();
      this.retryBatch = data;
      try { await this.io.append(data); }
      catch (error) {
        this.failure = error instanceof Error ? error.message : String(error);
        this.retryAt = Date.now() + this.delay;
        this.schedule(this.delay);
        this.delay = Math.min(5000, this.delay * 2);
        try { this.io.error?.(error); } catch { /* diagnostics cannot break retries */ }
        return;
      }
      this.failure = null;
      this.retryAt = 0;
      this.delay = 250;
      this.retryBatch = null;
      this.bytes -= data.length;
      this.recentFlushes.push(Date.now());
      if (this.recentFlushes.length > 8) this.recentFlushes.shift();
      try {
        this.io.durable(data.toString("utf8"));
      } catch {
        // Screen/socket side effects must not leave the PTY paused.
      }
      if (this.paused && this.bytes < OutputPump.HIGH_WATER_BYTES / 2) {
        this.paused = false;
        this.io.resume();
      }
    }
  }
}
