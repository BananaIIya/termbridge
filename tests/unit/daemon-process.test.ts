import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { startDaemon, waitForExit } from "../helpers/daemon-process.js";

test("waitForExit cancels its force-kill timer after a normal exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let kills = 0;
  const child = { kill: () => { kills += 1; } } as unknown as ChildProcess;
  assert.equal(await waitForExit({ child, pid: 1, pipe: "unused", home: "unused", exited: Promise.resolve(0) }, 100), 0);
  t.mock.timers.tick(100);
  assert.equal(kills, 0);
});

test("failed daemon startup reaps the child and handles spawn errors", { skip: process.platform === "win32" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-daemon-helper-"));
  const savedBin = process.env.TERMBRIDGE_DAEMON_BIN;
  const bin = path.join(home, "fake-daemon.mjs");
  const pidFile = path.join(home, "child.pid");
  try {
    fs.writeFileSync(bin, `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
fs.writeFileSync(path.join(process.env.TERMBRIDGE_HOME, "child.pid"), String(process.pid));
if (process.env.START_MODE === "invalid") console.log("not JSON");
if (process.env.START_MODE === "rejected") console.log(JSON.stringify({ ok: false }));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    process.env.TERMBRIDGE_DAEMON_BIN = bin;
    for (const mode of ["invalid", "rejected", "silent"]) {
      fs.rmSync(pidFile, { force: true });
      await assert.rejects(startDaemon(home, { START_MODE: mode }, 1000));
      const pid = Number(fs.readFileSync(pidFile, "utf8"));
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `startup mode ${mode} left its child running`);
    }
    fs.writeFileSync(bin, "#!/nonexistent/termbridge-test-interpreter\n");
    await assert.rejects(startDaemon(home, {}, 300), { code: "ENOENT" });
  } finally {
    if (savedBin === undefined) delete process.env.TERMBRIDGE_DAEMON_BIN;
    else process.env.TERMBRIDGE_DAEMON_BIN = savedBin;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
