process.env.TERMBRIDGE_DISABLE_NATIVE = "1";

import fs from "node:fs";
import path from "node:path";

import { processExists, workersDir } from "../../packages/security/index.js";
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
}
