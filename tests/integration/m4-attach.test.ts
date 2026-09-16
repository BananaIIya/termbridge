import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m4-"));
process.env.TERMBRIDGE_HOME = home;


const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { encodeCursor } = await import("../../packages/protocol/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

let daemon: DaemonProcess;

before(async () => {
  daemon = await startDaemon(home);
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
});

test("attach streams output, resize is recorded, detach leaves an audit trail", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "attachme",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  const session = new IpcSession();
  await session.connect();
  const chunks: string[] = [];
  session.onNotification = (note) => {
    if (note.method === "terminal.output" && typeof note.params?.data === "string") {
      chunks.push(note.params.data);
    }
    if (note.method === "terminal.gap") {
      const fromSeq = Number(note.params?.from_seq);
      if (!Number.isFinite(fromSeq) || fromSeq < 1) return;
      void session
        .request<{ content?: string }>("terminal.read", {
          cursor: encodeCursor({ terminalId: id, generation, nextSeq: fromSeq }),
          format: "ansi",
          project_root: home
        })
        .then((result) => {
          if (result.ok && result.content) chunks.push(result.content);
        });
    }
  };
  const attached = await session.request("terminal.attach", { id, generation, project_root: home });
  assert.equal(attached.ok, true, attached.message);
  const resized = await session.request<{ cols?: number; rows?: number }>("terminal.resize", {
    id,
    generation,
    cols: 90,
    rows: 24,
    project_root: home
  });
  assert.equal(resized.ok, true, resized.message);
  assert.equal(resized.cols, 90);
  assert.equal(resized.rows, 24);
  const sent = await session.request("terminal.send", {
    id,
    generation,
    text: outputCommand("attach-ok"),
    submit: true,
    project_root: home
  });
  assert.equal(sent.ok, true, sent.message);
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline && !chunks.join("").includes("attach-ok")) {
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.match(chunks.join(""), /attach-ok/);
  const detached = await session.request("terminal.detach", { id });
  assert.equal(detached.ok, true, detached.message);
  session.close();

  const audit = await client.request<{ events?: { action: string }[] }>("audit.list", { limit: 20 });
  const actions = (audit.events ?? []).map((event) => event.action);
  assert.ok(actions.includes("attach"));
  assert.ok(actions.includes("resize"));
  assert.ok(actions.includes("detach"));
  await client.request("terminal.stop", { id, generation, force: true });
  await client.request("terminal.delete", { generation: 1, id });
});
