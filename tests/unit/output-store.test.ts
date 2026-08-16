import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

process.env.TERMBRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tb-store-"));

const { OutputStore } = await import("../../packages/output-store/index.js");

test("memory eviction still reads older events from disk", () => {
  const store = new OutputStore({
    terminalId: "t-disk",
    generation: 1,
    maxMemoryBytes: 80,
    maxSegmentBytes: 200
  });
  for (let i = 0; i < 40; i += 1) {
    store.append(Buffer.from(`line-${String(i).padStart(3, "0")}\n`));
  }
  assert.ok(store.stats().memEvents < 40);
  const fromStart = store.read({ fromSeq: 1, maxBytes: 64 * 1024, maxLines: 1000 });
  assert.equal(fromStart.gap, false);
  assert.match(fromStart.events[0]!.bytes.toString("utf8"), /line-000/);
  assert.ok(fromStart.events.length > store.stats().memEvents);
  store.close();
});

test("dropping old disk segments produces OUTPUT_GAP", () => {
  const store = new OutputStore({
    terminalId: "t-gap",
    generation: 1,
    maxMemoryBytes: 40,
    maxSegmentBytes: 60
  });
  for (let i = 0; i < 30; i += 1) store.append(Buffer.from(`row-${i}\n`));
  store.dropSegments((segment) => segment.firstSeq <= 8);
  const slice = store.read({ fromSeq: 1, maxBytes: 4096, maxLines: 100 });
  assert.equal(slice.gap, true);
  assert.ok(slice.oldestSeq > 1);
  store.close();
});

test("search finds a substring in retained events", () => {
  const store = new OutputStore({ terminalId: "t-search", generation: 1, maxMemoryBytes: 1024 });
  store.append(Buffer.from("alpha\n"));
  store.append(Buffer.from("needle-中文\n"));
  store.append(Buffer.from("omega\n"));
  const hits = store.search({ query: "needle" });
  assert.equal(hits.length, 1);
  assert.match(hits[0]!.text, /needle-中文/);
  store.close();
});

test("index persist is deferred until close", async () => {
  const { logsRoot } = await import("../../packages/security/index.js");
  const store = new OutputStore({ terminalId: "t-idx", generation: 1, maxMemoryBytes: 1024 });
  store.append(Buffer.from("one"));
  const idx = path.join(logsRoot(), "t-idx", "1", "index.json");
  const before = JSON.parse(fs.readFileSync(idx, "utf8")) as { latestSeq: number };
  assert.equal(before.latestSeq, 0);
  store.close();
  const after = JSON.parse(fs.readFileSync(idx, "utf8")) as { latestSeq: number };
  assert.equal(after.latestSeq, 1);
});

test("search scans later disk segments", () => {
  const store = new OutputStore({
    terminalId: "t-far",
    generation: 1,
    maxMemoryBytes: 512,
    maxSegmentBytes: 8 * 1024
  });
  const chunk = Buffer.alloc(3000, 97);
  for (let i = 0; i < 40; i += 1) store.append(chunk);
  store.append(Buffer.from("needle-far-away"));
  const hits = store.search({ query: "needle-far-away" });
  assert.equal(hits.length, 1);
  store.close();
});

test("search caps maxHits even when the client asks for millions", () => {
  const store = new OutputStore({ terminalId: "t-hits", generation: 1, maxMemoryBytes: 64 * 1024 });
  for (let i = 0; i < 120; i += 1) store.append(Buffer.from(`needle-${i}\n`));
  const hits = store.search({ query: "needle", maxHits: 5_000_000 });
  assert.equal(hits.length, 100);
  store.close();
});

test("reopened store can read persisted events", () => {
  const first = new OutputStore({ terminalId: "t-reopen", generation: 2, maxMemoryBytes: 1024 });
  first.append(Buffer.from("hello-disk"));
  first.close();
  const reopened = OutputStore.open("t-reopen", 2);
  assert.ok(reopened);
  const slice = reopened!.read({ fromSeq: 1, maxBytes: 1024, maxLines: 10 });
  assert.equal(slice.gap, false);
  assert.match(slice.events.map((event) => event.bytes.toString("utf8")).join(""), /hello-disk/);
});
