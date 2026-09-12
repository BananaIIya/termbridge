#!/usr/bin/env node
import net from "node:net";
import fs from "node:fs";
import path from "node:path";

import { OutputStore } from "../../packages/output-store/index.js";
import { writeTerminalExit, type TerminalExit } from "../../packages/output-store/exit.js";
import {
  clampReadBytes,
  clampReadLines,
  clampSearchHits,
  cacheEnabled,
  cacheStatsSnapshot,
  encodeFrame,
  FrameParser,
  invalidInputText,
  ReasonCode,
  RpcErrorCode,
  stripAnsi,
  writeFrameWithBackpressure,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse
} from "../../packages/protocol/index.js";
import { writeScreenCheckpoint } from "../../packages/screen-model/checkpoint.js";
import { ScreenModel, SNAPSHOT_SCROLLBACK_LINES } from "../../packages/screen-model/index.js";
import {
  execFileHidden,
  listWorkerMetas,
  loadConfig,
  prepareSocketDirectory,
  processExists,
  currentAuthToken,
  readOrCreateToken,
  workersDir,
  removeWorkerMeta,
  tokensEqual,
  workerPipeName,
  writeWorkerMeta
} from "../../packages/security/index.js";
import { processStartTime, resolveShell, sendCtrlC, sendSubmit, spawnManagedPty } from "../../packages/terminal-core/index.js";
import { CommandRunner } from "./command-runner.js";
import { readSavedRun, type CommandRun } from "../../packages/command-runs/index.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
import {
  holdIdleSleepAssertion,
  killProcessTreeIfStarted,
  releaseIdleSleepAssertion,
  startKillJobHolder,
  terminalProcessGroups,
  type PendingInterrupt
} from "../../packages/process-control/index.js";
import { classifyError, diagnosticsEnabled, recordDiagnostic, recordThrottled } from "../../packages/diagnostics/index.js";
import { OutputPump } from "./output-pump.js";

const id = process.env.TERMBRIDGE_WORKER_ID || "";
const generation = Number(process.env.TERMBRIDGE_GENERATION || "1");
type WorkerBoot = {
  command?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  keepAwake?: boolean;
  env?: Record<string, string> | null;
};
const bootPath = path.join(workersDir(), `${id}.boot.json`);
let boot: WorkerBoot = {};
try {
  boot = JSON.parse(fs.readFileSync(bootPath, "utf8")) as WorkerBoot;
} catch {
  boot = {};
}
try {
  fs.rmSync(bootPath, { force: true });
} catch {
  // ignore
}
const cwd = boot.cwd || process.env.TERMBRIDGE_CWD || process.cwd();
const cols = Number(boot.cols ?? process.env.TERMBRIDGE_COLS ?? "120");
const rows = Number(boot.rows ?? process.env.TERMBRIDGE_ROWS ?? "40");
const initialCommand = boot.command || process.env.TERMBRIDGE_COMMAND || "";
delete process.env.TERMBRIDGE_COMMAND;
delete process.env.TERMBRIDGE_EXTRA_ENV;
readOrCreateToken();
if (process.platform !== "win32") process.umask(0o077);
const config = loadConfig();
const workerStartedAt = processStartTime(process.pid);
let processDegraded = false;

if (!id) {
  process.stderr.write("TERMBRIDGE_WORKER_ID is required\n");
  process.exit(2);
}

/** Default 60s: long enough for daemon restart/re-adopt, short enough that a
 *  killed test daemon cannot pin ~70MB workers forever. 0/invalid → default. */
function orphanGraceMs(): number {
  const raw = Number(process.env.TERMBRIDGE_WORKER_ORPHAN_MS);
  if (Number.isFinite(raw) && raw >= 250) return Math.min(Math.floor(raw), 86_400_000);
  return 60_000;
}

