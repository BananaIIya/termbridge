import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

process.env.TERMBRIDGE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tb-store-"));
after(() => {
  try { fs.rmSync(process.env.TERMBRIDGE_HOME!, { recursive: true, force: true }); } catch { /* ignore */ }
});

const { OutputStore } = await import("../../packages/output-store/index.js");
const { logsRoot } = await import("../../packages/state-paths/index.js");

test("disk pagination preserves every byte with bounded read amplification, including legacy indexes", async () => {
  const store = new OutputStore({ terminalId: "indexed-pages", generation: 1, maxMemoryBytes: 1, maxSegmentBytes: 2 ** 21 });
  const data = Buffer.from(("中文🙂" + "x".repeat(53) + "\n").repeat(64));
  for (let i = 0; i < 256; i++) await store.appendAsync(data);
  await store.closeAsync();
  const expected = Buffer.concat(Array(256).fill(data));
  for (const legacy of [false, true]) {
    if (legacy) {
      const file = path.join(logsRoot(), "indexed-pages", "1", "index.json");
      const index = JSON.parse(fs.readFileSync(file, "utf8"));
      for (const segment of index.segments) delete segment.positions;
      fs.writeFileSync(file, JSON.stringify(index));
    }
    const chunks: Buffer[] = []; let readBytes = 0; const original = fs.readSync;
    fs.readSync = ((...args: Parameters<typeof fs.readSync>) => { const n = original(...args); readBytes += n; return n; }) as typeof fs.readSync;
    try {
      let seq = 1; let offset = 0;
      while (seq <= 256) {
        // Reopening on every page models daemon fallback reads.
        const reader = OutputStore.open("indexed-pages", 1)!;
        const page = reader.read({ fromSeq: seq, fromOffset: offset, maxBytes: 32768, maxLines: 200 });
        assert.ok(page.nextSeq > seq || (page.nextOffset ?? 0) > offset);
        chunks.push(...page.events.map((event) => event.bytes));
        seq = page.nextSeq; offset = page.nextOffset ?? 0;
        reader.close();
      }
    } finally { fs.readSync = original; }
    assert.deepEqual(Buffer.concat(chunks), expected);
    assert.ok(readBytes / expected.length < 12, `legacy=${legacy}, amplification=${readBytes / expected.length}`);
  }
});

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
  const hits = await store.search({ query: "needle" });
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
  const hits = await store.search({ query: "needle-far-away" });
  assert.equal(hits.length, 1);
  store.close();
});

