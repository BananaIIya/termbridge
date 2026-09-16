import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { ScreenModel } from "../../packages/screen-model/index.js";

test("corrupt or shapeless checkpoint files are ignored instead of thrown", async () => {
  const previous = process.env.TERMBRIDGE_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-ckpt-"));
  process.env.TERMBRIDGE_HOME = home;
  try {
    const { writeScreenCheckpoint, readScreenCheckpoint, checkpointPath } = await import("../../packages/screen-model/checkpoint.js");
    await writeScreenCheckpoint(checkpointPath("t1", 1), { cols: 80, rows: 24, cursor: { x: 0, y: 0 }, alt_screen: false, visible: ["ok"], scrollback: [], version: 3, dropped_bytes: 0 });
    assert.equal(readScreenCheckpoint("t1", 1)?.visible[0], "ok");
    fs.writeFileSync(checkpointPath("t1", 1), "{not-json");
    assert.equal(readScreenCheckpoint("t1", 1), null);
    fs.writeFileSync(checkpointPath("t1", 1), JSON.stringify({ cols: 80 }));
    assert.equal(readScreenCheckpoint("t1", 1), null);
    // Off-contract (packages/worker-protocol disk.checkpoint): a negative cursor.
    fs.writeFileSync(checkpointPath("t1", 1), JSON.stringify({ cols: 80, rows: 24, cursor: { x: -1, y: 0 }, alt_screen: false, visible: [], scrollback: [], version: 1, dropped_bytes: 0 }));
    assert.equal(readScreenCheckpoint("t1", 1), null);
  } finally {
    if (previous === undefined) delete process.env.TERMBRIDGE_HOME;
    else process.env.TERMBRIDGE_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("idle snapshot() reuses the last complete snapshot instead of rebuilding", async () => {
  const { cacheStatsReset, cacheStatsSnapshot } = await import("../../packages/protocol/cache-stats.js");
  cacheStatsReset();
  const screen = new ScreenModel(80, 10, 500);
  try {
    screen.write("idle-cache\n");
    await screen.flush();
    cacheStatsReset();
    const first = screen.snapshot();
    const second = screen.snapshot();
    const stats = cacheStatsSnapshot()["screen.snapshot"];
    assert.equal(first.version, second.version);
    assert.equal(first, second);
    assert.ok((stats?.hits ?? 0) >= 1, `expected a snapshot cache hit, got ${JSON.stringify(stats)}`);
  } finally { screen.dispose(); }
});

test("snapshot watermark describes parsed output and cached snapshots remain immutable", async () => {
  const screen = new ScreenModel(80, 10, 500);
  try {
    screen.write("first\r\n", 41);
    const first = await screen.snapshotReady();
    assert.equal(first.version, 41);
    const serialized = JSON.stringify(first);
    for (let i = 42; i <= 500; i++) screen.write(`line-${i}\r\n`, i);
    const cached = screen.snapshot();
    assert.equal(cached.version, 41);
    const last = await screen.snapshotReady();
    assert.equal(last.version, 500);
    assert.match(last.visible.join("\n"), /line-500/);
    assert.equal(JSON.stringify(first), serialized);
    screen.resize(40, 5);
    const resized = await screen.snapshotWithin(5);
    assert.equal(resized.cols, 40); assert.equal(resized.visible.length, 5);
  } finally { screen.dispose(); }
});

test("snapshot request resolves at its captured watermark during later output", async () => {
  const screen = new ScreenModel(80, 10);
  try {
    screen.write("early\r\n", 1);
    const pending = screen.snapshotReady();
    for (let i = 2; i <= 400; i++) screen.write("x".repeat(16382) + "\r\n", i);
    const captured = await pending;
    assert.ok(captured.version >= 1 && captured.version < 400);
    const last = await screen.snapshotReady();
    assert.equal(last.version, 400);
    assert.equal(screen.stats().droppedBytes, 0);
  } finally { screen.dispose(); }
});

test("screen snapshot keeps the latest overwritten progress line", async () => {
  const screen = new ScreenModel(40, 8);
  screen.write("start\n");
  screen.write("progress 10%\r");
  screen.write("progress 100%\r");
  screen.write("\n");
  await screen.flush();
  const snap = screen.snapshot();
  const joined = snap.visible.join("\n");
  assert.match(joined, /progress 100%/);
  assert.doesNotMatch(joined, /progress 10%/);
  screen.dispose();
});

test("screen snapshot keeps lines that scrolled out of the viewport", async () => {
  const screen = new ScreenModel(20, 5);
  for (let i = 1; i <= 20; i += 1) screen.write(`line-${i}\n`);
  await screen.flush();
  const snap = screen.snapshot();
  assert.equal(snap.visible.length, 5);
  assert.ok(snap.scrollback.length >= 15, `expected scrollback, got ${snap.scrollback.length}`);
  assert.match(snap.scrollback.join("\n"), /line-1/);
  assert.match(snap.visible.join("\n"), /line-20/);
  screen.dispose();
});

test("timed-out snapshotWithin cannot satisfy a later snapshotReady", async () => {
  const screen = new ScreenModel(80, 10);
  try {
    const chunk = "x".repeat(64 * 1024);
    for (let i = 1; i <= 40; i++) screen.write(chunk, i);
    const timed = await screen.snapshotWithin(1);
    assert.ok(timed.version < 40, `expected a timeout snapshot, got version ${timed.version}`);
    for (let i = 41; i <= 50; i++) screen.write(`late-${i}\r\n`, i);
    const ready = await screen.snapshotReady();
    assert.equal(ready.version, 50);
    assert.match(`${ready.scrollback.join("\n")}\n${ready.visible.join("\n")}`, /late-50/);
    assert.equal(screen.stats().droppedBytes, 0);
  } finally { screen.dispose(); }
});

test("abandoned waiter after a cap-hitting flood is not reused at the flood watermark", async () => {
  const screen = new ScreenModel(80, 10);
  try {
    const chunk = "x".repeat(256 * 1024);
    for (let i = 1; i <= 40; i++) screen.write(chunk, i);
    await screen.snapshotWithin(1);
    for (let i = 41; i <= 50; i++) screen.write("more\r\n", i);
    const ready = await screen.snapshotReady();
    assert.notEqual(ready.version, 40);
    assert.equal(ready.version, 50);
  } finally { screen.dispose(); }
});

test("pending cap counts UTF-8 bytes and a dropped screen is never current", async () => {
  const screen = new ScreenModel(80, 10);
  try {
    const chunk = "中".repeat(1024 * 1024);
    assert.equal(chunk.length, 1024 * 1024);
    assert.equal(Buffer.byteLength(chunk, "utf8"), 3 * 1024 * 1024);
    for (let i = 1; i <= 5; i++) screen.write(chunk, i);
    const stats = screen.stats();
    assert.ok(stats.droppedBytes > 0, `UTF-16 accounting would not drop 5 MiB of CJK; got ${JSON.stringify(stats)}`);
    assert.ok(stats.pendingBytes <= 8 * 1024 * 1024);
    const snap = await screen.snapshotReady();
    assert.ok(stats.droppedBytes > 0);
    assert.equal((snap as { dropped_bytes?: number }).dropped_bytes, stats.droppedBytes);
    screen.write("recovered\n", 6);
    const after = await screen.snapshotReady();
    assert.equal(after.version, 6);
  } finally { screen.dispose(); }
});
