import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-worker-protocol-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DIAGNOSTICS = "off";

const {
  checkWorkerProtocol,
  resolveWorkerConfig,
  WorkerProtocolError,
  WorkerProtocolVersionError,
  WORKER_PROTOCOL_VERSION
} = await import("../../packages/worker-protocol/index.js");
const { DEFAULT_CONFIG } = await import("../../packages/config/index.js");
const { MAX_SCREEN_HISTORY_LINES } = await import("../../packages/protocol/constants.js");
const { StrictWorkerSchemas, WorkerSchemas } = await import("../../packages/worker-protocol/index.js");
const { readOrCreateToken } = await import("../../packages/auth/index.js");
const { encodeFrame, FrameParser } = await import("../../packages/protocol/index.js");
const { WorkerClient } = await import("../../apps/daemon/worker-client.js");
const { mixedWorkerBuild } = await import("../../apps/daemon/features.js");
const { RUNTIME } = await import("../../packages/protocol/runtime.js");

// macOS caps a socket path at 104 bytes; the per-user tmpdir alone uses most of that.
const sockets = process.platform === "win32" ? home : fs.mkdtempSync(path.join("/tmp", "tbwp-"));

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(sockets, { recursive: true, force: true });
});

const ping = { ok: true, pid: 10, worker_started_at: 1, generation: 1, durable_seq: 0, keep_awake: false, command_runs: true, degraded: false, exited: null } as const;

test("a worker without protocol_version is protocol 1 and still adoptable", () => {
  const legacy = checkWorkerProtocol(ping);
  assert.equal(legacy.version, 1);
  assert.equal(legacy.capabilities.size, 0);
  const current = checkWorkerProtocol({ ...ping, protocol_version: WORKER_PROTOCOL_VERSION, capabilities: ["config.update"], worker_impl: "rust", worker_build_id: "abc" });
  assert.deepEqual([current.version, current.impl, current.buildId, current.capabilities.has("config.update")], [WORKER_PROTOCOL_VERSION, "rust", "abc", true]);
});

test("a worker newer than this daemon is refused rather than half-driven", () => {
  assert.throws(() => checkWorkerProtocol({ ...ping, protocol_version: WORKER_PROTOCOL_VERSION + 1 }), WorkerProtocolVersionError);
  assert.throws(() => checkWorkerProtocol({ ...ping, protocol_version: 0 }), WorkerProtocolVersionError);
});

test("resolved worker config matches what workers used to compute from config.json", () => {
  const MiB = 1024 * 1024;
  const config = resolveWorkerConfig(DEFAULT_CONFIG);
  assert.equal(config.max_memory_bytes, 4 * MiB);
  assert.equal(config.retention_max_disk_bytes, Math.floor((200 * MiB) / 24));
  assert.equal(config.max_segment_bytes, Math.floor(Math.max(256, Math.min(4 * MiB, (200 * MiB) / 24 / 4))));
  assert.equal(config.retention_max_age_ms, 2 * 24 * 60 * 60 * 1000);
  assert.equal(config.scrollback_lines, 1000);
  assert.equal(config.checkpoint_interval_ms, 2000);
  assert.deepEqual(config.allowed_shells, DEFAULT_CONFIG.security.allowed_shells);
  const deep = resolveWorkerConfig({ ...DEFAULT_CONFIG, terminal: { ...DEFAULT_CONFIG.terminal, scrollback_lines: 20000 } });
  assert.equal(deep.scrollback_lines, MAX_SCREEN_HISTORY_LINES, "both workers keep the same capped screen history");
  const tiny = resolveWorkerConfig({ ...DEFAULT_CONFIG, retention: { max_memory_mb_per_terminal: 1, max_disk_mb_total: 0.0001, max_age_days: 1 }, terminal: { ...DEFAULT_CONFIG.terminal, max_total: 1024 } });
  assert.equal(tiny.max_segment_bytes, 256, "segments never shrink below 256 bytes");
  assert.ok(tiny.retention_max_disk_bytes >= 1);
});