process.on("uncaughtException", (error) => {
  processDegraded = true;
  recordThrottled(`worker_error:uncaught:${id}`, 5000, "worker_error", { id, generation, phase: "uncaught", error: classifyError(error) });
  try {
    process.stderr.write(`worker uncaught ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  } catch {
    // ignore
  }
});
process.on("unhandledRejection", (error) => {
  recordThrottled(`worker_error:rejection:${id}`, 5000, "worker_error", { id, generation, phase: "rejection", error: classifyError(error) });
  try {
    process.stderr.write(`worker rejection ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  } catch {
    // ignore
  }
});

const jobHolder = await startKillJobHolder(process.pid);
if (process.platform === "win32" && !jobHolder) {
  process.stderr.write("Worker could not establish Job Object protection; refusing to start the PTY.\n");
  process.exit(2);
}
// caffeinate -w still self-releases when this worker exits. The pid is tracked
// so a later set_keep_awake can drop the assertion without killing the worker.
let sleepAssertionPid = (boot.keepAwake || process.env.TERMBRIDGE_KEEP_AWAKE === "1") ? holdIdleSleepAssertion(process.pid) : undefined;

function keepAwakeActive(): boolean {
  if (sleepAssertionPid === undefined) return false;
  if (!processExists(sleepAssertionPid)) {
    sleepAssertionPid = undefined;
    return false;
  }
  return true;
}

function setKeepAwake(enabled: boolean): boolean {
  if (enabled) {
    if (!keepAwakeActive()) sleepAssertionPid = holdIdleSleepAssertion(process.pid);
  } else if (sleepAssertionPid !== undefined) {
    releaseIdleSleepAssertion(process.pid);
    sleepAssertionPid = undefined;
  }
  return keepAwakeActive();
}

type Spawned = ReturnType<typeof spawnManagedPty>;
let spawned: Spawned | undefined;
let acceptsSend = false;
const queuedSends: Record<string, unknown>[] = [];
let ptyStartedAt: number | null = null;
function stopPty(): void {
  cancelPendingInterrupt();
  if (!spawned) return;
  if (process.platform === "win32") {
    spawned.pty.kill();
    return;
  }
  // The tree kill also reaches background jobs, which sit in their own process
  // groups. It is identity-checked and fails closed, so an unreadable start time
  // turns it into a no-op -- and then force stop, shutdown and SIGTERM would all
  // leave the shell running. That check exists so the *daemon* cannot signal a
  // recycled pid; this worker is the PTY's own parent and holds a real handle to
  // it, so fall back to that handle rather than giving up.
  if (killProcessTreeIfStarted(spawned.pty.pid, ptyStartedAt)) return;
  try {
    spawned.pty.kill();
  } catch {
    // already exited
  }
}
function liveLogRetention(): { maxDiskBytes: number; maxAgeMs: number } {
  // Re-read on every prune so a hot-reloaded max_disk / max_total / max_age
  // applies to an already-running worker. Spawn-time copies left live logs
  // unbounded until restart; daemon sweep cannot delete live worker dirs.
  return {
    get maxDiskBytes() {
      const latest = loadConfig();
      const share = Math.max(1, latest.terminal.max_total);
      return latest.retention.max_disk_mb_total * 1024 * 1024 / share;
    },
    get maxAgeMs() {
      return loadConfig().retention.max_age_days * 24 * 60 * 60 * 1000;
    }
  };
}
const store = new OutputStore({
  terminalId: id,
  generation,
  maxMemoryBytes: config.retention.max_memory_mb_per_terminal * 1024 * 1024,
  maxSegmentBytes: Math.max(256, Math.min(4 * 1024 * 1024, config.retention.max_disk_mb_total * 1024 * 1024 / config.terminal.max_total / 4)),
  retention: liveLogRetention()
});
const screen = new ScreenModel(cols, rows, config.terminal.scrollback_lines);
const retentionTimer = setInterval(() => { void store.sweepRetained().catch(() => {}); }, 60000);
retentionTimer.unref();
// Body subscribers get full terminal.output frames; every connected daemon socket
// gets the tiny coalesced terminal.seq notifications either way.
const bodySubscribers = new Set<net.Socket>();
const clients = new Set<net.Socket>();
let lastDaemonSeenAt = Date.now();
let abandoningOrphan = false;
let exited: { code: number | null } | null = null;
let requestedTermination: "force_stop" | "shutdown" | undefined;
const SEQ_NOTE_MS = 200;
const CHECKPOINT_MIN_MS = config.terminal.checkpoint_interval_ms;
let lastSeqNoteAt = 0;
let seqNoteTimer: NodeJS.Timeout | null = null;
let checkpointTimer: NodeJS.Timeout | null = null;
let checkpointRunning = false;
let checkpointDirty = false;
let checkpointNextDue = 0;
let finalizePromise: Promise<void> | null = null;

function runCheckpoint(): void {
  checkpointNextDue = Date.now() + CHECKPOINT_MIN_MS;
  checkpointRunning = true;
  void screen
    .snapshotReady()
    .then((snap) => writeScreenCheckpoint(id, generation, snap))
    .catch(() => {})
    .finally(() => {
      checkpointRunning = false;
      if (checkpointDirty) {
        checkpointDirty = false;
        scheduleCheckpoint();
      }
    });
}

function scheduleCheckpoint(): void {
  if (checkpointRunning) {
    checkpointDirty = true;
    return;
  }
  if (checkpointTimer) return;
  const wait = Math.max(0, checkpointNextDue - Date.now());
  // Leading write when due, trailing timer otherwise: the last update inside a
  // throttle window still reaches the checkpoint instead of being dropped.
  checkpointTimer = setTimeout(
    () => {
      checkpointTimer = null;
      if (checkpointRunning) {
        checkpointDirty = true;
        return;
      }
      runCheckpoint();
    },
    wait
  );
  checkpointTimer.unref();
}

function cancelCheckpointTimer(): void {
  if (checkpointTimer) {
    clearTimeout(checkpointTimer);
    checkpointTimer = null;
  }
}

function emitSeqNote(): void {
  lastSeqNoteAt = Date.now();
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.seq",
    params: { id, generation, seq: store.durableSeq }
  };
  const frame = encodeFrame(note);
  for (const socket of [...clients]) {
    if (!writeFrameWithBackpressure(socket, frame) && socket.destroyed) clients.delete(socket);
  }
}

