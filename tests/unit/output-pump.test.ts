import assert from "node:assert/strict";
import { test } from "node:test";
import { OutputPump } from "../../apps/worker/output-pump.js";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("small PTY chunks coalesce while preserving Unicode and order", async () => {
  const records: Buffer[] = []; let output = "";
  const pump = new OutputPump({ append: async (data) => { records.push(data); }, durable: (s) => { output += s; }, pause() {}, resume() {} });
  const text = "中文🙂" + "x".repeat(90);
  try {
    for (let i = 0; i < 10000; i++) pump.push(text);
    await pump.flush();
    assert.equal(output, text.repeat(10000));
    assert.ok(records.length < 70, `expected coalescing, got ${records.length} records`);
    assert.ok(records.every((data) => data.length <= OutputPump.CHUNK_BYTES && !data.toString().includes("�")));
    assert.equal(pump.pendingBytes, 0);
  } finally { pump.close(); }
});

test("failed coalesced batch stays ahead of newly arriving output", async () => {
  const attempts: string[] = []; let output = "";
  const pump = new OutputPump({ append: async (data) => { attempts.push(data.toString()); if (attempts.length === 1) throw Error("ENOSPC"); }, durable: (s) => { output += s; }, pause() {}, resume() {} });
  try {
    pump.push("first"); pump.push("第二"); await pump.flush();
    pump.push("third"); await sleep(310); await pump.flush();
    assert.deepEqual(attempts, ["first第二", "first第二", "third"]);
    assert.equal(output, "first第二third");
  } finally { pump.close(); }
});

test("failed persistence waits for backoff and retries the same bytes exactly once", async () => {
  const attempts: number[] = [];
  let output = "";
  const pump = new OutputPump({ append: async () => { attempts.push(Date.now()); if (attempts.length === 1) throw Error("ENOSPC"); }, durable: (s) => { output += s; }, pause() {}, resume() {} });
  try {
    pump.push("中文 retained");
    await pump.flush();
    await Promise.all(Array.from({ length: 20 }, () => pump.flush()));
    assert.equal(attempts.length, 1);
    assert.equal(pump.pendingBytes, Buffer.byteLength("中文 retained"));
    await sleep(300);
    assert.equal(attempts.length, 2);
    assert.ok(attempts[1]! - attempts[0]! >= 240);
    assert.equal(output, "中文 retained");
    assert.equal(pump.pendingBytes, 0);
  } finally { pump.close(); }
});

test("slow disk pauses producer, bounds records and resumes without losing UTF-8", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let paused = false; let resumes = 0; let output = ""; const sizes: number[] = [];
  const pump = new OutputPump({ append: async (data) => { sizes.push(data.length); await gate; }, durable: (s) => { output += s; }, pause() { paused = true; }, resume() { resumes++; } });
  let expected = "";
  while (!paused) { const text = "你好🙂".repeat(3000); expected += text; pump.push(text); }
  assert.ok(pump.pendingBytes < OutputPump.HIGH_WATER_BYTES + 30000);
  const before = Date.now(); await pump.flushWithin(20);
  assert.ok(Date.now() - before < 150);
  release(); await pump.flush();
  assert.ok(sizes.every((n) => n <= OutputPump.CHUNK_BYTES));
  assert.equal(output, expected); assert.equal(pump.pendingBytes, 0); assert.equal(resumes, 1);
  pump.close();
});

test("persistent storage failure keeps backpressure until recovery", async () => {
  let available = false; let paused = false; let resumes = 0;
  const written: Buffer[] = [];
  const pump = new OutputPump({
    append: async (data) => { if (!available) throw Error("ENOSPC"); written.push(Buffer.from(data)); },
    durable() {}, pause() { paused = true; }, resume() { paused = false; resumes++; }
  });
  try {
    pump.push("small-first"); await pump.flush();
    let expected = "small-first";
    while (!paused) { const chunk = "中文🙂".repeat(1000); expected += chunk; pump.push(chunk); }
    const pending = pump.pendingBytes;
    await sleep(300);
    assert.equal(paused, true);
    assert.equal(resumes, 0);
    assert.equal(pump.pendingBytes, pending);
    assert.ok(pending < OutputPump.HIGH_WATER_BYTES + 10000);
    available = true;
    await sleep(550); await pump.flush();
    assert.equal(paused, false);
    assert.equal(resumes, 1);
    assert.equal(pump.pendingBytes, 0);
    assert.equal(Buffer.concat(written).toString(), expected);
  } finally { pump.close(); }
});

test("flushUntilIdle retries immediately instead of sitting on backoff", async () => {
  let attempts = 0;
  const pump = new OutputPump({
    append: async () => { attempts += 1; if (attempts === 1) throw Error("ENOSPC"); },
    durable() {}, pause() {}, resume() {}
  });
  try {
    pump.push("keep-me");
    await pump.flush();
    assert.ok(pump.pendingBytes > 0);
    const started = Date.now();
    await pump.flushUntilIdle(1000);
    assert.ok(Date.now() - started < 400, `waited ${Date.now() - started}ms; force flush must skip backoff`);
    assert.equal(pump.pendingBytes, 0);
    assert.ok(attempts >= 2);
  } finally { pump.close(); }
});

test("unpausable output has a hard byte cap and reports every discarded byte", async () => {
  const records: Buffer[] = [];
  const pump = new OutputPump({ append: async data => { records.push(data); }, durable() {}, pause() {}, resume() {} });
  const text = "中文🙂".repeat(1000000);
  try {
    pump.push(text);
    assert.ok(pump.pendingBytes <= OutputPump.MAX_PENDING_BYTES);
    assert.equal(pump.pendingBytes + pump.droppedBytes, Buffer.byteLength(text));
    assert.ok(pump.droppedBytes > 0);
    await pump.flush();
    const result = Buffer.concat(records).toString();
    assert.ok(text.startsWith(result));
    assert.ok(!result.includes("�"));
  } finally { pump.close(); }
});
