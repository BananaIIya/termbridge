import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { after, test } from "node:test";

const home = fs.mkdtempSync(`${os.tmpdir()}/tb-flush-`);
process.env.TERMBRIDGE_HOME = home;

const { spawnWorkerProcess, waitForWorker } = await import("../../apps/daemon/worker-spawn.js");
const { WorkerClient } = await import("../../apps/daemon/worker-client.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

after(() => {
  killHomeWorkers();
});

function rssMb(pid: number): number {
  if (process.platform === "darwin") {
    return Number(execFileSync("/bin/ps", ["-p", String(pid), "-o", "rss="], { encoding: "utf8" }).trim()) / 1024;
  }
  if (process.platform !== "win32") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const match = /VmRSS:\s+(\d+)\s+kB/.exec(stat);
      return match ? Number(match[1]) / 1024 : -1;
    } catch {
      return -1;
    }
  }
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).WorkingSet64`],
      { encoding: "utf8", windowsHide: true }
    );
    return Number(out.trim()) / 1024 / 1024;
  } catch {
    return -1;
  }
}

test("worker keeps flushing after the first PTY batch", { timeout: 25000 }, async () => {
  const id = randomUUID();
  const spawned = spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 80, rows: 24 });
  assert.ok(spawned.pid && processExists(spawned.pid), "worker process started");
  const meta = await waitForWorker(id, 15000, 1, spawned.child);
  const client = new WorkerClient(meta.pipe);
  try {
    await client.connect(4000);
    const first = await client.request<{ latest_seq: number }>("inspect", {}, 4000);
    await client.request("send", { text: joinedOutput("flush-", "ready"), submit: true });
    const deadline = Date.now() + 10000;
    let inspect: { latest_seq?: number; recent_output?: string; ok?: boolean } | undefined;
    while (Date.now() < deadline) {
      inspect = await client.request("inspect", {}, 4000);
      if (String(inspect.recent_output || "").includes("flush-ready")) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.equal(inspect?.ok, true);
    assert.match(String(inspect?.recent_output || ""), /flush-ready/);
    assert.ok((inspect?.latest_seq ?? 0) > first.latest_seq, `expected a second flushed batch, seq=${inspect?.latest_seq}`);
    const pong = await client.request<{ ok?: boolean }>("ping", {}, 2000);
    assert.equal(pong.ok, true);
    const rss = rssMb(meta.pid);
    if (rss > 0) {
      assert.ok(rss < 400, `worker RSS ${rss.toFixed(1)}MB after prompt; flush lock is likely stuck`);
    }
  } finally {
    client.close();
    try {
      process.kill(meta.pid);
    } catch {
      // ignore
    }
  }
});
