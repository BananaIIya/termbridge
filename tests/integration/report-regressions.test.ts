import "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-report-integration-"));
process.env.TERMBRIDGE_HOME = home;
const { joinedOutput } = await import("../helpers/shell.js");
const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { decodeCursor } = await import("../../packages/protocol/index.js");
const { OutputStore } = await import("../helpers/reference/output-store.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Row = { id: string; name?: string; status?: string; generation?: number; reachable?: boolean; connectivity?: string; latest_seq?: number };
type Created = { terminal?: { id: string; generation: number }; reused?: boolean };

let daemon: DaemonProcess;
const client = new DaemonClient();

before(async () => { daemon = await startDaemon(home); });
after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until<T>(probe: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    last = await probe();
    if (last) return last as T;
    await sleep(100);
  }
  assert.fail(`timed out waiting for ${what}; last: ${JSON.stringify(last)}`);
}
async function row(id: string): Promise<Row | null> {
  const listed = await client.request<{ terminals?: Row[] }>("terminal.list", { project_root: home });
  return (listed.terminals ?? []).find(entry => entry.id === id) ?? null;
}
async function attachClients(id: string): Promise<number> {
  const diagnostics = await client.request<{ terminals?: Array<{ id: string; attach_clients?: number }> }>("terminal.diagnostics", { project_root: home });
  assert.equal(diagnostics.ok, true, diagnostics.message);
  return (diagnostics.terminals ?? []).find(entry => entry.id === id)?.attach_clients ?? 0;
}
async function create(name: string): Promise<{ id: string; generation: number }> {
  const created = await client.request<Created>("terminal.create", { name, project_root: home });
  assert.equal(created.ok, true, created.message);
  return created.terminal!;
}
async function waitForOutput(id: string, marker: string, timeoutMs = 15000): Promise<void> {
  await until(async () => {
    const inspected = await client.request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
    return String(inspected.recent_output_plain || "").includes(marker);
  }, `output ${marker}`, timeoutMs);
}

test("F01 same-name create preserves a live worker whose ping times out", { skip: process.platform === "win32", timeout: 120000 }, async () => {
  const { id } = await create("paused-create");
  const meta = readWorkerMeta(id)!;
  process.kill(meta.pid, "SIGSTOP");
  try {
    // Three missed heartbeats: the daemon drops the connection but the worker still exists.
    await until(async () => { const r = await row(id); return r && r.reachable === false; }, "the daemon to lose the paused worker", 30000);
    const repeated = await client.request<Created>("terminal.create", { name: "paused-create", project_root: home }, 30000);
    assert.equal(repeated.ok, false, JSON.stringify(repeated));
    assert.equal(repeated.code, "WORKER_UNREACHABLE");
    assert.equal(repeated.reused, true);
    assert.equal(processExists(meta.pid), true); assert.equal(processExists(meta.ptyPid!), true);
    assert.equal(readWorkerMeta(id)!.pid, meta.pid);
    const paused = await row(id);
    assert.equal(paused?.generation, 1); assert.notEqual(paused?.status, "LOST");
  } finally { process.kill(meta.pid, "SIGCONT"); }
  const recovered = await until(async () => { const r = await row(id); return r && r.reachable === true ? r : null; }, "the paused worker to be re-adopted", 30000);
  assert.equal(recovered.generation, 1);
  assert.equal(readWorkerMeta(id)!.pid, meta.pid);
  await client.request("terminal.stop", { id, generation: 1, force: true, project_root: home });
  assert.equal((await client.request("terminal.delete", { id, generation: 1, project_root: home })).ok, true);
});

test("F22 missing or stale delete generations preserve the replacement terminal", { timeout: 60000 }, async () => {
  const { id } = await create("generation-delete");
  assert.equal((await client.request("terminal.stop", { id, generation: 1, force: true, project_root: home })).ok, true);
  await until(async () => (await row(id))?.status === "EXITED", "the first generation to exit", 10000);
  const second = await client.request<Created>("terminal.create", { name: "generation-delete", project_root: home });
  assert.equal(second.ok, true, second.message);
  assert.equal(second.terminal!.id, id); assert.equal(second.terminal!.generation, 2);
  assert.equal((await client.request("terminal.delete", { id, generation: 1, project_root: home })).code, "GENERATION_MISMATCH");
  // NaN cannot travel over JSON; a non-numeric string and an omitted generation are the wire-level equivalents.
  assert.equal((await client.request("terminal.delete", { id, generation: "not-a-number", project_root: home })).code, "INVALID_ARGUMENT");
  assert.equal((await client.request("terminal.delete", { id, project_root: home })).code, "INVALID_ARGUMENT");
  const kept = await row(id);
  assert.equal(kept?.generation, 2); assert.equal(processExists(readWorkerMeta(id)!.pid), true);
  assert.equal((await client.request("terminal.delete", { id, generation: 2, keep_logs: true, project_root: home })).ok, true);
});

