import fs from "node:fs";
import path from "node:path";

import type { ScreenSnapshot } from "../protocol/index.js";
import { cacheHit, cacheInvalidate, cacheMiss } from "../protocol/cache-stats.js";
import { atomicWriteFileAsync, ensurePrivateDir, screensRoot } from "../security/index.js";

const checkpointMemo = new Map<string, { mtime: number; snap: ScreenSnapshot }>();
const CHECKPOINT_MEMO_MAX = 64;

function checkpointKey(terminalId: string, generation: number): string {
  return `${terminalId}:${generation}`;
}

function validSnapshot(value: unknown): value is ScreenSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const snap = value as ScreenSnapshot;
  return Number.isInteger(snap.cols) && snap.cols > 0
    && Number.isInteger(snap.rows) && snap.rows > 0
    && Array.isArray(snap.visible)
    && Array.isArray(snap.scrollback)
    && Number.isFinite(Number(snap.version));
}

export function checkpointPath(terminalId: string, generation: number): string {
  return path.join(screensRoot(), terminalId, String(generation), "checkpoint.json");
}

/** Async atomic checkpoint write: the worker writes these on its output hot path. */
export async function writeScreenCheckpoint(
  terminalId: string,
  generation: number,
  snapshot: ScreenSnapshot
): Promise<string> {
  const file = checkpointPath(terminalId, generation);
  ensurePrivateDir(path.dirname(file));
  await atomicWriteFileAsync(file, `${JSON.stringify(snapshot)}\n`, { fsync: false });
  return file;
}

export function readScreenCheckpoint(terminalId: string, generation: number): ScreenSnapshot | null {
  const file = checkpointPath(terminalId, generation);
  const key = checkpointKey(terminalId, generation);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    cacheMiss("screen.checkpoint");
    checkpointMemo.delete(key);
    return null;
  }
  const cached = checkpointMemo.get(key);
  if (cached && cached.mtime === stat.mtimeMs) {
    cacheHit("screen.checkpoint");
    return cached.snap;
  }
  cacheMiss("screen.checkpoint");
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!validSnapshot(parsed)) {
      cacheInvalidate("screen.checkpoint");
      checkpointMemo.delete(key);
      return null;
    }
    if (checkpointMemo.size >= CHECKPOINT_MEMO_MAX) {
      const oldest = checkpointMemo.keys().next().value;
      if (oldest !== undefined) checkpointMemo.delete(oldest);
    }
    checkpointMemo.set(key, { mtime: stat.mtimeMs, snap: parsed });
    return parsed;
  } catch {
    cacheInvalidate("screen.checkpoint");
    checkpointMemo.delete(key);
    return null;
  }
}

export function forgetScreenCheckpoint(terminalId: string, generation?: number): void {
  if (generation == null) {
    for (const key of [...checkpointMemo.keys()]) {
      if (key.startsWith(`${terminalId}:`)) checkpointMemo.delete(key);
    }
    cacheInvalidate("screen.checkpoint");
    return;
  }
  checkpointMemo.delete(checkpointKey(terminalId, generation));
  cacheInvalidate("screen.checkpoint");
}
