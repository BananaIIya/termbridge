import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { PRODUCT_VERSION, PROTOCOL_VERSION } from "./index.js";

function codeFingerprint(): string {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  const hash = createHash("sha256");
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith(extension) && !entry.name.endsWith(".d.ts")) hash.update(path.relative(root, file)).update(fs.readFileSync(file));
    }
  };
  try { visit(path.join(root, "apps")); visit(path.join(root, "packages")); return hash.digest("hex").slice(0, 16); }
  catch { return "unknown"; }
}

// Captured once. A daemon that predates a rebuild keeps its original identity.
export const RUNTIME = Object.freeze({ product_version: PRODUCT_VERSION, protocol_version: PROTOCOL_VERSION, build_id: codeFingerprint(), node: process.version, platform: process.platform, arch: process.arch, loaded_at: Date.now() });
