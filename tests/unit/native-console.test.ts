import assert from "node:assert/strict";
import { test } from "node:test";

import {
  collapseWideChars,
  isNativeTerminalId,
  isWideChar,
  matchesNativeProject,
  nativeIdFromPid,
  pidFromNativeId,
  screenSeq,
  type NativeTerminal
} from "../../packages/native-console/index.js";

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

test("project matching uses cwd and screen text", () => {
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
    screen: ["yolo", "D:\\codex_terminal_plugin"],
    screen_text: "yolo\nD:\\codex_terminal_plugin"
  };
  assert.equal(matchesNativeProject(native, "D:\\codex_terminal_plugin"), true);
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
