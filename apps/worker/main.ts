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
import { execFileHidden } from "../../packages/platform/index.js";
import { listWorkerMetas, removeWorkerMeta, writeWorkerMeta } from "../../packages/worker-meta/index.js";
import { lockStateRoot } from "../../packages/fs-safe/index.js";
import { pinStateRoot, prepareSocketDirectory } from "../../packages/state-paths/index.js";
import { processExists, holdIdleSleepAssertion, killProcessTreeIfStarted, killProcessTreeIfStartedAsync, releaseIdleSleepAssertion, startKillJobHolder, terminalHasForegroundJob, terminalProcessGroups, type PendingInterrupt } from "../../packages/process-control/index.js";
import { currentAuthToken, readOrCreateToken, tokensEqual } from "../../packages/auth/index.js";
import { processStartTime, resolveShell, sendCtrlC, sendSubmit, spawnManagedPty } from "../../packages/terminal-core/index.js";
import { CommandRunner } from "./command-runner.js";
import { readSavedRun } from "../../packages/command-runs/index.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
import { classifyError, diagnosticsEnabled, pinDiagnosticsFile, recordDiagnostic, recordThrottled } from "../../packages/diagnostics/index.js";
import {
  describeIssues,
  isWorkerMethod,
  WORKER_PROTOCOL_VERSION,
  WorkerCapability,
  WorkerSchemas,
  type WorkerBoot,
  type WorkerConfig,
  type WorkerMethod,
  type WorkerParams
} from "../../packages/worker-protocol/index.js";
import { OutputPump } from "./output-pump.js";

/** The boot file is the worker's only source of settings (packages/worker-protocol). */
function readBoot(): WorkerBoot {
  const file = process.env.TERMBRIDGE_WORKER_BOOT;
  if (!file) {
    process.stderr.write("TERMBRIDGE_WORKER_BOOT is required\n");
    process.exit(2);
  }
  let raw: unknown;
  let unreadable: string | null = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    unreadable = error instanceof Error ? error.message : String(error);
  }
  // It carries the initial command and extra environment: gone before anything
  // else runs, and before any exit (process.exit skips finally blocks).
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  if (unreadable !== null) {
    process.stderr.write(`worker boot file unreadable: ${unreadable}\n`);
    process.exit(2);
  }
  const checked = WorkerSchemas.boot.safeParse(raw);
  if (!checked.success) {
    process.stderr.write(`worker boot file rejected (daemon from another build?): ${describeIssues(checked.error)}\n`);
    process.exit(2);
  }
  return checked.data;
}

const boot = readBoot();
const { id, generation, cwd, cols, rows } = boot;
const initialCommand = boot.command;
/** Only the retention fields change after startup (config.update). */
let workerConfig: WorkerConfig = boot.config;

/**
 * Every file and socket this worker touches is one the boot file names
 * (packages/worker-protocol): the daemon owns the state-tree layout. Pinning the
 * root and the diagnostics file makes the few helpers that still consult them
 * (private-directory guards, the diagnostic recorder) agree with it too.
 */
const paths = boot.paths;
pinStateRoot(paths.state_root);
pinDiagnosticsFile(paths.diagnostics_file);

readOrCreateToken(paths.token_file);
if (process.platform !== "win32") process.umask(0o077);
const workerStartedAt = processStartTime(process.pid);
let processDegraded = false;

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
let sleepAssertionPid = boot.keep_awake ? holdIdleSleepAssertion(process.pid) : undefined;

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
const queuedSends: WorkerParams<"send">[] = [];
let ptyStartedAt: number | null = null;
function stopPty(options?: { waitMs?: number }): void {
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
  // Hang the shell up (it ignores SIGTERM) and take everything still on its
  // terminal with it, not just what is still under it in the process tree.
  if (killProcessTreeIfStarted(spawned.pty.pid, ptyStartedAt, { ...options, hangup: true, sameTerminal: true })) return;
  try {
    spawned.pty.kill();
  } catch {
    // already exited
  }
}