test("F17 concurrent attach on one connection keeps a single listener and disconnect leaves none", { timeout: 60000 }, async () => {
  const { id } = await create("pending-attach");
  const session = new IpcSession(); await session.connect();
  try {
    const one = session.request("terminal.attach", { id, generation: 1, project_root: home }).catch(() => null);
    const two = session.request("terminal.attach", { id, generation: 1, project_root: home }).catch(() => null);
    await Promise.all([one, two]);
    // Attach is per connection: the second attach replaces the first.
    await until(async () => (await attachClients(id)) === 1, "one attach listener", 10000);
    session.close();
    await until(async () => (await attachClients(id)) === 0, "no attach listeners after disconnect", 10000);
    await sleep(300); assert.equal(await attachClients(id), 0);
  } finally { session.close(); }
  await client.request("terminal.stop", { id, generation: 1, force: true, project_root: home });
  assert.equal((await client.request("terminal.delete", { id, generation: 1, project_root: home })).ok, true);
});

test("F05 shutdown waits for the worker to drain and confirms exit before removing metadata", { timeout: 60000 }, async () => {
  const { id } = await create("shutdown-drain");
  const meta = readWorkerMeta(id)!;
  await client.request("terminal.send", { id, generation: 1, text: joinedOutput("drain-", "ready"), submit: true, project_root: home });
  await waitForOutput(id, "drain-ready");
  // The tail is submitted and the delete follows immediately: the worker must
  // drain it into the journal before it confirms its own exit.
  const sent = await client.request("terminal.send", { id, generation: 1, text: joinedOutput("shutdown-tail-", "saved"), submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  const result = await client.request<{ shutdown_forced?: boolean; output_complete?: boolean | null }>("terminal.delete", { id, generation: 1, keep_logs: true, project_root: home });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.shutdown_forced, false); assert.equal(result.output_complete, true);
  assert.equal(processExists(meta.pid), false); assert.equal(readWorkerMeta(id), null);
  const history = await client.request<{ deleted?: boolean }>("terminal.history", { id, project_root: home });
  assert.equal(history.ok, true, history.message); assert.equal(history.deleted, true);
  assert.equal(await row(id), null);
  const store = OutputStore.open(id, 1);
  assert.ok(store, "retained logs must stay readable");
  try {
    const read = store.read({ fromSeq: 1, maxBytes: 64 * 1024, maxLines: 1000 });
    assert.match(read.events.map(event => event.bytes.toString("utf8")).join(""), /shutdown-tail-saved/);
  } finally { store.close(); }
});

test("F18 serialized event pages honor the content budget and resume within a record", { timeout: 60000 }, async () => {
  const { id } = await create("event-budget");
  const unit = "你🙂\"\\";
  const repeat = 300;
  // Build the payload in the shell and emit it in one write so a single
  // journal record spans several pages (single quotes keep " and \ literal).
  const command = `s='${unit}'; out=''; for i in $(seq 1 ${repeat}); do out="$out$s"; done; printf '%s\\n' "$out"; ${joinedOutput("budget-", "done")}`;
  const sent = await client.request("terminal.send", { id, generation: 1, text: command, submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  await waitForOutput(id, "budget-done");
  const reference = await client.request<{ content?: string; truncated?: boolean }>("terminal.read", { cursor: `tb1:${id}:1:1`, format: "events", max_bytes: 1048576, max_lines: 100000, project_root: home });
  assert.equal(reference.ok, true, reference.message);
  assert.equal(reference.truncated, false);
  const expected = (JSON.parse(reference.content!) as Array<{ text: string }>).map(event => event.text).join("");
  assert.ok(expected.includes(unit.repeat(repeat)), "the multi-byte payload must be in the journal");
  const maxBytes = 101;
  let cursor = `tb1:${id}:1:1`, reconstructed = "", pages = 0;
  for (; pages < 100000; pages++) {
    const page = await client.request<{ content?: string; next_cursor?: string; truncated?: boolean }>("terminal.read", { cursor, format: "events", max_bytes: maxBytes, max_lines: 100, project_root: home });
    assert.equal(page.ok, true, page.message);
    assert.ok(Buffer.byteLength(page.content!) <= maxBytes, `page ${pages} is ${Buffer.byteLength(page.content!)} bytes`);
    reconstructed += (JSON.parse(page.content!) as Array<{ text: string }>).map(event => event.text).join("");
    assert.ok(decodeCursor(page.next_cursor!), `next_cursor ${page.next_cursor} must decode`);
    cursor = page.next_cursor!;
    if (!page.truncated) break;
  }
  assert.ok(pages > 1, "the payload must span several pages");
  assert.equal(reconstructed, expected);
  const tiny = await client.request<{ required_bytes?: number }>("terminal.read", { cursor: `tb1:${id}:1:1`, format: "events", max_bytes: 1, max_lines: 100, project_root: home });
  assert.equal(tiny.ok, false); assert.equal(tiny.code, "READ_LIMIT_TOO_SMALL");
  await client.request("terminal.stop", { id, generation: 1, force: true, project_root: home });
  assert.equal((await client.request("terminal.delete", { id, generation: 1, project_root: home })).ok, true);
});
