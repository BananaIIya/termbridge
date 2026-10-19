import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, waitForExit, type DaemonProcess } from "../helpers/daemon-process.js";

// Every setup() gets its own TERMBRIDGE_HOME under this base so each test talks
// to a private daemon (socket path, registry and workers all derive from HOME).
const base = fs.mkdtempSync(path.join(os.tmpdir(), "tb-extensions-"));
process.env.TERMBRIDGE_HOME = base;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { quotePosixArg } = await import("../../packages/platform/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const { recordTaskTrust } = await import("../../apps/cli/task-trust.js");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
after(() => fs.rmSync(base, { recursive: true, force: true }));
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const quote = (value: string) => process.platform === "win32" ? `'${value.replace(/'/g, "''")}'` : quotePosixArg(value);
const node = (code: string) => `${process.platform === "win32" ? "& " : ""}${quote(process.execPath)} -e ${quote(code)}`;

type Row = { id: string; name: string; status: string; generation: number; reachable: boolean; pid: number | null; worker_pid: number | null };

/** `daemonEnv` reaches the daemon process only (task `from_env` references resolve there). */
async function setup(daemonEnv: Record<string, string> = {}) {
  const home = fs.mkdtempSync(path.join(base, "home-"));
  process.env.TERMBRIDGE_HOME = home;
  const project = path.join(home, randomUUID()); fs.mkdirSync(project);
  let daemon: DaemonProcess = await startDaemon(home, daemonEnv), client = new DaemonClient();
  cleanups.push(async () => {
    client.close();
    try { await stopDaemon(daemon); } finally { killHomeWorkers(); process.env.TERMBRIDGE_HOME = base; }
  });
  const call = (method: string, params: Record<string, unknown> = {}, timeout = 20000) => client.request<any>(method, { project_root: project, ...params }, timeout);
  const create = async (name = "test") => { const result = await call("terminal.create", { name }); assert.equal(result.ok, true, result.message); return result.terminal.id as string; };
  const run = (id: string, command: string, operation = randomUUID(), generation = 1) => call("terminal.run", { id, generation, command, operation_id: operation });
  async function finished(id: string) { const result = await call("terminal.wait_run", { run_id: id, timeout_ms: 10000 }); assert.equal(result.finished, true, JSON.stringify(result)); return result.run; }
  // terminal.list answers NO_MANAGED_TERMINAL (ok:false, terminals: []) for an empty project.
  const list = async (): Promise<Row[]> => ((await call("terminal.list")).terminals ?? []) as Row[];
  const row = async (id: string) => (await list()).find(entry => entry.id === id);
  const active = async () => (await list()).filter(entry => entry.status === "RUNNING" || entry.status === "DETACHED");
  async function reachable(id: string, timeoutMs = 10000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if ((await row(id))?.reachable === true) return true;
      if (Date.now() >= deadline) return false;
      await sleep(100);
    }
  }
  /** Stand in for the person running `termbridge tasks trust` on the current file. */
  async function trust() {
    const result = await call("tasks.plan"); assert.equal(result.ok, true, result.message);
    recordTaskTrust(result.plan.project_root, result.plan.digest);
  }
  return {
    home, project, call, create, run, finished, list, row, active, reachable, trust,
    async restart() {
      const live = (await list()).filter(entry => entry.reachable).map(entry => entry.id);
      const shutdown = await client.request("daemon.shutdown", { kill_workers: false }, 5000);
      assert.equal(shutdown.ok, true, shutdown.message);
      client.close();
      assert.notEqual(await waitForExit(daemon), null, "daemon did not exit after daemon.shutdown");
      daemon = await startDaemon(home, daemonEnv); client = new DaemonClient();
      // Worker re-adoption runs asynchronously after the daemon is listening.
      for (const id of live) assert.ok(await reachable(id, 15000), `terminal ${id} was not re-adopted after restart`);
    }
  };
}

type Harness = Awaited<ReturnType<typeof setup>>;

