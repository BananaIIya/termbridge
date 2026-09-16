import "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-report-integration-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { IpcSession } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { pipeNameForUser } = await import("../../packages/state-paths/index.js");
const { encodeCursor } = await import("../../packages/protocol/index.js");
const { applySnapshotRaw, nativeSeq } = await import("../../packages/native-console/index.js");
const { formatRead } = await import("../../apps/daemon/read-format.js");
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
after(() => fs.rmSync(home, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate() && Date.now() < deadline) await sleep(10);
  assert.ok(predicate());
}
function harness() {
  const registry = new Registry(path.join(home, randomUUID() + ".sqlite")), sessions = new SessionManager(registry);
  cleanup.push(async () => { await sessions.disposeAll(); registry.close(); });
  return { registry, sessions };
}

test("F01 same-name create preserves a live worker whose ping times out", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const { registry, sessions } = harness();
  const original = await sessions.create({ name: "paused-create", projectRoot: home });
  assert.equal(original.ok, true);
  const id = original.terminal!.id, meta = readWorkerMeta(id)!;
  clearInterval(sessions.workers.heartbeat); sessions.disconnectAll();
  process.kill(meta.pid, "SIGSTOP");
  try {
    const repeated = await sessions.create({ name: "paused-create", projectRoot: home });
    assert.equal(repeated.ok, false); assert.equal(repeated.code, "WORKER_UNREACHABLE");
    assert.equal(processExists(meta.pid), true); assert.equal(processExists(meta.ptyPid!), true);
    assert.equal(readWorkerMeta(id)!.pid, meta.pid); assert.equal(registry.get(id)!.generation, 1);
  } finally { process.kill(meta.pid, "SIGCONT"); }
  assert.equal(await sessions.recover(), 1);
});

test("F22 missing or stale delete generations preserve the replacement terminal", async () => {
  const { registry, sessions } = harness();
  const first = await sessions.create({ name: "generation-delete", projectRoot: home });
  const id = first.terminal!.id;
  assert.equal((await sessions.stop({ id, generation: 1, force: true, projectRoot: home })).ok, true);
  const second = await sessions.create({ name: "generation-delete", projectRoot: home });
  assert.equal(second.terminal!.generation, 2);
  assert.equal((await sessions.delete({ id, generation: 1, projectRoot: home })).code, "GENERATION_MISMATCH");
  assert.equal((await sessions.delete({ id, generation: NaN, projectRoot: home })).code, "INVALID_ARGUMENT");
  assert.equal((await sessions.delete({ id, generation: undefined as any, projectRoot: home })).code, "INVALID_ARGUMENT");
  assert.equal(registry.get(id)!.generation, 2); assert.equal(processExists(readWorkerMeta(id)!.pid), true);
  assert.equal((await sessions.delete({ id, generation: 2, projectRoot: home, keepLogs: true })).ok, true);
});

test("F22 a delayed force-stop ACK cannot target a replacement generation", async () => {
  const { registry, sessions } = harness();
  const created = await sessions.create({ name: "stop-generation-race", projectRoot: home });
  const id = created.terminal!.id, live = sessions.workers.live.get(id) as any, request = live.worker.request.bind(live.worker);
  let release!: () => void, acknowledged = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  live.worker.request = async (method: string, ...args: unknown[]) => {
    const result = await request(method, ...args);
    if (method === "stop") { acknowledged = true; await gate; }
    return result;
  };
  const stopped = sessions.stop({ id, generation: 1, force: true, projectRoot: home });
  cleanup.push(async () => { release(); await stopped; });
  await until(() => acknowledged && registry.get(id)?.status === "EXITED");
  let recreated = false;
  const replacement = sessions.create({ name: "stop-generation-race", projectRoot: home }).then(result => { recreated = true; return result; });
  await sleep(50);
  assert.equal(recreated, false); assert.equal(registry.get(id)?.generation, 1);
  release(); assert.equal((await stopped).ok, true);
  const second = await replacement;
  assert.equal(second.terminal?.generation, 2);
  assert.equal(processExists(readWorkerMeta(id)!.pid), true);
});

test("F17 disconnect during inspect and concurrent attach leave no listeners", async () => {
  const { registry, sessions } = harness();
  const created = await sessions.create({ name: "pending-attach", projectRoot: home });
  const id = created.terminal!.id, live = sessions.workers.live.get(id) as any;
  const original = live.worker.request.bind(live.worker);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  live.worker.request = async (method: string, ...args: unknown[]) => { if (method === "inspect") await gate; return original(method, ...args); };
  const ipc = new IpcServer(registry, sessions); await ipc.listen(pipeNameForUser());
  const client = new IpcSession(); await client.connect();
  cleanup.push(async () => { release(); client.close(); await ipc.close(); });
  const one = client.request("terminal.attach", { id, generation: 1, project_root: home }).catch(() => null);
  const two = client.request("terminal.attach", { id, generation: 1, project_root: home }).catch(() => null);
  // The attach count is the terminal's listener set.
  const attached = () => (sessions as any).attachListeners.get(id)?.size ?? 0;
  await until(() => attached() === 1);
  client.close();
  await until(() => attached() === 0);
  release(); await Promise.all([one, two]);
  await sleep(30); assert.equal(attached(), 0);
});

