import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-registry-"));
process.env.TERMBRIDGE_HOME = home;
after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

const { Registry } = await import("../../apps/daemon/registry.js");

function dbFile(name: string): string {
  return path.join(home, `${name}.db`);
}

test("audit rows are batched but visible to every reader", () => {
  const registry = new Registry(dbFile("audit"));
  registry.audit({ clientId: "c1", terminalId: "t1", action: "send", resultCode: "OK" });
  registry.audit({ clientId: "c2", terminalId: "t1", action: "resize", resultCode: "OK" });
  // listAudit flushes the pending batch first, so reads never miss recent rows.
  const events = registry.listAudit(10);
  assert.equal(events.length, 2);
  assert.equal(events[1]!.action, "send");
  assert.equal(events[0]!.action, "resize");
  registry.close();
});

test("close flushes queued audit rows to disk", () => {
  const file = dbFile("audit-close");
  const first = new Registry(file);
  first.audit({ clientId: "c1", action: "stop", terminalId: "t2", resultCode: "OK" });
  first.close();
  const second = new Registry(file);
  const events = second.listAudit(10);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.action, "stop");
  second.close();
});
