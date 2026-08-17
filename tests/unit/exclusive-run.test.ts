import assert from "node:assert/strict";
import { test } from "node:test";

import { holdExclusiveSlot } from "../../apps/worker/exclusive-run.js";

test("finally() returns a different promise than the run", () => {
  const run = Promise.resolve();
  const wrapped = run.finally(() => {});
  assert.notEqual(wrapped, run);
});

test("holdExclusiveSlot clears after the run settles", async () => {
  const slot: { current: Promise<void> | null } = { current: null };
  let resolve!: () => void;
  const run = new Promise<void>((next) => {
    resolve = next;
  });
  holdExclusiveSlot(slot, run);
  assert.equal(slot.current, run);
  resolve();
  await run;
  await Promise.resolve();
  assert.equal(slot.current, null);
});

test("a second flush can start after the first settles", { timeout: 1000 }, async () => {
  const slot: { current: Promise<void> | null } = { current: null };
  const started: number[] = [];

  async function flush(id: number): Promise<void> {
    if (slot.current) {
      await slot.current;
      return flush(id);
    }
    started.push(id);
    const run = Promise.resolve();
    holdExclusiveSlot(slot, run);
    await run;
  }

  await flush(1);
  await flush(2);
  assert.deepEqual(started, [1, 2]);
});

test("assigning the finally wrapper leaves the slot stuck", { timeout: 1000 }, async () => {
  const slot: { current: Promise<void> | null } = { current: null };
  const run = Promise.resolve();
  slot.current = run.finally(() => {
    if (slot.current === run) slot.current = null;
  });
  await run;
  await Promise.resolve();
  assert.ok(slot.current, "buggy assignment must not clear the slot");
  assert.notEqual(slot.current, run);
});
