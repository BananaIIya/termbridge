import fs from "node:fs";
import path from "node:path";

import { runDirectory } from "../../packages/command-runs/index.js";
import { logsRoot, screensRoot } from "../../packages/state-paths/index.js";

/** A deleted terminal's files: journals, screen checkpoints and command-run records. */

function chmodTree(dir: string): void {
  try { fs.chmodSync(dir, 0o700); } catch { return; }
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isDirectory()) chmodTree(full);
      else fs.chmodSync(full, 0o600);
    } catch { /* ignore */ }
  }
}

/** Returns true when logs, screens and command dirs for this id are gone. */
export function removeTerminalFiles(id: string, generation: number): boolean {
  const targets = [
    path.join(logsRoot(), id),
    path.join(screensRoot(), id),
    path.dirname(runDirectory(id, generation))
  ];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    try {
      chmodTree(target);
      fs.rmSync(target, { recursive: true, force: true });
    } catch { /* continue; logs_retained reflects leftover dirs */ }
  }
  return !fs.existsSync(path.join(logsRoot(), id))
    && !fs.existsSync(path.join(screensRoot(), id))
    && !fs.existsSync(path.dirname(runDirectory(id, generation)));
}

/** Drop screen checkpoint trees whose terminal id is not in `protectIds`. */
export function sweepScreenCheckpoints(protectIds: Set<string>): void {
  const root = screensRoot();
  if (!fs.existsSync(root)) return;
  for (const id of fs.readdirSync(root)) {
    if (protectIds.has(id)) continue;
    try {
      fs.rmSync(path.join(root, id), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
