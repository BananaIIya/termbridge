import assert from "node:assert/strict";
import { test } from "node:test";

import {
  assertInstructionsBudget,
  compileUserRegex,
  decodeCursor,
  encodeCursor,
  encodeFrame,
  FrameParser,
  isUnsafeRegex,
  MCP_INSTRUCTIONS,
  stripAnsi
} from "../../packages/protocol/index.js";
import { claimPasteCommand } from "../../packages/ipc-client/index.js";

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

test("instructions stay within 512 characters", () => {
  assert.ok(MCP_INSTRUCTIONS.length <= 512, MCP_INSTRUCTIONS.length.toString());
  assert.doesNotThrow(() => assertInstructionsBudget());
  assert.match(MCP_INSTRUCTIONS, /additive/i);
  assert.match(MCP_INSTRUCTIONS, /native tabs/i);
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
