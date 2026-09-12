import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileAsync, logsRoot } from "../security/index.js";
import type { ExitDetails } from "../protocol/index.js";

export type TerminalExit = ExitDetails & { id: string; generation: number; exit_code: number | null };

export async function writeTerminalExit(exit: TerminalExit): Promise<void> {
  const file = path.join(logsRoot(), exit.id, String(exit.generation), "exit.json");
  await atomicWriteFileAsync(file, `${JSON.stringify(exit)}\n`);
}

export function readTerminalExit(id: string, generation: number): TerminalExit | null {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(logsRoot(), id, String(generation), "exit.json"), "utf8")) as TerminalExit;
    if (value.id !== id || value.generation !== generation) return null;
    if (value.exit_code !== null && !Number.isInteger(value.exit_code)) return null;
    if (value.exit_signal !== null && (!Number.isInteger(value.exit_signal) || value.exit_signal <= 0)) return null;
    if (!["exit", "signal", "force_stop", "shutdown", "worker_lost", "unknown"].includes(value.termination_reason)) return null;
    if (value.output_complete !== null && typeof value.output_complete !== "boolean") return null;
    if (value.unpersisted_bytes !== null && (!Number.isSafeInteger(value.unpersisted_bytes) || value.unpersisted_bytes < 0)) return null;
    return value;
  } catch { return null; }
}