function cli(h: Pick<Harness, "home" | "project">, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string; result: any }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.resolve("apps/cli/main.ts"), ...args, "--project", h.project], { cwd: h.project, env: { ...process.env, TERMBRIDGE_HOME: h.home } });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
    child.on("error", reject); child.on("exit", code => { let result; try { result = JSON.parse(stdout); } catch {} resolve({ code, stdout, stderr, result }); });
  });
}

test("tracked operations execute once under concurrent requests and reject conflicting reuse", async () => {
  const h = await setup(), id = await h.create(), output = path.join(h.project, "counter"), operation = randomUUID();
  const command = node(`require('fs').appendFileSync(${JSON.stringify(output)},'once\\n')`);
  const [a, b] = await Promise.all([h.run(id, command, operation), h.run(id, command, operation)]);
  assert.equal(a.ok, true, JSON.stringify(a)); assert.equal(b.ok, true, JSON.stringify(b)); assert.equal(a.run.run_id, b.run.run_id);
  assert.equal((await h.finished(a.run.run_id)).exit_code, 0);
  const repeated = await h.run(id, command, operation);
  assert.equal(repeated.run.run_id, a.run.run_id);
  assert.equal(fs.readFileSync(output, "utf8"), "once\n");
  assert.equal((await h.run(id, "echo different", operation)).code, "OPERATION_CONFLICT");
});

test("running commands and event cursors survive daemon reconstruction", async () => {
  const h = await setup(), id = await h.create(), original = readWorkerMeta(id)!.pid;
  const cursor = (await h.call("terminal.events", { from_now: true })).next_cursor;
  const accepted = await h.run(id, node("setTimeout(()=>console.log('DONE_AFTER_RECONNECT'),1000)"));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await h.restart();
  assert.equal(readWorkerMeta(id)!.pid, original);
  assert.equal((await h.finished(accepted.run.run_id)).exit_code, 0);
  const events = await h.call("terminal.events", { cursor });
  const completed = events.events.filter((event: any) => event.kind === "run.completed" && event.data.run_id === accepted.run.run_id);
  assert.equal(completed.length, 1);
  const rest = await h.call("terminal.events", { cursor: events.next_cursor });
  // next_cursor is the last event_id of this page (activity-store: event_id > after).
  // It does not freeze the log: FEATURES.md lists throttled output.ready as a
  // first-class event, and recovery resets the 1s noteOutput clock so a seq
  // notify can land after wait_run returns.
  const seen = new Set((events.events ?? []).map((event: { event_id?: number }) => event.event_id));
  const extra = rest.events ?? [];
  for (const event of extra) {
    assert.equal(seen.has(event.event_id), false, `next_cursor replayed event_id ${event.event_id}: ${JSON.stringify(extra)}`);
    assert.equal(event.kind, "output.ready", JSON.stringify(extra));
  }
  const ready = extra.filter((event: { kind?: string }) => event.kind === "output.ready");
  // noteOutput writes at most one output.ready per terminal per 1000ms. This
  // page is read immediately after wait_run, so a second ready would mean the
  // throttle is broken, not a legitimate follow-up.
  assert.ok(ready.length <= 1, `output.ready flood (${ready.length}): ${JSON.stringify(extra)}`);
  assert.equal(
    extra.filter((event: { kind?: string; data?: { run_id?: string } }) => event.kind === "run.completed" && event.data?.run_id === accepted.run.run_id).length,
    0,
    JSON.stringify(extra)
  );
});

