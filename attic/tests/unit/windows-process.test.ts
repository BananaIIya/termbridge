import assert from "node:assert/strict";
import { test } from "node:test";

import {
  killProcessTreeIfStarted,
  processMatchesStart,
  processMatchesStartStrict
} from "../../packages/windows-process/index.js";

test("destructive kill fails closed without a start time", () => {
  // Even a definitely-alive process (this one) must not be killed when its
  // identity cannot be verified.
  assert.equal(killProcessTreeIfStarted(process.pid, null), false);
  assert.equal(processExists(process.pid), true);
});

test("destructive kill refuses a start-time mismatch", () => {
  // epoch-ish timestamp can never match this process; the kill must be refused
  // after a fresh (non-cached) identity read.
  assert.equal(killProcessTreeIfStarted(process.pid, 12345), false);
  assert.equal(processExists(process.pid), true);
});

test("non-destructive liveness stays tolerant of an unknown start time", () => {
  // Heartbeat/reconnect paths intentionally treat "cannot verify" as alive;
  // only the destructive path fails closed.
  assert.equal(processMatchesStart(process.pid, null), true);
});

test("strict identity fails closed without a start time", () => {
  assert.equal(processMatchesStartStrict(process.pid, null), false);
  assert.equal(processMatchesStartStrict(process.pid, 12345, { fresh: true }), false);
  assert.equal(processExists(process.pid), true);
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
