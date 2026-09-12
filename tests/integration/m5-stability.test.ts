import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m5-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { pipeNameForUser, writePidFile } = await import("../../packages/security/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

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

test("wait, search, lease conflict, and ui.status", async () => {
  const a = new DaemonClient();
  const b = new DaemonClient();
  const created = await a.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "stable",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  const waiting = a.request<{ matched?: boolean; reason?: string; content?: string }>(
    "terminal.wait",
    { id, project_root: home, pattern: "wait-hit", timeout_ms: 12000 },
    18000
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const sent = await a.request("terminal.send", {
    id,
    generation,
    text: outputCommand("wait-hit search-needle"),
    submit: true
  });
  assert.equal(sent.ok, true, sent.message);
  const waited = await waiting;
  assert.equal(waited.ok, true, waited.message);
  assert.equal(waited.matched, true);
  assert.match(String(waited.content || ""), /wait-hit/);

  const found = await a.request<{ hits?: { text: string }[]; count?: number }>("terminal.search", {
    id,
    project_root: home,
    query: "search-needle"
  });
  assert.equal(found.ok, true, found.message);
  assert.ok((found.count ?? 0) >= 1);
  assert.ok((found.hits ?? []).some((hit) => hit.text.includes("search-needle")));

  const leased = await a.request("terminal.lease", { id, generation, ttl_ms: 15000 });
  assert.equal(leased.ok, true, leased.message);
  const blocked = await b.request("terminal.send", {
    id,
    generation,
    text: outputCommand("nope"),
    submit: true,
    project_root: home
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, ReasonCode.CONTROL_CONFLICT);
  const released = await a.request("terminal.lease", { id, generation, release: true });
  assert.equal(released.ok, true, released.message);
  const after = await b.request("terminal.send", {
    id,
    generation,
    text: outputCommand("lease-free"),
    submit: true,
    project_root: home
  });
  assert.equal(after.ok, true, after.message);

  const status = await a.request<{
    terminals?: { name: string; reachable?: boolean }[];
    workers?: { ok: boolean }[];
  }>("ui.status");
  assert.equal(status.ok, true, status.message);
  assert.ok((status.terminals ?? []).some((row) => row.name === "stable" && row.reachable));
  assert.ok((status.workers ?? []).some((worker) => worker.ok));

  const timedOut = await a.request("terminal.wait", {
    id,
    project_root: home,
    pattern: "this-will-not-appear-m5",
    timeout_ms: 400
  }, 4000);
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, ReasonCode.WAIT_TIMEOUT);

  await a.request("terminal.stop", { id, generation, force: true });
  await a.request("terminal.delete", { generation: 1, id });
});

test("concurrent create with the same name reuses one worker", async () => {
  const a = new DaemonClient();
  const b = new DaemonClient();
  const [first, second] = await Promise.all([
    a.request<{ terminal?: { id: string }; reused?: boolean }>("terminal.create", {
      name: "same-name",
      project_root: home
    }),
    b.request<{ terminal?: { id: string }; reused?: boolean }>("terminal.create", {
      name: "same-name",
      project_root: home
    })
  ]);
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, true, second.message);
  assert.equal(first.terminal?.id, second.terminal?.id);
  assert.equal(Boolean(first.reused) || Boolean(second.reused), true);
  const id = first.terminal!.id;
  const inspect = await a.request<{ terminal?: { generation: number } }>("terminal.inspect", {
    id,
    project_root: home
  });
  await a.request("terminal.stop", { id, generation: inspect.terminal?.generation ?? 1, force: true });
  await a.request("terminal.delete", { generation: 1, id });
});
