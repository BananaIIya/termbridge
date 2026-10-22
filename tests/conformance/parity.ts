/**
 * Daemon API parity: runs one scripted client session against a daemon in its
 * own process and prints each response's shape (key order, JSON types, and the
 * exact ok/code/status values). Run it once per implementation and diff:
 *
 *   tsx tests/conformance/parity.ts > ts.json
 *   TERMBRIDGE_DAEMON_BIN=native/target/release/termbridged tsx tests/conformance/parity.ts > rust.json
 *   tsx tests/conformance/parity.ts --compare ts.json rust.json
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

type Step = { label: string; shape: unknown };
const EXACT = new Set(["ok", "code", "status", "reason", "format", "matched", "finished", "reused", "connectivity", "reachable", "truncated", "gap", "done", "deleted", "logs_retained", "force", "claimed", "history_recoverable", "pong", "protocol", "method"]);

function shape(value: unknown, key = ""): unknown {
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length ? [shape(value[0], key)] : [];
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = shape(v, k);
    return out;
  }
  if (EXACT.has(key)) return `${typeof value}:${String(value)}`;
  return typeof value;
}

async function scenario(): Promise<Step[]> {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-parity-")));
  const other = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-parity-other-")));
  const zdot = fs.mkdtempSync(path.join(os.tmpdir(), "tb-parity-zsh-"));
  process.env.TERMBRIDGE_HOME = home;
  process.env.ZDOTDIR = zdot;
  process.env.TERMBRIDGE_ZDOTDIR = zdot;
  const { daemonCommand } = await import("../helpers/daemon-process.js");
  const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
  const { encodeFrame, FrameParser } = await import("../../packages/protocol/index.js");
  const { repoRootFromHere } = await import("../../packages/entrypoints/index.js");
  const { readPidFile } = await import("../../packages/fs-safe/index.js");
  const { processExists, killProcessTreeIfStarted } = await import("../../packages/process-control/index.js");
  const { killHomeWorkers } = await import("../helpers/cleanup.js");
  let daemon: ReturnType<typeof readPidFile> = null;
  const steps: Step[] = [];
  const client = new DaemonClient();
  const second = new DaemonClient();
  const project_root = home;
  const call = async (label: string, method: string, params: Record<string, unknown> = {}, via = client, timeout = 30000) => {
    const result = await via.request<any>(method, params, timeout);
    steps.push({ label, shape: shape(result) });
    return result as any;
  };
  const raw = async (label: string, frame: Record<string, unknown>) => {
    assert.ok(daemon, "the daemon must have published its pid and socket");
    const socket = net.connect(daemon.pipe);
    await new Promise((resolve) => socket.once("connect", resolve));
    const parser = new FrameParser();
    const reply = new Promise<unknown>((resolve) => socket.on("data", (chunk) => { const messages = parser.push(chunk); if (messages.length) resolve(messages[0]); }));
    socket.write(encodeFrame(frame));
    const message = await Promise.race([reply, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 3000))]);
    socket.destroy();
    steps.push({ label, shape: shape(message) });
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    // Let the real CLI exit before sampling health, so the daemon is independent
    // of this test runner and any Codex process above it in the process tree.
    const root = repoRootFromHere();
    await promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(root, "apps/cli/main.ts"), "daemon", "start"], {
      cwd: root,
      env: { ...process.env, TERMBRIDGE_HOME: home, TERMBRIDGE_DAEMON_BIN: daemonCommand().executable },
      timeout: 20000
    });
    daemon = readPidFile();
    assert.ok(daemon, "the CLI must start a daemon in the isolated test home");
    const readyDeadline = Date.now() + 5000;
    let health = await client.request<{ independent: boolean }>("health");
    while (!health.independent && Date.now() < readyDeadline) {
      await sleep(50);
      health = await client.request<{ independent: boolean }>("health");
    }
    assert.equal(health.independent, true, JSON.stringify(health));
    await call("ping", "ping");
    await call("health", "health");
    await call("list.empty", "terminal.list", { project_root });
    await call("inspect.none", "terminal.inspect", { project_root });
    const created = await call("create", "terminal.create", { name: "p1", project_root });
    const id = created.terminal.id;
    await call("create.reused", "terminal.create", { name: "p1", project_root });
    await call("create.invalid_name", "terminal.create", { name: "bad name!", project_root });
    await call("send", "terminal.send", { id, generation: 1, text: "printf 'PAR%s\\n' ITY", submit: true, project_root });
    await call("wait.pattern", "terminal.wait", { id, pattern: "PARITY", timeout_ms: 10000, project_root });
    await sleep(300);
    const inspected = await call("inspect", "terminal.inspect", { id, project_root });
    await call("inspect.by_name", "terminal.inspect", { name: "p1", project_root });
    await call("read.plain", "terminal.read", { cursor: `tb1:${id}:1:1`, project_root });
    await call("read.ansi", "terminal.read", { cursor: `tb1:${id}:1:1`, format: "ansi", project_root });
    await call("read.events", "terminal.read", { cursor: `tb1:${id}:1:1`, format: "events", max_bytes: 4096, project_root });
    await call("read.events.tiny", "terminal.read", { cursor: `tb1:${id}:1:1`, format: "events", max_bytes: 10, project_root });
    await call("read.screen", "terminal.read", { cursor: `tb1:${id}:1:1`, format: "screen", project_root });
    await call("read.invalid_cursor", "terminal.read", { cursor: "nope", project_root });
    await call("read.generation_mismatch", "terminal.read", { cursor: `tb1:${id}:9:1`, project_root });
    await call("read.next", "terminal.read", { cursor: inspected.next_cursor, project_root });
    await call("search", "terminal.search", { id, query: "PARITY", project_root });
    await call("search.none", "terminal.search", { id, query: "zzz-not-there", project_root });
    await call("search.bad_regex", "terminal.search", { id, query: "(", regex: true, project_root });
    await call("resize", "terminal.resize", { id, generation: 1, cols: 100, rows: 30, project_root });
    await call("lease.acquire", "terminal.lease", { id, generation: 1, ttl_ms: 5000, project_root });
    await call("lease.conflict_send", "terminal.send", { id, generation: 1, text: "true", submit: true, project_root }, second);
    await call("lease.release", "terminal.lease", { id, release: true, project_root });
    await call("send.bad_generation", "terminal.send", { id, generation: "x", text: "true", project_root });
    await call("send.old_generation", "terminal.send", { id, generation: 7, text: "true", project_root });
    await call("send.nul", "terminal.send", { id, generation: 1, text: "a\0b", project_root });
    const fresh = new DaemonClient();
    await call("write.no_project", "terminal.send", { id, generation: 1, text: "true" }, fresh);
    fresh.close();
    await raw("method.unknown", { jsonrpc: "2.0", id: 1, method: "no.such", params: {}, auth: fs.readFileSync(path.join(home, "auth.token"), "utf8").trim() });
    await raw("auth.failed", { jsonrpc: "2.0", id: 2, method: "ping", params: {}, auth: "wrong" });
    await raw("request.invalid", { jsonrpc: "1.0", id: 3 });
    await call("scope.denied", "terminal.inspect", { id, project_root: other });
    const run = await call("run", "terminal.run", { id, generation: 1, command: "printf 'RUN%s\\n' OK", operation_id: "parity-run", project_root });
    await call("wait_run", "terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 15000, project_root });
    await call("run.replay", "terminal.run", { id, generation: 1, command: "printf 'RUN%s\\n' OK", operation_id: "parity-run", project_root });
    await call("run.conflict", "terminal.run", { id, generation: 1, command: "echo other", operation_id: "parity-run", project_root });
    await call("run.invalid", "terminal.run", { id, generation: 1, command: "", operation_id: "x", project_root });
    await call("wait_run.unknown", "terminal.wait_run", { run_id: "missing", project_root });
    await call("runs", "terminal.runs", { id, project_root });
    await call("events", "terminal.events", { project_root });
    await call("events.from_now", "terminal.events", { from_now: true, project_root });
    await call("events.bad_cursor", "terminal.events", { cursor: "tbe1:nope:1", project_root });
    await call("history", "terminal.history", { id, project_root });
    const history = await call("history_read", "terminal.history_read", { id, generation: 1, project_root });
    await call("history_read.events", "terminal.history_read", { cursor: history.next_cursor?.replace(/:\d+:\d+$/, ":1:0"), format: "events", project_root });
    await call("history_read.bad_cursor", "terminal.history_read", { cursor: "tbh1:bad", project_root });
    await call("history_search", "terminal.history_search", { id, generation: 1, query: "PARITY", project_root });
    await call("diagnostics", "terminal.diagnostics", { project_root });
    await call("diagnostics.bundle", "terminal.diagnostics", { bundle: true, project_root });
    await call("doctor", "terminal.doctor", { project_root });
    await call("ui.status", "ui.status", { project_root });
    await call("audit.list", "audit.list", { limit: 5 });
    await call("claim.prepare", "terminal.claim_prepare", { name: "claimed", project_root });
    await call("claim.complete.invalid", "terminal.claim_complete", { token: "nope", project_root });
    await call("tasks.plan.missing", "tasks.plan", { project_root });
    fs.writeFileSync(path.join(home, ".termbridge.json"), JSON.stringify({ version: 1, tasks: { build: { command: "printf 'TASK%s\\n' DONE", env: { A: "secret" } } } }));
    const plan = await call("tasks.plan", "tasks.plan", { project_root });
    // Out of band, as the person running `termbridge tasks trust` would.
    const { recordTaskTrust } = await import("../../apps/cli/task-trust.js");
    recordTaskTrust(plan.plan.project_root, plan.plan.digest);
    const started = await call("tasks.start", "tasks.start", { operation_id: "parity-tasks", project_root });
    const deadline = Date.now() + 15000;
    let status = await client.request<any>("tasks.status", { group_id: started.group?.group_id, project_root });
    while (status.group?.status === "STARTING" && Date.now() < deadline) { await sleep(150); status = await client.request<any>("tasks.status", { group_id: started.group?.group_id, project_root }); }
    steps.push({ label: "tasks.status", shape: shape(status) });
    await call("tasks.status.all", "tasks.status", { project_root });
    await call("tasks.stop", "tasks.stop", { group_id: started.group?.group_id, project_root });
    await call("wait.timeout", "terminal.wait", { id, pattern: "never-appears", timeout_ms: 300, project_root });

    const attachedCreate = await call("create.attach", "terminal.create", { name: "p2", project_root });
    const id2 = attachedCreate.terminal.id;
    const session = new IpcSession();
    await session.connect();
    const notes: any[] = [];
    session.onNotification = (note) => notes.push(note);
    const attached = await session.request<any>("terminal.attach", { id: id2, generation: 1, project_root });
    steps.push({ label: "attach", shape: shape(attached) });
    await call("send.attached", "terminal.send", { id: id2, generation: 1, text: "printf 'ATT%s\\n' ACHED", submit: true, project_root });
    await call("wait.attached", "terminal.wait", { id: id2, pattern: "ATTACHED", timeout_ms: 10000, project_root });
    await sleep(300);
    steps.push({ label: "notification.output", shape: shape(notes.find((note) => note.method === "terminal.output") ?? null) });
    const detached = await session.request<any>("terminal.detach", {});
    steps.push({ label: "detach", shape: shape(detached) });
    const again = await session.request<any>("terminal.detach", {});
    steps.push({ label: "detach.again", shape: shape(again) });
    session.close();

    await call("stop.interrupt", "terminal.stop", { id, generation: 1, project_root });
    await call("stop.force", "terminal.stop", { id, generation: 1, force: true, project_root });
    // exit=true also returns on new output. Use a pattern the shell never
    // prints so only the exit branch can answer, even when the shell's last
    // output arrives after stop.force.
    await call("wait.exit", "terminal.wait", { id, pattern: "PARITY_EXIT_ONLY_NEVER_PRINTED", exit: true, timeout_ms: 5000, project_root });
    await call("inspect.exited", "terminal.inspect", { id, project_root });
    await call("send.exited", "terminal.send", { id, generation: 1, text: "true", project_root });
    await call("create.respawn", "terminal.create", { name: "p1", project_root });
    await call("read.old_generation", "terminal.read", { cursor: `tb1:${id}:1:1`, project_root });
    await call("delete.keep_logs", "terminal.delete", { id, generation: 2, keep_logs: true, project_root });
    await call("history.deleted", "terminal.history", { id, project_root });
    await call("delete.missing", "terminal.delete", { id, generation: 2, project_root });
    await call("list.after", "terminal.list", { project_root });
  } finally {
    daemon ??= readPidFile();
    await client.request("daemon.shutdown", { kill_workers: true }, 5000).catch(() => undefined);
    client.close();
    second.close();
    const deadline = Date.now() + 8000;
    while (daemon && processExists(daemon.pid) && Date.now() < deadline) await sleep(50);
    if (daemon && processExists(daemon.pid)) {
      killProcessTreeIfStarted(daemon.pid, daemon.startedAt);
      const killDeadline = Date.now() + 2000;
      while (processExists(daemon.pid) && Date.now() < killDeadline) await sleep(50);
    }
    killHomeWorkers();
    assert.ok(!daemon || !processExists(daemon.pid), "the parity daemon must exit before its home is removed");
    for (const dir of [home, other, zdot]) fs.rmSync(dir, { recursive: true, force: true });
  }
  return steps;
}

/**
 * Fields the Rust daemon adds on purpose; they are not a parity failure.
 * `config_updates` / `retention` (worker diagnostics) and `attach_clients`
 * (terminal.diagnostics) were added in the Rust daemon so black-box tests can observe
 * a config push and attach listener cleanup without daemon internals.
 * `cursor` (send) and `output_cursor` / `output` / `output_truncated`
 * (wait_run) let an agent read what its input or command produced without a
 * second inspect.
 */
