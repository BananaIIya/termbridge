import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
  assertInstructionsBudget,
  clampReadBytes,
  clampReadLines,
  clampSearchHits,
  compileUserRegex,
  decodeCursor,
  encodeCursor,
  encodeFrame,
  FrameParser,
  HEARTBEAT_MISS_LIMIT,
  invalidInputText,
  isUnsafeRegex,
  MAX_INPUT_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  MAX_SEARCH_HITS,
  MCP_INSTRUCTIONS,
  ReasonCode,
  failResult,
  recordHeartbeatResult,
  SequencedOutputWriter,
  stripAnsi
} from "../../packages/protocol/index.js";
import { claimPasteCommand, daemonLaunch } from "../../packages/entrypoints/index.js";

test("RESOURCE_EXHAUSTED is a public reason code for inflight and OS resource failures", () => {
  assert.equal(ReasonCode.RESOURCE_EXHAUSTED, "RESOURCE_EXHAUSTED");
  const result = failResult(ReasonCode.RESOURCE_EXHAUSTED, "too many in-flight requests");
  assert.equal(result.ok, false);
  assert.equal(result.code, "RESOURCE_EXHAUSTED");
});

test("cursor round-trips", () => {
  const encoded = encodeCursor({ terminalId: "abc-123", generation: 2, nextSeq: 40 });
  assert.equal(encoded, "tb1:abc-123:2:40");
  assert.deepEqual(decodeCursor(encoded), { terminalId: "abc-123", generation: 2, nextSeq: 40 });
});

test("invalid cursors are rejected", () => {
  assert.equal(decodeCursor("nope"), null);
  assert.equal(decodeCursor("tb1:id:0:1"), null);
  assert.equal(decodeCursor("tb1:id:1:no"), null);
});

test("invalidInputText rejects empty, NUL and oversize payloads", () => {
  assert.equal(invalidInputText(""), "text is empty");
  assert.equal(invalidInputText("", { allowEmpty: true }), null);
  assert.match(invalidInputText("a\0b") || "", /NUL/);
  assert.equal(invalidInputText("中文😀"), null);
  assert.match(invalidInputText("x".repeat(MAX_INPUT_BYTES + 1)) || "", /exceeds/);
  assert.equal(invalidInputText("x".repeat(MAX_INPUT_BYTES)), null);
});

test("instructions stay within 512 characters", () => {
  assert.ok(MCP_INSTRUCTIONS.length <= 512, MCP_INSTRUCTIONS.length.toString());
  assert.doesNotThrow(() => assertInstructionsBudget());
  assert.match(MCP_INSTRUCTIONS, /additive/i);
  assert.match(MCP_INSTRUCTIONS, /no native tab capture/i);
  assert.match(MCP_INSTRUCTIONS, /read-only/i);
  assert.doesNotMatch(MCP_INSTRUCTIONS, /Windows native tabs/);
  assert.match(MCP_INSTRUCTIONS, /codex_thread_list\/read/);
  assert.doesNotMatch(MCP_INSTRUCTIONS, /Do not use the built-in chat terminal/);
});

test("frame parser reassembles length-prefixed JSON", () => {
  const parser = new FrameParser();
  const frame = encodeFrame({ hello: "世界" });
  const first = frame.subarray(0, 3);
  const rest = frame.subarray(3);
  assert.deepEqual(parser.push(first), []);
  assert.deepEqual(parser.push(rest), [{ hello: "世界" }]);
});

test("sequenced writer records a gap for frames skipped under backpressure", () => {
  const events: string[] = [];
  const gaps: Array<{ fromSeq: number; toSeq: number }> = [];
  let drain: (() => void) | null = null;
  const socket = {
    destroyed: false,
    writableLength: 0,
    write(chunk: Buffer) {
      events.push(chunk.toString("utf8"));
      // First accepted write fills the socket so later frames are skipped.
      return false;
    },
    once(_event: "drain", listener: () => void) {
      drain = listener;
    },
    destroy() {
      this.destroyed = true;
    }
  };
  const writer = new SequencedOutputWriter(socket);
  writer.onGap = (gap) => gaps.push(gap);
  assert.equal(writer.write(encodeFrame({ n: 1 }), 1), "wrote");
  assert.equal(writer.write(encodeFrame({ n: 2 }), 2), "skipped");
  assert.equal(writer.write(encodeFrame({ n: 3 }), 3), "skipped");
  assert.equal(events.length, 1, "skipped frames must never be queued on the socket");
  assert.ok(drain);
  drain!();
  assert.deepEqual(gaps, [{ fromSeq: 2, toSeq: 3 }]);
});

test("sequenced writer reports seq jumps from upstream as gaps", () => {
  const written: string[] = [];
  let full = false;
  let drain: (() => void) | null = null;
  const socket = {
    destroyed: false,
    writableLength: 0,
    write(chunk: Buffer) { written.push(chunk.toString("utf8")); return !full; },
    once(_event: "drain", listener: () => void) { drain = listener; },
    destroy() { this.destroyed = true; }
  };
  const gaps: Array<{ fromSeq: number; toSeq: number }> = [];
  const writer = new SequencedOutputWriter(socket);
  writer.onGap = (gap) => gaps.push(gap);
  writer.write(encodeFrame({ n: 1 }), 1);
  writer.write(encodeFrame({ n: 4 }), 4);
  assert.deepEqual(gaps, [{ fromSeq: 2, toSeq: 3 }], "a jump is reported before the later frame");
  full = true;
  writer.write(encodeFrame({ n: 5 }), 5);
  writer.write(encodeFrame({ n: 8 }), 8);
  writer.write(encodeFrame({ n: 9 }), 9);
  assert.equal(gaps.length, 1, "while paused the jump joins the pending gap");
  full = false;
  drain!();
  assert.deepEqual(gaps[1], { fromSeq: 6, toSeq: 9 });
});

