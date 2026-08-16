import { createRequire } from "node:module";

import type { ScreenSnapshot } from "../protocol/index.js";

export const XTERM_SCROLLBACK = 5000;
export const SNAPSHOT_SCROLLBACK_LINES = 500;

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
  dispose?(): void;
};

export class ScreenModel {
  version = 0;
  private term: HeadlessTerminal | null = null;
  private fallback: string[] = [];
  private pending = Promise.resolve();
  cols: number;
  rows: number;

  constructor(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.term = createHeadless(cols, rows);
  }

  write(data: string): void {
    this.version += 1;
    if (this.term) {
      const term = this.term;
      this.pending = this.pending.then(
        () =>
          new Promise<void>((resolve) => {
            term.write(data, () => resolve());
          })
      );
      return;
    }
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

  async flush(): Promise<void> {
    await this.pending;
  }

  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
    this.term?.resize(cols, rows);
  }

  async snapshotReady(): Promise<ScreenSnapshot> {
    await this.flush();
    return this.snapshot();
  }

  snapshot(): ScreenSnapshot {
    if (this.term) {
      return snapshotHeadless(this.term, this.version);
    }
    const visible = this.fallback.slice(-this.rows);
    while (visible.length < this.rows) visible.push("");
    return {
      cols: this.cols,
      rows: this.rows,
      cursor: { x: 0, y: Math.max(0, visible.length - 1) },
      alt_screen: false,
      visible,
      scrollback: this.fallback.slice(0, Math.max(0, this.fallback.length - this.rows)).slice(-SNAPSHOT_SCROLLBACK_LINES),
      version: this.version
    };
  }

  dispose(): void {
    this.term?.dispose?.();
    this.term = null;
  }
}

function createHeadless(cols: number, rows: number): HeadlessTerminal | null {
  try {
    // Lazy require keeps daemon boot working if the native-less module fails to load.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = loadXterm();
    const Terminal = mod.Terminal;
    return new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: XTERM_SCROLLBACK,
      disableStdin: true
    }) as unknown as HeadlessTerminal;
  } catch {
    return null;
  }
}

function loadXterm(): { Terminal: new (options: Record<string, unknown>) => unknown } {
  return require("@xterm/headless") as { Terminal: new (options: Record<string, unknown>) => unknown };
}

function snapshotHeadless(term: HeadlessTerminal, version: number): ScreenSnapshot {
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