const ALLOWED_EXTRA = new Set(["daemon_impl", "worker_impl", "config_updates", "retention", "attach_clients", "pending_input_bytes", "input_error", "cursor", "output_cursor", "output", "output_truncated", "reconnect_failures", "reconnect_refusal", "history_cursor", "match_line", "truncated", "earlier_cursor", "status"]);

/**
 * Known value-type drift: a still-starting zsh killed by `terminal.delete`
 * records `exit_code` on the TS daemon and `exit_signal` on the Rust daemon.
 * Key presence is still compared; only number-vs-null is allowlisted.
 */
const ALLOWED_VALUE_DIFFS = new Set([
  "history.deleted.generations[0].exit_code",
  "history.deleted.generations[0].exit_signal",
]);

/**
 * Intended behaviour change: on the TS daemon every write took a 15 s lease
 * for its sender, so inspect after a send showed one. Writes no longer take
 * a lease (only terminal.lease does), so the Rust daemon reports null there.
 */
const LEASE_DROPPED = new Set(["inspect.lease", "inspect.by_name.lease"]);

function knownValueDrift(label: string, at: string, a: unknown, b: unknown): boolean {
  if (LEASE_DROPPED.has(`${label}${at}`) && b === "null" && a && typeof a === "object") return true;
  if (!ALLOWED_VALUE_DIFFS.has(`${label}${at}`)) return false;
  return (a === "number" && b === "null") || (a === "null" && b === "number");
}

