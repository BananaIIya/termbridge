import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-native-send-"));
process.env.TERMBRIDGE_HOME = home;

after(() => {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");

test("native Codex tabs reject writes instead of reporting false success", async () => {
  const registry = new Registry();
  const sessions = new SessionManager(registry);
  try {
    const result = await sessions.send({
      id: `native-${process.pid}`,
      generation: 1,
      text: "probe",
      submit: true
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, ReasonCode.NATIVE_TERMINAL_READ_ONLY);
    assert.equal(result.source, "codex_native");
    assert.equal(result.native_read_only, true);
    assert.match(result.message, /terminal_create/);
    assert.ok(result.recoveries?.some((item) => item.tool === "terminal_create"));

    const lease = sessions.acquireLease({ id: `native-${process.pid}`, generation: 1 });
    assert.equal(lease.ok, false);
    assert.equal(lease.code, ReasonCode.NATIVE_TERMINAL_READ_ONLY);
  } finally {
    await sessions.disposeAll();
    registry.close();
  }
});
