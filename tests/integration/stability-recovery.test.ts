/**
 * Recovery and exit-result behaviour, checked only through the daemon's IPC
 * socket, the worker socket and the files under TERMBRIDGE_HOME.
 */
import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, afterEach, before, test } from "node:test";
import { startDaemon, stopDaemon, waitForExit, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-stability-recovery-"));
process.env.TERMBRIDGE_HOME = home;

const { DaemonClient, IpcSession } = await import("../../packages/ipc-client/index.js");
const { FrameParser, encodeFrame, ReasonCode } = await import("../../packages/protocol/index.js");
const { WORKER_PROTOCOL_VERSION } = await import("../../packages/worker-protocol/index.js");
const { processExists, processStartTime } = await import("../../packages/process-control/index.js");
const { readWorkerMeta, removeWorkerMeta, writeWorkerMeta } = await import("../../packages/worker-meta/index.js");
const { readTerminalExit } = await import("../helpers/reference/disk.js");
const { quotePosixArg } = await import("../../packages/platform/index.js");
const { WorkerClient } = await import("../helpers/worker-client.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const { diagnosticsPath } = await import("../../packages/diagnostics/index.js");

type Row = {
  id: string;
  name: string;
  status: string;
  generation: number;
  pid: number | null;
  worker_pid: number | null;
  reachable: boolean;
  exit_code: number | null;
  exit_signal: number | null;
  termination_reason: string | null;
  output_complete: boolean | null;
  unpersisted_bytes: number | null;
  connectivity: string;
};
type Created = { terminal?: { id: string; generation: number } };

let daemon: DaemonProcess;
const cleanups: Array<() => void | Promise<void>> = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  daemon = await startDaemon(home);
});

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* best effort */ }
  }
});

after(async () => {
  await stopDaemon(daemon);
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
});

/** Waits until `ok(value)` holds for a fresh `probe()` value; fails with the last value seen. */
async function poll<T>(probe: () => Promise<T> | T, ok: (value: T) => boolean, message: string, ms = 10000, every = 100): Promise<T> {
  const deadline = Date.now() + ms;
  let value = await probe();
  while (!ok(value) && Date.now() < deadline) {
    await sleep(every);
    value = await probe();
  }
  assert.ok(ok(value), `${message}: ${JSON.stringify(value)}`);
  return value;
}

function client(): InstanceType<typeof DaemonClient> {
  const c = new DaemonClient();
  cleanups.push(() => c.close());
  return c;
}

function session(): InstanceType<typeof IpcSession> {
  const s = new IpcSession();
  cleanups.push(() => s.close());
  return s;
}

async function row(id: string): Promise<Row> {
  const listed = await client().request<{ terminals?: Row[] }>("terminal.list", { project_root: home });
  assert.equal(listed.ok, true, listed.message);
  const found = listed.terminals?.find((entry) => entry.id === id);
  assert.ok(found, `terminal ${id} must be listed`);
  return found;
}

async function create(name: string, extra: Record<string, unknown> = {}): Promise<{ id: string; generation: number }> {
  const created = await client().request<Created>("terminal.create", { name, project_root: home, ...extra });
  assert.equal(created.ok, true, created.message);
  const terminal = created.terminal!;
  cleanups.push(async () => {
    const c = new DaemonClient();
    try {
      await c.request("terminal.stop", { id: terminal.id, generation: terminal.generation, force: true, project_root: home }, 8000);
      await poll(() => row(terminal.id), (r) => r.status === "EXITED" || r.status === "LOST", "terminal must stop", 8000).catch(() => {});
      await c.request("terminal.delete", { id: terminal.id, generation: terminal.generation, project_root: home }, 8000);
    } finally { c.close(); }
  });
  return { id: terminal.id, generation: terminal.generation };
}

/** Stop the daemon process while every worker keeps running. */
async function shutdownKeepingWorkers(): Promise<void> {
  const closer = new DaemonClient();
  try {
    const result = await closer.request("daemon.shutdown", { kill_workers: false, project_root: home }, 5000);
    assert.equal(result.ok, true, result.message);
  } finally { closer.close(); }
  await waitForExit(daemon);
}

async function plainOutput(id: string): Promise<string> {
  const inspected = await client().request<{ recent_output_plain?: string }>("terminal.inspect", { id, project_root: home });
  return String(inspected.recent_output_plain ?? "");
}

