import assert from "node:assert/strict";
import { test } from "node:test";

import {
  applyNativeCapture,
  applySnapshotRaw,
  collapseWideChars,
  isNativeTerminalId,
  isWideChar,
  matchesNativeProject,
  mergeNativeHistory,
  NATIVE_HELPER_SCRIPT,
  nativeIdFromPid,
  nativeScreen,
  pidFromNativeId,
  resetNativeHistory,
  retainNativeHistory,
  screenSeq,
  splitConsoleBuffer,
  type NativeTerminal
} from "../../packages/native-console/index.js";

test("native history retain is a no-op under tests", () => {
  assert.equal(retainNativeHistory(), 0);
});

test("native ids round-trip", () => {
  assert.equal(nativeIdFromPid(15176), "native-15176");
  assert.equal(pidFromNativeId("native-15176"), 15176);
  assert.equal(isNativeTerminalId("native-15176"), true);
  assert.equal(isNativeTerminalId("native:15176"), false);
  assert.equal(isNativeTerminalId("81cda11f-635a-4fcf-8308-be0332d51ee4"), false);
});

test("wide CJK cells collapse to one character", () => {
  assert.equal(isWideChar("共"), true);
  assert.equal(isWideChar("A"), false);
  assert.equal(collapseWideChars(["共", "共", "享", "享", "A", "B"]), "共享AB");
});

test("project matching trusts only cwd, never display text", () => {
  const project = process.platform === "win32" ? "D:\\codex_terminal_plugin" : "/Users/test/codex_terminal_plugin";
  const native: NativeTerminal = {
    id: "native-1",
    pid: 1,
    child_pid: 2,
    name: "kimi",
    shell: "powershell",
    cwd: null,
    command: "powershell.exe",
    child_name: "kimi.exe",
    cols: 80,
    rows: 24,
    cursor: { x: 0, y: 0 },
    screen: ["yolo", project],
    scrollback: [],
    screen_text: `yolo\n${project}`,
    buffer_lines: 2,
    scrollback_truncated: false
  };
  assert.equal(matchesNativeProject(native, project), false);
  assert.equal(matchesNativeProject({ ...native, cwd: project }, project), true);
  assert.equal(matchesNativeProject({ ...native, cwd: project + "/sub" }, project), true);
  assert.equal(matchesNativeProject({ ...native, cwd: project + "-other" }, project), false);
  assert.equal(matchesNativeProject(native, "D:\\other_project"), false);
});

test("screen seq is a stable positive int", () => {
  const a = screenSeq("hello");
  const b = screenSeq("hello");
  const c = screenSeq("hello!");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.ok(a >= 1 && a <= 2147483646);
});

test("console buffer splits visible window from scrollback", () => {
  const lines = ["old-1", "old-2", "old-3", "vis-1", "vis-2", "below"];
  const split = splitConsoleBuffer(lines, 3, 2);
  assert.deepEqual(split.scrollback, ["old-1", "old-2", "old-3"]);
  assert.deepEqual(split.visible, ["vis-1", "vis-2"]);
  assert.deepEqual(split.below, ["below"]);
});

test("merge keeps lines that scrolled off a viewport-sized buffer", () => {
  const first = ["a", "b", "c", "d"];
  const second = ["c", "d", "e", "f"];
  assert.deepEqual(mergeNativeHistory(first, second), ["a", "b", "c", "d", "e", "f"]);
});

test("merge is stable when the screen has not changed", () => {
  const lines = ["keep-1", "keep-2", "keep-3"];
  assert.deepEqual(mergeNativeHistory(lines, lines), lines);
});

test("merge keeps older history when the first visible line is rewritten", () => {
  const previous = ["older", "progress 10%", "body", "prompt"];
  const incoming = ["progress 20%", "body", "prompt"];
  assert.deepEqual(mergeNativeHistory(previous, incoming), ["older", "progress 20%", "body", "prompt"]);
});

test("applyNativeCapture retains off-screen lines across snapshots", () => {
  resetNativeHistory();
  const first = applyNativeCapture({
    pid: 4242,
    buffer: ["alpha", "bravo", "charlie"],
    windowTop: 0,
    rows: 3
  });
  assert.deepEqual(first.screen, ["alpha", "bravo", "charlie"]);
  assert.deepEqual(first.scrollback, []);

  const second = applyNativeCapture({
    pid: 4242,
    buffer: ["charlie", "delta", "echo"],
    windowTop: 0,
    rows: 3
  });
  assert.deepEqual(second.scrollback, ["alpha", "bravo"]);
  assert.deepEqual(second.screen, ["charlie", "delta", "echo"]);
  assert.match(second.screen_text, /alpha/);
  assert.match(second.screen_text, /echo/);

  const snap = nativeScreen({
    id: "native-4242",
    pid: 4242,
    child_pid: null,
    name: "pwsh",
    shell: "powershell",
    cwd: null,
    command: "powershell.exe",
    child_name: null,
    cols: 80,
    rows: 3,
    cursor: { x: 0, y: 2 },
    screen: second.screen,
    scrollback: second.scrollback,
    screen_text: second.screen_text,
    buffer_lines: second.buffer_lines,
    scrollback_truncated: second.scrollback_truncated
  });
  assert.deepEqual(snap.scrollback, ["alpha", "bravo"]);
  resetNativeHistory();
});

test("helper reads the full console buffer in chunks", () => {
  assert.match(NATIVE_HELPER_SCRIPT, /dwSize/);
  assert.match(NATIVE_HELPER_SCRIPT, /chunkRows/);
  assert.match(NATIVE_HELPER_SCRIPT, /window_top/);
  assert.match(NATIVE_HELPER_SCRIPT, /ReadConsoleOutput/);
  assert.doesNotMatch(NATIVE_HELPER_SCRIPT, /WriteConsoleInput|CONIN\$/);
});

test("a failed helper run keeps the last-known-good snapshot", () => {
  resetNativeHistory();
  const rows = applySnapshotRaw(JSON.stringify([{ pid: 77001, buffer: ["alpha", "beta"], window_top: 0, rows: 2 }]));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.pid, 77001);

  // null = helper failed (spawn error, timeout, non-zero exit, buffer overflow).
  // It must be distinguishable from a real empty snapshot so visible terminals
  // never "disappear" behind a discovery failure.
  assert.equal(applySnapshotRaw(null), rows);
  // Garbage stdout (version drift, truncated JSON) is also a failure, not empty.
  assert.equal(applySnapshotRaw("not-json"), rows);

  // A genuinely successful empty snapshot does clear the cache.
  assert.deepEqual(applySnapshotRaw("[]"), []);
  resetNativeHistory();
});
