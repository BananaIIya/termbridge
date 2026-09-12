import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-scope-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { encodeCursor, encodeFrame, FrameParser, ReasonCode } = await import("../../packages/protocol/index.js");
const { pipeNameForUser, readOrCreateToken, writePidFile } = await import("../../packages/security/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

const otherProject = fs.mkdtempSync(path.join(os.tmpdir(), "tb-scope-other-"));

let registry: Registry;
let sessions: SessionManager;
let ipc: IpcServer;

before(async () => {
  registry = new Registry();
  sessions = new SessionManager(registry);
  ipc = new IpcServer(registry, sessions);
  const pipe = await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: Date.now(), pipe });
});

after(async () => {
  await sessions.disposeAll();
  killHomeWorkers();
  await ipc.close();
  registry.close();
});

test("explicit id and cursor cannot reach a terminal from another project", async () => {
  const owner = new DaemonClient();
  const created = await owner.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "scoped",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  const cursor = encodeCursor({ terminalId: id, generation, nextSeq: 1 });

  const stranger = new DaemonClient();
  const inspect = await stranger.request("terminal.inspect", { id, project_root: otherProject });
  assert.equal(inspect.ok, false);
  assert.equal(inspect.code, ReasonCode.AUTH_SCOPE_DENIED);

  const read = await stranger.request("terminal.read", { cursor, project_root: otherProject });
  assert.equal(read.ok, false);
  assert.equal(read.code, ReasonCode.AUTH_SCOPE_DENIED);

  const sent = await stranger.request("terminal.send", {
    id,
    generation,
    text: outputCommand("leak"),
    submit: true,
    project_root: otherProject
  });
  assert.equal(sent.ok, false);
  assert.equal(sent.code, ReasonCode.AUTH_SCOPE_DENIED);

  const stopped = await stranger.request("terminal.stop", { id, generation, force: true, project_root: otherProject });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, ReasonCode.AUTH_SCOPE_DENIED);

  const sameProject = await stranger.request("terminal.inspect", { id, project_root: home });
  assert.ok(sameProject.ok || sameProject.code === ReasonCode.NO_OUTPUT_YET, sameProject.message);
  assert.equal((sameProject.terminal as { id: string }).id, id);

  await owner.request("terminal.stop", { id, generation, force: true });
  await owner.request("terminal.delete", { generation: 1, id });
});

test("a stolen client_id cannot release another connection's lease", async () => {
  const owner = new DaemonClient();
  const created = await owner.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "leased",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  const leased = await owner.request("terminal.lease", { id, generation, ttl_ms: 20000, project_root: home });
  assert.equal(leased.ok, true, leased.message);

  const audit = await owner.request<{ events?: { action: string; client_id: string | null }[] }>("audit.list", {
    limit: 20
  });
  const holder = (audit.events ?? []).find((event) => event.action === "lease")?.client_id;
  assert.ok(holder, "lease audit must record the server-assigned client id");

  const stolen = await rawRequest({
    method: "terminal.lease",
    params: { id, generation, release: true, project_root: home },
    client_id: holder
  });
  assert.equal(stolen.ok, false, stolen.message);
  assert.equal(stolen.code, ReasonCode.CONTROL_CONFLICT);

  const stillHeld = await new DaemonClient().request("terminal.send", {
    id,
    generation,
    text: outputCommand("stolen"),
    submit: true,
    project_root: home
  });
  assert.equal(stillHeld.ok, false);
  assert.equal(stillHeld.code, ReasonCode.CONTROL_CONFLICT);

  await owner.request("terminal.lease", { id, generation, release: true, project_root: home });
  await owner.request("terminal.stop", { id, generation, force: true });
  await owner.request("terminal.delete", { generation: 1, id });
});

test("replacing auth.token rotates the secret without a daemon restart", async () => {
  const { generateToken, tokenPath } = await import("../../packages/security/index.js");
  const oldToken = readOrCreateToken();
  const newToken = generateToken();
  fs.writeFileSync(tokenPath(), newToken, { encoding: "utf8", mode: 0o600 });
  try {
    const withOld = await rawRequest({ method: "ping", params: {}, client_id: "old", auth: oldToken });
    assert.equal(withOld.ok, false);
    assert.equal(withOld.code, ReasonCode.AUTH_FAILED);
    const withNew = await rawRequest({ method: "ping", params: {}, client_id: "new", auth: newToken });
    assert.equal(withNew.ok, true, withNew.message);
  } finally {
    fs.writeFileSync(tokenPath(), oldToken, { encoding: "utf8", mode: 0o600 });
  }
});

async function rawRequest(input: {
  method: string;
  params: Record<string, unknown>;
  client_id: string;
  auth?: string;
}): Promise<{ ok: boolean; code?: string; message?: string }> {
  const token = input.auth ?? readOrCreateToken();
  const socket = net.connect(pipeNameForUser());
  const parser = new FrameParser();
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const id = 1;
    socket.write(
      encodeFrame({
        jsonrpc: "2.0",
        id,
        method: input.method,
        params: input.params,
        auth: token,
        client_id: input.client_id
      })
    );
    const result = await new Promise<{ ok: boolean; code?: string; message?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("raw IPC timeout")), 5000);
      socket.on("data", (chunk) => {
        for (const message of parser.push(chunk)) {
          const rec = message as {
            id?: number;
            result?: { ok?: boolean; code?: string; message?: string };
            error?: { code: number; message: string; data?: { code?: string } };
          };
          if (rec.id !== id) continue;
          if (rec.error) {
            clearTimeout(timer);
            resolve({
              ok: false,
              code: rec.error.data?.code,
              message: rec.error.message
            });
            return;
          }
          if (rec.result) {
            clearTimeout(timer);
            resolve({
              ok: Boolean(rec.result.ok),
              code: rec.result.code,
              message: rec.result.message
            });
          }
        }
      });
    });
    return result;
  } finally {
    socket.destroy();
  }
}
