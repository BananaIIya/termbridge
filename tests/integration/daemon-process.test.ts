import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { DaemonClient } from "../../packages/ipc-client/index.js";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

test("stopDaemon targets its own home even after the caller changes TERMBRIDGE_HOME", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-daemon-isolation-"));
  const savedHome = process.env.TERMBRIDGE_HOME;
  const daemons: DaemonProcess[] = [];
  let client: DaemonClient | undefined;
  try {
    const first = await startDaemon(path.join(root, "first"));
    daemons.push(first);
    const second = await startDaemon(path.join(root, "second"));
    daemons.push(second);
    process.env.TERMBRIDGE_HOME = second.home;
    client = new DaemonClient();
    await stopDaemon(first);
    assert.equal(first.child.exitCode, 0);
    const health = await client.request<{ pid: number }>("health");
    assert.equal(health.pid, second.pid, JSON.stringify(health));
  } finally {
    client?.close();
    for (const daemon of daemons) await stopDaemon(daemon);
    if (savedHome === undefined) delete process.env.TERMBRIDGE_HOME;
    else process.env.TERMBRIDGE_HOME = savedHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
