/**
 * Test-only readers for the files a worker leaves on disk (exit record, screen
 * checkpoint), validated against packages/worker-protocol. The production
 * readers are in native/daemon; these exist so tests can check disk artifacts
 * without trusting the daemon's view of them.
 */
import fs from "node:fs";
import path from "node:path";

import { logsRoot, screensRoot } from "../../../packages/state-paths/index.js";
import { WorkerSchemas, type ScreenSnapshot, type TerminalExit } from "../../../packages/worker-protocol/index.js";

export function logDirFor(terminalId: string, generation: number): string {
  return path.join(logsRoot(), terminalId, String(generation));
}

export function exitFilePath(terminalId: string, generation: number): string {
  return path.join(logDirFor(terminalId, generation), "exit.json");
}

export function checkpointPath(terminalId: string, generation: number): string {
  return path.join(screensRoot(), terminalId, String(generation), "checkpoint.json");
}

export function readTerminalExit(id: string, generation: number): TerminalExit | null {
  try {
    const checked = WorkerSchemas.disk.exit.safeParse(JSON.parse(fs.readFileSync(exitFilePath(id, generation), "utf8")));
    if (!checked.success) return null;
    return checked.data.id === id && checked.data.generation === generation ? checked.data : null;
  } catch { return null; }
}

export function readScreenCheckpoint(terminalId: string, generation: number): ScreenSnapshot | null {
  try {
    const checked = WorkerSchemas.disk.checkpoint.safeParse(JSON.parse(fs.readFileSync(checkpointPath(terminalId, generation), "utf8")));
    return checked.success ? checked.data : null;
  } catch { return null; }
}