function noteSeq(): void {
  if (clients.size === 0) return;
  const elapsed = Date.now() - lastSeqNoteAt;
  if (elapsed >= SEQ_NOTE_MS) {
    emitSeqNote();
    return;
  }
  if (seqNoteTimer) return;
  // Trailing edge: the final seq inside a throttle window is still reported.
  seqNoteTimer = setTimeout(() => {
    seqNoteTimer = null;
    if (clients.size > 0) emitSeqNote();
  }, SEQ_NOTE_MS - elapsed);
  seqNoteTimer.unref();
}

function flushSeqNote(): void {
  if (seqNoteTimer) {
    clearTimeout(seqNoteTimer);
    seqNoteTimer = null;
  }
  if (clients.size > 0 && store.durableSeq > 0) emitSeqNote();
}

const pump = new OutputPump({
  append: (data) => store.appendAsync(data),
  pause: () => spawned?.pty.pause(),
  resume: () => spawned?.pty.resume(),
  durable: (data) => {
    screen.write(data, store.durableSeq);
    scheduleCheckpoint();
    if (bodySubscribers.size) {
      const frame = encodeFrame({ jsonrpc: "2.0", method: "terminal.output", params: { id, generation, data, seq: store.durableSeq } });
      for (const socket of [...bodySubscribers]) {
        if (!writeFrameWithBackpressure(socket, frame) && socket.destroyed) bodySubscribers.delete(socket);
      }
    }
    noteSeq();
  }
});
const runs = new CommandRunner(id, generation, resolveShell().kind, {
  write: (text) => { cancelPendingInterrupt(); sendSubmit(requireSpawned().pty, text); },
  seq: () => store.durableSeq,
  changed: (run) => {
    const frame = encodeFrame({ jsonrpc: "2.0", method: "terminal.run", params: { id, generation, run } });
    for (const socket of clients) if (!socket.destroyed) socket.write(frame);
  }
});

/** A soft stop can leave an interrupt waiting for a job that has not taken the
 *  terminal yet. Anything else reaching the PTY makes that interrupt stale, so
 *  every such path cancels it rather than letting it land on a later command. */
let pendingInterrupt: PendingInterrupt | null = null;

/** How long to let the shell react before judging a soft stop. Long enough for a
 *  fork/exec handoff plus the shell reprinting its prompt, short enough that the
 *  observation still belongs to this stop and not to whatever came next. */
const SOFT_STOP_SETTLE_MS = 1200;

function shellChildren(shellPid: number): string[] {
  try {
    return execFileHidden("/bin/ps", ["-axo", "pid=,ppid=,pgid=,stat="], { env: { ...process.env, LC_ALL: "C" }, timeout: 2000 })
      .split("\n")
      .filter((line) => Number(line.trim().split(/\s+/)[1]) === shellPid)
      .map((line) => line.trim());
  } catch {
    return [];
  }
}

/**
 * Record what a soft stop actually did. The "before" sample has to be taken
 * before the interrupt goes out, or it describes the state the interrupt already
 * produced. Outcomes, not prose:
 *
 * - `interrupted`   a job held the terminal and the shell has it back
 * - `job_survived`  a job still holds the terminal, which is the fault being hunted
 * - `shell_idle`    nothing was running, so there was nothing to interrupt
 * - `shell_gone`    the shell exited during the settle window
 */
