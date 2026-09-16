import assert from "node:assert/strict";
import { test } from "node:test";

import { ClientMethods, describeClientIssues, isClientMethod } from "../../packages/client-protocol/index.js";

test("every write method is marked and unknown methods are not client methods", () => {
  const writes = Object.entries(ClientMethods).filter(([, spec]) => spec.write).map(([name]) => name).sort();
  assert.deepEqual(writes, [
    "tasks.start", "tasks.stop", "terminal.attach", "terminal.claim_prepare", "terminal.create", "terminal.delete",
    "terminal.lease", "terminal.resize", "terminal.run", "terminal.send", "terminal.stop"
  ]);
  assert.equal(isClientMethod("terminal.inspect"), true);
  assert.equal(isClientMethod("constructor"), false);
});

test("parameters keep the conversions clients rely on", () => {
  const created = ClientMethods["terminal.create"].params.parse({ name: "build", cols: "120", keep_awake: "yes", cwd: "" });
  assert.deepEqual([created.name, created.cols, created.rows, created.keep_awake, created.cwd], ["build", 120, undefined, false, undefined]);
  assert.equal(ClientMethods["terminal.create"].params.parse({ name: "build" }).keep_awake, undefined, "absent keep_awake leaves the worker alone");
  const sent = ClientMethods["terminal.send"].params.parse({ id: "t", generation: "2", submit: 1 });
  assert.deepEqual([sent.text, sent.generation, sent.submit], ["", 2, true]);
});

test("a write with a missing or malformed generation is refused, not mistaken for a stale one", () => {
  for (const generation of [undefined, 0, -1, 1.5, "x", null]) {
    const checked = ClientMethods["terminal.send"].params.safeParse({ id: "t", text: "ls", generation });
    assert.equal(checked.success, false, String(generation));
    assert.match(describeClientIssues(checked.error!), /generation must be a positive integer/);
  }
  assert.equal(ClientMethods["terminal.attach"].params.parse({ id: "t" }).generation, undefined, "attach may omit it");
  assert.equal(ClientMethods["terminal.lease"].params.parse({ id: "t", release: true }).release, true, "releasing needs no generation");
  assert.equal(ClientMethods["terminal.lease"].params.safeParse({ id: "t" }).success, false);
  assert.equal(ClientMethods["terminal.lease"].params.parse({ id: "t", generation: 3, ttl_ms: "500" }).ttl_ms, 500);
});
