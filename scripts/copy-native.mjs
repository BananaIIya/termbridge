import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const src = path.join(root, "native", "target", "release");
const dest = path.join(root, "dist", "native");
fs.mkdirSync(dest, { recursive: true });
for (const name of ["termbridged", "termbridge-worker"]) {
  const from = path.join(src, name);
  if (!fs.existsSync(from)) {
    throw new Error(`missing ${from}; run npm run build:native first`);
  }
  const to = path.join(dest, name);
  fs.copyFileSync(from, to);
  fs.chmodSync(to, 0o755);
}
