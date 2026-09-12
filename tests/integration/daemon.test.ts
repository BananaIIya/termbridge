import { outputCommand } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "termbridge-it-"));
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

test("create, send Chinese output, inspect and read", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "simulation",
    project_root: home,
    command: outputCommand("你好 TermBridge")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  let inspect = await client.request<{
    recent_output_plain?: string;
    next_cursor?: string;
    latest_seq?: number;
    terminal?: { created_at?: number; last_output_at?: number | null; latest_seq?: number };
  }>("terminal.inspect", {
    id,
    project_root: home
  });
  const deadline = Date.now() + 12000;
  while (
    Date.now() < deadline &&
    !/你好|TermBridge/.test(String(inspect.recent_output_plain || ""))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    inspect = await client.request("terminal.inspect", { id, project_root: home });
  }
  assert.equal(inspect.ok, true, inspect.message);
  assert.match(String(inspect.recent_output_plain || ""), /你好|TermBridge/);
  assert.ok((String(inspect.recent_output_plain || "").match(/Write-Output '/g)?.length ?? 0) <= 1);
  assert.ok(inspect.next_cursor);
  const createdAt = inspect.terminal?.created_at;
  const lastOut = inspect.terminal?.last_output_at;
  assert.equal(typeof createdAt, "number");
  assert.ok(createdAt! > Date.now() - 60_000 && createdAt! <= Date.now() + 2000);
  assert.ok(lastOut == null || lastOut >= createdAt!, `last_output_at ${lastOut} must not precede created_at ${createdAt}`);
  assert.match(String(inspect.next_cursor), new RegExp(`^tb1:${id}:${generation}:\\d+`));
  assert.equal(
    inspect.next_cursor,
    `tb1:${id}:${generation}:${(inspect.latest_seq ?? inspect.terminal?.latest_seq ?? 0) + 1}`
  );

  const read = await client.request<{ content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "plain",
    project_root: home
  });
  assert.equal(read.ok, true, read.message);
  assert.match(String(read.content || ""), /你好|TermBridge/);
  const events = await client.request<{ content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "events",
    max_bytes: 65536,
    max_lines: 500,
    project_root: home
  });
  const parsed = JSON.parse(String(events.content || "[]")) as Array<{ seq: number; text: string }>;
  const cjk = parsed.find((event) => event.text.includes("你好"));
  if (cjk) {
    const at = Buffer.from(cjk.text, "utf8").indexOf(Buffer.from("你"));
    const tooSmall = await client.request<{ required_bytes?: number }>("terminal.read", {
      cursor: `tb1:${id}:${generation}:${cjk.seq}:${at}`,
      max_bytes: 1,
      project_root: home
    });
    assert.equal(tooSmall.ok, false);
    assert.equal(tooSmall.code, ReasonCode.READ_LIMIT_TOO_SMALL);
    assert.ok((tooSmall.required_bytes ?? 0) >= 3, JSON.stringify(tooSmall));
  }

  const listed = await client.request<{ terminals?: { name: string }[] }>("terminal.list", { project_root: home });
  assert.equal(listed.ok, true);
  assert.equal(listed.terminals?.[0]?.name, "simulation");

  const stopped = await client.request<{ message?: string; force?: boolean }>("terminal.stop", { id, generation, force: true });
  assert.equal(stopped.ok, true, stopped.message);
  assert.match(String(stopped.message || ""), /kill|PTY|worker/i);
  const exitDeadline = Date.now() + 8000;
  let afterStop = await client.request<{ code?: string; terminal?: { status?: string } }>("terminal.inspect", { id, project_root: home });
  while (
    Date.now() < exitDeadline &&
    afterStop.terminal?.status !== "EXITED" &&
    afterStop.code !== "TERMINAL_EXITED"
  ) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    afterStop = await client.request("terminal.inspect", { id, project_root: home });
  }
  const sentAfterExit = await client.request("terminal.send", { id, generation, text: "echo after-exit", submit: true, project_root: home });
  assert.equal(sentAfterExit.ok, false);
  assert.equal(sentAfterExit.code, ReasonCode.TERMINAL_EXITED, sentAfterExit.message);
  const leaseAfterExit = await client.request("terminal.lease", { id, generation, ttl_ms: 1000, project_root: home });
  assert.equal(leaseAfterExit.ok, false);
  assert.equal(leaseAfterExit.code, ReasonCode.TERMINAL_EXITED, leaseAfterExit.message);

  const deleted = await client.request("terminal.delete", { generation: 1, id });
  assert.equal(deleted.ok, true, deleted.message);
});