function beginSoftStopRecord(shellPid: number): (deferred: boolean, signalled: () => boolean) => void {
  // Sampling costs two ps calls before the interrupt goes out, so the off switch
  // has to reach further than recordDiagnostic.
  if (!diagnosticsEnabled()) return () => {};
  const before = terminalProcessGroups(shellPid);
  const childrenBefore = shellChildren(shellPid).length;
  // A tracked run the interrupt strands is invisible in the process state: the
  // shell looks idle either way. Its status is what tells the two apart.
  const activeRun = runs.snapshot().active_run_id;
  const runStatusBefore = activeRun ? readSavedRun(id, generation, activeRun)?.status ?? null : null;
  const hadJob = Boolean(before && before.foreground !== before.own) || childrenBefore > 0;
  return (deferred: boolean, signalled: () => boolean) => {
    const timer = setTimeout(() => {
      const after = terminalProcessGroups(shellPid);
      const children = shellChildren(shellPid);
      const outcome = !after
        ? "shell_gone"
        : !hadJob
          ? "shell_idle"
          : after.foreground === after.own && children.length === 0
            ? "interrupted"
            : "job_survived";
      recordDiagnostic("soft_stop", {
        id,
        generation,
        outcome,
        deferred,
        // Whether a SIGINT actually reached a job's group, as opposed to only the
        // interrupt byte being written. The settle window outlasts the handoff
        // watch, so by now this is final.
        signalled: signalled(),
        shell_pid: shellPid,
        before: before ? { own: before.own, foreground: before.foreground, children: childrenBefore } : null,
        after: { own: after?.own ?? null, foreground: after?.foreground ?? null, children: children.length },
        // Only the ps status columns, never a command line.
        child_states: children.map((line) => line.split(/\s+/).slice(2).join(" ")).slice(0, 8),
        run: activeRun
          ? { run_id: activeRun, status_before: runStatusBefore, status_after: readSavedRun(id, generation, activeRun)?.status ?? null }
          : null
      });
    }, SOFT_STOP_SETTLE_MS);
    timer.unref();
  };
}

function cancelPendingInterrupt(): void {
  pendingInterrupt?.cancel();
  pendingInterrupt = null;
}

/**
 * Signalling the foreground process group is what makes a soft stop reliable,
 * but it bypasses the tty driver -- and the driver is what echoes "^C" when it
 * processes the interrupt character. Nothing in the shell prints it. Synthesize
 * it so attach and the recorded output still show the interrupt where a real
 * terminal would have. These bytes did not come from the PTY.
 */
function echoInterrupt(): void {
  pump.push("^C");
}

function requireSpawned(): Spawned {
  if (!spawned) throw new Error("worker PTY is not ready");
  return spawned;
}

function applySend(params: Record<string, unknown>): { ok: boolean; code?: string; message: string } {
  if (exited) return { ok: false, code: ReasonCode.TERMINAL_EXITED, message: "Worker shell has exited" };
  const text = String(params.text ?? "");
  const invalid = invalidInputText(text, { allowEmpty: Boolean(params.submit) });
  if (invalid) return { ok: false, code: ReasonCode.INVALID_ARGUMENT, message: invalid };
  if (!acceptsSend) {
    queuedSends.push(params);
    return { ok: true, message: "Input queued until the shell is ready" };
  }
  const live = requireSpawned();
  cancelPendingInterrupt();
  runs.input();
  if (params.submit) sendSubmit(live.pty, text);
  else live.pty.write(text);
  return { ok: true, message: "Input written" };
}

function flushQueuedSends(): void {
  acceptsSend = true;
  const queued = queuedSends.splice(0);
  for (const params of queued) applySend(params);
}

function attachPty(live: Spawned): void {
  let reportedDrop = 0;
  live.pty.onData((data: string) => {
    pump.push(data);
    // Output the journal could not take is silent data loss, and a reader only
    // ever sees the running total. Record the onset, then at most one line a
    // minute while it continues.
    if (pump.droppedBytes > reportedDrop) {
      reportedDrop = pump.droppedBytes;
      recordThrottled(`output_dropped:${id}:${generation}`, 60_000, "output_dropped", {
        id,
        generation,
        dropped_bytes: pump.droppedBytes,
        pending_bytes: pump.pendingBytes,
        degraded: pump.degraded
      });
    }
  });
  live.pty.onExit(({ exitCode, signal }) => {
    cancelPendingInterrupt();
    finalizePromise = finalizeExit(signal ? null : exitCode ?? null, { signal });
  });
}

/** Set when something outside this worker is tearing it down, so neither the
 *  forced finalize nor the PTY's own onExit can announce a clean shell exit. */
let externalTeardown = false;

