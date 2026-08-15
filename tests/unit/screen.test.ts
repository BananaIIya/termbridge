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