test("runs, events, historical logs and diagnostic bundles stay project scoped", async () => {
  const h = await setup(), id = await h.create(), secret = "PRIVATE_COMMAND_FIXTURE";
  const accepted = await h.run(id, joinedOutput("PRIVATE_", "COMMAND_FIXTURE")); await h.finished(accepted.run.run_id);
  const foreign = path.join(h.project, "foreign"); fs.mkdirSync(foreign);
  for (const method of ["terminal.history", "terminal.history_read", "terminal.history_search"]) {
    const response = await h.call(method, { project_root: foreign, id, generation: 1, query: secret });
    assert.equal(response.ok, false); assert.doesNotMatch(JSON.stringify(response), new RegExp(secret));
  }
  assert.equal((await h.call("terminal.wait_run", { project_root: foreign, run_id: accepted.run.run_id })).ok, false);
  const cursor = (await h.call("terminal.events")).next_cursor;
  assert.equal((await h.call("terminal.events", { project_root: foreign, cursor })).code, "INVALID_CURSOR");
  assert.equal((await h.call("terminal.runs", { project_root: foreign })).runs.length, 0);
  const dashboard = await h.call("ui.status", { project_root: foreign });
  assert.deepEqual(dashboard.terminals, []); assert.deepEqual(dashboard.workers, []);
  assert.deepEqual(dashboard.daemon.live_terminals, []);
  const bundle = await h.call("terminal.diagnostics", { bundle: true });
  assert.equal(bundle.ok, true); assert.doesNotMatch(JSON.stringify(bundle), /PRIVATE_|COMMAND_FIXTURE|counter|\.command\.sh/);
  assert.ok(!JSON.stringify(bundle).includes(h.project)); assert.equal(bundle.terminals.length, 1);
  assert.ok(bundle.omitted.includes("commands"));
  const exported = path.join(h.project, "diagnostics.json");
  assert.equal((await cli(h, ["diagnostics", "--output", exported])).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(exported, "utf8")).format, "termbridge-diagnostics-v1");
});

test("history reads old and deleted generations, exports safe HTML and preserves live cursor guards", async () => {
  const h = await setup(), id = await h.create("history");
  const run = await h.run(id, node("console.log('<script>HISTORY_MARKER</script> 中文')")); await h.finished(run.run.run_id);
  await h.call("terminal.stop", { id, generation: 1, force: true });
  assert.equal((await h.call("terminal.create", { name: "history" })).terminal.generation, 2);
  assert.equal((await h.call("terminal.read", { cursor: `tb1:${id}:1:1` })).code, "GENERATION_MISMATCH");
  const history = await h.call("terminal.history", { id }); assert.equal(history.generations.length, 2);
  const page = await h.call("terminal.history_read", { id, generation: 1 });
  assert.match(page.content, /HISTORY_MARKER/);
  assert.match(page.content, /中文/);
  assert.doesNotMatch(page.content, /\uFFFD/);
  const search = await h.call("terminal.history_search", { id, generation: 1, query: "HISTORY_MARKER" }); assert.equal(search.hits.length, 1);
  const cjkHits = await h.call("terminal.history_search", { id, generation: 1, query: "中文" });
  assert.ok(cjkHits.hits.length >= 1, JSON.stringify(cjkHits));
  const { OutputStore } = await import("../helpers/reference/output-store.js");
  const histStore = OutputStore.open(id, 1)!;
  const histPage = histStore.read({ fromSeq: 1, maxBytes: 65536, maxLines: 5000 });
  const needle = Buffer.from("中");
  let histCursor: string | null = null;
  for (const event of histPage.events) {
    const at = event.bytes.indexOf(needle);
    if (at >= 0) {
      histCursor = `tbh1:${id}:1:${event.seq}:${at}`;
      break;
    }
  }
  histStore.close();
  assert.ok(histCursor, "expected a history cursor on 中");
  const tooSmall = await h.call("terminal.history_read", { cursor: histCursor, max_bytes: 1 });
  assert.equal(tooSmall.ok, false, JSON.stringify(tooSmall));
  assert.equal(tooSmall.code, "READ_LIMIT_TOO_SMALL");
  assert.ok((tooSmall.required_bytes ?? 0) >= 3, JSON.stringify(tooSmall));
  const file = path.join(h.project, "history.html");
  const exported = await cli(h, ["history", "export", "--id", id, "--generation", "1", "--output", file, "--format", "html"]);
  assert.equal(exported.code, 0, exported.stderr); const html = fs.readFileSync(file, "utf8");
  assert.match(html, /&lt;script&gt;HISTORY_MARKER&lt;\/script&gt;/); assert.doesNotMatch(html, /<script>/);
  assert.equal((await cli(h, ["history", "export", "--id", id, "--generation", "1", "--output", file])).code, 1);
  await h.call("terminal.delete", { generation: 2, id, keep_logs: true });
  assert.equal((await h.call("terminal.history", { id })).deleted, true);
  assert.match((await h.call("terminal.history_read", { id, generation: 1 })).content, /HISTORY_MARKER/);
});