/**
 * Flush, checkpoint and close the journal, then announce the exit.
 *
 * `announce` is what tells the daemon the shell finished: it records EXITED,
 * with separate output completeness metadata. When the worker is killed out from under
 * a running shell, the shell did not finish, so we stay silent and let the
 * daemon notice the dropped connection and mark the terminal LOST instead.
 */
async function finalizeExit(code: number | null, options: { announce?: boolean; signal?: number } = {}): Promise<void> {
  if (exited) return;
  cancelPendingInterrupt();
  const announce = options.announce ?? !externalTeardown;
  exited = { code };
  cancelCheckpointTimer();
  try { spawned?.pty.pause(); } catch { /* ignore */ }
  await pump.flushUntilIdle(2500);
  // The exit path is the last chance to report the true final seq; bypass the
  // throttle so the daemon registry is not left behind by up to SEQ_NOTE_MS.
  flushSeqNote();
  try {
    await writeScreenCheckpoint(id, generation, await screen.snapshotWithin(500));
  } catch {
    // ignore
  }
  pump.close();
  if (pump.pendingBytes) {
    process.stderr.write(`worker exited with ${pump.pendingBytes} unpersisted output bytes (${pump.lastError || "flush budget exhausted"})\n`);
  }
  await Promise.race([store.closeAsync().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 500))]);
  try { runs.close(code, externalTeardown || Boolean(requestedTermination)); } catch { /* exit must still be announced if storage is down */ }
  const completion: TerminalExit = {
    id, generation, exit_code: exited.code, exit_signal: options.signal || null,
    termination_reason: requestedTermination ?? (options.signal ? "signal" : code === null ? "unknown" : "exit"),
    output_complete: pump.pendingBytes + pump.droppedBytes === 0,
    unpersisted_bytes: pump.pendingBytes + pump.droppedBytes
  };
  recordDiagnostic("worker_exit", {
    id,
    generation,
    outcome: completion.termination_reason,
    // A silent exit is what makes the daemon record LOST rather than EXITED.
    announced: announce,
    exit_code: completion.exit_code,
    exit_signal: completion.exit_signal,
    output_complete: completion.output_complete,
    unpersisted_bytes: completion.unpersisted_bytes,
    dropped_bytes: pump.droppedBytes,
    store_error: pump.lastError,
    degraded: processDegraded,
    uptime_ms: workerStartedAt ? Date.now() - workerStartedAt : null
  });
  // This also preserves the final result if the daemon is disconnected. If the
  // disk is unavailable, the live daemon can still save the exit notification.
  if (announce) await Promise.race([writeTerminalExit(completion).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 300))]);
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.exit",
    params: completion
  };
  const frame = encodeFrame(note);
  const pendingWrites: Promise<void>[] = [];
  for (const socket of announce ? clients : []) {
    if (socket.destroyed) continue;
    pendingWrites.push(
      new Promise((resolve) => {
        const ok = socket.write(frame, () => resolve());
        if (ok) resolve();
        else socket.once("drain", () => resolve());
        setTimeout(resolve, 150);
      })
    );
  }
  await Promise.all(pendingWrites);
  removeWorkerMeta(id);
  unlinkListenPath();
  try {
    jobHolder?.stdin.end();
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(0), 20);
}