/** The tree kill in progress. finalizeExit waits for it: a hung-up shell exits
 *  well inside the grace period, and exiting with it would skip the SIGKILL that
 *  is the only thing ending a job which ignores SIGHUP and SIGTERM. */
let killInFlight: Promise<void> | null = null;

/** stopPty with a grace period that does not block the event loop, so the PTY
 *  keeps being read while the shell hangs up. */
function stopPtyAsync(options?: { waitMs?: number }): Promise<void> {
  const kill = stopPtyTree(options);
  killInFlight = kill;
  void kill.catch(() => {}).finally(() => { if (killInFlight === kill) killInFlight = null; });
  return kill;
}

async function stopPtyTree(options?: { waitMs?: number }): Promise<void> {
  cancelPendingInterrupt();
  if (!spawned) return;
  if (process.platform === "win32") {
    spawned.pty.kill();
    return;
  }
  if (await killProcessTreeIfStartedAsync(spawned.pty.pid, ptyStartedAt, { ...options, hangup: true, sameTerminal: true })) return;
  try {
    spawned.pty.kill();
  } catch {
    // already exited
  }
}
function liveLogRetention(): { maxDiskBytes: number; maxAgeMs: number } {
  // Read on every prune so a config.update from the daemon applies to an
  // already-running worker; daemon sweep cannot delete live worker dirs.
  return {
    get maxDiskBytes() {
      return workerConfig.retention_max_disk_bytes;
    },
    get maxAgeMs() {
      return workerConfig.retention_max_age_ms;
    }
  };
}
const store = new OutputStore({
  terminalId: id,
  generation,
  logDir: paths.log_dir,
  maxMemoryBytes: workerConfig.max_memory_bytes,
  maxSegmentBytes: workerConfig.max_segment_bytes,
  retention: liveLogRetention()
});
const screen = new ScreenModel(cols, rows, workerConfig.scrollback_lines);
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
// The daemon's wait/read paths wake on these notes, so the throttle is a floor
// on how soon new output is seen. 25 ms still caps a flooding terminal at 40
// notes a second; the daemon batches its registry writes on its own.
const SEQ_NOTE_MS = 25;
const CHECKPOINT_MIN_MS = workerConfig.checkpoint_interval_ms;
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
    .then((snap) => writeScreenCheckpoint(paths.checkpoint_file, snap))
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
}, paths.run_dir);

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
 * - `interrupted`            a job held the terminal and the shell has it back
 * - `no_foreground_group`    the job is gone and Darwin reports no tty foreground group
 * - `job_survived`           a job still holds the terminal, which is the fault being hunted
 * - `shell_idle`             nothing was running, so there was nothing to interrupt
 * - `shell_gone`             the shell exited during the settle window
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
  const runStatusBefore = activeRun ? readSavedRun(id, generation, activeRun, paths.run_dir)?.status ?? null : null;
  const hadJob = terminalHasForegroundJob(before, childrenBefore);
  return (deferred: boolean, signalled: () => boolean) => {
    const timer = setTimeout(() => {
      const after = terminalProcessGroups(shellPid);
      const children = shellChildren(shellPid);
      const holds = terminalHasForegroundJob(after, children.length);
      const outcome = !after
        ? "shell_gone"
        : !hadJob
          ? "shell_idle"
          : !holds && after.foreground === after.own
            ? "interrupted"
            : !holds
              ? "no_foreground_group"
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
        // "<pgid> <state letter>", never a command line; the native worker reports the same.
        child_states: children.map((line) => {
          const [, , pgid, stat] = line.split(/\s+/);
          return `${pgid ?? 0} ${(stat ?? "?").charAt(0)}`;
        }).slice(0, 8),
        run: activeRun
          ? { run_id: activeRun, status_before: runStatusBefore, status_after: readSavedRun(id, generation, activeRun, paths.run_dir)?.status ?? null }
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

function applySend(params: WorkerParams<"send">): { ok: boolean; code?: string; message: string } {
  if (exited) return { ok: false, code: ReasonCode.TERMINAL_EXITED, message: "Worker shell has exited" };
  const text = params.text;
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
    // A shell that exits because we asked it to (stop, shutdown, SIGTERM, orphan
    // exit) still announces: hung up, it can now exit before the requester's own
    // finalize runs, and must not look like a lost worker when it does.
    const announce = requestedTermination !== undefined || !externalTeardown;
    finalizePromise = finalizeExit(signal ? null : exitCode ?? null, { signal, announce });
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
    await writeScreenCheckpoint(paths.checkpoint_file, await screen.snapshotWithin(500));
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
  if (announce) await Promise.race([writeTerminalExit(completion, paths.exit_file).catch(() => {}), new Promise((resolve) => setTimeout(resolve, 300))]);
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
  // The exit is announced; the process stays until a kill in progress is done.
  if (killInFlight) await Promise.race([killInFlight.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 2500))]);
  removeWorkerMeta(id, paths.meta_file);
  unlinkListenPath();
  try {
    jobHolder?.stdin.end();
  } catch {
    // ignore
  }
  // Every exit notification above was handed to the kernel (write callbacks),
  // and a peer can still read it after this process is gone.
  setImmediate(() => process.exit(0));
}

/** Wait (bounded) for the exit path to flush checkpoint, seq and notifications. */
async function waitForFinalize(ms: number): Promise<void> {
  if (!finalizePromise) return;
  await Promise.race([finalizePromise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

function rpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { rpcCode: code });
}

/** Params checked against packages/worker-protocol; a mismatch is INVALID_PARAMS, never coerced. */
function checkedParams<M extends WorkerMethod>(method: M, raw: unknown): WorkerParams<M> {
  const checked = WorkerSchemas.methods[method].params.safeParse(raw ?? {});
  if (!checked.success) throw rpcError(RpcErrorCode.INVALID_PARAMS, `invalid params for ${method}: ${describeIssues(checked.error)}`);
  return checked.data as WorkerParams<M>;
}

async function reply(req: JsonRpcRequest): Promise<unknown> {
  if (!isWorkerMethod(req.method)) throw rpcError(RpcErrorCode.METHOD_NOT_FOUND, `unknown method ${req.method}`);
  switch (req.method) {
    case "ping":
      checkedParams("ping", req.params);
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
        ...(cacheEnabled() ? { cache: cacheStatsSnapshot() } : {}),
        protocol_version: WORKER_PROTOCOL_VERSION,
        worker_impl: "node",
        worker_build_id: RUNTIME.build_id,
        capabilities: [WorkerCapability.CONFIG_UPDATE]
      };
    case "inspect": {
      const params = checkedParams("inspect", req.params);
      await pump.flushWithin(5);
      const snapshot = params.wait_for_screen ? await screen.snapshotReady() : await screen.snapshotWithin(5);
      const droppedBytes = screen.stats().droppedBytes;
      const recent = store.recentText(8 * 1024);
      const scrollLimit = params.scrollback_lines === undefined || params.scrollback_lines === null
        ? snapshot.scrollback.length
        : Math.min(SNAPSHOT_SCROLLBACK_LINES, params.scrollback_lines);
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
      const { run } = checkedParams("run", req.params);
      if (!/^[a-zA-Z0-9-]{1,80}$/.test(run.run_id) || run.terminal_id !== id || run.generation !== generation || Buffer.byteLength(run.command) > 65536) return { ok: false, code: ReasonCode.INVALID_ARGUMENT, message: "Invalid command run" };
      return runs.submit(run);
    }
    case "run.get":
      return { ok: true, run: readSavedRun(id, generation, checkedParams("run.get", req.params).run_id, paths.run_dir) };
    case "diagnostics":
      checkedParams("diagnostics", req.params);
      return {
        ok: true,
        runtime: { ...RUNTIME, worker_impl: "node", worker_build_id: RUNTIME.build_id, worker_protocol_version: WORKER_PROTOCOL_VERSION },
        worker_pid: process.pid,
        pending_bytes: pump.pendingBytes,
        output_dropped_bytes: pump.droppedBytes,
        persistence_state: pump.degraded ? "degraded" : store.persistenceState,
        command_integration: runs.snapshot(),
        latest_seq: store.durableSeq,
        memory_bytes: process.memoryUsage().rss
      };
    case "set_keep_awake":
      return { ok: true, keep_awake: setKeepAwake(checkedParams("set_keep_awake", req.params).keep_awake) };
    case "config.update":
      // Only the retention quotas apply to a running worker; the rest are spawn-time.
      workerConfig = checkedParams("config.update", req.params).config;
      return { ok: true };
    case "read": {
      const params = checkedParams("read", req.params);
      await pump.flushWithin(5);
      const slice = store.read({
        fromSeq: params.from_seq ?? 1,
        fromOffset: params.from_offset ?? 0,
        maxBytes: clampReadBytes(params.max_bytes ?? 32 * 1024),
        maxLines: clampReadLines(params.max_lines ?? 200)
      });
      return { ok: true, ...slice, events: slice.events.map((event) => ({ seq: event.seq, ts: event.ts, b64: event.bytes.toString("base64") })) };
    }
    case "send": {
      const result = applySend(checkedParams("send", req.params));
      return { ok: result.ok, code: result.code ?? (result.ok ? ReasonCode.OK : ReasonCode.TERMINAL_EXITED), message: result.message };
    }
    case "resize": {
      const params = checkedParams("resize", req.params);
      const nextCols = Math.max(20, Math.min(400, params.cols));
      const nextRows = Math.max(5, Math.min(120, params.rows));
      requireSpawned().pty.resize(nextCols, nextRows);
      screen.resize(nextCols, nextRows);
      return { ok: true, cols: nextCols, rows: nextRows };
    }
    case "search": {
      const params = checkedParams("search", req.params);
      await pump.flushWithin(5);
      try {
        return { ok: true, hits: await store.search({
          query: params.query, regex: Boolean(params.regex),
          fromSeq: params.from_seq,
          maxHits: clampSearchHits(params.max_hits)
        }) };
      } catch (error) {
        return { ok: false, code: ReasonCode.SEARCH_FAILED, message: error instanceof Error ? error.message : "Search failed" };
      }
    }
    case "stop": {
      const params = checkedParams("stop", req.params);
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
        }, () => {
          const activeRun = runs.snapshot().active_run_id;
          return {
            worker_id: id,
            generation,
            run_id: activeRun,
            run_status: activeRun ? readSavedRun(id, generation, activeRun, paths.run_dir)?.status ?? null : null
          };
        });
        settle(pendingInterrupt !== null, () => signalled);
      }
      if (params.force) {
        requestedTermination = "force_stop";
        // Reply without waiting for the kill: a hung-up shell exits within
        // milliseconds and this worker right after it, which would lose the reply.
        // The signals go out synchronously, before the reply is written.
        void stopPtyAsync().catch(() => {});
      }
      return { ok: true, message: "Stop requested" };
    }
    case "shutdown": {
      checkedParams("shutdown", req.params);
      requestedTermination ??= "shutdown";
      // Reply first (the daemon RPC has a 2s timeout, and the hung-up shell may
      // take this worker down before a later reply), then give finalizeExit time
      // to flush checkpoint, final seq and the exit notification.
      void (async () => {
        await stopPtyAsync().catch(() => {});
        try { spawned?.pty.resume(); } catch { /* ignore */ }
        // A shutdown RPC is the daemon stopping us on purpose, so this one
        // still reports an exit rather than looking like a lost worker.
        if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
        await waitForFinalize(1500);
        process.exit(0);
      })();
      return { ok: true };
    }
    case "subscribe":
    case "unsubscribe":
      checkedParams(req.method, req.params);
      return { ok: true };
  }
}