test("a native worker from a rebuilt binary counts as a mixed build", () => {
  const runtime = { build_id: RUNTIME.build_id, worker_impl: "rust", worker_build_id: "old" };
  assert.equal(mixedWorkerBuild({ runtime }, "old"), false);
  assert.equal(mixedWorkerBuild({ runtime }, "new"), true);
  assert.equal(mixedWorkerBuild({ runtime }, null), false, "no binary to compare against");
  assert.equal(mixedWorkerBuild({ runtime: { build_id: "another-daemon" } }, null), true);
  assert.equal(mixedWorkerBuild({ runtime: { build_id: RUNTIME.build_id, worker_impl: "node", worker_build_id: RUNTIME.build_id } }, "new"), false);
  assert.equal(mixedWorkerBuild(null, "new"), false);
});

/** A worker socket that answers every request with `result` and first pushes `notes`. */
async function fakeWorker(result: unknown, notes: unknown[]): Promise<{ pipe: string; close(): void }> {
  const pipe = path.join(sockets, `${Math.random().toString(16).slice(2, 10)}.sock`);
  const server = net.createServer((socket) => {
    const parser = new FrameParser();
    socket.on("data", (chunk) => {
      for (const message of parser.push(chunk) as Array<{ id?: number }>) {
        for (const note of notes) socket.write(encodeFrame(note));
        if (message.id !== undefined) socket.write(encodeFrame({ jsonrpc: "2.0", id: message.id, result }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(pipe, resolve));
  return { pipe, close: () => server.close() };
}

const posix = { skip: process.platform === "win32" ? "unix sockets" : false };

test("a reply that breaks the contract fails the call and names the field", posix, async () => {
  readOrCreateToken();
  const worker = await fakeWorker({ ok: true, cols: "90", rows: 25 }, []);
  const client = new WorkerClient(worker.pipe);
  try {
    await assert.rejects(client.call("resize", { cols: 90, rows: 25 }, 2000), (error: unknown) => {
      assert.ok(error instanceof WorkerProtocolError);
      assert.equal(error.direction, "result");
      assert.match(error.message, /cols/);
      return true;
    });
    await assert.rejects(client.call("resize", { cols: -1, rows: 25 }, 2000), (error: unknown) => error instanceof WorkerProtocolError && error.direction === "params");
  } finally {
    client.close();
    worker.close();
  }
});

test("notifications that break the contract are dropped; valid ones are delivered typed", posix, async () => {
  readOrCreateToken();
  const worker = await fakeWorker({ ok: true }, [
    { jsonrpc: "2.0", method: "terminal.seq", params: { id: "t", generation: 1, seq: "7" } },
    { jsonrpc: "2.0", method: "terminal.surprise", params: {} },
    { jsonrpc: "2.0", method: "terminal.seq", params: { id: "t", generation: 1, seq: 8 } }
  ]);
  const client = new WorkerClient(worker.pipe);
  const received: unknown[] = [];
  client.onNotification = (note) => received.push(note);
  try {
    await client.call("subscribe", {}, 2000);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(received, [{ method: "terminal.seq", params: { id: "t", generation: 1, seq: 8 } }]);
  } finally {
    client.close();
    worker.close();
  }
});

test("index timestamps: writers owe integers, readers accept what older builds wrote", () => {
  const index = { oldestSeq: 1, latestSeq: 2, segments: [{ file: "segment-000001.tblog", firstSeq: 1, lastSeq: 2, bytes: 40, createdAt: 1726000000000.25, lastWriteAt: 1726000000001.5 }] };
  assert.equal(StrictWorkerSchemas.disk.index.safeParse(index).success, false, "a fractional mtime breaks the contract for a writer");
  assert.equal(WorkerSchemas.disk.index.safeParse(index).success, true, "the daemon still reads an index a previous build rebuilt");
  const integral = { ...index, segments: [{ ...index.segments[0]!, createdAt: 1726000000000, lastWriteAt: 1726000000001 }] };
  assert.equal(StrictWorkerSchemas.disk.index.safeParse(integral).success, true);
});

test("worker result codes are a closed set under the strict schemas", () => {
  assert.equal(StrictWorkerSchemas.methods.send.result.safeParse({ ok: false, code: "TERMINAL_EXITED", message: "gone" }).success, true);
  assert.equal(StrictWorkerSchemas.methods.send.result.safeParse({ ok: false, code: "SOMETHING_NEW", message: "?" }).success, false);
  assert.equal(WorkerSchemas.methods.send.result.safeParse({ ok: false, code: "SOMETHING_NEW", message: "?" }).success, true, "a newer worker's code still reaches the daemon");
});
