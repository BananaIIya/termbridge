import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-diag-unit-"));
process.env.TERMBRIDGE_HOME = home;
const { classifyError, diagnosticsPath, readDiagnostics, recordDiagnostic, recordThrottled, summarizeDiagnostics } =
  await import("../../packages/diagnostics/index.js");

function reset(): void {
  fs.rmSync(diagnosticsPath(), { force: true });
  fs.rmSync(`${diagnosticsPath()}.1`, { force: true });
}

test("records are appended in order and can be filtered by kind", () => {
  reset();
  recordDiagnostic("soft_stop", { outcome: "interrupted", id: "a" });
  recordDiagnostic("other", { id: "b" });
  recordDiagnostic("soft_stop", { outcome: "job_survived", id: "c" });

  const all = readDiagnostics();
  assert.deepEqual(all.map((row) => row.id), ["a", "b", "c"]);
  assert.ok(all.every((row) => typeof row.at === "number"));

  const stops = readDiagnostics({ kind: "soft_stop" });
  assert.deepEqual(stops.map((row) => row.outcome), ["interrupted", "job_survived"]);
  assert.deepEqual(readDiagnostics({ limit: 1 }).map((row) => row.id), ["c"]);
});

test("the file is bounded and the rotated generation is still readable", () => {
  reset();
  recordDiagnostic("first", {});
  // Past the 4 MiB cap so the next record has to rotate.
  fs.appendFileSync(diagnosticsPath(), `${JSON.stringify({ at: 0, kind: "filler", pad: "x".repeat(4 * 1024 * 1024) })}\n`);
  recordDiagnostic("marker", { last: true });

  const live = fs.statSync(diagnosticsPath()).size;
  assert.ok(live < 4 * 1024 * 1024, `live file should stay under the cap, was ${live}`);
  assert.ok(fs.existsSync(`${diagnosticsPath()}.1`), "the full file became the first rotated generation");
  assert.equal(fs.existsSync(`${diagnosticsPath()}.2`), false, "one rotation makes one generation");

  const rows = readDiagnostics();
  assert.equal(rows.at(-1)?.kind, "marker", "the newest record survives rotation");
  assert.equal(rows[0]?.kind, "first", "the rotated generation is read back too, oldest first");
});

test("a torn final line does not lose the records before it", () => {
  reset();
  recordDiagnostic("soft_stop", { outcome: "interrupted" });
  fs.appendFileSync(diagnosticsPath(), '{"at":1,"kind":"soft_st');
  const rows = readDiagnostics();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.outcome, "interrupted");
});

test("summary counts kinds and outcomes for a long accumulation", () => {
  reset();
  recordDiagnostic("soft_stop", { outcome: "interrupted" });
  recordDiagnostic("soft_stop", { outcome: "interrupted" });
  recordDiagnostic("soft_stop", { outcome: "job_survived" });
  recordDiagnostic("soft_stop", {});

  const summary = summarizeDiagnostics();
  assert.equal(summary.total, 4);
  assert.deepEqual(summary.kinds, { soft_stop: 4 });
  assert.deepEqual(summary.outcomes, { "soft_stop:interrupted": 2, "soft_stop:job_survived": 1 });
  assert.ok(typeof summary.since === "number");
});

test("recording never throws, even when the state root cannot be written", () => {
  const previous = process.env.TERMBRIDGE_HOME;
  // A path under a regular file can never be created.
  const file = path.join(home, "not-a-directory");
  fs.writeFileSync(file, "");
  process.env.TERMBRIDGE_HOME = path.join(file, "nested");
  try {
    assert.doesNotThrow(() => recordDiagnostic("soft_stop", { outcome: "interrupted" }));
    assert.deepEqual(readDiagnostics(), []);
  } finally {
    process.env.TERMBRIDGE_HOME = previous;
  }
});

test("a throttled key collapses a burst without silencing other keys", () => {
  reset();
  for (let i = 0; i < 50; i += 1) recordThrottled("burst", 10_000, "reconnect", { outcome: "failed", i });
  recordThrottled("other-key", 10_000, "reconnect", { outcome: "failed", i: "other" });
  // A separate fault on the same key is still recorded once the window passes.
  recordThrottled("burst", 0, "reconnect", { outcome: "failed", i: "later" });

  const rows = readDiagnostics();
  assert.deepEqual(rows.map((row) => row.i), [0, "other", "later"]);
});

test("errors are classified, never quoted", () => {
  const enoent = Object.assign(new Error("ENOENT: no such file, open '/Users/someone/secret/notes.txt'"), { code: "ENOENT" });
  assert.equal(classifyError(enoent), "ENOENT");
  assert.equal(classifyError(new Error("worker handshake timed out after 3000ms")), "timeout");
  assert.equal(classifyError(new Error("worker generation mismatch: expected 2, found 1")), "generation_mismatch");
  assert.equal(classifyError(new Error("something nobody anticipated")), "other");
  assert.equal(classifyError("plain string"), "other");

  // The classification is the whole record: no path, no command, no message.
  reset();
  recordDiagnostic("reconnect", { outcome: "failed", reason: classifyError(enoent) });
  const raw = fs.readFileSync(diagnosticsPath(), "utf8");
  assert.equal(raw.includes("secret"), false);
  assert.equal(raw.includes("no such file"), false);
});

process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
