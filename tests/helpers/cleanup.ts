process.env.TERMBRIDGE_DISABLE_NATIVE = "1";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileHidden } from "../../packages/platform/index.js";
import { processExists } from "../../packages/process-control/index.js";
import { workersDir } from "../../packages/state-paths/index.js";
import { killProcessTree } from "../../packages/windows-process/index.js";

export function killHomeWorkers(): void {
  const dir = workersDir();
  if (!fs.existsSync(dir)) return;
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const meta = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: number; ptyPid?: number };
      if (meta.ptyPid && processExists(meta.ptyPid)) killProcessTree(meta.ptyPid);
      if (meta.pid && processExists(meta.pid)) killProcessTree(meta.pid);
    } catch {
      // ignore
    }
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // ignore
    }
  }
  if (process.platform === "win32") return;
  const home = process.env.TERMBRIDGE_HOME;
  if (!home) return;
  try {
    const args = process.platform === "darwin"
      ? ["-axwwE", "-o", "pid=,command="]
      : ["-axww", "-o", "pid=,args="];
    const out = execFileHidden("ps", args);
    for (const line of out.split("\n")) {
      if (!/apps[/\\]worker[/\\]main\.(ts|js)|termbridge-worker(\s|$)/.test(line)) continue;
      if (!line.includes(home)) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      if (processExists(pid)) killProcessTree(pid);
    }
  } catch {
    // ignore
  }
}

/** Remove an isolated test TERMBRIDGE_HOME under the process tmpdir. Never
 *  touches ~/Library/Application Support or any path that is not tb-/termbridge-. */
export function removeTemporaryTestHome(home = process.env.TERMBRIDGE_HOME): void {
  if (!home) return;
  const resolved = path.resolve(home);
  const tmp = path.resolve(os.tmpdir());
  const prefix = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
  if (resolved !== tmp && !resolved.startsWith(prefix)) return;
  const base = path.basename(resolved);
  if (!/^(tb-|termbridge-)/.test(base)) return;
  fs.rmSync(resolved, { recursive: true, force: true });
}

if (typeof process.env.NODE_TEST_CONTEXT === "string") {
  const { after } = await import("node:test");
  after(() => {
    const home = process.env.TERMBRIDGE_HOME;
    if (!home) return;
    const resolved = path.resolve(home);
    const tmp = path.resolve(os.tmpdir());
    const prefix = tmp.endsWith(path.sep) ? tmp : tmp + path.sep;
    if (!resolved.startsWith(prefix)) return;
    if (!/^(tb-|termbridge-)/.test(path.basename(resolved))) return;
    try { killHomeWorkers(); } catch { /* already torn down */ }
    removeTemporaryTestHome(home);
  });
}
