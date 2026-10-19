/**
 * Black-box daemon conformance: every assertion goes through the client socket
 * of a daemon in its own process (TERMBRIDGE_DAEMON_BIN or the built native
 * binary), never through daemon internals.
 */
import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-conf-")));
const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-conf-project-")));
process.env.TERMBRIDGE_HOME = home;

const { startDaemon, waitForExit, daemonCommand } = await import("../helpers/daemon-process.js");
const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { encodeFrame, FrameParser } = await import("../../packages/protocol/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

type Daemon = Awaited<ReturnType<typeof startDaemon>>;
let daemon: Daemon;
const clients: InstanceType<typeof DaemonClient>[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function client(): InstanceType<typeof DaemonClient> {
  const created = new DaemonClient();
  clients.push(created);
  return created;
}

/** One principal for ordinary calls: every write takes a short implicit lease for its client. */
let shared: InstanceType<typeof DaemonClient> | null = null;
function main(): InstanceType<typeof DaemonClient> {
  shared ??= client();
  return shared;
}

async function call<T = any>(method: string, params: Record<string, unknown> = {}, via = main(), timeout = 30000): Promise<T & { ok: boolean; code: string; message: string }> {
  return via.request(method, { project_root: project, ...params }, timeout) as Promise<any>;
}

async function create(name: string): Promise<{ id: string; generation: number; worker_pid: number }> {
  const created = await call("terminal.create", { name });
  assert.equal(created.ok, true, JSON.stringify(created));
  return created.terminal;
}

async function sendAndWait(id: string, generation: number, left: string, right: string): Promise<void> {
  const sent = await call("terminal.send", { id, generation, text: joinedOutput(left, right), submit: true });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const waited = await call("terminal.wait", { id, pattern: `${left}${right}`, timeout_ms: 15000 });
  assert.equal(waited.ok, true, JSON.stringify(waited));
}

async function shutdown(killWorkers: boolean): Promise<void> {
  const result = await call("daemon.shutdown", { kill_workers: killWorkers });
  assert.equal(result.ok, true);
  for (const c of clients.splice(0)) c.close();
  shared = null;
  assert.equal(await waitForExit(daemon), 0);
}

before(async () => {
  daemon = await startDaemon(home);
});

after(async () => {
  try { await client().request("daemon.shutdown", { kill_workers: true }, 5000); } catch { /* already gone */ }
  for (const c of clients.splice(0)) c.close();
  await waitForExit(daemon, 8000);
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

test("a second daemon instance for the same home defers to the first", async () => {
  const { executable, args } = daemonCommand();
  const second = spawnSync(executable, args, { env: { ...process.env, TERMBRIDGE_HOME: home }, encoding: "utf8", timeout: 20000 });
  assert.equal(second.status, 0, second.stderr);
  const line = JSON.parse(second.stdout.trim().split("\n")[0]!);
  assert.equal(line.already_running, true);
  assert.equal((await call("ping")).ok, true);
});

test("authentication, unknown methods and parameter checks are enforced on the wire", async () => {
  const exchange = async (frame: Record<string, unknown>) => {
    const socket = net.connect(daemon.pipe);
    await new Promise((resolve) => socket.once("connect", resolve));
    const parser = new FrameParser();
    const reply = new Promise<any>((resolve) => socket.on("data", (chunk) => { const messages = parser.push(chunk); if (messages.length) resolve(messages[0]); }));
    socket.write(encodeFrame(frame));
    const message = await reply;
    socket.destroy();
    return message;
  };
  const token = fs.readFileSync(path.join(home, "auth.token"), "utf8").trim();
  const denied = await exchange({ jsonrpc: "2.0", id: 1, method: "ping", params: {}, auth: "not-the-token" });
  assert.equal(denied.error.code, -32001);
  assert.equal(denied.error.data.code, "AUTH_FAILED");
  const unknown = await exchange({ jsonrpc: "2.0", id: 2, method: "terminal.nope", params: {}, auth: token });
  assert.equal(unknown.error.code, -32601);
  const invalid = await exchange({ jsonrpc: "2.0", id: 3, method: "terminal.send", params: { project_root: project, id: "x", generation: 0 }, auth: token });
  assert.equal(invalid.result.code, "INVALID_ARGUMENT");
  assert.match(invalid.result.message, /generation must be a positive integer/);
  const unscoped = await exchange({ jsonrpc: "2.0", id: 4, method: "terminal.create", params: { name: "x" }, auth: token });
  assert.equal(unscoped.result.message, "project_root is required");
  const audit = await call("audit.list", { limit: 50 });
  assert.ok(audit.events.some((event: any) => event.result_code === "AUTH_FAILED"));
});

test("terminal lifecycle: output, cursors without duplicates, search and resize", async () => {
  const terminal = await create("life");
  await sendAndWait(terminal.id, 1, "LIFE_", "ONE");
  const inspected = await call("terminal.inspect", { id: terminal.id });
  assert.equal(inspected.ok, true, JSON.stringify(inspected));
  assert.equal(inspected.terminal.reachable, true);
  assert.match(inspected.recent_output_plain, /LIFE_ONE/);
  const cursor = inspected.next_cursor;
  await sendAndWait(terminal.id, 1, "LIFE_", "TWO");
  const read = await call("terminal.read", { cursor, format: "plain" });
  assert.equal(read.ok, true);
  assert.match(read.content, /LIFE_TWO/);
  assert.doesNotMatch(read.content, /LIFE_ONE\r?\n/);
  const search = await call("terminal.search", { id: terminal.id, query: "LIFE_TWO" });
  assert.ok(search.count >= 1);
  const resized = await call("terminal.resize", { id: terminal.id, generation: 1, cols: 101, rows: 33 });
  assert.deepEqual([resized.cols, resized.rows], [101, 33]);
  const listed = await call("terminal.list");
  assert.ok(listed.terminals.some((row: any) => row.id === terminal.id && row.status === "RUNNING"));
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-conf-outside-")));
  const denied = await call("terminal.inspect", { id: terminal.id, project_root: outside });
  assert.equal(denied.code, "AUTH_SCOPE_DENIED");
  fs.rmSync(outside, { recursive: true, force: true });
});

test("attach streams output until detach; under another lease, attached keystrokes go through and other quiet input is rejected", async () => {
  const terminal = await create("attach");
  const session = new IpcSession();
  await session.connect();
  const notes: any[] = [];
  session.onNotification = (note) => notes.push(note);
  const attached = await session.request<any>("terminal.attach", { id: terminal.id, generation: 1, project_root: project });
  assert.equal(attached.ok, true, JSON.stringify(attached));
  assert.match(attached.cursor, new RegExp(`^tb1:${terminal.id}:1:`));
  const holder = client();
  const lease = await call("terminal.lease", { id: terminal.id, generation: 1, ttl_ms: 10000 }, holder);
  assert.equal(lease.ok, true, JSON.stringify(lease));
  // A request-style send is an API write, held to the lease even from the attached connection.
  const blocked = await session.request<any>("terminal.send", { id: terminal.id, generation: 1, text: "true", project_root: project });
  assert.equal(blocked.code, "CONTROL_CONFLICT");
  // Keystrokes from the person attached to this terminal are never refused by a lease.
  session.notify("terminal.send", { id: terminal.id, generation: 1, text: "true\r", project_root: project });
  // Quiet input from a connection that is not attached is refused and reported.
  const other = new IpcSession();
  await other.connect();
  const otherNotes: any[] = [];
  other.onNotification = (note) => otherNotes.push(note);
  assert.equal((await other.request<any>("terminal.list", { project_root: project })).ok, true);
  other.notify("terminal.send", { id: terminal.id, generation: 1, text: "true", project_root: project });
  const rejectedBy = Date.now() + 3000;
  while (Date.now() < rejectedBy && !otherNotes.some((note) => note.method === "terminal.input_rejected")) await sleep(25);
  const rejected = otherNotes.find((note) => note.method === "terminal.input_rejected");
  assert.equal(rejected?.params.code, "CONTROL_CONFLICT");
  assert.equal(typeof rejected?.params.holder, "string");
  other.close();
  assert.ok(!notes.some((note) => note.method === "terminal.input_rejected"), "attached keystrokes must not be rejected");
  assert.equal((await call("terminal.lease", { id: terminal.id, release: true }, holder)).ok, true);

  await sendAndWait(terminal.id, 1, "ATTACH_", "LIVE");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !notes.some((note) => note.method === "terminal.output" && String(note.params.data).includes("ATTACH_LIVE"))) await sleep(50);
  const outputs = notes.filter((note) => note.method === "terminal.output");
  assert.ok(outputs.some((note) => String(note.params.data).includes("ATTACH_LIVE")), JSON.stringify(notes).slice(0, 500));
  const seqs = outputs.map((note) => note.params.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));

  const bulk = await call("terminal.run", { id: terminal.id, generation: 1, command: "head -c 4194304 /dev/zero | tr '\\0' 'y' | fold -w 100", operation_id: "conf-attach-bulk" });
  assert.equal(bulk.ok, true, JSON.stringify(bulk));
  let bulkDone = await call("terminal.wait_run", { run_id: bulk.run.run_id, timeout_ms: 30000 });
  while (!bulkDone.finished) bulkDone = await call("terminal.wait_run", { run_id: bulk.run.run_id, timeout_ms: 30000 });
  await sleep(500);
  const delivered = new Set(notes.filter((note) => note.method === "terminal.output").map((note) => note.params.seq as number));
  const gapped = notes.filter((note) => note.method === "terminal.gap").map((note) => [note.params.from_seq as number, note.params.to_seq as number]);
  const seen = [...delivered].sort((a, b) => a - b);
  const uncovered = [];
  for (let seq = seen[0]!; seq <= seen[seen.length - 1]!; seq += 1) {
    if (!delivered.has(seq) && !gapped.some(([from, to]) => seq >= from! && seq <= to!)) uncovered.push(seq);
  }
  assert.deepEqual(uncovered, [], "every output seq reaches an attached client or is reported in terminal.gap");

  const detached = await session.request<any>("terminal.detach", {});
  assert.equal(detached.ok, true);
  const count = notes.length;
  await sendAndWait(terminal.id, 1, "AFTER_", "DETACH");
  await sleep(300);
  assert.ok(!notes.slice(count).some((note) => note.method === "terminal.output"));
  session.close();
});

test("tracked runs complete once, replay by operation id, and wake an events long poll", async () => {
  const terminal = await create("runs");
  await sendAndWait(terminal.id, 1, "RUNS_", "READY");
  const cursor = (await call("terminal.events", { from_now: true })).next_cursor;
  const waiting = call("terminal.events", { cursor, timeout_ms: 15000 });
  const started = await call("terminal.run", { id: terminal.id, generation: 1, command: joinedOutput("RUN_", "BODY"), operation_id: "conf-run-1" });
  assert.equal(started.ok, true, JSON.stringify(started));
  const finished = await call("terminal.wait_run", { run_id: started.run.run_id, timeout_ms: 20000 });
  assert.equal(finished.finished, true, JSON.stringify(finished));
  assert.equal(finished.run.status, "COMPLETED");
  assert.equal(finished.run.exit_code, 0);
  assert.ok((await waiting).events.length > 0);
  const replay = await call("terminal.run", { id: terminal.id, generation: 1, command: joinedOutput("RUN_", "BODY"), operation_id: "conf-run-1" });
  assert.equal(replay.run.run_id, started.run.run_id);
  assert.match(replay.message, /not replayed/);
  const conflict = await call("terminal.run", { id: terminal.id, generation: 1, command: "true", operation_id: "conf-run-1" });
  assert.equal(conflict.code, "OPERATION_CONFLICT");
  const runs = await call("terminal.runs", { id: terminal.id });
  assert.equal(runs.runs.filter((run: any) => run.run_id === started.run.run_id).length, 1);
});

test("failed command reservation sends nothing and the same operation can be retried after recovery", async () => {
  const terminal = await create("reservation-failure");
  await sendAndWait(terminal.id, 1, "RESERVATION_", "READY");
  const output = path.join(project, "reservation-executions.txt");
  const params = { id: terminal.id, generation: 1, operation_id: "conf-storage-failure", command: "printf 'executed\\n' >> reservation-executions.txt" };
  const db = new DatabaseSync(path.join(home, "state", "terminals.db"));
  try {
    db.exec(`CREATE TRIGGER fail_run_reservation BEFORE INSERT ON command_runs
      WHEN NEW.operation_id = 'conf-storage-failure'
      BEGIN SELECT RAISE(ABORT, 'injected reservation failure'); END;`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const rejected = await call("terminal.run", params);
      assert.equal(rejected.ok, false, JSON.stringify(rejected));
      assert.match(rejected.message, /injected reservation failure/);
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM command_runs WHERE operation_id = ?").get(params.operation_id)!.n, 0);
    db.exec("DROP TRIGGER fail_run_reservation");

    const accepted = await call("terminal.run", params);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const finished = await call("terminal.wait_run", { run_id: accepted.run.run_id, timeout_ms: 15000 });
    assert.equal(finished.finished, true, JSON.stringify(finished));
    assert.equal(finished.run.exit_code, 0);
    const replay = await call("terminal.run", params);
    assert.equal(replay.run.run_id, accepted.run.run_id);
    assert.match(replay.message, /not replayed/);
    assert.equal(fs.readFileSync(output, "utf8"), "executed\n", "only the successful reservation may execute");
  } finally {
    db.exec("DROP TRIGGER IF EXISTS fail_run_reservation");
    db.close();
  }
});

test("a daemon restart leaves terminals running and re-adopts their workers", async () => {
  const terminal = await create("survivor");
  await sendAndWait(terminal.id, 1, "BEFORE_", "RESTART");
  const workerPid = terminal.worker_pid;
  await shutdown(false);
  assert.ok(alive(workerPid), "worker survives a daemon shutdown");
  daemon = await startDaemon(home);
  const inspected = await call("terminal.inspect", { id: terminal.id });
  assert.equal(inspected.ok, true, JSON.stringify(inspected).slice(0, 400));
  assert.equal(inspected.terminal.worker_pid, workerPid);
  assert.equal(inspected.terminal.reachable, true);
  await sendAndWait(terminal.id, 1, "AFTER_", "RESTART");
  const health = await call("health");
  assert.equal(health.ok, true, JSON.stringify(health));
  assert.ok(health.live_terminals.includes(terminal.id));
});

test("a killed daemon leaves a stale socket that the next one replaces, then recovers workers", async () => {
  const terminal = await create("crash");
  await sendAndWait(terminal.id, 1, "CRASH_", "BEFORE");
  for (const c of clients.splice(0)) c.close();
  shared = null;
  daemon.child.kill("SIGKILL");
  await waitForExit(daemon);
  assert.ok(fs.existsSync(daemon.pipe), "socket file is left behind");
  assert.ok(alive(terminal.worker_pid));
  daemon = await startDaemon(home);
  const inspected = await call("terminal.inspect", { id: terminal.id });
  assert.equal(inspected.terminal.reachable, true, JSON.stringify(inspected).slice(0, 400));
  await sendAndWait(terminal.id, 1, "CRASH_", "AFTER");
});

test("stop, respawn, history and delete", async () => {
  const terminal = await create("cycle");
  await sendAndWait(terminal.id, 1, "CYCLE_", "ONE");
  const interrupted = await call("terminal.stop", { id: terminal.id, generation: 1 });
  assert.equal(interrupted.ok, true);
  assert.equal(interrupted.status, "RUNNING");
  const stopped = await call("terminal.stop", { id: terminal.id, generation: 1, force: true });
  assert.equal(stopped.ok, true, JSON.stringify(stopped));
  const exited = await call("terminal.wait", { id: terminal.id, exit: true, timeout_ms: 5000 });
  assert.equal(exited.ok, true, JSON.stringify(exited));
  const inspect = await call("terminal.inspect", { id: terminal.id });
  assert.equal(inspect.code, "TERMINAL_EXITED");
  assert.match(inspect.recent_output_plain, /CYCLE_ONE/);
  const respawned = await call("terminal.create", { name: "cycle" });
  assert.equal(respawned.terminal.generation, 2);
  const history = await call("terminal.history", { id: terminal.id });
  assert.deepEqual(history.generations.map((entry: any) => entry.generation), [2, 1]);
  const old = await call("terminal.history_read", { cursor: history.generations[1].cursor });
  assert.match(old.content, /CYCLE_ONE/);
  const found = await call("terminal.history_search", { id: terminal.id, generation: 1, query: "CYCLE_ONE" });
  assert.ok(found.hits.length >= 1);
  const deleted = await call("terminal.delete", { id: terminal.id, generation: 2 });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.logs_retained, false);
  assert.equal(fs.existsSync(path.join(home, "logs", terminal.id)), false);
  assert.equal((await call("terminal.inspect", { id: terminal.id })).code, "NOT_FOUND");
});

test("project tasks run to completion and stop their own terminals", async () => {
  fs.writeFileSync(path.join(project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { prep: { command: joinedOutput("TASK_", "PREP"), env: { SECRET_VALUE: "hidden-literal" } }, main: { command: joinedOutput("TASK_", "MAIN"), depends_on: ["prep"] } } }));
  const plan = await call("tasks.plan");
  assert.deepEqual(plan.plan.order, ["prep", "main"]);
  assert.doesNotMatch(JSON.stringify(plan), /hidden-literal/);
  const { recordTaskTrust } = await import("../../apps/cli/task-trust.js");
  recordTaskTrust(plan.plan.project_root, plan.plan.digest);
  const started = await call("tasks.start", { operation_id: "conf-tasks" });
  assert.equal(started.ok, true, JSON.stringify(started));
  const deadline = Date.now() + 30000;
  let status = await call("tasks.status", { group_id: started.group.group_id });
  while (["STARTING"].includes(status.group.status) && Date.now() < deadline) { await sleep(150); status = await call("tasks.status", { group_id: started.group.group_id }); }
  assert.equal(status.group.status, "COMPLETED", JSON.stringify(status.group));
  const again = await call("tasks.start", { operation_id: "conf-tasks" });
  assert.equal(again.group.group_id, started.group.group_id);
  const stopped = await call("tasks.stop", { group_id: started.group.group_id });
  assert.equal(stopped.group.status, "STOPPED", JSON.stringify(stopped));
  fs.rmSync(path.join(project, ".termbridge.json"));
});

test("doctor, diagnostics and ui.status describe a healthy daemon", async () => {
  const doctor = await call("terminal.doctor");
  assert.equal(doctor.ok, true, JSON.stringify(doctor.findings?.filter((finding: any) => !finding.ok)));
  const diagnostics = await call("terminal.diagnostics");
  assert.equal(diagnostics.ok, true);
  assert.equal(diagnostics.mixed_builds, false);
  const bundle = await call("terminal.diagnostics", { bundle: true });
  assert.equal(bundle.format, "termbridge-diagnostics-v1");
  assert.doesNotMatch(JSON.stringify(bundle), new RegExp(project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  const status = await call("ui.status");
  assert.ok(Array.isArray(status.workers));
  assert.ok(status.daemon.live_terminals.length >= 1);
});

test("ensure_state_dirs does not chmod ancestors of TERMBRIDGE_HOME", async () => {
  const nest = fs.mkdtempSync(path.join(os.tmpdir(), "tb-chmod-"));
  const a = path.join(nest, "a");
  const b = path.join(a, "b");
  const c = path.join(b, "c");
  const nestedHome = path.join(c, "home");
  fs.mkdirSync(c, { recursive: true });
  for (const dir of [nest, a, b, c]) fs.chmodSync(dir, 0o755);
  const mode = (dir: string) => fs.statSync(dir).mode & 0o777;
  const bin = path.join(nestedHome, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const launchers = ["termbridge", "termbridge-mcp", "termbridged"].map(name => path.join(bin, name));
  for (const [index, file] of launchers.entries()) {
    fs.writeFileSync(file, "#!/bin/sh\nprintf 'launcher-ok'\n");
    // Also repair a launcher damaged by a previous daemon's chmod sweep.
    fs.chmodSync(file, index === 1 ? 0o600 : 0o777);
  }
  const data = path.join(bin, "notes.txt");
  fs.writeFileSync(data, "private data");
  fs.chmodSync(data, 0o777);
  const stateFile = path.join(nestedHome, "state", "termbridge");
  fs.mkdirSync(path.dirname(stateFile));
  fs.writeFileSync(stateFile, "private state");
  fs.chmodSync(stateFile, 0o777);
  const outside = path.join(nest, "outside.sh");
  fs.writeFileSync(outside, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(outside, 0o755);
  fs.symlinkSync(outside, path.join(bin, "linked-script"));
  const nested = await startDaemon(nestedHome);
  const previousHome = process.env.TERMBRIDGE_HOME;
  try {
    assert.equal(mode(nest), 0o755);
    assert.equal(mode(a), 0o755);
    assert.equal(mode(b), 0o755);
    assert.equal(mode(c), 0o755);
    assert.equal(mode(nestedHome), 0o700);
    for (const file of launchers) {
      assert.equal(mode(file), 0o700, file);
      const executed = spawnSync(file, [], { encoding: "utf8" });
      assert.equal(executed.status, 0, String(executed.error ?? executed.stderr));
      assert.equal(executed.stdout, "launcher-ok");
    }
    assert.equal(mode(data), 0o600);
    assert.equal(mode(stateFile), 0o600, "a launcher name outside bin is still private data");
    assert.equal(mode(outside), 0o755, "the permission sweep must not follow symlinks");
  } finally {
    process.env.TERMBRIDGE_HOME = nestedHome;
    const closer = new DaemonClient();
    try { await closer.request("daemon.shutdown", { kill_workers: true }, 5000); } catch { /* already gone */ }
    closer.close();
    process.env.TERMBRIDGE_HOME = previousHome;
    await waitForExit(nested, 8000);
    fs.rmSync(nest, { recursive: true, force: true });
  }
});

test("shutdown with kill_workers ends every worker", async () => {
  const listed = await call("terminal.list");
  const pids = listed.terminals.filter((row: any) => row.status === "RUNNING" || row.status === "DETACHED").map((row: any) => row.worker_pid);
  assert.ok(pids.length > 0);
  await shutdown(true);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pids.some(alive)) await sleep(50);
  assert.deepEqual(pids.filter(alive), []);
  daemon = await startDaemon(home);
});
