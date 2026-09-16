import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { isPathAllowed, normalizePath } from "../../packages/project-scope/index.js";
import { processExists } from "../../packages/process-control/index.js";

test("normalizePath unifies drive letter case", () => {
  if (process.platform !== "win32") return;
  const a = normalizePath("d:\\");
  const b = normalizePath("D:/");
  assert.equal(a.key, b.key);
  assert.match(a.display, /^[A-Z]:/);
});

test("empty allowed_roots permits any path", () => {
  assert.equal(isPathAllowed(process.cwd(), []), true);
});

test("processExists treats EPERM as alive", () => {
  const original = process.kill;
  (process as { kill: typeof process.kill }).kill = ((pid: number, signal?: NodeJS.Signals | number) => {
    if (signal === 0) {
      const error = new Error("operation not permitted") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    }
    return original.call(process, pid, signal);
  }) as typeof process.kill;
  try {
    assert.equal(processExists(1), true);
  } finally {
    process.kill = original;
  }
});

test("allowed_roots matches prefix after normalize", () => {
  const root = os.tmpdir();
  const child = path.join(root, "termbridge-child");
  assert.equal(isPathAllowed(child, [root]), true);
  assert.equal(isPathAllowed(os.homedir(), [root]), false);
});
