import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-sigterm-"));
process.env.TERMBRIDGE_HOME = home;

process.env.TERMBRIDGE_DISABLE_NATIVE = "1";

const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { readTerminalExit } = await import("../../packages/output-store/exit.js");
const { killHomeWorkers, removeTemporaryTestHome } = await import("../helpers/cleanup.js");


let daemon: DaemonProcess;

before(async () => {
  daemon = await startDaemon(home);
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
  removeTemporaryTestHome();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("SIGTERM flushes pending PTY output so unpersisted_bytes is 0", { timeout: 25000 }, async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "flush-term",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  const sent = await client.request("terminal.send", {
    id,
    generation,
    text: `python3 -c "import sys,time
for i in range(80):
    sys.stdout.write(('L%04d '%i)+('x'*120)+chr(10))
    sys.stdout.flush()
    time.sleep(0.02)
"`,
    submit: true
  });
  assert.equal(sent.ok, true, sent.message);
  const meta = readWorkerMeta(id)!;
  assert.ok(processExists(meta.pid));
  await sleep(250);
  process.kill(meta.pid, "SIGTERM");
  const goneBy = Date.now() + 8000;
  while (Date.now() < goneBy && processExists(meta.pid)) await sleep(50);
  assert.equal(processExists(meta.pid), false, "worker must exit after SIGTERM");
  const exit = readTerminalExit(id, generation);
  assert.ok(exit, "SIGTERM must write exit.json");
  assert.equal(exit!.unpersisted_bytes, 0, JSON.stringify(exit));
  assert.equal(exit!.output_complete, true);
  const log = fs.readFileSync(path.join(home, "state", "workers", `${id}.log`), "utf8");
  assert.doesNotMatch(log, /unpersisted output bytes/);
});
