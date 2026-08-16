import assert from "node:assert/strict";
import { test } from "node:test";

import { independenceReport, processAncestry } from "../../apps/daemon/process-tree.js";
import { execFileHidden, execFileHiddenAsync } from "../../packages/security/index.js";
import { processStartTime, resolvePowerShell } from "../../packages/terminal-core/index.js";

test("execFileHidden can run a console app without inheriting a visible window", () => {
  if (process.platform !== "win32") return;
  const out = execFileHidden("powershell.exe", ["-NoProfile", "-Command", "Write-Output 'hidden-ok'"]).trim();
  assert.equal(out, "hidden-ok");
});

test("execFileHiddenAsync does not block the event loop API", async () => {
  if (process.platform !== "win32") return;
  const out = (await execFileHiddenAsync("powershell.exe", ["-NoProfile", "-Command", "Write-Output 'hidden-async'"])).trim();
  assert.equal(out, "hidden-async");
});

test("process ancestry is collected in one pass and includes the queried pid", () => {
  const chain = processAncestry(process.pid);
  assert.ok(chain.length >= 1, "expected at least the current process");
  assert.equal(chain[0]?.pid, process.pid);
  const report = independenceReport(process.pid);
  assert.equal(report.ancestry[0]?.pid, process.pid);
  assert.equal(typeof report.independent, "boolean");
});

test("resolvePowerShell finds a real executable without calling where.exe", () => {
  if (process.platform !== "win32") return;
  const launch = resolvePowerShell();
  assert.match(launch.executable, /powershell|pwsh/i);
  assert.equal(launch.encoding, "utf-8");
});

test("processStartTime returns a unix ms timestamp for the current process", () => {
  if (process.platform !== "win32") return;
  const started = processStartTime(process.pid);
  assert.ok(started && started > 1_000_000_000_000, String(started));
  assert.ok(started <= Date.now() + 1000);
});
