import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-m2-"));
process.env.TERMBRIDGE_HOME = home;

const { IpcServer } = await import("../../apps/daemon/ipc.js");
const { Registry } = await import("../../apps/daemon/registry.js");
const { SessionManager } = await import("../../apps/daemon/sessions.js");
const { DaemonClient, startDaemonDetached } = await import("../../packages/ipc-client/index.js");
const { ReasonCode } = await import("../../packages/protocol/index.js");
const { pipeNameForUser, processExists, readPidFile, writePidFile } = await import("../../packages/security/index.js");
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

async function waitFor(client: DaemonClient, id: string, pattern: RegExp, ms = 12000) {
  const deadline = Date.now() + ms;
  let inspect = await client.request<{ recent_output_plain?: string }>("terminal.inspect", {
    id,
    project_root: home
  });
  while (Date.now() < deadline && !pattern.test(String(inspect.recent_output_plain || ""))) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    inspect = await client.request("terminal.inspect", { id, project_root: home });
  }
  return inspect;
}

test("two clients keep independent cursors", async () => {
  const a = new DaemonClient();
  const b = new DaemonClient();
  const created = await a.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "dual",
    project_root: home,
    command: joinedOutput("cursor-", "one")
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  const generation = created.terminal!.generation;
  await waitFor(a, id, /^\s*cursor-one\s*$/m);
  const firstA = await a.request<{ next_cursor?: string; content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "plain"
  });
  const firstB = await b.request<{ next_cursor?: string; content?: string }>("terminal.read", {
    cursor: `tb1:${id}:${generation}:1`,
    format: "plain",
    project_root: home
  });
  assert.equal(firstA.ok, true, firstA.message);
  assert.equal(firstB.ok, true, firstB.message);
  assert.equal(firstA.next_cursor, firstB.next_cursor);
  await a.request("terminal.send", { id, generation, text: joinedOutput("cursor-", "two"), submit: true });
  await waitFor(a, id, /^\s*cursor-two\s*$/m);
  const moreA = await a.request<{ content?: string }>("terminal.read", { cursor: firstA.next_cursor, format: "plain" });
  const moreB = await b.request<{ content?: string }>("terminal.read", {
    cursor: firstB.next_cursor,
    format: "plain",
    project_root: home
  });
  assert.match(String(moreA.content || ""), /cursor-two/);
  assert.match(String(moreB.content || ""), /cursor-two/);
  await a.request("terminal.stop", { id, generation, force: true });
  await a.request("terminal.delete", { generation: 1, id });
});

test("worktree list keeps trees separate and exposes other_worktrees", async (t) => {
  let gitOk = true;
  try {
    execFileSync("git", ["--version"], { stdio: "ignore", windowsHide: true });
  } catch {
    gitOk = false;
  }
  if (!gitOk) {
    t.skip("git is not available");
    return;
  }
  const repo = path.join(home, "repo");
  const extra = path.join(home, "worktree-b");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init"], { cwd: repo, stdio: "ignore", windowsHide: true });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"], {
    cwd: repo,
    stdio: "ignore",
    windowsHide: true
  });
  execFileSync("git", ["worktree", "add", extra], { cwd: repo, stdio: "ignore", windowsHide: true });
  const client = new DaemonClient();
  const mainTerm = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "main",
    project_root: repo
  });
  const sideTerm = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: "side",
    project_root: extra
  });
  assert.equal(mainTerm.ok, true, mainTerm.message);
  assert.equal(sideTerm.ok, true, sideTerm.message);
  const fromMain = await client.request<{
    terminals?: { name: string }[];
    other_worktrees?: { name: string }[];
  }>("terminal.list", { project_root: repo });
  const fromSide = await client.request<{
    terminals?: { name: string }[];
    other_worktrees?: { name: string }[];
  }>("terminal.list", { project_root: extra });
  assert.deepEqual((fromMain.terminals ?? []).map((row) => row.name), ["main"]);
  assert.ok((fromMain.other_worktrees ?? []).some((row) => row.name === "side"));
  assert.deepEqual((fromSide.terminals ?? []).map((row) => row.name), ["side"]);
  await client.request("terminal.delete", { generation: 1, id: mainTerm.terminal!.id });
  await client.request("terminal.delete", { generation: 1, id: sideTerm.terminal!.id });
});

test("path case variants resolve to the same project", async () => {
  if (process.platform !== "win32") return;
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string } }>("terminal.create", {
    name: "casefold",
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const flipped = home[0] === home[0]!.toUpperCase() ? home[0]!.toLowerCase() + home.slice(1) : home[0]!.toUpperCase() + home.slice(1);
  const listed = await client.request<{ terminals?: { name: string }[] }>("terminal.list", { project_root: flipped });
  assert.equal(listed.ok, true, listed.message);
  assert.ok((listed.terminals ?? []).some((row) => row.name === "casefold"));
  await client.request("terminal.delete", { generation: 1, id: created.terminal!.id });
});
