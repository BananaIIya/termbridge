import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-worker-protocol-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DIAGNOSTICS = "off";

const {
  checkWorkerProtocol,
  resolveWorkerConfig,
  WorkerProtocolVersionError,
  WORKER_PROTOCOL_VERSION
} = await import("../../packages/worker-protocol/index.js");
const { DEFAULT_CONFIG } = await import("../../packages/config/index.js");
const { MAX_SCREEN_HISTORY_LINES } = await import("../../packages/protocol/constants.js");
const { StrictWorkerSchemas, WorkerSchemas } = await import("../../packages/worker-protocol/index.js");

after(() => {
  fs.rmSync(home, { recursive: true, force: true });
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