/** Wait (bounded) for the exit path to flush checkpoint, seq and notifications. */
async function waitForFinalize(ms: number): Promise<void> {
  if (!finalizePromise) return;
  await Promise.race([finalizePromise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

async function reply(req: JsonRpcRequest): Promise<unknown> {
  const params = req.params ?? {};
  switch (req.method) {
    case "ping":
      return {
        ok: true,
        pid: process.pid,
        worker_started_at: workerStartedAt,
        generation,
        ptyPid: spawned?.pty.pid,
        durable_seq: store.durableSeq,
        keep_awake: keepAwakeActive(),
        command_runs: true,
        degraded: processDegraded,
        exited,
        ...(cacheEnabled() ? { cache: cacheStatsSnapshot() } : {})
      };
    case "inspect": {
      await pump.flushWithin(5);
      const snapshot = params.wait_for_screen ? await screen.snapshotReady() : await screen.snapshotWithin(5);
      const droppedBytes = screen.stats().droppedBytes;
      const recent = store.recentText(8 * 1024);
      const scrollLimit = params.scrollback_lines === undefined || params.scrollback_lines === null
        ? snapshot.scrollback.length
        : Math.max(0, Math.min(SNAPSHOT_SCROLLBACK_LINES, Math.floor(Number(params.scrollback_lines))));
      const screenOut = !Number.isFinite(scrollLimit) || scrollLimit >= snapshot.scrollback.length
        ? snapshot
        : { ...snapshot, scrollback: scrollLimit === 0 ? [] : snapshot.scrollback.slice(-scrollLimit) };
      const includeAnsi = params.include_recent_ansi !== false;
      return {
        ok: true,
        pid: requireSpawned().pty.pid,
        worker_pid: process.pid,
        generation,
        latest_seq: store.durableSeq,
        durable_seq: store.durableSeq,
        persistence_state: pump.pendingBytes && pump.degraded ? "degraded" : store.persistenceState,
        pending_bytes: pump.pendingBytes,
        output_dropped_bytes: pump.droppedBytes,
        output_complete: pump.droppedBytes === 0 && pump.pendingBytes === 0,
        oldest_seq: store.oldestSeq,
        encoding: requireSpawned().launch.encoding,
        shell: requireSpawned().launch.kind,
        screen: screenOut,
        screen_seq: snapshot.version,
        dropped_bytes: droppedBytes,
        screen_stale: snapshot.version < store.durableSeq || droppedBytes > 0,
        ...(includeAnsi ? { recent_output: recent } : {}),
        recent_output_plain: stripAnsi(recent),
        command_integration: runs.snapshot(),
        last_output_at: store.lastEventTs(),
        keep_awake: keepAwakeActive(),
        exited,
        ...(cacheEnabled() ? { cache: cacheStatsSnapshot() } : {})
      };
    }
    case "run": {
      const run = params.run as CommandRun | undefined;
      if (!run || !/^[a-zA-Z0-9-]{1,80}$/.test(run.run_id) || run.terminal_id !== id || run.generation !== generation || typeof run.command !== "string" || Buffer.byteLength(run.command) > 65536) return { ok: false, code: ReasonCode.INVALID_ARGUMENT, message: "Invalid command run" };
      return runs.submit(run);
    }
    case "run.get":
      return { ok: true, run: readSavedRun(id, generation, String(params.run_id ?? "")) };
    case "diagnostics":
      return { ok: true, runtime: RUNTIME, worker_pid: process.pid, pending_bytes: pump.pendingBytes, output_dropped_bytes: pump.droppedBytes, persistence_state: pump.degraded ? "degraded" : store.persistenceState, command_integration: runs.snapshot(), latest_seq: store.durableSeq, memory_bytes: process.memoryUsage().rss };
    case "set_keep_awake":
      return { ok: true, keep_awake: setKeepAwake(params.keep_awake === true) };
    case "read": {
      await pump.flushWithin(5);
      const fromSeq = Number(params.from_seq ?? params.fromSeq ?? 1);
      const slice = store.read({
        fromSeq,
        fromOffset: Number(params.from_offset ?? 0),
        maxBytes: clampReadBytes(params.max_bytes ?? 32 * 1024),
        maxLines: clampReadLines(params.max_lines ?? 200)
      });
      return { ok: true, ...slice, events: slice.events.map((event) => ({ seq: event.seq, ts: event.ts, b64: event.bytes.toString("base64") })) };
    }
    case "send": {
      const result = applySend(params);
      return { ok: result.ok, code: result.code ?? (result.ok ? ReasonCode.OK : ReasonCode.TERMINAL_EXITED), message: result.message };
    }
    case "resize": {
      const nextCols = Math.max(20, Math.min(400, Number(params.cols)));
      const nextRows = Math.max(5, Math.min(120, Number(params.rows)));
      requireSpawned().pty.resize(nextCols, nextRows);
      screen.resize(nextCols, nextRows);
      return { ok: true, cols: nextCols, rows: nextRows };
    }
    case "search": {
      await pump.flushWithin(5);
      try {
        return { ok: true, hits: await store.search({
          query: String(params.query ?? ""), regex: Boolean(params.regex),
          fromSeq: params.from_seq !== undefined ? Number(params.from_seq) : undefined,
          maxHits: clampSearchHits(params.max_hits)
        }) };
      } catch (error) {
        return { ok: false, code: ReasonCode.SEARCH_FAILED, message: error instanceof Error ? error.message : "Search failed" };
      }
    }
    case "stop": {
      cancelPendingInterrupt();
      if (!params.force) runs.noteSoftStop();
      if (!params.force && spawned) {
        // A soft stop that does not bring the prompt back has been intermittent
        // and never caught in the act. Sample the state that tells the causes
        // apart, then sample again once the shell has had time to react.
        const settle = beginSoftStopRecord(spawned.pty.pid);
        let signalled = false;
        pendingInterrupt = sendCtrlC(spawned.pty, ptyStartedAt, () => {
          signalled = true;
          echoInterrupt();
        });
        settle(pendingInterrupt !== null, () => signalled);
      }
      if (params.force) {
        requestedTermination = "force_stop";
        try {
          stopPty();
        } catch {
          // ignore
        }
      }
      return { ok: true, message: "Stop requested" };
    }
    case "shutdown": {
      requestedTermination ??= "shutdown";
      try {
        stopPty();
      } catch {
        // ignore
      }
      // Reply first (the daemon RPC has a 2s timeout), then give finalizeExit
      // time to flush checkpoint, final seq and the exit notification before
      // the process disappears.
      setTimeout(
        () => {
          void (async () => {
            try { spawned?.pty.resume(); } catch { /* ignore */ }
            // A shutdown RPC is the daemon stopping us on purpose, so this one
            // still reports an exit rather than looking like a lost worker.
            if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
            await waitForFinalize(1500);
            process.exit(0);
          })();
        },
        100
      );
      return { ok: true };
    }
    case "subscribe":
      return { ok: true };
    case "unsubscribe":
      return { ok: true };
    default:
      throw Object.assign(new Error(`unknown method ${req.method}`), { rpcCode: RpcErrorCode.METHOD_NOT_FOUND });
  }
}

const server = net.createServer((socket) => {
  const parser = new FrameParser();

  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    clients.delete(socket);
    bodySubscribers.delete(socket);
    if (clients.size === 0) lastDaemonSeenAt = Date.now();
  });
  socket.on("data", (chunk) => {
    let messages: unknown[];
    try {
      messages = parser.push(chunk);
    } catch {
      socket.destroy();
      return;
    }
    for (const message of messages) {
      const req = message as JsonRpcRequest;
      if (!req || req.jsonrpc !== "2.0" || typeof req.auth !== "string" || !tokensEqual(req.auth, currentAuthToken())) {
        if (req?.id !== undefined) {
          socket.write(
            encodeFrame({
              jsonrpc: "2.0",
              id: req?.id ?? null,
              error: { code: RpcErrorCode.AUTH, message: "worker auth failed" }
            } satisfies JsonRpcResponse)
          );
        }
        continue;
      }
      clients.add(socket);
      lastDaemonSeenAt = Date.now();
      if (req.method === "subscribe") bodySubscribers.add(socket);
      if (req.method === "unsubscribe") bodySubscribers.delete(socket);
      if (req.id === undefined) {
        if (req.method === "send") applySend(req.params ?? {});
        if (req.method === "unsubscribe") bodySubscribers.delete(socket);
        continue;
      }
      void reply(req)
        .then((result) => {
          if (!socket.destroyed) socket.write(encodeFrame({ jsonrpc: "2.0", id: req.id, result } satisfies JsonRpcResponse));
        })
        .catch((error: unknown) => {
          if (!socket.destroyed) {
            const message = error instanceof Error ? error.message : String(error);
            const exhausted = /EMFILE|ENFILE|ENOSPC|ENOMEM|too many open files/i.test(message);
            socket.write(
              encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                error: {
                  code: RpcErrorCode.INTERNAL,
                  message,
                  data: { code: exhausted ? ReasonCode.RESOURCE_EXHAUSTED : ReasonCode.INVALID_ARGUMENT }
                }
              } satisfies JsonRpcResponse)
            );
          }
        });
    }
  });
});