/** With the state root locked, a missing auth.token cannot be recreated; that
 *  is an authentication failure, not an exception in the socket handler. */
function workerAuthToken(): string | null {
  try {
    return currentAuthToken(paths.token_file);
  } catch {
    return null;
  }
}

const server = net.createServer((socket) => {
  const parser = new FrameParser();

  socket.on("error", () => socket.destroy());
  const dropClient = (): void => {
    clients.delete(socket);
    bodySubscribers.delete(socket);
    if (clients.size === 0) lastDaemonSeenAt = Date.now();
  };
  socket.on("close", dropClient);
  socket.on("end", dropClient);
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
      const token = workerAuthToken();
      if (!req || req.jsonrpc !== "2.0" || typeof req.auth !== "string" || token === null || !tokensEqual(req.auth, token)) {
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
        if (req.method === "send") {
          // A notification cannot be answered: malformed input is dropped.
          const checked = WorkerSchemas.methods.send.params.safeParse(req.params ?? {});
          if (checked.success) applySend(checked.data);
        }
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
            const rpcCode = (error as { rpcCode?: number }).rpcCode ?? RpcErrorCode.INTERNAL;
            socket.write(
              encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                error: {
                  code: rpcCode,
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

const pipe = paths.socket;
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
    sock.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // Only a refusal proves nobody listens; any other failure proves nothing.
      finish(error.code === "ECONNREFUSED" ? false : null);
    });
  });
}

