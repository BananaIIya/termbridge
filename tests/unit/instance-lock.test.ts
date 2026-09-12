import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { acquireInstanceLock } from "../../apps/daemon/instance-lock.js";

test("daemon writer ownership does not require upgrading past transient readers", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-instance-lock-"));
  const file = path.join(dir, "lock.sqlite");
  const reader = new DatabaseSync(file);
  let owner: ReturnType<typeof acquireInstanceLock> = null;
  try {
    reader.exec("CREATE TABLE test_lock (id INTEGER); BEGIN; SELECT * FROM test_lock");
    owner = acquireInstanceLock(file);
    assert.ok(owner, "one starter must acquire writer ownership while another holds a transient read lock");
    assert.equal(acquireInstanceLock(file), null, "only one daemon may own the write transaction");
  } finally {
    reader.close(); owner?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
