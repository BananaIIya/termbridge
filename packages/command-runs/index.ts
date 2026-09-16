import fs from "node:fs";
import path from "node:path";
import { stateRoot } from "../state-paths/index.js";
import { WorkerSchemas, type CommandRun } from "../worker-protocol/index.js";

export type { CommandRun, RunStatus } from "../worker-protocol/index.js";

export function runFinished(run: CommandRun): boolean {
  return !["QUEUED", "RUNNING", "UNCERTAIN"].includes(run.status);
}

/** Disk snapshots can lag when a later persist hits ENOSPC. Never roll a
 *  finished in-memory/sqlite row back to an unfinished sidecar. */
export function preferRunSnapshot(memory: CommandRun, disk: CommandRun | null): CommandRun {
  if (!disk) return memory;
  if (runFinished(memory) && !runFinished(disk)) return memory;
  return disk;
}

export function runDirectory(id: string, generation: number): string {
  return path.join(stateRoot(), "state", "commands", id, String(generation));
}

/** A worker's saved run (packages/worker-protocol disk.run), or null when it is
 *  missing, unparseable, off-contract, or belongs to another run or terminal. */
export function readSavedRun(id: string, generation: number, runId: string, directory = runDirectory(id, generation)): CommandRun | null {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(runId)) return null;
  try {
    const checked = WorkerSchemas.disk.run.safeParse(JSON.parse(fs.readFileSync(path.join(directory, `${runId}.json`), "utf8")));
    if (!checked.success) return null;
    const run = checked.data;
    return run.run_id === runId && run.terminal_id === id && run.generation === generation ? run : null;
  } catch { return null; }
}

export type ActivityEvent = { event_id: number; kind: string; terminal_id: string | null; generation: number | null; timestamp: number; data: Record<string, unknown> };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}
