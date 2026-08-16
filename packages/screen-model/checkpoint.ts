import fs from "node:fs";
import path from "node:path";

import type { ScreenSnapshot } from "../protocol/index.js";
import { atomicWriteFileSync, screensRoot } from "../security/index.js";

export function checkpointPath(terminalId: string, generation: number): string {
  return path.join(screensRoot(), terminalId, String(generation), "checkpoint.json");
}

export function writeScreenCheckpoint(terminalId: string, generation: number, snapshot: ScreenSnapshot): string {
  const file = checkpointPath(terminalId, generation);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, `${JSON.stringify(snapshot)}\n`);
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
