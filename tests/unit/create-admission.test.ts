import assert from "node:assert/strict";
import { test } from "node:test";

import { tryReserveCreateSlot } from "../../apps/daemon/sessions.js";

test("create reservation increments before the cap check", () => {
  const slot = { creating: 0 };
  assert.equal(tryReserveCreateSlot(slot, 23, 24), true);
  assert.equal(slot.creating, 1);
  // A second concurrent create sees the first reservation and is refused.
  assert.equal(tryReserveCreateSlot(slot, 23, 24), false);
  assert.equal(slot.creating, 1);
});

test("a full active set refuses the first reservation", () => {
  const slot = { creating: 0 };
  assert.equal(tryReserveCreateSlot(slot, 24, 24), false);
  assert.equal(slot.creating, 0);
});
