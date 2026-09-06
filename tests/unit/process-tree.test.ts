import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

const mac = { skip: process.platform !== "darwin" };

const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-ps-shim-"));
const psLog = path.join(shimDir, "ps.log");
fs.writeFileSync(
  path.join(shimDir, "ps"),
  `#!/bin/sh\nprintf '%s\\n' "$*" >> "${psLog}"\nexec /bin/ps "$@"\n`
);
fs.chmodSync(path.join(shimDir, "ps"), 0o755);
process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH}`;

const { independenceReport, processAncestry } = await import("../../apps/daemon/process-tree.js");

function loggedPs(): string[] {
  try {
    return fs.readFileSync(psLog, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

describe("process-tree", { concurrency: 1, ...mac }, () => {
test("unix ancestry stops before pid 1", () => {
  fs.writeFileSync(psLog, "");
  const chain = processAncestry(process.pid);
  assert.equal(chain[0]?.pid, process.pid);
  assert.ok(chain.length >= 1);
  assert.ok(chain.every((proc) => proc.pid > 1));
  const calls = loggedPs();
  assert.ok(calls.length >= 1);
  for (const call of calls) {
    assert.match(call, /(^|\s)-p(\s|$)/);
    assert.doesNotMatch(call, /(^|\s)-p(\s+)1(\s|$)/);
  }
});

test("independenceReport keeps a 30s cache and serves the second call with zero spawns", () => {
  fs.writeFileSync(psLog, "");
  const report = independenceReport(process.pid);
  const firstCalls = loggedPs().length;
  assert.equal(report.ancestry[0]?.pid, process.pid);
  assert.equal(typeof report.independent, "boolean");
  fs.writeFileSync(psLog, "");
  const again = independenceReport(process.pid);
  assert.equal(loggedPs().length, 0);
  assert.deepEqual(again, report);
  assert.ok(firstCalls >= 1);
});
});
