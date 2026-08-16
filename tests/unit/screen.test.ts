import assert from "node:assert/strict";
import { test } from "node:test";

import { ScreenModel } from "../../packages/screen-model/index.js";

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