test("CLI run and wait-run report real command success and failure", async () => {
  const h = await setup(), id = await h.create();
  const failed = await cli(h, ["run", "--id", id, "--generation", "1", "--command", node("process.exit(7)"), "--wait"]);
  assert.equal(failed.code, 1, failed.stderr); assert.equal(failed.result.run.exit_code, 7);
  const success = await cli(h, ["run", "--id", id, "--generation", "1", "--command", joinedOutput("CLI_", "SUCCESS"), "--wait"]);
  assert.equal(success.code, 0, success.stderr); assert.equal(success.result.run.exit_code, 0);
});

async function freePort(): Promise<number> { const server = net.createServer(); await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const port = (server.address() as net.AddressInfo).port; await new Promise<void>(resolve => server.close(() => resolve())); return port; }
async function waitGroup(h: Harness, groupId: string) {
  const deadline = Date.now() + 15000;
  let result = await h.call("tasks.status", { group_id: groupId });
  while (result.group.status === "STARTING" && Date.now() < deadline) { await sleep(75); result = await h.call("tasks.status", { group_id: groupId }); }
  return result.group;
}

test("task groups respect dependencies, environment references and HTTP readiness, then stop only owned terminals", { timeout: 40000 }, async () => {
  const h = await setup({ TB_FEATURE_ENV: "private-env-fixture" }), port = await freePort(), marker = path.join(h.project, "prepared");
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: {
    prepare: { command: node(`require('fs').writeFileSync(${JSON.stringify(marker)},process.env.API_KEY);if(process.env.TERMBRIDGE_EXTRA_ENV)process.exit(2)`), env: { API_KEY: { from_env: "TB_FEATURE_ENV" } } },
    api: { type: "service", command: node(`require('http').createServer((q,s)=>s.end('ready')).listen(${port},'127.0.0.1')`), depends_on: ["prepare"], ready: { type: "http", url: `http://127.0.0.1:${port}/`, timeout_ms: 5000 } },
    check: { command: node(`if(!require('fs').existsSync(${JSON.stringify(marker)}))process.exit(3)`), depends_on: ["api"] }
  }, groups: { dev: ["check"] } }));
  const plan = await h.call("tasks.plan", { group: "dev" }); assert.deepEqual(plan.plan.order, ["prepare", "api", "check"]); assert.doesNotMatch(JSON.stringify(plan), /private-env-fixture/);
  await h.trust();
  const operation = randomUUID(), started = await h.call("tasks.start", { group: "dev", operation_id: operation });
  assert.equal(started.ok, true, JSON.stringify(started));
  const group = await waitGroup(h, started.group.group_id); assert.equal(group.status, "READY", JSON.stringify(group));
  assert.deepEqual(group.tasks.map((task: any) => task.status), ["COMPLETED", "READY", "COMPLETED"]);
  assert.equal(fs.readFileSync(marker, "utf8"), "private-env-fixture");
  assert.equal((await h.call("tasks.start", { group: "dev", operation_id: operation })).group.group_id, group.group_id);
  const outsider = await h.create("unrelated");
  const stopped = await h.call("tasks.stop", { group_id: group.group_id }, 30000);
  assert.equal(stopped.group.status, "STOPPED", JSON.stringify(stopped)); assert.ok(await h.reachable(outsider), "unrelated terminal must stay live");
});

test("task configuration failures create nothing and readiness failures leave explicit recoverable ownership", { timeout: 20000 }, async () => {
  const h = await setup();
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { missing: { command: "echo never", env: { KEY: { from_env: "TB_MISSING_ENV_REFERENCE_123" } } } } }));
  await h.trust();
  assert.equal((await h.call("tasks.start", { operation_id: randomUUID() })).ok, false); assert.equal((await h.active()).length, 0);
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { slow: { type: "service", command: node("setInterval(()=>{},1000)"), ready: { type: "log", pattern: "never-ready", timeout_ms: 200 } }, later: { command: "echo never", depends_on: ["slow"] } } }));
  await h.trust();
  const started = await h.call("tasks.start", { operation_id: randomUUID() }); const group = await waitGroup(h, started.group.group_id);
  assert.equal(group.status, "FAILED", JSON.stringify(group)); assert.equal(group.tasks[1].terminal_id, null); assert.ok(group.tasks[0].terminal_id);
  assert.equal((await h.call("tasks.stop", { group_id: group.group_id })).group.status, "STOPPED");
});

