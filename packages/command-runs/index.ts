import fs from "node:fs";
import path from "node:path";
import { stateRoot } from "../security/index.js";

export const RUN_STATUSES = ["QUEUED", "RUNNING", "COMPLETED", "INTERRUPTED", "REJECTED", "UNCERTAIN"] as const;
export type RunStatus = typeof RUN_STATUSES[number];
export type CommandRun = {
  run_id: string;
  operation_id: string;
  terminal_id: string;
  generation: number;
  command: string;
  status: RunStatus;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  cwd_start: string | null;
  cwd_end: string | null;
  exit_code: number | null;
  reason: string | null;
  start_seq: number;
  end_seq: number | null;
};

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

export function readSavedRun(id: string, generation: number, runId: string): CommandRun | null {
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(runId)) return null;
  try {
    const run = JSON.parse(fs.readFileSync(path.join(runDirectory(id, generation), `${runId}.json`), "utf8")) as CommandRun;
    return run.run_id === runId && run.terminal_id === id && run.generation === generation && RUN_STATUSES.includes(run.status) ? run : null;
  } catch { return null; }
}

export type ActivityEvent = { event_id: number; kind: string; terminal_id: string | null; generation: number | null; timestamp: number; data: Record<string, unknown> };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}