test("search caps maxHits even when the client asks for millions", async () => {
  const store = new OutputStore({ terminalId: "t-hits", generation: 1, maxMemoryBytes: 64 * 1024 });
  for (let i = 0; i < 120; i += 1) await store.appendAsync(Buffer.from(`needle-${i}\n`));
  const hits = await store.search({ query: "needle", maxHits: 5_000_000 });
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

test("a live retention object is re-read on prune so a shrunk cap applies without reopen", async () => {
  const budget = { maxDiskBytes: 2000, maxAgeMs: 86_400_000 };
  const store = new OutputStore({
    terminalId: "live-budget",
    generation: 1,
    maxSegmentBytes: 256,
    retention: {
      get maxDiskBytes() { return budget.maxDiskBytes; },
      get maxAgeMs() { return budget.maxAgeMs; }
    }
  });
  for (let i = 0; i < 40; i++) await store.appendAsync(Buffer.from(String(i).padStart(4, "0") + "x".repeat(396)));
  await store.sweepRetained();
  assert.ok(store.stats().diskBytes <= 2000, `before shrink ${store.stats().diskBytes}`);
  budget.maxDiskBytes = 700;
  await store.sweepRetained();
  assert.ok(store.stats().diskBytes <= 700, `after shrink ${store.stats().diskBytes}`);
  await store.closeAsync();
});

test("active retention prunes sealed segments and remains appendable after many rotations", async () => {
  const store = new OutputStore({ terminalId: "active-budget", generation: 1, maxSegmentBytes: 256, retention: { maxDiskBytes: 900, maxAgeMs: 86400000 } });
  for (let i = 0; i < 40; i++) await store.appendAsync(Buffer.from(String(i).padStart(4, "0") + "x".repeat(396)));
  await store.sweepRetained();
  assert.ok(store.stats().diskBytes <= 900);
  assert.ok(store.oldestSeq > 1);
  assert.equal(store.read({ fromSeq: 1, maxBytes: 4096, maxLines: 100 }).gap, true);
  await store.closeAsync();
  const reader = OutputStore.open("active-budget", 1)!;
  const events = reader.read({ fromSeq: reader.oldestSeq, maxBytes: 4096, maxLines: 100 }).events;
  assert.equal(events.at(-1)!.seq, 40);
  assert.match(events.at(-1)!.bytes.toString(), /^0039/);
});

test("search reconstructs both literal and regex matches across records", async () => {
  const store = new OutputStore({ terminalId: "split-search", generation: 1 });
  await store.appendAsync(Buffer.from("nee")); await store.appendAsync(Buffer.from("dle\n"));
  assert.deepEqual((await store.search({ query: "needle" })).map((h) => [h.seq, h.text]), [[1, "needle"]]);
  assert.equal((await store.search({ query: "^nee.*dle$", regex: true })).length, 1);
  await store.closeAsync();
});

test("search reconstructs UTF-8 split across records and segment files", async () => {
  const ni = Buffer.from("你");
  const store = new OutputStore({ terminalId: "split-cjk", generation: 1, maxSegmentBytes: 256 });
  for (let i = 0; i < 20; i++) await store.appendAsync(Buffer.from("x".repeat(40) + "\n"));
  await store.appendAsync(ni.subarray(0, 2));
  await store.appendAsync(Buffer.concat([ni.subarray(2), Buffer.from("好-SEG\n")]));
  const hits = await store.search({ query: "你好" });
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.match(hits[0]!.text, /你好/);
  assert.doesNotMatch(hits[0]!.text, /\uFFFD/);
  const page = store.read({ fromSeq: 1, maxBytes: 65536, maxLines: 500 });
  const concat = Buffer.concat(page.events.map((event) => event.bytes)).toString("utf8");
  assert.match(concat, /你好/);
  assert.doesNotMatch(concat, /\uFFFD/);
  assert.ok(store.stats().segments >= 2);
  await store.closeAsync();
});

test("regex search snippets are centred on the match, not the start of a long line", async () => {
  const store = new OutputStore({ terminalId: "t-regex-snip", generation: 1, maxMemoryBytes: 64 * 1024 });
  const text = `${"a".repeat(800)}UNIQUE_HIT${"b".repeat(800)}`;
  await store.appendAsync(Buffer.from(`${text}\n`));
  const regexHits = await store.search({ query: "UNIQUE_+HIT", regex: true });
  assert.equal(regexHits.length, 1);
  assert.match(regexHits[0]!.text, /UNIQUE_HIT/);
  assert.ok(regexHits[0]!.text.length <= 500);
  const literalHits = await store.search({ query: "UNIQUE_HIT" });
  assert.equal(literalHits[0]!.text, regexHits[0]!.text);
  store.close();
});

test("search enforces a whole-query deadline without preventing subsequent searches", async () => {
  const store = new OutputStore({ terminalId: "search-budget", generation: 1 });
  try {
    await store.appendAsync(Buffer.from("ordinary\n".repeat(40000)));
    await assert.rejects(() => store.search({ query: "missing", regex: true, timeoutMs: 0 }), /budget/);
    assert.equal((await store.search({ query: "^ordinary$", regex: true, maxHits: 2 })).length, 2);
  } finally { await store.closeAsync(); }
});

test("byte and line limits paginate inside one event without losing Unicode", async () => {
  const store = new OutputStore({ terminalId: "partial-read", generation: 1 });
  const text = "你好\nsecond\n🙂end";
  await store.appendAsync(Buffer.from(text));
  let seq = 1; let offset = 0; let result = "";
  for (let count = 0; count < 30 && seq === 1; count++) {
    const slice = store.read({ fromSeq: seq, fromOffset: offset, maxBytes: 4, maxLines: 1 });
    const content = Buffer.concat(slice.events.map((e) => e.bytes));
    assert.ok(content.length <= 4); assert.ok(content.toString().split("\n").length <= 2);
    assert.doesNotMatch(content.toString(), /�/);
    result += content.toString(); seq = slice.nextSeq; offset = slice.nextOffset ?? 0;
  }
  assert.equal(seq, 2); assert.equal(result, text);
  const tiny = store.read({ fromSeq: 1, maxBytes: 1, maxLines: 1 });
  assert.equal(tiny.events.length, 0); assert.equal(tiny.requiredBytes, 3); assert.equal(tiny.nextSeq, 1);
  await store.closeAsync();
});

test("idle active segments expire without losing the next sequence number", async () => {
  const store = new OutputStore({ terminalId: "age-budget", generation: 1, retention: { maxDiskBytes: 10000, maxAgeMs: 10 } });
  await store.appendAsync(Buffer.from("expired"));
  await new Promise((resolve) => setTimeout(resolve, 25));
  await store.sweepRetained();
  assert.equal(store.stats().diskBytes, 0); assert.equal(store.oldestSeq, 2);
  await store.appendAsync(Buffer.from("new")); await store.closeAsync();
  const reader = OutputStore.open("age-budget", 1)!;
  assert.equal(reader.latestSeq, 2); assert.equal(reader.oldestSeq, 2);
  assert.equal(reader.recentText(100), "new");
});

test("recent writes keep an old createdAt segment until lastWriteAt ages", async () => {
  const store = new OutputStore({ terminalId: "age-write", generation: 1, retention: { maxDiskBytes: 10000, maxAgeMs: 20 } });
  await store.appendAsync(Buffer.from("keep-me"));
  const idx = path.join(logsRoot(), "age-write", "1", "index.json");
  await store.closeAsync();
  const parsed = JSON.parse(fs.readFileSync(idx, "utf8")) as { segments: Array<{ createdAt: number; lastWriteAt?: number }> };
  parsed.segments[0]!.createdAt = Date.now() - 60_000;
  parsed.segments[0]!.lastWriteAt = Date.now();
  fs.writeFileSync(idx, JSON.stringify(parsed));
  const reopened = new OutputStore({ terminalId: "age-write", generation: 1, retention: { maxDiskBytes: 10000, maxAgeMs: 20 } });
  await reopened.appendAsync(Buffer.from("-still-here"));
  await reopened.sweepRetained();
  assert.match(reopened.recentText(100), /keep-me-still-here/);
  await reopened.closeAsync();
});

function expectedRecentText(chunks: Buffer[], maxBytes: number): string {
  const buf = Buffer.concat(chunks);
  let start = Math.max(0, buf.length - maxBytes);
  while (start > 0 && start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

test("read-only recentText seeks near the end of a large segment", async () => {
  const payload = Buffer.alloc(1680, 0x61);
  const store = new OutputStore({
    terminalId: "t-recent-tail",
    generation: 1,
    maxMemoryBytes: 64,
    maxSegmentBytes: 4 * 1024 * 1024
  });
  const written: Buffer[] = [];
  for (let i = 0; i < 400; i += 1) {
    await store.appendAsync(payload);
    written.push(payload);
  }
  written.push(Buffer.from("中文🙂TAIL"));
  await store.appendAsync(written[written.length - 1]!);
  await store.closeAsync();

  const reader = OutputStore.open("t-recent-tail", 1)!;
  const original = fs.readSync;
  let readCalls = 0;
  let readBytes = 0;
  fs.readSync = ((...args: Parameters<typeof fs.readSync>) => {
    const n = original(...args);
    readCalls += 1;
    readBytes += n;
    return n;
  }) as typeof fs.readSync;
  let text: string;
  try {
    text = reader.recentText(8192);
  } finally {
    fs.readSync = original;
  }
  const expected = expectedRecentText(written, 8192);
  assert.equal(text, expected);
  assert.equal(Buffer.byteLength(text) <= 8192, true);
  assert.doesNotMatch(text, /\uFFFD/);
  const segmentBytes = reader.stats().diskBytes;
  assert.ok(segmentBytes > 500_000, `segment too small to prove a seek: ${segmentBytes}`);
  assert.ok(readBytes < 128 * 1024, `readBytes=${readBytes} calls=${readCalls}`);
  assert.ok(readCalls <= 8, `readCalls=${readCalls}`);
  reader.close();
});

test("read-only recentText spans a short last segment and respects UTF-8 cuts", async () => {
  const store = new OutputStore({
    terminalId: "t-recent-span",
    generation: 1,
    maxMemoryBytes: 32,
    maxSegmentBytes: 256
  });
  const written: Buffer[] = [];
  for (let i = 0; i < 8; i += 1) {
    const chunk = Buffer.from(`seg-${i}-中文🙂-${"x".repeat(80)}\n`);
    written.push(chunk);
    await store.appendAsync(chunk);
  }
  await store.closeAsync();
  const reader = OutputStore.open("t-recent-span", 1)!;
  assert.ok(reader.stats().segments >= 2);
  const lastBytes = written[written.length - 1]!.length;
  const across = lastBytes + 40;
  for (const n of [1, 2, 3, 5, 40, lastBytes, lastBytes + 1, lastBytes + 2, lastBytes + 3, lastBytes + 4, across]) {
    const text = reader.recentText(n);
    assert.equal(text, expectedRecentText(written, n));
    assert.doesNotMatch(text, /\uFFFD/);
    assert.ok(Buffer.byteLength(text) <= n);
  }
  reader.close();
});