test("startup preserves a stalled worker and readopts the same generation", { skip: process.platform === "win32", timeout: 40000 }, async () => {
  const { id } = await create("stalled");
  const meta = readWorkerMeta(id)!;
  assert.ok(meta.ptyPid, "worker meta must record the pty pid");
  await shutdownKeepingWorkers();
  process.kill(meta.pid, "SIGSTOP");
  cleanups.push(() => { try { process.kill(meta.pid, "SIGCONT"); } catch { /* gone */ } });
  try {
    daemon = await startDaemon(home);
    // Recovery pinged a worker that cannot answer: it stays DETACHED, never LOST.
    const detached = await poll(() => row(id), (r) => r.status === "DETACHED", "stalled worker must be DETACHED", 8000);
    assert.equal(detached.reachable, false);
    await sleep(1000);
    const still = await row(id);
    assert.equal(still.status, "DETACHED", "a stalled worker must not be reported LOST");
    assert.equal(processExists(meta.pid), true, "worker must survive recovery");
    assert.equal(processExists(meta.ptyPid!), true, "shell must survive recovery");
  } finally { process.kill(meta.pid, "SIGCONT"); }
  const readopted = await poll(() => row(id), (r) => r.reachable, "resumed worker must be readopted", 20000);
  assert.equal(readopted.generation, 1);
  assert.equal(readopted.worker_pid, meta.pid);
  assert.equal(readWorkerMeta(id)!.pid, meta.pid);
  const c = client();
  const waiting = c.request<{ matched?: boolean }>("terminal.wait", { id, project_root: home, pattern: `TB_RESUMED_${id}`, timeout_ms: 8000 }, 12000);
  await sleep(300);
  const sent = await client().request("terminal.send", { id, generation: 1, text: joinedOutput("TB_RESUMED_", id), submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  const matched = await waiting;
  assert.equal(matched.ok, true, matched.message);
  assert.equal(matched.matched, true, "output must resume");
});

test("missing metadata does not kill the worker identified in the registry", { timeout: 40000 }, async () => {
  const { id } = await create("missing-meta");
  const meta = readWorkerMeta(id)!;
  assert.ok(meta.ptyPid, "worker meta must record the pty pid");
  await shutdownKeepingWorkers();
  removeWorkerMeta(id);
  try {
    daemon = await startDaemon(home);
    const detached = await poll(() => row(id), (r) => r.status === "DETACHED", "worker without meta must be DETACHED", 8000);
    assert.equal(detached.reachable, false);
    assert.equal(processExists(meta.pid), true, "worker must survive recovery without its meta file");
    assert.equal(processExists(meta.ptyPid!), true, "shell must survive recovery without its meta file");
  } finally { writeWorkerMeta(meta); }
  const readopted = await poll(() => row(id), (r) => r.reachable, "restored meta must allow readoption", 20000);
  assert.equal(readopted.generation, 1);
  assert.equal(readopted.worker_pid, meta.pid);
});

for (const failPing of [1, 2]) test(`failed adoption ping ${failPing} releases every socket and tentative live entry`, { skip: process.platform === "win32", timeout: 60000 }, async () => {
  const { id } = await create(`adopt-fail-${failPing}`);
  const meta = readWorkerMeta(id)!;
  await shutdownKeepingWorkers();
  // Replace the real worker by a server that fails the handshake at ping N.
  process.kill(meta.pid, "SIGKILL");
  if (meta.ptyPid) { try { process.kill(meta.ptyPid, "SIGKILL"); } catch { /* gone */ } }
  await poll(() => processExists(meta.pid), (alive) => !alive, "real worker must be gone", 5000);
  fs.rmSync(meta.pipe, { force: true });
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  const stand = spawn("sleep", ["300"], { stdio: "ignore" });
  cleanups.push(() => { try { stand.kill("SIGKILL"); } catch { /* gone */ } });
  const standPid = stand.pid!;
  const server = net.createServer((socket) => {
    accepted++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const parser = new FrameParser();
    let pings = 0;
    socket.on("data", (data) => {
      for (const req of parser.push(data) as Array<{ id?: number | string; method?: string }>) {
        if (req.id === undefined) continue;
        pings++;
        socket.write(encodeFrame(pings === failPing
          ? { jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "handshake failed" } }
          : { jsonrpc: "2.0", id: req.id, result: {
            ok: true, pid: standPid, worker_started_at: null, generation: 1, durable_seq: 0, keep_awake: false,
            command_runs: true, degraded: false, exited: null, protocol_version: WORKER_PROTOCOL_VERSION, worker_impl: "rust", capabilities: []
          } }));
      }
    });
  });
  cleanups.push(async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(meta.pipe, resolve); });
  writeWorkerMeta({ ...meta, pid: standPid, startedAt: processStartTime(standPid) });

  daemon = await startDaemon(home);
  // Startup recovery and at least one heartbeat readoption each fail; every socket they opened closes.
  await poll(() => accepted, (count) => count >= 2, "the daemon must retry adoption", 20000);
  await poll(() => sockets.size, (open) => open === 0, "every failed handshake socket must close", 10000);
  const listed = await row(id);
  assert.equal(listed.reachable, false, "a failed handshake must not publish a live worker");
  assert.notEqual(listed.status, "LOST", "an alive worker process must not be reported LOST");
  assert.equal(processExists(standPid), true, "the alive worker process must not be killed");
  const diagnostics = await client().request<{ terminals?: Array<{ id: string; reachable: boolean; reconnect_attempts: number; last_error: string | null; worker: unknown }> }>("terminal.diagnostics", { project_root: home });
  assert.equal(diagnostics.ok, true, diagnostics.message);
  const entry = diagnostics.terminals?.find((t) => t.id === id);
  assert.ok(entry, "diagnostics must list the terminal");
  assert.equal(entry.reachable, false);
  assert.ok(entry.reconnect_attempts > 0, `reconnect attempts must be counted: ${JSON.stringify(entry)}`);
  assert.match(String(entry.last_error ?? ""), /handshake failed|pid mismatch/, `the handshake failure must be reported: ${JSON.stringify(entry)}`);
  assert.equal(entry.worker, null);
  assert.equal(sockets.size, 0, "no socket may stay open after a failed handshake");
  const records = fs.readFileSync(diagnosticsPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const failure = records.find((entry) => entry.kind === "reconnect" && entry.id === id && entry.outcome === "failed");
  assert.equal(failure?.reason.message, "handshake failed", "the persisted log must retain the actual error");
});

for (const code of [0, 1, 7, null]) test(`terminal exit preserves ${code === null ? "signal" : `code ${code}`} across persistence and inspect`, { skip: code === null && process.platform === "win32" }, async () => {
  const { id, generation } = await create(`exit-result-${code ?? "signal"}`);
  const sent = await client().request("terminal.send", { id, generation, text: code === null ? "kill -KILL $$" : `exit ${code}`, submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  const exited = await poll(() => row(id), (r) => r.status === "EXITED", "shell must exit");
  assert.equal(exited.exit_code, code);
  assert.equal(exited.exit_signal, code === null ? 9 : null);
  assert.equal(exited.termination_reason, code === null ? "signal" : "exit");
  const inspected = await client().request<{ exit_code?: number | null; exit_signal?: number | null; termination_reason?: string | null; terminal?: Row }>("terminal.inspect", { id, project_root: home });
  assert.equal(inspected.code, ReasonCode.TERMINAL_EXITED);
  assert.equal(inspected.exit_code, code);
  assert.equal(inspected.exit_signal, code === null ? 9 : null);
  assert.equal(inspected.termination_reason, code === null ? "signal" : "exit");
  assert.equal(inspected.terminal!.exit_code, code);
  assert.equal(inspected.terminal!.exit_signal, code === null ? 9 : null);
  const completion = await poll(() => readTerminalExit(id, generation), (exit) => exit !== null, "exit record must be persisted", 5000);
  assert.equal(completion!.exit_code, code);
  assert.equal(completion!.exit_signal, code === null ? 9 : null);
  assert.equal(completion!.termination_reason, code === null ? "signal" : "exit");
});

for (const shell of ["/bin/zsh", "/bin/bash"]) test(`${shell}: orderly shutdown reports success in the registry, exit file and diagnostics`, { timeout: 30000 }, async () => {
  await shutdownKeepingWorkers();
  daemon = await startDaemon(home, { TERMBRIDGE_SHELL: shell });
  const { id } = await create(`shutdown-${path.basename(shell)}`);
  const meta = readWorkerMeta(id)!;
  const worker = new WorkerClient(meta.pipe);
  try {
    await worker.request("send", { text: "printf 'SHUTDOWN_%s\\n' 'READY'", submit: true });
    await poll(() => worker.request<{ recent_output: string }>("inspect"), (r) => r.recent_output.includes("SHUTDOWN_READY"), "shell must reach its prompt");
    await worker.request("shutdown");
  } finally { worker.close(); }
  const exited = await poll(() => row(id), (r) => r.status === "EXITED", "shutdown must be recorded");
  assert.equal(exited.exit_code, 0);
  assert.equal(exited.exit_signal, null);
  assert.equal(exited.termination_reason, "shutdown");
  const completion = readTerminalExit(id, 1)!;
  assert.equal(completion.exit_code, 0);
  assert.equal(completion.exit_signal, null);
  assert.equal(completion.termination_reason, "shutdown");
  const records = fs.readFileSync(diagnosticsPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const exit = records.find((entry) => entry.kind === "worker_exit" && entry.id === id);
  assert.ok(exit, "shutdown diagnostics must be persisted");
  assert.equal(exit.exit_code, 0);
  // stop_pty sends both HUP and TERM, and which one ends the shell depends on
  // its signal-handler timing. The public result above must stay exit 0.
  assert.ok(
    (exit.raw_exit_signal === null && [0, 1].includes(exit.raw_exit_code)) ||
    (exit.raw_exit_code === null && [1, 15].includes(exit.raw_exit_signal)),
    `orderly shutdown must keep an expected raw exit, never SIGKILL or an unknown result: ${JSON.stringify(exit)}`
  );
});

test("a shell that exits while the daemon is disconnected recovers its final result", { timeout: 40000 }, async () => {
  const { id } = await create("offline-exit");
  const meta = readWorkerMeta(id)!;
  await shutdownKeepingWorkers();
  const worker = new WorkerClient(meta.pipe);
  try { await worker.request("send", { text: "exit 7", submit: true }); } finally { worker.close(); }
  await poll(() => processExists(meta.pid), (alive) => !alive, "worker must finish after its shell exits", 15000);
  daemon = await startDaemon(home);
  const exited = await poll(() => row(id), (r) => r.status === "EXITED", "recovery must pick up the offline exit");
  assert.equal(exited.exit_code, 7);
  assert.equal(exited.termination_reason, "exit");
  assert.equal(readTerminalExit(id, 1)!.exit_code, 7);
});

test("a successful shell exit reports incomplete output when its journal cannot be written", { timeout: 60000 }, async () => {
  // The worker inherits the daemon's environment; this daemon's workers fail to open their journal.
  await shutdownKeepingWorkers();
  daemon = await startDaemon(home, { TERMBRIDGE_TEST_FAIL_JOURNAL_OPEN: "1" });
  cleanups.push(async () => { await shutdownKeepingWorkers(); daemon = await startDaemon(home); });
  const { id } = await create("storage-full");
  const sent = await client().request("terminal.send", { id, generation: 1, text: "exit 0", submit: true, project_root: home });
  assert.equal(sent.ok, true, sent.message);
  const exited = await poll(() => row(id), (r) => r.status === "EXITED", "worker must announce exit despite disk failure");
  assert.equal(exited.exit_code, 0);
  assert.equal(exited.output_complete, false);
  assert.ok((exited.unpersisted_bytes ?? 0) > 0, `unpersisted bytes must be reported: ${JSON.stringify(exited)}`);
  const waited = await client().request<{ exited?: boolean; output_complete?: boolean; unpersisted_bytes?: number }>("terminal.wait", { id, project_root: home, exit: true, timeout_ms: 1000 }, 5000);
  assert.equal(waited.ok, true, waited.message);
  assert.equal(waited.output_complete, false);
  assert.equal(waited.unpersisted_bytes, exited.unpersisted_bytes);
  const completion = readTerminalExit(id, 1)!;
  assert.equal(completion.exit_code, 0);
  assert.equal(completion.output_complete, false);
  assert.equal(completion.unpersisted_bytes, exited.unpersisted_bytes);
});

test("force stop records its explicit cause and respawn clears the previous result", async () => {
  const { id } = await create("force-result");
  const stopped = await client().request("terminal.stop", { id, generation: 1, force: true, project_root: home });
  assert.equal(stopped.ok, true, stopped.message);
  const exited = await poll(() => row(id), (r) => r.status === "EXITED", "force stop must finish");
  assert.equal(exited.termination_reason, "force_stop");
  const completion = await poll(() => readTerminalExit(id, 1), (exit) => exit !== null, "exit record must be persisted", 5000);
  assert.equal(completion!.termination_reason, "force_stop");
  const next = await client().request<Created & { reused?: boolean }>("terminal.create", { name: "force-result", project_root: home });
  assert.equal(next.ok, true, next.message);
  assert.equal(next.terminal!.id, id);
  assert.equal(next.terminal!.generation, 2);
  const respawned = await row(id);
  assert.equal(respawned.status, "RUNNING");
  assert.equal(respawned.generation, 2);
  assert.equal(respawned.exit_code, null);
  assert.equal(respawned.exit_signal, null);
  assert.equal(respawned.termination_reason, null);
  assert.equal(respawned.output_complete, null);
  assert.equal(respawned.unpersisted_bytes, null);
  assert.equal(readTerminalExit(id, 1)!.termination_reason, "force_stop");
  cleanups.push(async () => {
    const c = new DaemonClient();
    try {
      await c.request("terminal.stop", { id, generation: 2, force: true, project_root: home }, 8000);
      await poll(() => row(id), (r) => r.status === "EXITED", "respawned terminal must stop", 8000).catch(() => {});
      await c.request("terminal.delete", { id, generation: 2, project_root: home }, 8000);
    } finally { c.close(); }
  });
});

async function controlHarness() {
  const a = session(), b = session();
  const created = await a.request<Created>("terminal.create", { name: "control", project_root: home });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  cleanups.push(async () => {
    const c = new DaemonClient();
    try {
      await c.request("terminal.stop", { id, generation: 1, force: true, project_root: home }, 8000);
      await poll(() => row(id), (r) => r.status === "EXITED", "control terminal must stop", 8000).catch(() => {});
      await c.request("terminal.delete", { id, generation: 1, project_root: home }, 8000);
    } finally { c.close(); }
  });
  return { a, b, id, common: { id, generation: 1, project_root: home } };
}

test("a lease refuses other clients' input but never a person attached to the terminal", async () => {
  const { a, b, common, id } = await controlHarness();
  const c = session();
  // Notifications are only read on an authenticated connection; a request opens it.
  assert.equal((await c.request("terminal.list", { project_root: home })).ok, true);
  const leased = await a.request("terminal.lease", common);
  assert.equal(leased.ok, true, leased.message);
  assert.equal((await b.request("terminal.resize", { ...common, cols: 80, rows: 24 })).code, ReasonCode.CONTROL_CONFLICT);
  assert.equal((await b.request("terminal.send", { ...common, text: "echo must-not-run-b", submit: true })).code, ReasonCode.CONTROL_CONFLICT);

  // Notification input from a client that is not attached is refused and reported.
  let rejected: Record<string, unknown> | undefined;
  c.onNotification = (note) => { if (note.method === "terminal.input_rejected") rejected = note.params as Record<string, unknown>; };
  c.notify("terminal.send", { ...common, text: "must-not-run-c\r" });
  await poll(() => rejected, (value) => Boolean(value), "input rejection must be visible", 5000, 25);
  assert.equal(rejected!.code, ReasonCode.CONTROL_CONFLICT);

  // The person at the keyboard always gets through, lease or not.
  const attached = await b.request("terminal.attach", common);
  assert.equal(attached.ok, true, attached.message);
  b.notify("terminal.send", { ...common, text: "printf 'HUMAN_%s\\n' TYPED\r" });
  await poll(() => plainOutput(id), (text) => text.includes("HUMAN_TYPED"), "attached input must reach the PTY despite the lease", 8000);
  assert.equal((await b.request("terminal.resize", { ...common, cols: 90, rows: 30 })).ok, true, "an attached person can resize");
  assert.doesNotMatch(await plainOutput(id), /must-not-run/, "refused input must never reach the PTY");
  await b.request("terminal.detach", { id, project_root: home });
  const released = await a.request("terminal.lease", { ...common, release: true });
  assert.equal(released.ok, true, released.message);
  assert.equal((await b.request("terminal.lease", common)).ok, true);
  b.close();
  await poll(() => a.request("terminal.lease", common), (result) => result.ok, "a disconnecting client releases its lease", 5000);
});

test("writing never takes a lease, so one client's input cannot lock out another", async () => {
  const { a, b, common, id } = await controlHarness();
  assert.equal((await a.request("terminal.send", { ...common, text: "printf 'FROM_%s\\n' A", submit: true })).ok, true);
  const fromB = await b.request("terminal.send", { ...common, text: "printf 'FROM_%s\\n' B", submit: true });
  assert.equal(fromB.ok, true, `a write must not lock out the next writer: ${JSON.stringify(fromB)}`);
  await poll(() => plainOutput(id), (text) => text.includes("FROM_A") && text.includes("FROM_B"), "both writes must arrive", 8000);
});

/** The CLI needs a TTY: run it inside a second managed terminal and read its output from there. */
const tsxLoader = fileURLToPath(import.meta.resolve("tsx"));
const cliMain = path.resolve("apps/cli/main.ts");

type AttachMode = "shared" | "read-only" | "exclusive";

function attachCommand(id: string, marker: string, mode: AttachMode): string {
  const flags = mode === "read-only" ? ["--read-only"] : mode === "exclusive" ? ["--exclusive"] : [];
  const argv = [process.execPath, "--import", tsxLoader, cliMain, "attach", "--id", id, "--project", home, ...flags];
  return `TERMBRIDGE_HOME=${quotePosixArg(home)} ${argv.map(quotePosixArg).join(" ")}; printf '${marker}=%s\\n' $?`;
}

function exitMarker(output: string, marker: string): number | undefined {
  const match = new RegExp(`${marker}=(\\d+)`).exec(output);
  return match ? Number(match[1]) : undefined;
}

type Outer = { id: string; attach(target: string, marker: string, mode: AttachMode): Promise<void>; key(raw: string): Promise<void> };

/** A second managed terminal that runs the CLI, driven by one client connection. */
async function outerTerminal(): Promise<Outer> {
  const outer = await create("outer", { cwd: process.cwd() });
  await poll(() => plainOutput(outer.id), (text) => text.length > 0, "outer shell must show a prompt", 15000);
  const driver = client();
  const type = async (text: string, submit: boolean) => {
    const sent = await driver.request("terminal.send", { id: outer.id, generation: outer.generation, text, submit, project_root: home });
    assert.equal(sent.ok, true, sent.message);
  };
  return {
    id: outer.id,
    attach: (target, marker, mode) => type(attachCommand(target, marker, mode), true),
    key: (raw) => type(raw, false)
  };
}

test("CLI --exclusive attach refuses a held lease, a shared attach does not, and read-only Ctrl+C detaches", { skip: process.platform === "win32", timeout: 90000 }, async () => {
  const { a, common, id } = await controlHarness();
  const outer = await outerTerminal();
  const leased = await a.request("terminal.lease", common);
  assert.equal(leased.ok, true, leased.message);

  await outer.attach(id, "TB_WRITER_EXIT", "exclusive");
  const refused = await poll(() => plainOutput(outer.id), (text) => exitMarker(text, "TB_WRITER_EXIT") !== undefined, "conflicting attach must exit", 30000);
  assert.equal(exitMarker(refused, "TB_WRITER_EXIT"), 1);
  assert.match(refused, /read-only/);
  assert.doesNotMatch(refused, /Attached to/);

  await outer.attach(id, "TB_SHARED_EXIT", "shared");
  await poll(() => plainOutput(outer.id), (text) => text.includes("Attached to"), "a shared attach must connect despite the lease", 30000);
  await outer.key("printf 'SHARED_%s\\n' KEYS\r");
  await poll(() => plainOutput(id), (text) => text.includes("SHARED_KEYS"), "a shared attach's keys must reach the terminal", 15000);
  await outer.key("\u001d");
  await poll(() => plainOutput(outer.id), (text) => exitMarker(text, "TB_SHARED_EXIT") !== undefined, "Ctrl+] must detach", 20000);

  await outer.attach(id, "TB_READER_EXIT", "read-only");
  await poll(() => plainOutput(outer.id), (text) => text.includes("(read-only)"), "read-only attach must connect", 30000);
  await outer.key("\u0003");
  const detached = await poll(() => plainOutput(outer.id), (text) => exitMarker(text, "TB_READER_EXIT") !== undefined, "read-only Ctrl+C must detach", 20000);
  assert.equal(exitMarker(detached, "TB_READER_EXIT"), 0);
});

test("CLI --exclusive renews an idle lease while attached and detach releases it", { skip: process.platform === "win32", timeout: 90000 }, async () => {
  const { b, common, id } = await controlHarness();
  const outer = await outerTerminal();
  await outer.attach(id, "TB_WRITER_EXIT", "exclusive");
  await poll(() => plainOutput(outer.id), (text) => text.includes("Attached to"), "writer must attach", 30000);
  const attachedAt = Date.now();
  const early = await b.request("terminal.lease", common);
  assert.equal(early.code, ReasonCode.CONTROL_CONFLICT, "the exclusive CLI holds the write lease");
  // The default lease lasts 15 s; only a renewing CLI still holds it past that.
  await sleep(Math.max(0, attachedAt + 16500 - Date.now()));
  const late = await b.request("terminal.lease", common);
  assert.equal(late.code, ReasonCode.CONTROL_CONFLICT, `an idle attach must renew its lease: ${JSON.stringify(late)}`);
  const stillAttached = await plainOutput(outer.id);
  assert.doesNotMatch(stillAttached, /control lost|connection lost/);
  assert.equal(exitMarker(stillAttached, "TB_WRITER_EXIT"), undefined, "the writer must still be attached");

  await outer.key("\u001d");
  const finished = await poll(() => plainOutput(outer.id), (text) => exitMarker(text, "TB_WRITER_EXIT") !== undefined, "Ctrl+] must detach", 20000);
  assert.equal(exitMarker(finished, "TB_WRITER_EXIT"), 0);
  assert.match(finished, /Detached/);
  const afterDetach = await poll(() => b.request("terminal.lease", common), (result) => result.ok, "detach must release the CLI's lease", 5000);
  assert.equal(afterDetach.ok, true, afterDetach.message);
});

test("README flow: with a person attached, an agent reads the other program, answers it, and waits for the reply", { skip: process.platform === "win32", timeout: 90000 }, async () => {
  // The "other agent": reads one line at a time and answers it.
  const review = await create("review");
  const agent = client();
  const target = { id: review.id, generation: review.generation, project_root: home };
  const started = await agent.request<{ cursor?: string }>("terminal.send", { ...target, text: "while IFS= read -r line; do printf 'REPLY[%s]=%s\\n' \"$line\" \"$((40+2))\"; done", submit: true });
  assert.equal(started.ok, true, started.message);

  // The person watches it through an ordinary attach.
  const outer = await outerTerminal();
  await outer.attach(review.id, "TB_PERSON_EXIT", "shared");
  await poll(() => plainOutput(outer.id), (text) => text.includes("Attached to"), "the person must attach", 30000);

  // The agent answers while the person is attached: no lease conflict.
  const sent = await agent.request<{ cursor?: string }>("terminal.send", { ...target, text: "fixed findings 1 and 2", submit: true });
  assert.equal(sent.ok, true, `an attached person must not lock the agent out: ${JSON.stringify(sent)}`);
  // Waiting for words the agent itself typed is refused (the echo would match).
  const echo = await agent.request("terminal.wait", { ...target, cursor: sent.cursor, pattern: "fixed findings", timeout_ms: 3000 });
  assert.equal(echo.code, ReasonCode.INVALID_ARGUMENT);
  // Waiting for the program's own marker gets the real reply.
  const reply = await agent.request<{ match_line?: string }>("terminal.wait", { ...target, cursor: sent.cursor, pattern: "]=42", timeout_ms: 15000 });
  assert.equal(reply.ok, true, reply.message);
  assert.match(String(reply.match_line), /REPLY\[fixed findings 1 and 2\]=42/);
  // The person saw the same exchange.
  await poll(() => plainOutput(outer.id), (text) => text.includes("REPLY[fixed findings 1 and 2]=42"), "the attached person must see the reply", 15000);

  await outer.key("\u001d");
  await poll(() => plainOutput(outer.id), (text) => exitMarker(text, "TB_PERSON_EXIT") !== undefined, "Ctrl+] must detach", 20000);
});
