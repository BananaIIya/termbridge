/**
 * terminal.wait and the inspect cursors as an agent uses them: a wait must not
 * be satisfied by the echo of what was sent, a match comes back with the text
 * around it, and a LOST terminal ends a wait for exit.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-wait-semantics-"));
process.env.TERMBRIDGE_HOME = home;

const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Result = Record<string, unknown> & { ok: boolean; code: string; message: string };

let daemon: DaemonProcess;
const cleanups: Array<() => void | Promise<void>> = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  daemon = await startDaemon(home);
});

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
});

function client(): InstanceType<typeof DaemonClient> {
  const c = new DaemonClient();
  cleanups.push(() => c.close());
  return c;
}

async function call(method: string, params: Record<string, unknown>, timeout = 40000): Promise<Result> {
  return client().request<Result>(method, { project_root: home, ...params }, timeout);
}

async function create(name: string): Promise<{ id: string; generation: number }> {
  const created = await call("terminal.create", { name });
  assert.equal(created.ok, true, created.message);
  const terminal = (created as unknown as { terminal: { id: string; generation: number } }).terminal;
  cleanups.push(async () => {
    await call("terminal.stop", { id: terminal.id, generation: terminal.generation, force: true }, 8000).catch(() => undefined);
    await call("terminal.delete", { id: terminal.id, generation: terminal.generation }, 8000).catch(() => undefined);
  });
  // The shell is ready once its prompt has drawn.
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const inspected = await call("terminal.inspect", { id: terminal.id });
    if (String(inspected.recent_output_plain ?? "").length > 0) break;
    await sleep(100);
  }
  return terminal;
}

async function send(terminal: { id: string; generation: number }, text: string): Promise<string> {
  const sent = await call("terminal.send", { id: terminal.id, generation: terminal.generation, text, submit: true });
  assert.equal(sent.ok, true, sent.message);
  return String(sent.cursor);
}

test("a pattern that is in the sent text is refused instead of matching its echo", async () => {
  const terminal = await create("echo");
  const cursor = await send(terminal, "sleep 3; echo ALLDONE");
  const started = Date.now();
  const refused = await call("terminal.wait", { cursor, pattern: "ALLDONE", timeout_ms: 8000 });
  assert.equal(refused.ok, false, `the echo must not satisfy the wait: ${JSON.stringify(refused)}`);
  assert.equal(refused.code, ReasonCode.INVALID_ARGUMENT);
  assert.match(refused.message, /echo/);
  assert.ok(Date.now() - started < 2000, "the refusal is immediate");

  // A wait from after the send's echo (no cursor) is not affected by it, and sees the real output.
  const echoed = Date.now() + 5000;
  while (Date.now() < echoed && !String((await call("terminal.inspect", { id: terminal.id })).recent_output_plain ?? "").includes("echo ALLDONE")) await sleep(50);
  const later = await call("terminal.wait", { id: terminal.id, pattern: "ALLDONE", timeout_ms: 8000 });
  assert.equal(later.ok, true, `ALLDONE printed after the cursor must match: ${JSON.stringify(later)}`);
  assert.ok(Date.now() - started >= 2500, "the match is the command's output, not its echo");

  // A marker the program builds, absent from the sent text, waits for the real output.
  const cursor2 = await send(terminal, "sleep 1; echo FINISHED_$((40+2))");
  const t0 = Date.now();
  const matched = await call("terminal.wait", { cursor: cursor2, pattern: "FINISHED_42", timeout_ms: 10000 });
  assert.equal(matched.ok, true, matched.message);
  assert.ok(Date.now() - t0 >= 800, "the wait must last until the command printed");
  assert.match(String(matched.match_line), /^FINISHED_42\s*$/);

  // Regex patterns are checked the same way; an invalid regex is an argument error.
  const cursor3 = await send(terminal, "echo REGEX_ONLY_IN_INPUT");
  assert.equal((await call("terminal.wait", { cursor: cursor3, pattern: "REGEX_.*_INPUT", regex: true, timeout_ms: 2000 })).code, ReasonCode.INVALID_ARGUMENT);
  assert.equal((await call("terminal.wait", { id: terminal.id, pattern: "(", regex: true, timeout_ms: 500 })).code, ReasonCode.INVALID_ARGUMENT);
});

test("a match returns its whole window and the matching line; skipped output stays readable", async () => {
  const terminal = await create("long");
  const cursor = await send(terminal, "for i in $(seq 1 3000); do echo row-$i; done; echo END_$((1+1))");
  const matched = await call("terminal.wait", { cursor, pattern: "END_2", timeout_ms: 20000 });
  assert.equal(matched.ok, true, matched.message);
  assert.match(String(matched.match_line), /^END_2\s*$/);
  const content = String(matched.content);
  assert.match(content, /END_2/, "the matched text is in content");
  assert.match(content, /row-3000/, "the output just before the match is in content");
  assert.equal(matched.truncated, true, "3000 rows do not fit in one window");
  assert.equal(typeof matched.earlier_cursor, "string");

  // Everything the wait passed over can be read back from earlier_cursor.
  let readCursor = String(matched.earlier_cursor);
  let text = "";
  for (let i = 0; i < 50 && !text.includes("row-2999"); i++) {
    const read = await call("terminal.read", { cursor: readCursor, max_bytes: 65536 });
    assert.equal(read.ok, true, read.message);
    text += String(read.content ?? "");
    if (read.next_cursor === readCursor) break;
    readCursor = String(read.next_cursor);
  }
  assert.match(text, /row-1\r?\n/);
  assert.match(text, /row-1500\r?\n/);

  // The next wait continues after the match rather than rereading it.
  const next = await call("terminal.wait", { cursor: String(matched.next_cursor), pattern: "END_2", timeout_ms: 1000 });
  assert.equal(next.code, ReasonCode.WAIT_TIMEOUT);
});

test("inspect's history_cursor reads from the oldest retained output; next_cursor only what comes after", async () => {
  const terminal = await create("history");
  await send(terminal, "echo FIRST_$((3+4))");
  const deadline = Date.now() + 10000;
  let inspected = await call("terminal.inspect", { id: terminal.id });
  while (!String(inspected.recent_output_plain ?? "").includes("FIRST_7") && Date.now() < deadline) {
    await sleep(100);
    inspected = await call("terminal.inspect", { id: terminal.id });
  }
  const history = await call("terminal.read", { cursor: String(inspected.history_cursor), max_bytes: 65536 });
  assert.equal(history.ok, true, history.message);
  assert.match(String(history.content), /FIRST_7/, "history_cursor must reach output already on screen");
  const fresh = await call("terminal.read", { cursor: String(inspected.next_cursor), max_bytes: 65536 });
  assert.doesNotMatch(String(fresh.content ?? ""), /FIRST_7/, "next_cursor starts after the snapshot");
});

test("wait for exit also returns when the terminal is LOST", { timeout: 40000 }, async () => {
  const terminal = await create("lost");
  const meta = readWorkerMeta(terminal.id);
  assert.ok(meta?.pid, "worker metadata must name the worker");
  const ptyPid = meta.ptyPid;
  // A SIGKILLed worker never writes an exit record, so the terminal ends LOST.
  process.kill(meta.pid, "SIGKILL");
  if (ptyPid) { try { process.kill(ptyPid, "SIGKILL"); } catch { /* already gone */ } }
  const deadline = Date.now() + 25000;
  let result: Result | undefined;
  while (Date.now() < deadline) {
    result = await call("terminal.wait", { id: terminal.id, exit: true, timeout_ms: 5000 });
    if (result.ok) break;
  }
  assert.equal(result?.ok, true, `wait(exit) must end: ${JSON.stringify(result)}`);
  assert.equal(result!.reason, "lost");
  assert.equal(result!.status, "LOST");
});
