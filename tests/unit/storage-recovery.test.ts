import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-storage-recovery-"));
process.env.TERMBRIDGE_HOME = home;
const { OutputStore } = await import("../../packages/output-store/index.js");
const { logsRoot } = await import("../../packages/security/index.js");
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("recovery discovers committed segments after index rename failure and repairs degraded state", async () => {
  const store = new OutputStore({ terminalId: "writer", generation: 1, maxSegmentBytes: 256 });
  const rename = fs.promises.rename;
  try {
    await store.appendAsync(Buffer.from("A".repeat(300)));
    await (store as any).persistIndexAsync(true);
    fs.promises.rename = async (oldPath, newPath) => {
      if (String(newPath).endsWith("index.json")) throw Object.assign(Error("index denied"), { code: "EACCES" });
      return rename(oldPath, newPath);
    };
    const second = await store.appendAsync(Buffer.from("SECOND_SEGMENT_MARKER"));
    assert.equal(second.seq, 2);
    assert.equal(store.persistenceState, "degraded");
    const snapshot = path.join(logsRoot(), "snapshot", "1");
    fs.cpSync(store.logDir, snapshot, { recursive: true });
    const reader = OutputStore.open("snapshot", 1)!;
    assert.equal(reader.latestSeq, 2);
    const page = reader.read({ fromSeq: 1, maxBytes: 4096, maxLines: 100 });
    assert.deepEqual(page.events.map(event => event.seq), [1, 2]);
    assert.equal((await reader.search({ query: "SECOND_SEGMENT_MARKER" })).length, 1);
    reader.close();
    fs.promises.rename = rename;
    // Retry must run even if no further PTY output arrives.
    const deadline = Date.now() + 3000;
    while (store.persistenceState === "degraded" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(store.persistenceState, "healthy");
    assert.equal(await store.appendAsync(Buffer.from("third")).then(event => event.seq), 3);
  } finally { fs.promises.rename = rename; await store.closeAsync(); }
});

test("recovery reports missing middle and final segments without rewinding the durable cursor", async () => {
  for (const missing of [2, 3]) {
    const id = `missing-${missing}`;
    const store = new OutputStore({ terminalId: id, generation: 1, maxSegmentBytes: 256 });
    for (let i = 0; i < 3; i++) await store.appendAsync(Buffer.from(String(i).repeat(300)));
    await store.closeAsync();
    fs.unlinkSync(path.join(store.logDir, `segment-${String(missing).padStart(6, "0")}.tblog`));
    const reader = OutputStore.open(id, 1)!;
    const page = reader.read({ fromSeq: 1, maxBytes: 4096, maxLines: 100 });
    assert.equal(page.gap, true);
    assert.equal(page.nextSeq, 4);
    assert.equal(page.latestSeq, 3);
    assert.deepEqual(page.events.map(event => event.seq), missing === 2 ? [1, 3] : [1, 2]);
    reader.close();
  }
});
