import fs from "node:fs";
import path from "node:path";

import type { ScreenSnapshot } from "../protocol/index.js";
import { atomicWriteFileAsync, screensRoot } from "../security/index.js";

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
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await atomicWriteFileAsync(file, `${JSON.stringify(snapshot)}\n`, { fsync: false });
  return file;
}

export function readScreenCheckpoint(terminalId: string, generation: number): ScreenSnapshot | null {
  const file = checkpointPath(terminalId, generation);
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as ScreenSnapshot;
  } catch {
    return null;
  }
}
