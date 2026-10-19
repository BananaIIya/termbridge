import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m3-"));
process.env.TERMBRIDGE_HOME = home;

const { independenceReport } = await import("../../packages/process-control/ancestry.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

let daemon: DaemonProcess;

before(async () => {
  daemon = await startDaemon(home);
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
});

test("screenshot-style miss returns scoped NO_MANAGED_TERMINAL and optional claim", async () => {
  const client = new DaemonClient();
  const inspect = await client.request("terminal.inspect", { project_root: path.join(home, "visible-ui-only") });
  const doctor = await client.request<{
    findings?: { id: string; code: string }[];
    recoveries?: { tool?: string; history_recoverable?: boolean }[];
    encoding?: { startup_protocol?: string };
    daemon?: { independent?: boolean };
  }>("terminal.doctor", { project_root: path.join(home, "visible-ui-only") });
  const expectedIndependent = (await independenceReport(daemon.pid)).independent;
  assert.equal(inspect.ok, false);
  assert.equal(inspect.code, ReasonCode.NO_MANAGED_TERMINAL);
  assert.match(inspect.message, /TermBridge/);
  assert.doesNotMatch(inspect.message, /[\u4e00-\u9fff]/, "user-facing text must be English");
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
});
