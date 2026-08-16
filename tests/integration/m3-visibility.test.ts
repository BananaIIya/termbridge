import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m3-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { independenceReport } = await import("../../apps/daemon/process-tree.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { pipeNameForUser, writePidFile } = await import("../../packages/security/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

test("screenshot-style miss returns scoped NO_MANAGED_TERMINAL and optional claim", async () => {
  const registry = new Registry();
  const sessions = new SessionManager(registry);
  const ipc = new IpcServer(registry, sessions);
  try {
    await ipc.listen(pipeNameForUser());
    writePidFile({ pid: process.pid, startedAt: Date.now(), pipe: pipeNameForUser() });
    const client = new DaemonClient();
    const inspect = await client.request("terminal.inspect", { project_root: path.join(home, "visible-ui-only") });
  const doctor = await client.request<{
    findings?: { id: string; code: string }[];
    recoveries?: { tool?: string; history_recoverable?: boolean }[];
    encoding?: { startup_protocol?: string };
    daemon?: { independent?: boolean };
  }>("terminal.doctor", { project_root: path.join(home, "visible-ui-only") });
  const expectedIndependent = independenceReport(process.pid).independent;
  assert.equal(inspect.ok, false);
  assert.equal(inspect.code, ReasonCode.NO_MANAGED_TERMINAL);
  assert.match(inspect.message, /TermBridge/);
  assert.doesNotMatch(inspect.message, /^没有终端$/);
  assert.ok(inspect.recoveries?.some((item) => item.tool === "terminal_create"));
  assert.ok(inspect.recoveries?.some((item) => item.tool === "terminal_claim_prepare"));
  assert.ok(inspect.recoveries?.some((item) => item.tool === "exec"));
  assert.ok(inspect.recoveries?.every((item) => item.history_recoverable === false));
  assert.doesNotMatch(JSON.stringify(inspect), /history_recoverable": true/);
  assert.equal(doctor.ok, expectedIndependent, doctor.message);
  assert.ok(doctor.findings?.some((finding) => finding.code === ReasonCode.NO_MANAGED_TERMINAL));
  assert.equal(doctor.encoding?.startup_protocol, "utf-8");
  assert.equal(doctor.daemon?.independent, expectedIndependent);
  assert.ok(doctor.recoveries?.some((item) => item.tool === "terminal_claim_prepare"));
  assert.ok(doctor.recoveries?.every((item) => item.history_recoverable === false));
  } finally {
    await sessions.disposeAll();
    killHomeWorkers();
    await ipc.close();
    registry.close();
  }
});
