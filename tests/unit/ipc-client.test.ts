import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";

import { IpcSession } from "../../packages/ipc-client/index.js";
import { encodeFrame, FrameParser, type JsonRpcRequest } from "../../packages/protocol/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

for (const loss of ["close", "timeout"] as const) test(`delivered input with a lost ${loss} is unconfirmed and never replayed`, async () => {
  let deliveries = 0;
  const pipe = path.join(os.tmpdir(), `tb-ack-${randomUUID()}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    const parser = new FrameParser();
    socket.on("data", chunk => {
      for (const _request of parser.push(chunk)) {
        deliveries++;
        if (loss === "close") socket.destroy();
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const client = new IpcSession("test-token", pipe);
  cleanups.push(() => client.close());
  const result = await client.request("terminal.send", { text: "execute once" }, 100);
  assert.equal(result.code, "INPUT_UNCONFIRMED");
  assert.equal(result.delivery, "unconfirmed");
  assert.equal(deliveries, 1);
});

test("a failed connection is unavailable and a real rejection retains its code", async () => {
  const missing = new IpcSession("test-token", path.join(os.tmpdir(), `tb-missing-${randomUUID()}.sock`));
  cleanups.push(() => missing.close());
  assert.equal((await missing.request("terminal.send", { text: "never sent" })).code, "DAEMON_UNAVAILABLE");
  const harness = await createDelayedResponseServer();
  const client = new IpcSession("test-token", harness.pipe);
  cleanups.push(() => client.close());
  const pending = client.request("terminal.send", { text: "refused" });
  (await harness.nextRequest()).respond({ ok: false, code: "RESOURCE_EXHAUSTED", message: "queue full" });
  assert.equal((await pending).code, "RESOURCE_EXHAUSTED");
});

test("a stalled daemon bounds client input, reports unsent overload and recovers after drain", async () => {
  const pipe = path.join(os.tmpdir(), `tb-budget-${randomUUID().slice(0, 16)}.sock`);
  const received: string[] = [];
  let peer!: net.Socket;
  const server = net.createServer(socket => {
    peer = socket;
    socket.pause();
    const parser = new FrameParser();
    socket.on("data", chunk => {
      for (const message of parser.push(chunk)) {
        const request = message as JsonRpcRequest;
        received.push(String(request.params?.text ?? request.method));
        if (request.id !== undefined) socket.write(encodeFrame({ jsonrpc: "2.0", id: request.id, result: { ok: true, code: "OK" } }));
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(pipe, resolve); });
  cleanups.push(() => { peer?.destroy(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const client = new IpcSession("test-token", pipe);
  cleanups.push(() => client.close());
  const rejected: any[] = []; client.onNotification = note => rejected.push(note);
  await client.connect();
  let accepted = true;
  for (let i = 0; i < 1024 && accepted; i++) accepted = client.notify("terminal.send", { text: "x".repeat(65536) });
  assert.equal(accepted, false, "the notification producer must hit a finite budget");
  assert.equal(rejected.at(-1)?.params.code, "RESOURCE_EXHAUSTED");
  const marker = "must-not-send" + "x".repeat(65536);
  const refused = await client.request("terminal.send", { text: marker });
  assert.equal(refused.code, "RESOURCE_EXHAUSTED");
  assert.equal(refused.delivery, undefined, "a locally refused frame has no delivery uncertainty");
  const socket = (client as unknown as { socket: net.Socket }).socket;
  assert.ok(socket.writableLength <= 1024 * 1024);
  const deadline = Date.now() + 2000;
  while (!peer && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(peer);
  peer.resume();
  while (socket.writableLength && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await client.request("ping", {}, 1000)).ok, true);
  assert.ok(!received.includes(marker), "rejected input must never be replayed after drain");
  client.close();
  assert.equal(client.notify("terminal.send", { text: "disconnected" }), false);
  assert.equal(rejected.at(-1)?.params.code, "DAEMON_UNAVAILABLE");
});

test("an unconfirmed run retains the operation id for reconciliation", async () => {
  const harness = await createDelayedResponseServer();
  const client = new IpcSession("test-token", harness.pipe);
  cleanups.push(() => client.close());
  const pending = client.request("terminal.run", { operation_id: "stable-operation" }, 100);
  await harness.nextRequest();
  const result = await pending;
  assert.equal(result.code, "INPUT_UNCONFIRMED");
  assert.equal(result.operation_id, "stable-operation");
});

test("daemon IPC ignores a delayed close from the previous connection", async () => {
  const harness = await createDelayedResponseServer();
  const client = new IpcSession("test-token", harness.pipe, "reconnect-test");
  cleanups.push(() => client.close());

  await client.connect();
  const releaseOldClose = delayNextClose(client);
  client.close();
  await client.connect();

  const responsePromise = client.request<{ pong?: boolean }>("ping", {}, 2000);
  const pending = await harness.nextRequest();
  releaseOldClose();
  pending.respond({ ok: true, pong: true });

  const response = await responsePromise;
  assert.equal(response.ok, true, response.message);
  assert.equal(response.pong, true);
});

function delayNextClose(client: object): () => void {
  const socket = (client as { socket: net.Socket | null }).socket;
  assert.ok(socket);
  const originalEmit = socket.emit.bind(socket);
  let delayed: unknown[] | null = null;
  (socket as net.Socket & { emit: (...args: unknown[]) => boolean }).emit = (...args: unknown[]) => {
    if (args[0] === "close" && !delayed) {
      delayed = args;
      return true;
    }
    return originalEmit(...(args as Parameters<typeof socket.emit>));
  };
  return () => {
    assert.ok(delayed, "the previous socket must have reached close before reconnect validation");
    originalEmit(...(delayed as Parameters<typeof socket.emit>));
  };
}

async function createDelayedResponseServer(): Promise<{
  pipe: string;
  nextRequest: () => Promise<{ respond: (result: unknown) => void }>;
}> {
  const pipe = `\\\\.\\pipe\\termbridge-reconnect-${randomUUID()}`;
  let resolveRequest!: (value: { respond: (result: unknown) => void }) => void;
  let next = new Promise<{ respond: (result: unknown) => void }>((resolve) => {
    resolveRequest = resolve;
  });
  const server = net.createServer((socket) => {
    const parser = new FrameParser();
    socket.on("data", (chunk) => {
      for (const message of parser.push(chunk)) {
        const request = message as JsonRpcRequest;
        resolveRequest({
          respond(result) {
            socket.write(encodeFrame({ jsonrpc: "2.0", id: request.id, result }));
          }
        });
        next = new Promise((resolve) => {
          resolveRequest = resolve;
        });
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(pipe, resolve);
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { pipe, nextRequest: () => next };
}
