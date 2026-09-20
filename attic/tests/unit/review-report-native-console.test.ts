// Windows-only cases split out of tests/unit/review-report.test.ts in S2 (the
// native-console package moved to attic/packages with them). Not compiled or
// run until Windows support returns.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { applySnapshotRaw, nativeSnapshotStatus, resetNativeHistory, NATIVE_HELPER_SCRIPT } from "../../packages/native-console/index.js";

test("F09 PowerShell production serializer returns arrays for zero, one and two rows", { skip: process.platform !== "win32" }, () => {
  const serializer = NATIVE_HELPER_SCRIPT.split("\n").find(line => line.startsWith("ConvertTo-Json -InputObject"));
  assert.ok(serializer);
  for (const count of [0, 1, 2]) {
    const output = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      `$result = @(); for ($i = 0; $i -lt ${count}; $i++) { $result += [pscustomobject]@{ pid = 100 + $i } }; ${serializer}`], { encoding: "utf8", timeout: 10000, windowsHide: true });
    const rows = JSON.parse(output); assert.ok(Array.isArray(rows)); assert.equal(rows.length, count);
  }
});

test("F09 and F27 successful 2-to-1-to-0 snapshots clear state; failure stays visibly stale", () => {
  resetNativeHistory();
  const row = (pid: number) => ({ pid, buffer: ["line"], rows: 1 });
  assert.equal(applySnapshotRaw(JSON.stringify([row(1), row(2)])).length, 2);
  assert.equal(applySnapshotRaw(JSON.stringify([row(1)])).length, 1);
  applySnapshotRaw("{}");
  assert.equal(nativeSnapshotStatus().stale, true);
  assert.equal(nativeSnapshotStatus().consecutive_failures, 1);
  assert.deepEqual(applySnapshotRaw("[]"), []);
  assert.equal(nativeSnapshotStatus().consecutive_failures, 0);
  resetNativeHistory();
});
