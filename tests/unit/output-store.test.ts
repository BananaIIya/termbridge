import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.TERMBRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tb-store-"));

const { OutputStore } = await import("../../packages/output-store/index.js");
const { logsRoot } = await import("../../packages/security/index.js");

test("memory eviction still reads older events from disk", async () => {
  const store = new OutputStore({
    terminalId: "t-disk",
    generation: 1,
    maxMemoryBytes: 80,
    maxSegmentBytes: 200
  });
  for (let i = 0; i < 40; i += 1) {
    await store.appendAsync(Buffer.from(`line-${String(i).padStart(3, "0")}\n`));
  }
  assert.ok(store.stats().memEvents < 40);
  const fromStart = store.read({ fromSeq: 1, maxBytes: 64 * 1024, maxLines: 1000 });
  assert.equal(fromStart.gap, false);
  assert.match(fromStart.events[0]!.bytes.toString("utf8"), /line-000/);
  assert.ok(fromStart.events.length > store.stats().memEvents);
  store.close();
});

test("dropping old disk segments produces OUTPUT_GAP", async () => {
  const store = new OutputStore({
    terminalId: "t-gap",
    generation: 1,
    maxMemoryBytes: 40,
    maxSegmentBytes: 60
  });
  for (let i = 0; i < 30; i += 1) await store.appendAsync(Buffer.from(`row-${i}\n`));
  store.dropSegments((segment) => segment.firstSeq <= 8);
  const slice = store.read({ fromSeq: 1, maxBytes: 4096, maxLines: 100 });
  assert.equal(slice.gap, true);
  assert.ok(slice.oldestSeq > 1);
  store.close();
});

test("search finds a substring in retained events", async () => {
  const store = new OutputStore({ terminalId: "t-search", generation: 1, maxMemoryBytes: 1024 });
  await store.appendAsync(Buffer.from("alpha\n"));
  await store.appendAsync(Buffer.from("needle-中文\n"));
  await store.appendAsync(Buffer.from("omega\n"));
  const hits = store.search({ query: "needle" });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.text, /needle-中文/);
  store.close();
});

test("index persist is deferred until close", async () => {
  const store = new OutputStore({ terminalId: "t-idx", generation: 1, maxMemoryBytes: 1024 });
  await store.appendAsync(Buffer.from("one"));
  const idx = path.join(logsRoot(), "t-idx", "1", "index.json");
  const before = JSON.parse(fs.readFileSync(idx, "utf8")) as { latestSeq: number };
  assert.equal(before.latestSeq, 0);
  store.close();
  const after = JSON.parse(fs.readFileSync(idx, "utf8")) as { latestSeq: number };
  assert.equal(after.latestSeq, 1);
});

test("search scans later disk segments", async () => {
  const store = new OutputStore({
    terminalId: "t-far",
    generation: 1,
    maxMemoryBytes: 512,
    maxSegmentBytes: 8 * 1024
  });
  const chunk = Buffer.alloc(3000, 97);
  for (let i = 0; i < 40; i += 1) await store.appendAsync(chunk);
  await store.appendAsync(Buffer.from("needle-far-away"));
  const hits = store.search({ query: "needle-far-away" });
  assert.equal(hits.length, 1);
  store.close();
});

test("search caps maxHits even when the client asks for millions", async () => {
  const store = new OutputStore({ terminalId: "t-hits", generation: 1, maxMemoryBytes: 64 * 1024 });
  for (let i = 0; i < 120; i += 1) await store.appendAsync(Buffer.from(`needle-${i}\n`));
  const hits = store.search({ query: "needle", maxHits: 5_000_000 });
  assert.equal(hits.length, 100);
  store.close();
});

test("reopened store can read persisted events", async () => {
  const first = new OutputStore({ terminalId: "t-reopen", generation: 2, maxMemoryBytes: 1024 });
  await first.appendAsync(Buffer.from("hello-disk"));
  first.close();
  const reopened = OutputStore.open("t-reopen", 2);
  assert.ok(reopened);
  const slice = reopened!.read({ fromSeq: 1, maxBytes: 1024, maxLines: 10 });
  assert.equal(slice.gap, false);
  assert.match(slice.events.map((event) => event.bytes.toString("utf8")).join(""), /hello-disk/);
});

test("read-only store refreshIndex sees appends from another process", async () => {
  const writer = new OutputStore({ terminalId: "t-refresh", generation: 1, maxMemoryBytes: 1024 });
  const reader = OutputStore.open("t-refresh", 1);
  assert.ok(reader);
  assert.equal(reader!.latestSeq, 0);
  await writer.appendAsync(Buffer.from("first\n"));
  await writer.appendAsync(Buffer.from("second\n"));
  // The reader was opened before the appends and must pick them up on refresh
  // (waitByPolling relies on this while the worker pipe is down).
  reader!.refreshIndex();
  assert.equal(reader!.latestSeq, 2);
  const slice = reader!.read({ fromSeq: 1, maxBytes: 4096, maxLines: 10 });
  assert.match(slice.events.map((event) => event.bytes.toString("utf8")).join(""), /second/);
  writer.close();
});

test("appendAsync resolves only after the record is durable", async () => {
  const store = new OutputStore({ terminalId: "t-durable", generation: 1, maxMemoryBytes: 1024 });
  const event = await store.appendAsync(Buffer.from("durable-bytes"));
  assert.equal(event.seq, 1);
  // Live and durable watermarks converge once the append resolves.
  assert.equal(store.durableSeq, 1);
  assert.equal(store.latestSeq, 1);
  assert.equal(store.persistenceState, "healthy");
  // And the bytes are actually on disk for a fresh read-only reader.
  const reader = OutputStore.open("t-durable", 1);
  assert.ok(reader);
  const slice = reader!.read({ fromSeq: 1, maxBytes: 4096, maxLines: 10 });
  assert.match(slice.events.map((e) => e.bytes.toString("utf8")).join(""), /durable-bytes/);
  store.close();
});

test("closeAsync drains queued writes and persists the index", async () => {
  const store = new OutputStore({ terminalId: "t-close-async", generation: 1, maxMemoryBytes: 1024 });
  await store.appendAsync(Buffer.from("one"));
  await store.appendAsync(Buffer.from("two"));
  await store.closeAsync();
  const idx = path.join(logsRoot(), "t-close-async", "1", "index.json");
  const parsed = JSON.parse(fs.readFileSync(idx, "utf8")) as { latestSeq: number };
  assert.equal(parsed.latestSeq, 2);
  const reopened = OutputStore.open("t-close-async", 1);
  assert.equal(reopened!.latestSeq, 2);
});

test("appendAsync rejects on a closed store", async () => {
  const store = new OutputStore({ terminalId: "t-closed", generation: 1, maxMemoryBytes: 1024 });
  store.close();
  await assert.rejects(() => store.appendAsync(Buffer.from("late")));
});

test("journal keeps sequential records without holes on disk", async () => {
  const store = new OutputStore({ terminalId: "t-seq", generation: 1, maxMemoryBytes: 1024 });
  for (let i = 1; i <= 5; i += 1) await store.appendAsync(Buffer.from(`chunk-${i}\n`));
  await store.closeAsync();
  const reader = OutputStore.open("t-seq", 1);
  const slice = reader!.read({ fromSeq: 1, maxBytes: 64 * 1024, maxLines: 100 });
  assert.deepEqual(
    slice.events.map((event) => event.seq),
    [1, 2, 3, 4, 5]
  );
});
