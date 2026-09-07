import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// node-pty 1.1.0 ships its macOS spawn-helper without an executable bit.
// Repair only this installed dependency's helper, on both Apple Silicon/Intel.
if (process.platform === "darwin") {
  const require = createRequire(import.meta.url);
  const root = path.dirname(require.resolve("node-pty/package.json"));
  for (const arch of ["arm64", "x64", process.arch]) {
    const helpers = [
      `prebuilds/darwin-${arch}/spawn-helper`,
      "build/Release/spawn-helper"
    ];
    for (const relative of helpers) {
      const file = path.join(root, relative);
      try {
        if (fs.existsSync(file)) fs.chmodSync(file, 0o755);
      } catch {
        // ignore unreadable or already-correct helpers
      }
    }
  }
}