/** Refused twice, a moment apart, at the same inode. A worker starting at the
 *  same time refuses between its bind and its listen, and its meta does not
 *  exist yet; one refusal was enough to delete that live socket. */
async function unlinkDeadSocket(sockPath: string): Promise<void> {
  if (process.platform === "win32") return;
  let first: fs.Stats;
  try {
    first = fs.lstatSync(sockPath);
    if (!first.isSocket()) return;
  } catch {
    return;
  }
  if ((await socketHasListener(sockPath)) !== false) return;
  await new Promise((resolve) => setTimeout(resolve, DEAD_SOCKET_RECHECK_MS));
  if ((await socketHasListener(sockPath)) !== false) return;
  try {
    const st = fs.lstatSync(sockPath);
    if (!st.isSocket() || st.ino !== first.ino || st.dev !== first.dev) return;
    fs.unlinkSync(sockPath);
  } catch {
    // replacement rebound, or already gone
  }
}

const DEAD_SOCKET_RECHECK_MS = 150;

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
    for (const meta of listWorkerMetas(paths.workers_dir)) {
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

const extraEnv = boot.env ?? undefined;
try {
  spawned = spawnManagedPty({ cwd, cols, rows, env: extraEnv, allowedShells: workerConfig.allowed_shells, initialCommand: `${runs.bootstrap}\n${initialCommand}` });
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
}, paths.meta_file);
void sweepDeadWorkerSockets().catch(() => {});
// Startup created everything this worker needs; never recreate the root after this.
lockStateRoot();