test("send and search reject empty, NUL and oversized input instead of succeeding", async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "bounds-input",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  const emptySend = await client.request("terminal.send", { id, generation, text: "", submit: false, project_root: home });
  assert.equal(emptySend.ok, false);
  assert.equal(emptySend.code, ReasonCode.INVALID_ARGUMENT);
  const enter = await client.request("terminal.send", { id, generation, text: "", submit: true, project_root: home });
  assert.equal(enter.ok, true, enter.message);
  const nul = await client.request("terminal.send", { id, generation, text: "a\0b", submit: false, project_root: home });
  assert.equal(nul.ok, false);
  assert.equal(nul.code, ReasonCode.INVALID_ARGUMENT);
  const oversize = await client.request("terminal.send", { id, generation, text: "x".repeat(65537), submit: false, project_root: home });
  assert.equal(oversize.ok, false);
  assert.equal(oversize.code, ReasonCode.INVALID_ARGUMENT);
  const emptySearch = await client.request("terminal.search", { id, query: "", project_root: home });
  assert.equal(emptySearch.ok, false);
  assert.equal(emptySearch.code, ReasonCode.INVALID_ARGUMENT);
  await client.request("terminal.stop", { id, generation, force: true });
  await client.request("terminal.delete", { generation: 1, id });
});

test("missing terminal returns NO_MANAGED_TERMINAL", async () => {
  const client = new DaemonClient();
  const result = await client.request("terminal.inspect", {
    project_root: path.join(home, "empty-project")
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, ReasonCode.NO_MANAGED_TERMINAL);
  assert.equal(result.recoveries?.[0]?.tool, "terminal_create");
});

test("repeating a command does not leak PSReadLine prediction frames into plain output", async () => {
  const client = new DaemonClient();
  const command = outputCommand("prediction-probe");
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "prediction",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;

  // Input that reaches the pty before the shell's line editor is running is
  // echoed twice: once by the tty in canonical mode, then again when the editor
  // redraws the line. That is terminal behaviour, not a prediction frame, so
  // prove the shell is reading and executing before counting echoes.
  const ready = outputCommand("prediction-ready");
  const readyDeadline = Date.now() + 15000;
  let readySeen = false;
  while (Date.now() < readyDeadline && !readySeen) {
    await client.request("terminal.send", { id, generation, text: ready, submit: true });
    for (let i = 0; i < 10 && !readySeen; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const probe = await client.request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
      readySeen = /^prediction-ready\s*$/m.test(String(probe.recent_output_plain || ""));
    }
  }
  assert.ok(readySeen, "shell never became ready to read commands");

  for (let i = 0; i < 2; i += 1) {
    const sent = await client.request("terminal.send", { id, generation, text: command, submit: true });
    assert.equal(sent.ok, true, sent.message);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (String(inspect.recent_output_plain || "").match(/^prediction-probe\s*$/gm)?.length ?? 0) < 2) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    inspect = await client.request("terminal.inspect", { id, project_root: home });
  }
  const plain = String(inspect.recent_output_plain || "");
  assert.equal(plain.match(/^prediction-probe\s*$/gm)?.length, 2, plain);
  assert.equal(plain.split(command).length - 1, 2, plain);

  await client.request("terminal.stop", { id, generation, force: true });
  await client.request("terminal.delete", { generation: 1, id });
});

test("reusing a named terminal applies keep_awake to the live worker", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number; worker_pid?: number | null } }>("terminal.create", {
    name: "keep-awake-reuse",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  const workerPid = created.terminal!.worker_pid;
  const assertionsFor = (pid: number) =>
    execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("caffeinate") && line.includes(`-w ${pid}`));
  const untilAssertions = async (pid: number, count: number) => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (assertionsFor(pid).length === count) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`expected ${count} caffeinate process(es) watching ${pid}`);
  };
  try {
    let inspect = await client.request<{ keep_awake?: boolean }>("terminal.inspect", { id, project_root: home });
    assert.equal(inspect.keep_awake, false);
    const reusedOn = await client.request<{ reused?: boolean }>("terminal.create", {
      name: "keep-awake-reuse",
      project_root: home,
      keep_awake: true
    });
    assert.equal(reusedOn.ok, true, reusedOn.message);
    assert.equal(reusedOn.reused, true);
    inspect = await client.request<{ keep_awake?: boolean }>("terminal.inspect", { id, project_root: home });
    assert.equal(inspect.keep_awake, true);
    if (workerPid) await untilAssertions(workerPid, 1);
    const reusedOff = await client.request<{ reused?: boolean }>("terminal.create", {
      name: "keep-awake-reuse",
      project_root: home,
      keep_awake: false
    });
    assert.equal(reusedOff.ok, true, reusedOff.message);
    assert.equal(reusedOff.reused, true);
    inspect = await client.request<{ keep_awake?: boolean }>("terminal.inspect", { id, project_root: home });
    assert.equal(inspect.keep_awake, false);
    if (workerPid) await untilAssertions(workerPid, 0);
  } finally {
    await client.request("terminal.stop", { id, generation, force: true });
    await client.request("terminal.delete", { generation: 1, id });
  }
});
