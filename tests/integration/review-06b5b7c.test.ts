import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-review-"));
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
let daemon: DaemonProcess | undefined;
let client: InstanceType<typeof DaemonClient> | undefined;
afterEach(async () => { client?.close(); if (daemon) await stopDaemon(daemon); daemon = undefined; });
after(() => fs.rmSync(home, { recursive: true, force: true }));

async function setup(command: string) {
  daemon = await startDaemon(home);
  client = new DaemonClient();
  const created = await client.request<any>("terminal.create", { name: randomUUID(), project_root: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal.id as string;
  const started = await client.request<any>("terminal.run", { id, generation: 1, command, operation_id: randomUUID(), project_root: home });
  assert.equal(started.ok, true, started.message);
  return { id, run: started.run, call: (method: string, params: object) => client!.request<any>(method, { ...params, project_root: home }) };
}

test("native PTY backpressure refuses excess input without growing the queue", { timeout: 30000 }, async () => {
  const marker = `BLOCKED_${randomUUID()}`;
  const h = await setup(`stty -echo -icanon; printf '%s\\n' '${marker}'; sleep 60`);
  const ready = await h.call("terminal.wait", { cursor: `tb1:${h.id}:1:1`, pattern: marker, timeout_ms: 10000 });
  assert.equal(ready.ok, true, ready.message);
  let refused = false;
  let queued = false;
  for (let i = 0; i < 40; i++) {
    const reply = await h.call("terminal.send", { id: h.id, generation: 1, text: "x".repeat(65536), submit: false });
    if (!reply.ok) { assert.equal(reply.code, "RESOURCE_EXHAUSTED", reply.message); refused = true; break; }
    queued ||= /queued/i.test(reply.message);
  }
  assert.ok(refused, "a non-reading consumer must eventually apply backpressure");
  assert.ok(queued, "queued writes must be described as queued");
  const diagnostics = await h.call("terminal.diagnostics", {});
  const worker = diagnostics.terminals.find((terminal: any) => terminal.id === h.id).worker;
  assert.ok(worker.pending_input_bytes > 0 && worker.pending_input_bytes <= 1024 * 1024, JSON.stringify(worker));
});

test("native live and history plain pages discard split OSC payloads", { timeout: 30000 }, async () => {
  const hidden = `HIDDEN_${randomUUID()}`;
  const h = await setup(`printf '\\033]0;${hidden}\\007VISIBLE\\033[31m_TEXT\\033[0m\\n'`);
  const done = await h.call("terminal.wait_run", { run_id: h.run.run_id, timeout_ms: 10000 });
  assert.equal(done.run?.status, "COMPLETED", JSON.stringify(done));
  await h.call("terminal.stop", { id: h.id, generation: 1, force: true });
  for (const historical of [false, true]) {
    let cursor = historical ? `tbh1:${h.id}:1:1:0` : `tb1:${h.id}:1:1`;
    let content = "";
    for (let pages = 0; pages < 1000; pages++) {
      const reply = await h.call(historical ? "terminal.history_read" : "terminal.read", { cursor, format: "plain", max_bytes: 7, max_lines: 100 });
      assert.equal(reply.ok, true, reply.message);
      content += reply.content;
      cursor = reply.next_cursor;
      if (!reply.truncated) break;
      assert.ok(pages < 999, "pagination must finish");
    }
    assert.ok(content.includes("VISIBLE_TEXT"), content);
    assert.ok(!content.includes(hidden), content);
    assert.ok(!/[\x1b\x07]/.test(content), content);
  }
});