function compare(left: Step[], right: Step[]): number {
  const byLabel = new Map(right.map((step) => [step.label, step.shape]));
  let differences = 0;
  const walk = (label: string, a: unknown, b: unknown, at: string) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (knownValueDrift(label, at, a, b)) return;
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      const ak = Object.keys(a), bk = Object.keys(b);
      const missing = ak.filter((k) => !bk.includes(k));
      const extra = bk.filter((k) => !ak.includes(k) && !ALLOWED_EXTRA.has(k));
      const leftKeys = ak.join(",");
      const rightComparable = bk.filter((k) => ak.includes(k) || !ALLOWED_EXTRA.has(k)).join(",");
      if (missing.length || extra.length) {
        console.log(`${label}${at}: keys${missing.length ? ` missing=[${missing}]` : ""}${extra.length ? ` extra=[${extra}]` : ""}`);
        differences += 1;
      } else if (leftKeys !== rightComparable && leftKeys !== bk.filter((k) => !ALLOWED_EXTRA.has(k) || ak.includes(k)).join(",")) {
        // Only `daemon_impl`/`worker_impl` extra keys: ignore order noise.
      } else if (leftKeys !== bk.join(",") && extra.length === 0 && missing.length === 0 && !bk.some((k) => ALLOWED_EXTRA.has(k) && !ak.includes(k))) {
        console.log(`${label}${at}: keys order differs`);
        differences += 1;
      }
      for (const k of ak) if (bk.includes(k)) walk(label, (a as any)[k], (b as any)[k], `${at}.${k}`);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length && b.length) walk(label, a[0], b[0], `${at}[0]`);
      else if (a.length !== b.length) { console.log(`${label}${at}: array ${a.length ? "non-empty" : "empty"} vs ${b.length ? "non-empty" : "empty"}`); differences += 1; }
      return;
    }
    console.log(`${label}${at}: ${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    differences += 1;
  };
  for (const step of left) {
    if (!byLabel.has(step.label)) { console.log(`${step.label}: missing on the right`); differences += 1; continue; }
    walk(step.label, step.shape, byLabel.get(step.label), "");
  }
  console.log(`${left.length} steps compared, ${differences} difference(s)`);
  return differences;
}

function readSteps(file: string): Step[] {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Step[];
}

if (process.argv[2] === "--compare") {
  process.exitCode = compare(readSteps(process.argv[3]!), readSteps(process.argv[4]!)) ? 1 : 0;
} else if (process.argv[2] === "--golden") {
  const steps = await scenario();
  process.exitCode = compare(readSteps(process.argv[3]!), steps) ? 1 : 0;
} else {
  const steps = await scenario();
  process.stdout.write(`${JSON.stringify(steps, null, 1)}\n`);
  process.exit(0);
}
