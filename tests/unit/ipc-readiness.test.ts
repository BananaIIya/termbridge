import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

// An instance of its own, with automatic startup off, so nothing here can
// reach or start a real daemon.
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-ready-")));
process.env.TERMBRIDGE_HOME = home;
fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon: { autostart: false, start_mode: "manual" } }));

const { DaemonClient, ensureDaemonRunning } = await import("../../packages/ipc-client/index.js");
const { encodeFrame, FrameParser } = await import("../../packages/protocol/index.js");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(home, { recursive: true, force: true }));

test("with no daemon socket and no daemon process, the probe gives up at once", async () => {
  const started = Date.now();
  await assert.rejects(ensureDaemonRunning(), (error: { code?: string }) => error.code === "DAEMON_UNAVAILABLE");
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test("an AUTH_FAILED ping is final: no retries until the deadline", async () => {
  const pipe = path.join(os.tmpdir(), `tb-auth-${randomUUID().slice(0, 8)}.sock`);
  let pings = 0;
  const server = net.createServer((socket) => {
    const parser = new FrameParser();
    socket.on("data", (chunk) => {
      for (const message of parser.push(chunk) as Array<{ id: number }>) {
        pings++;
        socket.write(encodeFrame({ jsonrpc: "2.0", id: message.id, error: { code: -32001, message: "Sandboxed processes can't drive TermBridge", data: { code: "AUTH_FAILED" } } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const client = new DaemonClient("token", pipe);
  cleanups.push(() => client.close());
  const started = Date.now();
  await assert.rejects(client.ensureReady(5000), (error: { code?: string; message?: string }) => error.code === "AUTH_FAILED" && /Sandboxed/.test(error.message ?? ""));
  assert.equal(pings, 1);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});