test("stopping an old task group refuses to kill a replacement generation", { timeout: 20000 }, async () => {
  const h = await setup();
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { one: { command: joinedOutput("TASK_", "DONE") } } }));
  await h.trust();
  const started = await h.call("tasks.start", { operation_id: randomUUID() }); const group = await waitGroup(h, started.group.group_id);
  assert.equal(group.status, "COMPLETED");
  const id = group.tasks[0].terminal_id, name = (await h.row(id))!.name;
  await h.call("terminal.stop", { id, generation: 1, force: true }); await h.call("terminal.create", { name });
  const refused = await h.call("tasks.stop", { group_id: group.group_id });
  assert.equal(refused.ok, false); assert.equal(refused.group.status, "NEEDS_ATTENTION"); assert.equal((await h.row(id))!.generation, 2); assert.ok(await h.reachable(id), "replacement generation must stay live");
});

test("events long poll wakes for completion and CLI cursor files resume without duplicates", async () => {
  const h = await setup(), id = await h.create();
  const cursor = (await h.call("terminal.events", { from_now: true })).next_cursor;
  const waiting = h.call("terminal.events", { cursor, timeout_ms: 5000 });
  const run = await h.run(id, joinedOutput("EVENT_", "DONE")); await h.finished(run.run.run_id);
  assert.ok((await waiting).events.length);
  const file = path.join(h.project, "events.cursor.json");
  const first = await cli(h, ["events", "--cursor", cursor, "--cursor-file", file]);
  assert.equal(first.code, 0, first.stderr); assert.ok(first.result.events.some((event: any) => event.kind === "run.completed"));
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).cursor, first.result.next_cursor);
  const second = await cli(h, ["events", "--cursor-file", file]); assert.equal(second.code, 0); assert.equal(second.result.events.length, 0);
});

for (const keepLogs of [false, true]) test(`deletion applies keep_logs=${keepLogs} to initial commands, runs and all generations`, async () => {
  const h = await setup();
  const created = await h.call("terminal.create", { name: "initial-command", command: "printf INITIAL_GENERATION_ONE" });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal.id;
  assert.equal((await h.call("terminal.stop", { id, generation: 1, force: true })).ok, true);
  const next = await h.call("terminal.create", { name: "initial-command", command: "printf INITIAL_GENERATION_TWO" });
  assert.equal(next.terminal.generation, 2);
  const started = await h.run(id, joinedOutput("DELETE_", "BODY"), randomUUID(), 2); await h.finished(started.run.run_id);
  assert.ok(fs.existsSync(path.join(h.home, "state", "commands", id)));
  const deleted = await h.call("terminal.delete", { generation: 2, id, keep_logs: keepLogs });
  assert.equal(deleted.ok, true, deleted.message);
  assert.equal(deleted.logs_retained, keepLogs);
  const history = await h.call("terminal.history", { id });
  assert.equal(history.generations.length, 2);
  for (const entry of history.generations) {
    assert.equal(entry.command, keepLogs ? `printf INITIAL_GENERATION_${entry.generation === 1 ? "ONE" : "TWO"}` : null);
    assert.equal(entry.logs_available, keepLogs);
  }
  const forgotten = await h.call("terminal.wait_run", { run_id: started.run.run_id, timeout_ms: 0 });
  assert.equal(forgotten.ok, keepLogs, JSON.stringify(forgotten));
  assert.equal(fs.existsSync(path.join(h.home, "state", "commands", id)), keepLogs);
  assert.equal((await h.call("terminal.history_read", { id, generation: 1 })).ok, keepLogs);
});