server.on("error", (error) => {
  process.stderr.write(`worker listen failed: ${error instanceof Error ? error.message : String(error)}\n`);
  try { stopPty(); } catch { /* ignore */ }
  process.exit(1);
});

const pipe = workerPipeName(id, generation);
const WORKER_SOCK_RE = /^termbridge-worker-[0-9a-f]+\.sock$/;
const SWEEP_LIMIT = 2048;
let listenDev: number | undefined;
let listenIno: number | undefined;
let listenOwned = false;

/** Best-effort and sync: process.exit must not wait on server.close(). */
function unlinkListenPath(): void {
  if (process.platform === "win32" || !listenOwned) return;
  try {
    const st = fs.lstatSync(pipe);
    if (!st.isSocket()) return;
    // A replacement worker may have rebound this path; only unlink our inode.
    if (listenIno !== undefined && (st.ino !== listenIno || st.dev !== listenDev)) return;
    fs.unlinkSync(pipe);
  } catch {
    // ignore
  }
}

function socketHasListener(sockPath: string, ms = 200): Promise<boolean | null> {
  return new Promise((resolve) => {
    const sock = net.connect(sockPath);
    const finish = (live: boolean | null) => {
      sock.removeAllListeners();
      sock.on("error", () => {});
      sock.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => finish(null), ms);
    timer.unref();
    sock.once("connect", () => {
      clearTimeout(timer);
      finish(true);
    });
    sock.once("error", () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

async function unlinkDeadSocket(sockPath: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    if (!fs.lstatSync(sockPath).isSocket()) return;
  } catch {
    return;
  }
  if ((await socketHasListener(sockPath)) !== false) return;
  try {
    const st = fs.lstatSync(sockPath);
    if (!st.isSocket()) return;
    fs.unlinkSync(sockPath);
  } catch {
    // replacement rebound, or already gone
  }
}

async function sweepDeadWorkerSockets(): Promise<void> {
  if (process.platform === "win32") return;
  const dir = path.dirname(pipe);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const livePipes = new Set<string>([pipe]);
  try {
    for (const meta of listWorkerMetas()) {
      if (processExists(meta.pid)) livePipes.add(meta.pipe);
    }
  } catch {
    // meta dir may not exist yet
  }
  let considered = 0;
  for (const name of names) {
    if (considered >= SWEEP_LIMIT) break;
    if (!WORKER_SOCK_RE.test(name)) continue;
    const full = path.join(dir, name);
    if (livePipes.has(full)) continue;
    considered += 1;
    await unlinkDeadSocket(full);
  }
}

process.on("exit", unlinkListenPath);

if (process.platform !== "win32") {
  prepareSocketDirectory(pipe);
  await unlinkDeadSocket(pipe);
}
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(pipe, () => {
    server.removeListener("error", reject);
    resolve();
  });
});
if (process.platform !== "win32") {
  try {
    fs.chmodSync(pipe, 0o600);
    const st = fs.lstatSync(pipe);
    listenDev = st.dev;
    listenIno = st.ino;
    listenOwned = true;
  } catch {
    listenOwned = true;
  }
} else {
  listenOwned = true;
}

const extraEnv = boot.env ?? (process.env.TERMBRIDGE_EXTRA_ENV ? JSON.parse(process.env.TERMBRIDGE_EXTRA_ENV) as NodeJS.ProcessEnv : undefined);
try {
  spawned = spawnManagedPty({ cwd, cols, rows, env: extraEnv, initialCommand: `${runs.bootstrap}\n${initialCommand}` });
} catch (error) {
  process.stderr.write(`worker pty spawn failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(2);
}
ptyStartedAt = processStartTime(spawned.pty.pid);
attachPty(spawned);
void spawned.initialCommandReady.then(flushQueuedSends);
writeWorkerMeta({
  id,
  generation,
  pid: process.pid,
  startedAt: workerStartedAt,
  pipe,
  ptyPid: spawned.pty.pid,
  ptyStartedAt,
  encoding: spawned.launch.encoding,
  shellKind: spawned.launch.kind
});
void sweepDeadWorkerSockets().catch(() => {});

function startOrphanWatch(): void {
  const grace = orphanGraceMs();
  const tick = Math.min(2_000, Math.max(250, Math.floor(grace / 4)));
  const timer = setInterval(() => {
    const home = process.env.TERMBRIDGE_HOME;
    if (home && !fs.existsSync(home)) {
      void abandonOrphan("home_gone");
      return;
    }
    if (clients.size > 0) return;
    if (Date.now() - lastDaemonSeenAt < grace) return;
    void abandonOrphan("orphan_timeout");
  }, tick);
  timer.unref();
}

async function abandonOrphan(reason: string): Promise<void> {
  if (abandoningOrphan || exited) return;
  abandoningOrphan = true;
  requestedTermination = "shutdown";
  externalTeardown = true;
  try {
    process.stderr.write(`worker ${reason}; stopping PTY and exiting\n`);
  } catch {
    // ignore
  }
  try { stopPty(); } catch { /* ignore */ }
  if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
  await waitForFinalize(1500);
  process.exit(0);
}

startOrphanWatch();

process.on("SIGTERM", () => {
  externalTeardown = true;
  requestedTermination = "shutdown";
  void (async () => {
    try { spawned?.pty.pause(); } catch { /* ignore */ }
    await pump.flushUntilIdle(1500);
    try {
      stopPty();
    } catch {
      // ignore
    }
    if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
    await waitForFinalize(4000);
    try {
      jobHolder?.stdin.end();
    } catch {
      // ignore
    }
    removeWorkerMeta(id);
    unlinkListenPath();
    process.exit(0);
  })();
});