function pruneClientSockets(): void {
  for (const socket of [...clients]) {
    if (socket.destroyed || !socket.readable) {
      clients.delete(socket);
      bodySubscribers.delete(socket);
    }
  }
}

function startOrphanWatch(): void {
  const grace = orphanGraceMs();
  const tick = Math.min(2_000, Math.max(250, Math.floor(grace / 4)));
  const homePath = paths.watch_state_root ? paths.state_root : undefined;
  let homeIdentity: { dev: number; ino: number } | null = null;
  if (homePath) {
    try {
      const st = fs.statSync(homePath);
      homeIdentity = { dev: st.dev, ino: st.ino };
    } catch {
      homeIdentity = null;
    }
  }
  recordDiagnostic("orphan_watch", {
    outcome: "armed",
    grace_ms: grace,
    tick_ms: tick,
    worker_id: id,
    generation
  });
  const homeGone = (): boolean => {
    if (!homePath) return false;
    try {
      const st = fs.statSync(homePath);
      // rmSync + a later mkdir of the same path is still "the original HOME is gone".
      return Boolean(homeIdentity && (st.dev !== homeIdentity.dev || st.ino !== homeIdentity.ino));
    } catch {
      return true;
    }
  };
  setInterval(() => {
    if (homeGone()) {
      void abandonOrphan("home_gone");
      return;
    }
    pruneClientSockets();
    const idle = Date.now() - lastDaemonSeenAt;
    if (clients.size > 0) {
      if (idle >= grace) {
        recordThrottled(`orphan_blocked:${id}:${generation}`, 5_000, "orphan_watch", {
          outcome: "blocked_by_clients",
          clients: clients.size,
          idle_ms: idle,
          grace_ms: grace,
          worker_id: id,
          generation
        });
      }
      return;
    }
    if (idle < grace) return;
    void abandonOrphan("orphan_timeout");
  }, tick);
  // Interval is left referenced. It is the only thing that reaps a worker
  // whose daemon is gone; unref() would let a quiet event loop postpone it.
}

