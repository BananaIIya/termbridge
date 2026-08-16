import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { afterEach, test } from "node:test";

import { WorkerClient } from "../../apps/daemon/worker-client.js";
import { IpcSession } from "../../packages/ipc-client/index.js";
import { encodeFrame, FrameParser, type JsonRpcRequest } from "../../packages/protocol/index.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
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

test("worker IPC ignores a delayed close from the previous connection", async () => {
  const harness = await createDelayedResponseServer();
  const client = new WorkerClient(harness.pipe, "test-token");
  cleanups.push(() => client.close());

  await client.connect();
  const releaseOldClose = delayNextClose(client);
  client.close();
  await client.connect();

  const responsePromise = client.request<{ pong?: boolean }>("ping", {}, 2000);
  const pending = await harness.nextRequest();
  releaseOldClose();
  pending.respond({ pong: true });

  const response = await responsePromise;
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
