import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileAsync } from "../fs-safe/index.js";
import { logsRoot } from "../state-paths/index.js";
import { WorkerSchemas, type TerminalExit } from "../worker-protocol/index.js";

export type { TerminalExit } from "../worker-protocol/index.js";

export function exitFilePath(id: string, generation: number): string {
  return path.join(logsRoot(), id, String(generation), "exit.json");
}

export async function writeTerminalExit(exit: TerminalExit, file = exitFilePath(exit.id, exit.generation)): Promise<void> {
  await atomicWriteFileAsync(file, `${JSON.stringify(exit)}\n`);
}

/** A worker's exit record (packages/worker-protocol disk.exit) for this generation, or null. */
export function readTerminalExit(id: string, generation: number): TerminalExit | null {
  try {
    const checked = WorkerSchemas.disk.exit.safeParse(JSON.parse(fs.readFileSync(exitFilePath(id, generation), "utf8")));
    if (!checked.success) return null;
    return checked.data.id === id && checked.data.generation === generation ? checked.data : null;
  } catch { return null; }
}