async function abandonOrphan(reason: string): Promise<void> {
  if (abandoningOrphan || exited) return;
  abandoningOrphan = true;
  requestedTermination = "shutdown";
  externalTeardown = true;
  const t0 = Date.now();
  recordDiagnostic("orphan_watch", {
    outcome: reason,
    idle_ms: Date.now() - lastDaemonSeenAt,
    clients: clients.size,
    worker_id: id,
    generation
  });
  try {
    process.stderr.write(`worker ${reason}; stopping PTY and exiting\n`);
  } catch {
    // ignore
  }
  if (reason === "home_gone") {
    // HOME is already gone. flushUntilIdle (the SIGTERM "drain then exit" path)
    // has nothing to write to and would retry against a missing tblog dir.
    // killProcessTree's default 1500ms Atomics.wait also blocks this loop.
    const tStop = Date.now();
    try { stopPty({ waitMs: 0 }); } catch { /* ignore */ }
    recordDiagnostic("orphan_watch", {
      outcome: "home_gone_exit",
      worker_id: id,
      generation,
      detect_to_stop_ms: tStop - t0,
      stop_pty_ms: Date.now() - tStop,
      flushed: false
    });
    process.exit(0);
    return;
  }
  const tStop = Date.now();
  await stopPtyAsync().catch(() => {});
  const tFlushed = Date.now();
  if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
  await waitForFinalize(1500);
  recordDiagnostic("orphan_watch", {
    outcome: "orphan_timeout_exit",
    worker_id: id,
    generation,
    detect_to_stop_ms: tStop - t0,
    stop_pty_ms: tFlushed - tStop,
    finalize_ms: Date.now() - tFlushed,
    flushed: true
  });
  process.exit(0);
}

startOrphanWatch();

process.on("SIGTERM", () => {
  externalTeardown = true;
  requestedTermination = "shutdown";
  void (async () => {
    try { spawned?.pty.pause(); } catch { /* ignore */ }
    await pump.flushUntilIdle(1500);
    // Read again while the shell hangs up; a paused PTY would stall its exit.
    try { spawned?.pty.resume(); } catch { /* ignore */ }
    await stopPtyAsync().catch(() => {});
    if (!finalizePromise) finalizePromise = finalizeExit(null, { announce: true });
    await waitForFinalize(4000);
    try {
      jobHolder?.stdin.end();
    } catch {
      // ignore
    }
    removeWorkerMeta(id, paths.meta_file);
    unlinkListenPath();
    process.exit(0);
  })();
});
