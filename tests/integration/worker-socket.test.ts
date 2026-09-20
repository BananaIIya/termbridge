import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-worker-sock-"));
process.env.TERMBRIDGE_HOME = home;

// Black-box: the native worker is started and driven the way the daemon does
// it, through the boot file and its RPC socket.
const { spawnWorkerProcess, waitForWorker } = await import("../helpers/worker-process.js");
const { WorkerClient } = await import("../helpers/worker-client.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { socketDirectory } = await import("../../packages/state-paths/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

const mac = { skip: process.platform !== "darwin" };

after(() => {
  killHomeWorkers();
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(40);
  }
  return false;
}

function workerSockName(): string {
  return `termbridge-worker-${randomBytes(8).toString("hex")}.sock`;
}

function listenUnix(sockPath: string): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(sockPath, () => resolve(server));
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function makeStaleSocket(sockPath: string): Promise<void> {
  // server.close() unlinks on current Node; process.exit does not, which is the
  // worker bug we are covering. Leave a named socket with no listener.
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["-e", `require("net").createServer().listen(${JSON.stringify(sockPath)},()=>process.exit(0))`],
      { stdio: "ignore" }
    );
    child.once("error", reject);
    child.once("exit", () => {
      if (fs.existsSync(sockPath)) resolve();
      else reject(new Error(`child exit did not leave ${sockPath}`));
    });
  });
}

async function accepts(sockPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.connect(sockPath);
    const done = (live: boolean) => {
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => done(false), 200);
    sock.once("connect", () => { clearTimeout(timer); done(true); });
    sock.once("error", () => { clearTimeout(timer); done(false); });
  });
}

async function spawnReady(generation = 1) {
  const id = randomUUID();
  const spawned = spawnWorkerProcess({ id, generation, cwd: home, cols: 40, rows: 10 });
  assert.ok(spawned.pid && processExists(spawned.pid), "worker process started");
  const meta = await waitForWorker(id, 15000, generation, spawned.child);
  return { id, pid: spawned.pid, meta };
}

async function waitDead(pid: number, ms: number): Promise<boolean> {
  return waitFor(() => !processExists(pid), ms);
}

describe("worker sockets", { concurrency: 1, ...mac }, () => {
test("SIGTERM, shutdown RPC and PTY exit unlink the worker socket", { timeout: 30000 }, async () => {
  const dir = socketDirectory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const stalePath = path.join(dir, workerSockName());
  await makeStaleSocket(stalePath);
  assert.equal(fs.existsSync(stalePath), true);

  const term = await spawnReady(1);
  assert.equal(fs.existsSync(term.meta.pipe), true);
  assert.ok(await waitFor(() => !fs.existsSync(stalePath), 10000), `sweep left stale socket ${stalePath}`);

  try { process.kill(term.meta.pid, "SIGTERM"); } catch { /* ignore */ }
  assert.ok(await waitDead(term.meta.pid, 4000), "SIGTERM worker did not exit");
  assert.equal(fs.existsSync(term.meta.pipe), false, "SIGTERM left the listen socket behind");

  const shut = await spawnReady(2);
  const client = new WorkerClient(shut.meta.pipe);
  try {
    await client.connect(4000);
    await client.request("shutdown", {}, 4000);
  } finally {
    client.close();
  }
  assert.ok(await waitDead(shut.meta.pid, 4000), "shutdown worker did not exit");
  assert.equal(fs.existsSync(shut.meta.pipe), false, "shutdown RPC left the listen socket behind");

  const normal = await spawnReady(3);
  const normalClient = new WorkerClient(normal.meta.pipe);
  try {
    await normalClient.connect(4000);
    await normalClient.request("send", { text: "exit", submit: true }, 4000);
  } finally {
    normalClient.close();
  }
  assert.ok(await waitDead(normal.meta.pid, 8000), "PTY-exit worker did not exit");
  assert.equal(fs.existsSync(normal.meta.pipe), false, "normal PTY exit left the listen socket behind");
});

test("socket sweep and exit unlink skip a live worker socket", { timeout: 25000 }, async () => {
  const dir = socketDirectory();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const livePath = path.join(dir, workerSockName());
  const live = await listenUnix(livePath);
  try {
    const first = await spawnReady(1);
    assert.equal(await accepts(livePath), true, "sweep removed a socket that still had a listener");

    const second = await spawnReady(2);
    try { process.kill(first.meta.pid, "SIGTERM"); } catch { /* ignore */ }
    assert.ok(await waitDead(first.meta.pid, 4000), "first worker did not exit");
    assert.equal(fs.existsSync(first.meta.pipe), false);
    assert.equal(fs.existsSync(second.meta.pipe), true, "exiting worker unlinked a different live worker socket");
    assert.equal(await accepts(second.meta.pipe), true);
    assert.equal(await accepts(livePath), true);

    try { process.kill(second.meta.pid, "SIGTERM"); } catch { /* ignore */ }
    assert.ok(await waitDead(second.meta.pid, 4000));
    assert.equal(fs.existsSync(second.meta.pipe), false);
    assert.equal(await accepts(livePath), true);
  } finally {
    await closeServer(live);
    try { fs.unlinkSync(livePath); } catch { /* ignore */ }
  }
});

test("exit unlink refuses to remove a rebound socket at the same path", { timeout: 20000 }, async () => {
  const worker = await spawnReady(1);
  const pipe = worker.meta.pipe;
  const before = fs.lstatSync(pipe);
  fs.unlinkSync(pipe);
  const replacement = await listenUnix(pipe);
  try {
    try { process.kill(worker.meta.pid, "SIGTERM"); } catch { /* ignore */ }
    assert.ok(await waitDead(worker.meta.pid, 4000));
    assert.equal(fs.existsSync(pipe), true, "exit unlinked a replacement listener's socket");
    const after = fs.lstatSync(pipe);
    assert.equal(after.isSocket(), true);
    assert.ok(after.ino !== before.ino || after.dev !== before.dev);
    assert.equal(await accepts(pipe), true);
  } finally {
    await closeServer(replacement);
    try { fs.unlinkSync(pipe); } catch { /* ignore */ }
  }
});
});