test("F05 shutdown waits for the worker to drain and confirms exit before removing metadata", async () => {
  const { registry, sessions } = harness();
  const created = await sessions.create({ name: "shutdown-drain", projectRoot: home });
  const id = created.terminal!.id, meta = readWorkerMeta(id)!;
  const live = sessions.workers.live.get(id) as any, request = live.worker.request.bind(live.worker);
  const { joinedOutput } = await import("../helpers/shell.js");
  const { OutputStore } = await import("../../packages/output-store/index.js");
  // The client sees acceptance immediately; finalization deliberately starts later.
  live.worker.request = async (method: string, ...args: unknown[]) => {
    if (method !== "shutdown") return request(method, ...args);
    await request("send", { text: joinedOutput("shutdown-tail-", "saved"), submit: true });
    setTimeout(() => { void request("shutdown", {}).catch(() => {}); }, 200);
    return { ok: true };
  };
  const started = Date.now();
  const result = await sessions.delete({ id, generation: 1, projectRoot: home, keepLogs: true });
  assert.equal(result.ok, true); assert.ok(Date.now() - started >= 200);
  assert.equal(result.shutdown_forced, false); assert.equal(result.output_complete, true);
  assert.equal(processExists(meta.pid), false); assert.equal(readWorkerMeta(id), null);
  assert.equal(registry.get(id)?.status, "DELETED");
  const store = new OutputStore({ terminalId: id, generation: 1, writable: false, hydrate: false });
  try {
    const read = store.read({ fromSeq: 1, maxBytes: 64 * 1024, maxLines: 1000 });
    assert.match(read.events.map(event => event.bytes.toString("utf8")).join(""), /shutdown-tail-saved/);
  } finally { store.close(); }
});

test("F18 native snapshot reads respect bytes and lines and continue without losing Unicode", async () => {
  const { sessions } = harness();
  const native = applySnapshotRaw(JSON.stringify([{ pid: 77777, cwd: home, rows: 2, buffer: ["你好🙂".repeat(200), "second line"] }]))[0]!;
  const seq = nativeSeq(native);
  let from = seq === 1 ? 2 : 1, offset = 0, result = "";
  for (let page = 0; page < 100; page++) {
    const read = sessions.native.readTerminal(native, "plain", from, offset, 31, 1) as any;
    assert.equal(read.ok, true, read.message); assert.ok(Buffer.byteLength(read.content) <= 31);
    assert.doesNotMatch(read.content, /\uFFFD/); result += read.content;
    const cursor = read.next_cursor.split(":"); from = Number(cursor[3]); offset = Number(cursor[4] ?? 0);
    if (!offset) break;
  }
  assert.equal(result, native.screen_text.trimEnd());
  const oldCursor = encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq + 1, byteOffset: 1 });
  assert.ok(oldCursor);
  assert.equal(sessions.native.readTerminal(native, "plain", seq + 1, 1, 31, 1).code, "OUTPUT_GAP");
});

test("F18 serialized event pages honor the content budget and resume within a record", async () => {
  const { sessions } = harness();
  const { OutputStore } = await import("../../packages/output-store/index.js");
  const { decodeCursor } = await import("../../packages/protocol/index.js");
  const store = new OutputStore({ terminalId: randomUUID(), generation: 1 });
  const expected = "你🙂\n\"\\".repeat(1000);
  await store.appendAsync(Buffer.from(expected));
  let fromSeq = 1, fromOffset = 0, reconstructed = "";
  try {
    for (let page = 0; page < 1000; page++) {
      const limits = { maxBytes: 101, maxLines: 100, fromSeq, fromOffset };
      const result = formatRead({ id: "event-budget", generation: 1 }, "events", store.read(limits), limits) as any;
      assert.equal(result.ok, true, result.message);
      assert.ok(Buffer.byteLength(result.content) <= limits.maxBytes);
      reconstructed += JSON.parse(result.content).map((event: any) => event.text).join("");
      const next = decodeCursor(result.next_cursor)!; fromSeq = next.nextSeq; fromOffset = next.byteOffset ?? 0;
      if (!result.truncated) break;
    }
    assert.equal(reconstructed, expected);
    const limits = { maxBytes: 1, maxLines: 100, fromSeq: 1, fromOffset: 0 };
    const tiny = formatRead({ id: "event-budget", generation: 1 }, "events", store.read(limits), limits) as any;
    assert.equal(tiny.code, "READ_LIMIT_TOO_SMALL");
  } finally { await store.closeAsync(); }
});

test("F12 a unique cwd transcript remains a candidate and never replaces native output", async () => {
  const { sessions } = harness();
  const previous = process.env.KIMI_CODE_HOME;
  const kimi = path.join(home, "kimi-candidate"), session = path.join(kimi, "sessions", "wd_fixture", "session_unique");
  fs.mkdirSync(path.join(session, "agents", "main"), { recursive: true });
  fs.writeFileSync(path.join(session, "state.json"), JSON.stringify({ id: "session_unique", cwd: home, title: "candidate" }));
  fs.writeFileSync(path.join(session, "agents", "main", "wire.jsonl"), JSON.stringify({ type: "turn.prompt", origin: { kind: "user" }, input: [{ type: "text", text: "UNVERIFIED_CONVERSATION" }] }));
  process.env.KIMI_CODE_HOME = kimi;
  try {
    const native = applySnapshotRaw(JSON.stringify([{ pid: 77778, cwd: home, childName: "kimi.exe", buffer: ["ACTUAL_CONSOLE"] }]))[0]!;
    native.name = "kimi";
    const inspected = sessions.native.inspectTerminal(native, home) as any;
    assert.equal(inspected.transcript, null);
    assert.equal(inspected.transcript_candidate?.association, "unverified_cwd_match");
    assert.match(inspected.recent_output, /ACTUAL_CONSOLE/);
    assert.doesNotMatch(inspected.recent_output, /UNVERIFIED_CONVERSATION/);
  } finally {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME; else process.env.KIMI_CODE_HOME = previous;
  }
});
