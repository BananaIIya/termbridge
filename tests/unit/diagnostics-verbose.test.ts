import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-diag-verbose-"));
process.env.TERMBRIDGE_HOME = home;
delete process.env.TERMBRIDGE_DIAGNOSTICS_FILE;
delete process.env.TERMBRIDGE_DIAGNOSTICS;
after(() => fs.rmSync(home, { recursive: true, force: true }));

const diagnostics = await import("../../packages/diagnostics/index.js");
const { diagnosticsPath, recordDiagnostic, readDiagnostics, recordCall, setDiagnosticsVerbose, diagnosticsVerbose, verboseMarkerPath } = diagnostics;

test("rotation keeps three older generations and reads them oldest first", () => {
  const file = diagnosticsPath();
  for (let round = 1; round <= 4; round += 1) {
    recordDiagnostic("round", { round });
    // Fill past the 4 MiB cap so the next record rotates.
    fs.appendFileSync(file, `${JSON.stringify({ at: 0, kind: "filler", pad: "x".repeat(4 * 1024 * 1024) })}\n`);
  }
  recordDiagnostic("round", { round: 5 });
  assert.deepEqual([1, 2, 3, 4].map(n => fs.existsSync(`${file}.${n}`)), [true, true, true, false]);
  const rounds = readDiagnostics({ kind: "round" }).map(row => row.round);
  assert.deepEqual(rounds, [2, 3, 4, 5], "the oldest generation was dropped and order is preserved");
});

test("verbose mode follows the marker file and records every call", () => {
  fs.rmSync(diagnosticsPath(), { force: true });
  assert.equal(diagnosticsVerbose(Date.now() + 10_000), false);
  recordCall("mcp_call", "terminal.list", true, "OK", 3);
  recordCall("mcp_call", "terminal.wait", false, "WAIT_TIMEOUT", 30_000);
  recordCall("mcp_call", "tasks.start", false, "AUTH_SCOPE_DENIED", 5);
  recordCall("mcp_call", "tasks.start", false, "AUTH_SCOPE_DENIED", 5);
  let rows = readDiagnostics({ kind: "mcp_call" });
  assert.deepEqual(rows.map(row => `${row.method}:${row.code}`), ["tasks.start:AUTH_SCOPE_DENIED"], "quiet mode keeps only one non-routine failure");

  setDiagnosticsVerbose(true);
  assert.ok(fs.existsSync(verboseMarkerPath()));
  assert.equal(diagnosticsVerbose(), true);
  recordCall("mcp_call", "terminal.list", true, "OK", 3);
  recordCall("mcp_call", "terminal.wait", false, "WAIT_TIMEOUT", 30_000);
  rows = readDiagnostics({ kind: "mcp_call" });
  assert.equal(rows.length, 3);
  assert.deepEqual(Object.keys(rows[2]!).sort(), ["at", "code", "kind", "method", "ms", "ok"], "method, code and time only");

  setDiagnosticsVerbose(false);
  assert.equal(diagnosticsVerbose(), false);
});

test("TERMBRIDGE_DIAGNOSTICS=verbose and =off override the marker", () => {
  process.env.TERMBRIDGE_DIAGNOSTICS = "verbose";
  try { assert.equal(diagnosticsVerbose(), true); } finally { delete process.env.TERMBRIDGE_DIAGNOSTICS; }
  setDiagnosticsVerbose(true);
  process.env.TERMBRIDGE_DIAGNOSTICS = "off";
  try { assert.equal(diagnosticsVerbose(Date.now() + 10_000), false); } finally { delete process.env.TERMBRIDGE_DIAGNOSTICS; setDiagnosticsVerbose(false); }
});