test("frame parser handles many small chunks without dropping frames", () => {
  const parser = new FrameParser();
  const frames = [encodeFrame({ n: 1 }), encodeFrame({ n: 2 }), encodeFrame({ n: 3 })];
  const joined = Buffer.concat(frames);
  const messages: unknown[] = [];
  for (let i = 0; i < joined.length; i += 2) {
    messages.push(...parser.push(joined.subarray(i, i + 2)));
  }
  assert.deepEqual(messages, [{ n: 1 }, { n: 2 }, { n: 3 }]);
});

test("unsafe regexes are rejected", () => {
  assert.equal(isUnsafeRegex("(a+)+"), true);
  assert.equal(isUnsafeRegex("ready"), false);
  assert.throws(() => compileUserRegex("(.*)*"));
  assert.doesNotThrow(() => compileUserRegex("wait-hit"));
});

test("stripAnsi removes CSI sequences", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m"), "red");
});

test("claim paste command includes the token", () => {
  const command = claimPasteCommand("abc123token");
  assert.match(command, /claim --token/);
  assert.match(command, /abc123token/);
});

test("read and search limits are clamped", () => {
  assert.equal(clampReadBytes(500 * 1024 * 1024), MAX_READ_BYTES);
  assert.equal(clampReadBytes(-10), 1);
  assert.equal(clampReadBytes("nope"), 32 * 1024);
  assert.equal(clampReadLines(1_000_000), MAX_READ_LINES);
  assert.equal(clampSearchHits(10_000), MAX_SEARCH_HITS);
  assert.equal(clampSearchHits(undefined), 20);
});

test("heartbeat requires consecutive misses before lost", () => {
  let misses = 0;
  for (let i = 1; i < HEARTBEAT_MISS_LIMIT; i += 1) {
    const result = recordHeartbeatResult(misses, false);
    misses = result.misses;
    assert.equal(result.declareLost, false);
  }
  const lost = recordHeartbeatResult(misses, false);
  assert.equal(lost.declareLost, true);
  assert.equal(recordHeartbeatResult(lost.misses, true).misses, 0);
});

test("cursor preserves event byte offsets and rejects malformed offsets", () => {
  const parts = { terminalId: "partial", generation: 1, nextSeq: 2, byteOffset: 10 };
  assert.deepEqual(decodeCursor(encodeCursor(parts)), parts);
  assert.equal(decodeCursor("tb1:x:1:1:-1"), null);
});

test("valid but catastrophic regex is stopped without blocking other work", async () => {
  const re = compileUserRegex("(a|aa)+$");
  const before = Date.now();
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  try { await assert.rejects(() => re.test("a".repeat(50000) + "!"), /budget/); }
  finally { clearInterval(timer); }
  assert.ok(Date.now() - before < 3000);
  assert.ok(ticks >= 3, "regex must leave the event loop responsive");
  assert.equal(await compileUserRegex("^ready-\\d+$").test("ready-42"), true);
  // Same pattern that used to fail at the 1 MiB / 4096-line API cap under a 100ms fuse.
  const heavy = compileUserRegex(".*NOPE.*NOPE");
  const lines = Array.from({ length: 4096 }, () => "a".repeat(250));
  assert.equal((await heavy.batch(lines)).length, 0);
});

test("the daemon is always the native binary; a bad TERMBRIDGE_DAEMON_BIN is an error, never a Node fallback", () => {
  const saved = process.env.TERMBRIDGE_DAEMON_BIN;
  process.env.TERMBRIDGE_DAEMON_BIN = path.join(os.tmpdir(), `tb-missing-${process.pid}`);
  try {
    assert.throws(() => daemonLaunch(), /TERMBRIDGE_DAEMON_BIN is not an executable file/);
  } finally {
    if (saved === undefined) delete process.env.TERMBRIDGE_DAEMON_BIN; else process.env.TERMBRIDGE_DAEMON_BIN = saved;
  }
  const launch = daemonLaunch();
  assert.notEqual(launch.executable, process.execPath);
  assert.deepEqual(launch.args, []);
  assert.match(path.basename(launch.executable), /^termbridged$/);
});

test("PRODUCT_VERSION is package.json's version", async () => {
  const { PRODUCT_VERSION } = await import("../../packages/protocol/constants.js");
  const fs = await import("node:fs");
  const manifest = JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(PRODUCT_VERSION, manifest.version);
});
test("output cursor retains bounded ANSI parser state", () => {
  const parts = { terminalId: "t", generation: 1, nextSeq: 2, byteOffset: 0, ansiState: 4 };
  const cursor = encodeCursor(parts);
  assert.equal(cursor, "tb1:t:1:2:0:4");
  assert.deepEqual(decodeCursor(cursor), { terminalId: "t", generation: 1, nextSeq: 2, ansiState: 4 });
  assert.deepEqual(decodeCursor("tb1:t:1:2:0:8"), { terminalId: "t", generation: 1, nextSeq: 2, ansiState: 8 }, "inside an echoed command line");
  assert.equal(decodeCursor("tb1:t:1:2:0:1024"), null);
});
