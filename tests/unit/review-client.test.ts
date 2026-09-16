import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveClientPaths } from "../../packages/ipc-client/paths.js";
import { quoteWindowsArg } from "../../packages/process-control/index.js";
import { isLocalUiRequest } from "../../apps/cli/ui.js";
import { replayGap } from "../../apps/cli/attach-output.js";

test("MCP defaults and relative paths are resolved in caller cwd", () => {
  assert.equal(resolveClientPaths({}, "/tmp/client").project_root, "/tmp/client");
  assert.deepEqual(resolveClientPaths({ project_root: "..", cwd: "sub" }, "/tmp/client"), { project_root: "/tmp", cwd: "/tmp/client/sub" });
});

test("Windows argv quoting preserves whitespace, quotes and trailing slashes", () => {
  assert.equal(quoteWindowsArg(""), '""');
  assert.equal(quoteWindowsArg("plain"), "plain");
  assert.equal(quoteWindowsArg("C:\\Program Files\\"), '"C:\\Program Files\\\\"');
  assert.equal(quoteWindowsArg('a"b'), '"a\\"b"');
});

test("UI refuses foreign Host, Origin and cross-site browser requests", () => {
  assert.equal(isLocalUiRequest({ host: "127.0.0.1:9000" }, 9000), true);
  assert.equal(isLocalUiRequest({ host: "localhost:9000", origin: "http://localhost:9000" }, 9000), true);
  assert.equal(isLocalUiRequest({ host: "attacker.test:9000" }, 9000), false);
  assert.equal(isLocalUiRequest({ host: "localhost:9000", origin: "https://attacker.test" }, 9000), false);
  assert.equal(isLocalUiRequest({ host: "localhost:9000", "sec-fetch-site": "cross-site" }, 9000), false);
});

test("attach gap recovery drains all pages without consuming newer live frames", async () => {
  let calls = 0; let output = "";
  const pages = [
    { ok: true, content: JSON.stringify([{ seq: 2, text: "a" }]), next_cursor: "tb1:t:1:2:1" },
    { ok: true, content: JSON.stringify([{ seq: 2, text: "b" }, { seq: 3, text: "c" }, { seq: 4, text: "LIVE" }]), next_cursor: "tb1:t:1:5" }
  ];
  const last = await replayGap({ id: "t", generation: 1, fromSeq: 2, toSeq: 3, read: async () => pages[calls++]!, write: (s) => { output += s; } });
  assert.equal(calls, 2); assert.equal(last, 3); assert.equal(output, "abc");
});

test("inspect readable statuses have distinct exit semantics from mutations", async () => {
  const { resultExitCode } = await import("../../apps/cli/result.js");
  for (const code of ["TERMINAL_EXITED", "NO_OUTPUT_YET", "WORKER_UNREACHABLE"]) {
    assert.equal(resultExitCode({ ok: false, code, terminal: { id: "t" } }, true), 0);
    assert.equal(resultExitCode({ ok: false, code }, false), 1);
  }
  assert.equal(resultExitCode({ ok: false, code: "CONTROL_CONFLICT" }), 1);
});

test("project containment respects platform path separators", async () => {
  const { cwdInProject } = await import("../../packages/project-scope/index.js");
  const path = await import("node:path");
  const project = path.resolve("fixture-owner");
  assert.equal(cwdInProject(path.join(project, "sub"), project), true);
  assert.equal(cwdInProject(project + "-sibling", project), false);
  if (process.platform !== "win32") assert.equal(cwdInProject(project + "\\sibling", project), false);
});