test("a daemon restart during task orchestration retains ownership and never replays pending tasks", async () => {
  const h = await setup();
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: {
    slow: { type: "service", command: node("setInterval(()=>{},1000)"), ready: { type: "log", pattern: "not-ready", timeout_ms: 10000 } },
    later: { command: joinedOutput("NEVER_", "RUN"), depends_on: ["slow"] }
  } }));
  await h.trust();
  const started = await h.call("tasks.start", { operation_id: "restart-group" });
  let group = started.group;
  const deadline = Date.now() + 10000;
  while (!group.tasks[0].run_id && Date.now() < deadline) { await sleep(75); group = (await h.call("tasks.status", { group_id: group.group_id })).group; }
  assert.ok(group.tasks[0].run_id);
  await h.restart();
  const recovered = (await h.call("tasks.status", { group_id: group.group_id })).group;
  assert.equal(recovered.status, "NEEDS_ATTENTION"); assert.equal(recovered.tasks[1].terminal_id, null);
  assert.equal((await h.call("tasks.start", { operation_id: "restart-group" })).group.group_id, group.group_id);
  assert.equal((await h.call("tasks.stop", { group_id: group.group_id })).group.status, "STOPPED");
});

for (const readiness of ["log", "port"] as const) test(`service ${readiness} readiness completes and later service exit emits group failure`, async () => {
  const h = await setup(), port = await freePort();
  const command = readiness === "log" ? node("console.log('LOG_READY');setInterval(()=>{},1000)") : node(`require('net').createServer(s=>s.end()).listen(${port},'127.0.0.1')`);
  const ready = readiness === "log" ? { type: "log", pattern: "LOG_READY", timeout_ms: 5000 } : { type: "port", port, timeout_ms: 5000 };
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { service: { type: "service", command, ready } } }));
  await h.trust();
  const started = await h.call("tasks.start", { operation_id: randomUUID() }); const group = await waitGroup(h, started.group.group_id);
  assert.equal(group.status, "READY", JSON.stringify(group));
  await h.call("terminal.stop", { id: group.tasks[0].terminal_id, generation: 1, force: true });
  let current = group; const deadline = Date.now() + 5000;
  while (current.status === "READY" && Date.now() < deadline) { await sleep(100); current = (await h.call("tasks.status", { group_id: group.group_id })).group; }
  assert.equal(current.status, "FAILED");
  assert.ok((await h.call("terminal.events")).events.some((event: any) => event.kind === "tasks.failed"));
});

test("an unreviewed or edited .termbridge.json never starts, and the refusal names the trust command", async () => {
  const h = await setup(), marker = path.join(h.project, "ran");
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { one: { command: `touch ${quote(marker)}` } } }));
  const refused = await h.call("tasks.start", { operation_id: randomUUID() });
  assert.equal(refused.ok, false); assert.equal(refused.code, "AUTH_SCOPE_DENIED");
  assert.match(refused.trust_command, /^termbridge tasks trust --project /);
  await h.trust();
  fs.writeFileSync(path.join(h.project, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { one: { command: `touch ${quote(marker)}; echo edited` } } }));
  assert.equal((await h.call("tasks.start", { operation_id: randomUUID() })).code, "AUTH_SCOPE_DENIED");
  await sleep(300);
  assert.equal(fs.existsSync(marker), false); assert.equal((await h.active()).length, 0);
});

test("verbose diagnostics record each daemon request's method, code and time, never its parameters", async () => {
  const { setDiagnosticsVerbose, readDiagnostics } = await import("../../packages/diagnostics/index.js");
  const h = await setup(), since = Date.now(), secret = "VERBOSE_PARAMETER_FIXTURE";
  setDiagnosticsVerbose(true);
  try {
    await sleep(2100); // the daemon re-checks the marker every 2 s
    assert.equal((await h.call("tasks.plan", { group: secret })).ok, false);
    await h.call("terminal.list");
    await sleep(100);
    const rows = readDiagnostics({ kind: "ipc_request" }).filter(row => row.at >= since);
    assert.ok(rows.some(row => row.method === "tasks.plan" && row.ok === false && typeof row.ms === "number"), JSON.stringify(rows));
    assert.ok(rows.some(row => row.method === "terminal.list"), JSON.stringify(rows));
    assert.doesNotMatch(JSON.stringify(rows), new RegExp(secret));
  } finally {
    setDiagnosticsVerbose(false);
  }
});
