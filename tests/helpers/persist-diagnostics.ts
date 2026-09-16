import fs from "node:fs";
import path from "node:path";

/** Isolated integration HOMEs are deleted after the file; keep diagnostics. */
const sink = path.resolve("review-artifacts/isolated-diagnostics.jsonl");
fs.mkdirSync(path.dirname(sink), { recursive: true });
process.env.TERMBRIDGE_DIAGNOSTICS_FILE ??= sink;
