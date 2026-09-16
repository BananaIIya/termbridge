import { createHash, randomBytes, randomUUID } from "node:crypto";

import { logDirFor, OutputStore, sweepRetention } from "../../packages/output-store/index.js";
import { type CommandRun } from "../../packages/command-runs/index.js";
import {
  clampPositiveInt,
  clampReadBytes,
  clampReadLines,
  clampSearchHits,
  compileUserRegex,
  decodeCursor,
  DEFAULT_READ_BYTES,
  DEFAULT_READ_LINES,
  INSPECT_SCROLLBACK_LINES,
  cacheHit,
  cacheMiss,
  encodeCursor,
  failResult,
  invalidInputText,
  NAME_PATTERN,
  okResult,
  ReasonCode,
  reasonCodeOr,
  stripAnsi,
  TerminalStatus,
  type ExitDetails,
  type OutputFormat,
  type ScreenSnapshot,
  type TerminalSummary,
  type ToolResult
} from "../../packages/protocol/index.js";
import { forgetScreenCheckpoint, readScreenCheckpoint } from "../../packages/screen-model/checkpoint.js";
import { loadConfig, type TermBridgeConfig } from "../../packages/config/index.js";
import { processExists } from "../../packages/process-control/index.js";
import { detectGitRoots, isPathAllowed, normalizePath } from "../../packages/project-scope/index.js";
import { claimPasteCommand } from "../../packages/entrypoints/index.js";
import { resolveShell } from "../../packages/terminal-core/index.js";
import type { WorkerDiagnostics } from "../../packages/worker-protocol/index.js";
import { CLAIM_TTL_MS, ClaimStore, LeaseTable } from "./leases.js";
import { isNativeTerminalId, NativeSessions } from "./native-sessions.js";
import { capInspectScreen, formatRead } from "./read-format.js";
import { Registry, type TerminalRow } from "./registry.js";
import { recreateRecovery, unmanagedRecoveries } from "./results.js";
import { removeTerminalFiles, sweepScreenCheckpoints } from "./terminal-files.js";
import { TerminalStateMachine, type StateTransition } from "./terminal-state.js";
import { killProcessIfAlive } from "./worker-spawn.js";
import { WorkerSupervisor } from "./worker-supervisor.js";

export type AttachListener = (event: { type: "output" | "exit"; data?: string; seq?: number; exitCode?: number | null; details?: ExitDetails }) => void;

const MAX_WAIT_MS = 30_000;
const SEQ_FLUSH_MS = 200;

/**
 * Reserve a create slot before spawn. The increment is synchronous and happens
 * before the comparison, so two in-flight creates with different names cannot
 * both pass the same `activeCount` snapshot.
 */
export function tryReserveCreateSlot(
  slot: { creating: number },
  activeCount: number,
  maxTotal: number
): boolean {
  slot.creating += 1;
  if (activeCount + slot.creating > maxTotal) {
    slot.creating -= 1;
    return false;
  }
  return true;
}

/** Same project, or a sibling worktree of the same git common dir. */
export function managedTerminalInScope(
  row: { project_root_key: string; git_common_dir?: string | null },
  caller: { key: string; gitCommonDir?: string | null }
): boolean {
  if (row.project_root_key === caller.key) return true;
  return Boolean(row.git_common_dir && caller.gitCommonDir && row.git_common_dir === caller.gitCommonDir);
}

type CreateInput = {
  name: string;
  projectRoot: string;
  cwd?: string;
  command?: string;
  cols?: number;
  rows?: string | number;
  keepAwake?: boolean;
  clientId?: string;
  env?: Record<string, string>;
};

type CreateResult = ToolResult<{ terminal?: TerminalSummary; reused?: boolean }>;

/**
 * Terminals as clients see them: create and respawn, inspect, read, write, wait,
 * search, attach, stop, delete, leases and claims, all scoped to a project.
 * Worker processes are the supervisor's business, Codex native tabs are
 * NativeSessions', and every lifecycle status change goes through the state
 * machine.
 */
export class SessionManager {
  private readonly attachListeners = new Map<string, Set<AttachListener>>();
  private readonly outputWaiters = new Map<string, Set<() => void>>();
  private readonly runWaiters = new Map<string, Set<() => void>>();
  private readonly leases = new LeaseTable();
  private readonly claims = new ClaimStore();
  private readonly creates = new Map<string, Promise<CreateResult>>();
  private readonly pendingSeq = new Map<string, { seq: number; timer: NodeJS.Timeout }>();
  private readonly eventOutputAt = new Map<string, number>();
  /** Concurrent creates with distinct names all pass the quota check before any
   *  registry row exists; this reservation keeps the check honest meanwhile. */
  private readonly createSlots = { creating: 0 };
  /** Single writer for terminal lifecycle state: validated, CAS-guarded, logged. */
  private readonly states: TerminalStateMachine;
  readonly workers: WorkerSupervisor;
  readonly native: NativeSessions;

  /** Live config: loadConfig() already caches for 2s, so edits take effect without a daemon restart. */
  private get config(): TermBridgeConfig {
    return loadConfig();
  }

  constructor(private readonly registry: Registry) {
    this.states = new TerminalStateMachine(registry);
    this.native = new NativeSessions(registry);
    this.workers = new WorkerSupervisor(registry, this.states, {
      output: (id, data, seq) => {
        for (const listener of this.attachListeners.get(id) ?? []) listener({ type: "output", data, seq });
        this.noteOutput(id, seq);
      },
      seq: (id, seq) => this.noteOutput(id, seq),
      run: (_id, run) => {
        this.registry.activity.updateRun(run);
        this.wakeRunWaiters(run.run_id);
      },
      flush: (id) => this.flushSeq(id),
      exited: (id, exitCode, details) => {
        for (const listener of this.attachListeners.get(id) ?? []) listener({ type: "exit", exitCode, details });
      },
      forgotten: (id) => {
        this.wakeOutputWaiters(id);
        this.flushSeq(id);
      },
      listenerCount: (id) => this.attachListeners.get(id)?.size ?? 0
    });
  }

  recover(): Promise<number> {
    return this.workers.recover();
  }

  async create(input: CreateInput): Promise<CreateResult> {
    const project = normalizePath(input.projectRoot);
    const key = `${project.key}\0${input.name}`;
    const inflight = this.creates.get(key);
    if (inflight) {
      return inflight.then((result) => {
        if (!result.ok) return result;
        return okResult({ terminal: result.terminal, reused: true }, "Reusing in-flight create");
      });
    }
    const existing = this.registry.findByName(project.key, input.name);
    const work = existing
      ? this.states.synchronized(existing.id, () => this.createUnlocked(input, project))
      : this.createUnlocked(input, project);
    const run = work.finally(() => {
      if (this.creates.get(key) === run) this.creates.delete(key);
    });
    this.creates.set(key, run);
    return run;
  }

  async list(projectRoot: string): Promise<ToolResult<{
    terminals: TerminalSummary[];
    native_terminals: TerminalSummary[];
    other_worktrees: TerminalSummary[];
  }>> {
    const project = normalizePath(projectRoot);
    const git = detectGitRoots(project.display);
    const rows = this.registry.listByProject(project.key);
    const natives = await this.native.list(project.display);
    const others = git.gitCommonDir
      ? this.registry.listByGitCommonDir(git.gitCommonDir, project.key)
      : [];
    if (rows.length === 0 && natives.length === 0) {
      return failResult(
        ReasonCode.NO_MANAGED_TERMINAL,
        "当前项目没有 TermBridge 受管终端，也没有可读取的 Codex 原生标签。短任务请继续用 Codex 内置 exec/shell。",
        { terminals: [], native_terminals: [], other_worktrees: others.map((row) => this.toSummary(row, this.workers.has(row.id))) },
        unmanagedRecoveries(),
        { project_root: project.display, project_root_key: project.key, source: "termbridge_registry" }
      );
    }
    return okResult({
      terminals: rows.map((row) => this.toSummary(row, this.workers.has(row.id))),
      native_terminals: this.native.summaries(natives),
      other_worktrees: others.map((row) => this.toSummary(row, this.workers.has(row.id)))
    });
  }

  async inspect(input: {
    id?: string;
    name?: string;
    projectRoot: string;
    retried?: boolean;
  }): Promise<ToolResult<Record<string, unknown>>> {
    const resolved = await this.resolve(input);
    if (!resolved.ok) return resolved;
    if (!resolved.id) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    if (isNativeTerminalId(resolved.id)) return this.native.inspect(resolved.id, input.projectRoot);
    const row = this.registry.get(resolved.id)!;
    if ((row.status === TerminalStatus.RUNNING || row.status === TerminalStatus.DETACHED) && !this.workers.has(row.id)) {
      if (!(await this.workers.reconnect(row))) await this.workers.handleConnectionLost(row.id);
    }
    let live = this.workers.get(row.id);
    if (live) cacheHit("live.session");
    else cacheMiss("live.session");
    let screen: ScreenSnapshot | null = null;
    let recent = "";
    let recentPlain: string | null = null;
    let latestSeq = row.latest_seq;
    let durableSeq = row.latest_seq;
    let persistenceState: "healthy" | "degraded" = "healthy";
    let pendingBytes = 0;
    let outputDroppedBytes = 0;
    let outputComplete: boolean | null = null;
    let oldestSeq = row.oldest_seq;
    let encoding = live?.encoding ?? "utf-8";
    let shell = live?.shellKind ?? row.shell;
    // Only a live worker can be holding an idle-sleep assertion.
    let keepAwake = false;
    let usedWorker = false;
    let workerCache: Record<string, unknown> | null = null;
    if (live) {
      try {
        const remote = await live.worker.call("inspect", { scrollback_lines: INSPECT_SCROLLBACK_LINES, include_recent_ansi: false }, 4000);
        screen = remote.screen;
        recent = remote.recent_output ?? "";
        recentPlain = remote.recent_output_plain ?? null;
        latestSeq = remote.latest_seq;
        durableSeq = remote.durable_seq ?? remote.latest_seq;
        persistenceState = remote.persistence_state ?? "healthy";
        pendingBytes = remote.pending_bytes ?? 0;
        outputDroppedBytes = remote.output_dropped_bytes ?? 0;
        outputComplete = remote.output_complete ?? null;
        oldestSeq = remote.oldest_seq;
        encoding = remote.encoding;
        shell = remote.shell;
        keepAwake = remote.keep_awake === true;
        // Use the worker's real last-output timestamp; a successful inspect is not
        // itself terminal activity.
        const grew = latestSeq > row.latest_seq;
        const outputAt = remote.last_output_at ?? (grew ? Date.now() : null);
        this.registry.update(row.id, {
          latest_seq: latestSeq,
          oldest_seq: oldestSeq,
          pid: remote.pid ?? row.pid,
          ...(outputAt != null ? { last_output_at: Math.max(outputAt, row.created_at) } : {})
        });
        usedWorker = true;
        if (remote.cache) workerCache = remote.cache;
      } catch {
        // Do not await reconnect here: a frozen worker would pin inspect for
        // another connect timeout. Return the last checkpoint and recover in beat().
        void this.workers.handleConnectionLost(row.id);
        live = undefined;
      }
    }
    if (!usedWorker) {
      screen = readScreenCheckpoint(row.id, row.generation);
      const disk = OutputStore.open(row.id, row.generation);
      recent = disk ? disk.recentText(8 * 1024) : "";
      latestSeq = disk?.latestSeq ?? row.latest_seq;
      durableSeq = latestSeq;
      oldestSeq = disk?.oldestSeq ?? row.oldest_seq;
    }
    const generation = row.generation;
    // The worker stamps dropped_bytes onto the snapshot itself, so this reads the
    // same for a live worker and for a checkpoint loaded from disk.
    const screenDroppedBytes = screen?.dropped_bytes ?? 0;
    const cursor = encodeCursor({ terminalId: row.id, generation, nextSeq: (latestSeq || 0) + 1 || 1 });
    const fresh = this.registry.get(row.id) ?? row;
    // Only a successful worker inspect is live. Disk/checkpoint fallback must
    // not report CONNECTED or the caller will treat stale screen as realtime.
    const reachable = usedWorker && this.workers.has(row.id);
    screen = capInspectScreen(screen, INSPECT_SCROLLBACK_LINES);
    const payload = {
      terminal: this.toSummary(fresh, reachable),
      screen,
      screen_seq: screen?.version ?? 0,
      // A screen that lost bytes is stale even when its version reached the
      // durable seq: after a drop the model resets and parses forward again, so
      // the version alone no longer proves the screen is complete.
      screen_stale: (screen?.version ?? 0) < durableSeq || screenDroppedBytes > 0,
      recent_output_plain: recentPlain ?? stripAnsi(recent),
      generation,
      latest_seq: latestSeq,
      durable_seq: durableSeq,
      persistence_state: persistenceState,
      pending_bytes: pendingBytes,
      output_dropped_bytes: outputDroppedBytes,
      output_complete: fresh.output_complete == null ? outputComplete : Boolean(fresh.output_complete),
      unpersisted_bytes: fresh.unpersisted_bytes ?? null,
      exit_code: fresh.exit_code,
      exit_signal: fresh.exit_signal ?? null,
      termination_reason: fresh.termination_reason ?? null,
      oldest_seq: oldestSeq,
      next_cursor: cursor,
      encoding,
      shell,
      keep_awake: keepAwake,
      last_command: this.registry.lastCommand(row.id, generation),
      lease: this.leases.info(row.id),
      ...(workerCache ? { worker_cache: workerCache } : {})
    };
    if (latestSeq === 0 && fresh.status === TerminalStatus.RUNNING && reachable) {
      return failResult(ReasonCode.NO_OUTPUT_YET, "Terminal is running but has not produced output yet", {
        ...payload,
        recent_output_plain: ""
      });
    }
    if (fresh.status === TerminalStatus.EXITED) {
      return failResult(ReasonCode.TERMINAL_EXITED, "Process has exited. Tail output is still readable.", payload, [
        recreateRecovery(this.registry.lastCommand(row.id, generation), row.name)
      ]);
    }
    if (fresh.status === TerminalStatus.LOST) {
      return failResult(
        ReasonCode.STALE_REGISTRY,
        "PTY is gone. Retained logs are still readable; recreate in a managed terminal to continue.",
        payload,
        [recreateRecovery(this.registry.lastCommand(row.id, generation), row.name)]
      );
    }
    if (!reachable) {
      return failResult(
        ReasonCode.WORKER_UNREACHABLE,
        "Worker is temporarily unreachable; retained logs are still readable and the terminal is kept for re-attach.",
        payload
      );
    }
    return okResult(payload);
  }

  async read(input: {
    cursor: string;
    projectRoot?: string;
    maxBytes?: number;
    maxLines?: number;
    timeoutMs?: number;
    format?: OutputFormat;
  }): Promise<ToolResult<Record<string, unknown>>> {
    const parsed = decodeCursor(input.cursor);
    if (!parsed) {
      return failResult(ReasonCode.INVALID_CURSOR, "Cursor must look like tb1:<id>:<generation>:<seq>");
    }
    const denied = await this.rejectIfOutOfScope(parsed.terminalId, input.projectRoot);
    if (denied) return denied;
    if (isNativeTerminalId(parsed.terminalId)) {
      return this.native.read({
        id: parsed.terminalId,
        projectRoot: input.projectRoot,
        format: input.format ?? "plain",
        fromSeq: parsed.nextSeq,
        offset: parsed.byteOffset ?? 0,
        maxBytes: clampReadBytes(input.maxBytes),
        maxLines: clampReadLines(input.maxLines)
      });
    }
    const row = this.registry.get(parsed.terminalId);
    if (!row || row.status === TerminalStatus.DELETED) {
      return failResult(ReasonCode.NOT_FOUND, "Unknown terminal id in cursor");
    }
    if (parsed.generation !== row.generation) {
      return failResult(ReasonCode.GENERATION_MISMATCH, "Cursor belongs to an older process generation", {
        generation: row.generation,
        next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: row.latest_seq + 1 })
      });
    }
    const maxBytes = clampReadBytes(input.maxBytes ?? DEFAULT_READ_BYTES);
    const maxLines = clampReadLines(input.maxLines ?? DEFAULT_READ_LINES);
    const limits = { maxBytes, maxLines, fromSeq: parsed.nextSeq, fromOffset: parsed.byteOffset ?? 0 };
    const live = this.workers.get(row.id);
    if (live) {
      try {
        const remote = await live.worker.call("read", { from_seq: parsed.nextSeq, from_offset: parsed.byteOffset, max_bytes: maxBytes, max_lines: maxLines }, input.timeoutMs);
        return formatRead(row, input.format ?? "plain", {
          events: remote.events.map((event) => ({ seq: event.seq, ts: event.ts, bytes: Buffer.from(event.b64, "base64") })),
          nextSeq: remote.nextSeq,
          nextOffset: remote.nextOffset,
          requiredBytes: remote.requiredBytes,
          truncated: remote.truncated,
          gap: remote.gap,
          oldestSeq: remote.oldestSeq,
          latestSeq: remote.latestSeq
        }, limits);
      } catch {
        // fall through to disk
      }
    }
    const store = OutputStore.open(row.id, row.generation);
    if (!store) {
      if (row.status === TerminalStatus.LOST) {
        return failResult(ReasonCode.STALE_REGISTRY, "Terminal record exists but no retained output is available");
      }
      return failResult(ReasonCode.WORKER_UNREACHABLE, "Cannot read: PTY is not attached and no log exists");
    }
    return formatRead(row, input.format ?? "plain", store.read({ fromSeq: parsed.nextSeq, fromOffset: parsed.byteOffset, maxBytes, maxLines }), limits);
  }

  async send(input: {
    id: string;
    generation: number;
    text: string;
    submit?: boolean;
    clientId?: string;
    projectRoot?: string;
  }): Promise<ToolResult> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    if (isNativeTerminalId(input.id)) return this.native.send(input);
    const gate = this.assertWrite(input.id, input.generation, input.clientId);
    if (!gate.ok) return gate;
    const invalid = invalidInputText(input.text, { allowEmpty: Boolean(input.submit) });
    if (invalid) return failResult(ReasonCode.INVALID_ARGUMENT, invalid);
    try {
      await this.writeLive(input.id, input.text, Boolean(input.submit));
    } catch (error) {
      return failResult(error instanceof Error && "code" in error && error.code === ReasonCode.INPUT_UNCONFIRMED ? ReasonCode.INPUT_UNCONFIRMED : ReasonCode.WORKER_UNREACHABLE, error instanceof Error ? error.message : "Worker write failed");
    }
    this.registry.audit({
      clientId: input.clientId,
      terminalId: input.id,
      action: "send",
      argumentDigest: digest(input.text),
      resultCode: ReasonCode.OK
    });
    return okResult({}, "Input written");
  }

  sendQuiet(input: {
    id: string;
    generation: number;
    text: string;
    submit?: boolean;
    clientId?: string;
    projectRoot?: string;
  }): ToolResult {
    const denied = input.projectRoot && this.denyIfKnownIdOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const gate = this.assertWrite(input.id, input.generation, input.clientId);
    if (!gate.ok) return gate;
    const invalid = invalidInputText(input.text, { allowEmpty: Boolean(input.submit) });
    if (invalid) return failResult(ReasonCode.INVALID_ARGUMENT, invalid);
    this.workers.get(input.id)?.worker.notify("send", { text: input.text, submit: Boolean(input.submit) });
    this.registry.audit({
      clientId: input.clientId,
      terminalId: input.id,
      action: "send",
      argumentDigest: digest(input.text),
      resultCode: ReasonCode.OK
    });
    return okResult({}, "Input forwarded");
  }

  async resize(input: {
    id: string;
    generation: number;
    cols: number;
    rows: number;
    clientId?: string;
    projectRoot?: string;
  }): Promise<ToolResult> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const gate = this.assertWrite(input.id, input.generation, input.clientId);
    if (!gate.ok) return gate;
    const live = this.workers.get(input.id)!;
    const cols = Math.max(20, Math.min(400, Math.floor(input.cols)));
    const rows = Math.max(5, Math.min(120, Math.floor(input.rows)));
    try {
      await live.worker.call("resize", { cols, rows });
    } catch (error) {
      return failResult(ReasonCode.WORKER_UNREACHABLE, error instanceof Error ? error.message : "Worker resize failed");
    }
    this.registry.audit({
      clientId: input.clientId,
      terminalId: input.id,
      action: "resize",
      argumentDigest: `${cols}x${rows}`,
      resultCode: ReasonCode.OK
    });
    return okResult({ cols, rows }, "Resized");
  }

  async attach(input: {
    id: string;
    generation?: number;
    listener: AttachListener;
    clientId?: string;
    projectRoot?: string;
    signal?: AbortSignal;
  }): Promise<ToolResult<{
    cursor?: string;
    screen?: ScreenSnapshot | null;
    attach_count?: number;
  }>> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const row = this.registry.get(input.id);
    if (!row || row.status === TerminalStatus.DELETED) {
      return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    }
    if (input.generation && input.generation !== row.generation) {
      return failResult(ReasonCode.GENERATION_MISMATCH, "Attach targeted an old generation");
    }
    if (!this.workers.has(row.id)) await this.workers.reconnect(row);
    if (input.signal?.aborted) return failResult(ReasonCode.WORKER_UNREACHABLE, "Attach cancelled");
    const live = this.workers.get(input.id);
    if (!live) {
      return failResult(
        row.status === TerminalStatus.LOST ? ReasonCode.STALE_REGISTRY : ReasonCode.WORKER_UNREACHABLE,
        "Cannot attach: worker is not live. Recreate the command in a managed terminal.",
        undefined,
        [{ action: "create", tool: "terminal_create", history_recoverable: false, suggested_name: row.name }]
      );
    }
    this.addListener(input.id, input.listener);
    let attached = true;
    const cancel = () => {
      if (!attached) return;
      attached = false;
      this.detach({ id: input.id, listener: input.listener, clientId: input.clientId });
    };
    input.signal?.addEventListener("abort", cancel, { once: true });
    try {
      this.states.markAttached(input.id);
      this.registry.audit({ clientId: input.clientId, terminalId: input.id, action: "attach", resultCode: ReasonCode.OK });
      await this.workers.ensureBodySubscribed(input.id);
      const remote = await live.worker.call("inspect", {
        wait_for_screen: true,
        scrollback_lines: 0,
        include_recent_ansi: false
      });
      if (input.signal?.aborted) {
        cancel();
        return failResult(ReasonCode.WORKER_UNREACHABLE, "Attach cancelled");
      }
      return okResult(
        {
          cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: (remote.screen_seq ?? remote.latest_seq) + 1 }),
          screen: capInspectScreen(remote.screen, 0),
          attach_count: this.attachCount(input.id)
        },
        "Attached"
      );
    } catch (error) {
      // Roll the listener back so a failed attach does not leave phantom state behind.
      cancel();
      if (!input.signal?.aborted) await this.workers.handleConnectionLost(input.id);
      return failResult(
        ReasonCode.WORKER_UNREACHABLE,
        error instanceof Error ? error.message : "Attach failed while inspecting worker"
      );
    } finally {
      input.signal?.removeEventListener("abort", cancel);
    }
  }

  detach(input: { id: string; listener: AttachListener; clientId?: string }): ToolResult {
    if (input.clientId) this.leases.releaseFor(input.id, input.clientId);
    const hadListener = this.attachListeners.get(input.id)?.has(input.listener) ?? false;
    this.removeListener(input.id, input.listener);
    if (hadListener && this.workers.has(input.id) && this.attachCount(input.id) === 0) {
      this.states.markDetached(input.id);
    }
    this.registry.audit({ clientId: input.clientId, terminalId: input.id, action: "detach", resultCode: ReasonCode.OK });
    return okResult({ attach_count: this.attachCount(input.id) }, "Detached");
  }

  async stop(input: {
    id: string;
    generation: number;
    force?: boolean;
    clientId?: string;
    projectRoot?: string;
  }): Promise<ToolResult> {
    return this.states.synchronized(input.id, () => this.stopUnlocked(input));
  }

  private async stopUnlocked(input: {
    id: string; generation: number; force?: boolean; clientId?: string; projectRoot?: string;
  }): Promise<ToolResult> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const gate = this.assertWrite(input.id, input.generation, input.clientId, { skipLease: Boolean(input.force) });
    if (
      !gate.ok &&
      gate.code !== ReasonCode.WORKER_UNREACHABLE &&
      gate.code !== ReasonCode.TERMINAL_EXITED &&
      gate.code !== ReasonCode.STALE_REGISTRY
    ) {
      return gate;
    }
    let live = this.workers.get(input.id);
    if (!live) {
      // "Not in the live map" is usually a pipe hiccup, not a dead worker. Try the
      // shared reconnect before concluding anything about the terminal's fate.
      const row = this.registry.get(input.id);
      if (row && (row.status === TerminalStatus.RUNNING || row.status === TerminalStatus.DETACHED)) {
        await this.workers.reconnect(row);
        live = this.workers.get(input.id);
      }
    }
    if (!live) {
      const row = this.registry.get(input.id);
      if (row && await this.workers.workerAlive(input.id)) {
        // The worker and its PTY are still running; marking EXITED would hide a
        // live terminal forever (EXITED rows are never recovered). Report the stop
        // as unconfirmed and keep the terminal re-attachable.
        return failResult(
          ReasonCode.WORKER_UNREACHABLE,
          "Worker is temporarily unreachable; stop could not be confirmed and the terminal was kept. Retry stop in a moment.",
          { stop_confirmed: false, terminal: this.toSummary(row, false) },
          [{ action: "retry_stop", tool: "terminal_stop", history_recoverable: true }]
        );
      }
      // Confirmed gone: clean up any leftover PTY/meta, then record the exit.
      if (row) await this.workers.handleWorkerGone(input.id);
      this.states.markExited(input.id, input.generation, row?.exit_code ?? null, "stop_confirmed_dead");
      return okResult({ exit_code: row?.exit_code ?? null }, "Terminal was not live; marked exited");
    }
    const stoppingPid = live.workerPid;
    await live.worker.call("stop", { force: Boolean(input.force) });
    if (input.force) {
      // The worker hangs the shell up and exits on its own within milliseconds;
      // wait for that (its exit notification lands meanwhile) instead of a fixed
      // 80 ms, and fall through to the shutdown path if it takes longer.
      const exitBy = Date.now() + 1000;
      while (processExists(stoppingPid) && Date.now() < exitBy) await sleep(5);
      await this.workers.shutdown(input.id, input.generation);
      this.leases.delete(input.id);
      this.registry.audit({ clientId: input.clientId, terminalId: input.id, action: "stop", resultCode: ReasonCode.OK });
      const stopped = this.registry.get(input.id);
      return okResult(
        { exit_code: stopped?.exit_code ?? null, force: true, status: stopped?.status ?? TerminalStatus.EXITED },
        "Killed the worker and PTY."
      );
    }
    this.registry.audit({ clientId: input.clientId, terminalId: input.id, action: "stop", resultCode: ReasonCode.OK });
    const liveRow = this.registry.get(input.id);
    return okResult(
      { exit_code: liveRow?.exit_code ?? null, force: false, status: liveRow?.status ?? TerminalStatus.RUNNING },
      "Sent Ctrl+C to the foreground job. The shell is still running. Pass force=true to kill the worker."
    );
  }

  async delete(input: { id: string; generation: number; clientId?: string; keepLogs?: boolean; projectRoot?: string }): Promise<ToolResult> {
    return this.states.synchronized(input.id, () => this.deleteUnlocked(input));
  }

  private async deleteUnlocked(input: { id: string; generation: number; clientId?: string; keepLogs?: boolean; projectRoot?: string }): Promise<ToolResult> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const row = this.registry.get(input.id);
    if (!row || row.status === TerminalStatus.DELETED) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    if (!Number.isInteger(input.generation) || input.generation < 1) {
      return failResult(ReasonCode.INVALID_ARGUMENT, "delete generation must be a positive integer");
    }
    if (row.generation !== input.generation) return failResult(ReasonCode.GENERATION_MISMATCH, "Delete targeted an old generation");
    const shutdown = await this.workers.shutdown(input.id, input.generation);
    this.forgetTerminalState(input.id);
    this.states.markDeleted(input.id);
    let logsRetained = Boolean(input.keepLogs);
    if (!input.keepLogs) {
      logsRetained = !removeTerminalFiles(input.id, row.generation);
      if (!logsRetained) {
        forgetScreenCheckpoint(input.id);
        this.registry.activity.deleteRuns(input.id);
      }
    }
    this.registry.audit({
      clientId: input.clientId,
      terminalId: input.id,
      action: "delete",
      argumentDigest: logsRetained ? "keep_logs" : undefined,
      resultCode: ReasonCode.OK
    });
    return okResult({ logs_retained: logsRetained, ...shutdown }, logsRetained ? "Terminal deleted; logs retained on disk" : "Terminal deleted");
  }

  acquireLease(input: {
    id: string;
    generation: number;
    clientId?: string;
    ttlMs?: number;
    projectRoot?: string;
  }): ToolResult {
    const syncDenied = this.denyIfKnownIdOutOfScope(input.id, input.projectRoot);
    if (syncDenied) return syncDenied;
    if (isNativeTerminalId(input.id)) return this.native.lease();
    const row = this.registry.get(input.id);
    if (!row || row.status === TerminalStatus.DELETED) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    if (input.generation !== row.generation) return failResult(ReasonCode.GENERATION_MISMATCH, "Lease targeted an old generation");
    if (row.status === TerminalStatus.EXITED) {
      return failResult(ReasonCode.TERMINAL_EXITED, "Process has exited. Recreate the terminal before taking a write lease.");
    }
    if (row.status === TerminalStatus.LOST) {
      return failResult(ReasonCode.STALE_REGISTRY, "PTY is gone. Recreate in a managed terminal to continue.");
    }
    const clientId = input.clientId || "anon";
    const result = this.leases.acquire(input.id, clientId, input.ttlMs);
    if (result.ok) this.registry.audit({ clientId, terminalId: input.id, action: "lease", resultCode: ReasonCode.OK });
    return result;
  }

  releaseLease(input: { id: string; clientId?: string; projectRoot?: string }): ToolResult {
    const syncDenied = this.denyIfKnownIdOutOfScope(input.id, input.projectRoot);
    if (syncDenied) return syncDenied;
    if (isNativeTerminalId(input.id)) return this.native.lease();
    return this.leases.release(input.id, input.clientId);
  }

  async wait(input: {
    id?: string;
    name?: string;
    cursor?: string;
    projectRoot: string;
    pattern?: string;
    regex?: boolean;
    timeoutMs?: number;
    exit?: boolean;
  }): Promise<ToolResult<Record<string, unknown>>> {
    const resolved = input.cursor
      ? decodeCursor(input.cursor)
      : input.id
        ? { terminalId: input.id, generation: this.registry.get(input.id)?.generation ?? 1, nextSeq: (this.registry.get(input.id)?.latest_seq ?? 0) + 1 }
        : null;
    if (resolved) {
      const denied = await this.rejectIfOutOfScope(resolved.terminalId, input.projectRoot);
      if (denied) return denied;
    }
    if (!resolved) {
      const found = await this.resolve({ id: input.id, name: input.name, projectRoot: input.projectRoot });
      if (!found.ok || !found.id) return found;
      // fromSeq 0 = no baseline yet: the first sample becomes the baseline so wait
      // matches only output produced after the call, never the existing screen.
      if (isNativeTerminalId(found.id)) return this.native.wait(found.id, input, 0);
      const row = this.registry.get(found.id)!;
      return this.wait({ ...input, id: row.id, cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: row.latest_seq + 1 }) });
    }
    if (isNativeTerminalId(resolved.terminalId)) return this.native.wait(resolved.terminalId, input, resolved.nextSeq);
    const row = this.registry.get(resolved.terminalId);
    if (!row) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    // Compare the cursor's generation directly; re-encoding it with the current
    // generation would silently neutralize the mismatch check inside read().
    if (resolved.generation !== row.generation) {
      return failResult(ReasonCode.GENERATION_MISMATCH, "Cursor belongs to an older process generation", {
        generation: row.generation,
        next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: row.latest_seq + 1 })
      });
    }
    const timeout = Math.max(200, Math.min(MAX_WAIT_MS, input.timeoutMs ?? 5000));
    let matcher: ((text: string) => boolean | Promise<boolean>) | null = null;
    if (input.pattern) {
      if (input.regex) {
        try {
          const re = compileUserRegex(input.pattern);
          matcher = (text) => re.test(text);
        } catch (error) {
          return failResult(ReasonCode.INVALID_NAME, error instanceof Error ? error.message : "Invalid regular expression");
        }
      } else {
        matcher = (text) => text.includes(input.pattern!);
      }
    }
    const overlap = Math.max(256, input.pattern ? Math.min(4096, input.pattern.length * 4) : 256);
    let tail = "";
    let fromSeq = resolved.nextSeq;
    let fromOffset = "byteOffset" in resolved ? Number(resolved.byteOffset ?? 0) : 0;
    const feed = async (text: string): Promise<boolean> => {
      if (!text) return false;
      const combined = tail + text;
      if (!matcher || await matcher(combined)) return true;
      tail = combined.slice(-overlap);
      return false;
    };

    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const cursor = encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: fromSeq, byteOffset: fromOffset });
      const read = await this.read({ cursor, projectRoot: input.projectRoot, maxBytes: 64 * 1024, maxLines: 2000, format: "ansi", timeoutMs: Math.max(1, deadline - Date.now()) });
      const next = decodeCursor(String(read.next_cursor || ""));
      const advanced = next && (next.nextSeq > fromSeq || (next.nextSeq === fromSeq && (next.byteOffset ?? 0) > fromOffset));
      if (next) { fromSeq = next.nextSeq; fromOffset = next.byteOffset ?? 0; }
      if (!read.ok && read.code !== ReasonCode.OUTPUT_GAP) return read;
      if (read.ok && typeof read.content === "string" && await feed(read.content)) {
        return okResult({ matched: true, reason: matcher ? "pattern" : "output", content: stripAnsi(read.content).slice(0, 4000), next_cursor: read.next_cursor });
      }
      if (advanced && (read.truncated || read.code === ReasonCode.OUTPUT_GAP)) continue;
      const latest = this.registry.get(row.id);
      if (input.exit && latest?.status === TerminalStatus.EXITED) {
        return okResult({ matched: true, reason: "exit", exit_code: latest.exit_code, exit_signal: latest.exit_signal ?? null, termination_reason: latest.termination_reason ?? null, output_complete: latest.output_complete == null ? null : Boolean(latest.output_complete), unpersisted_bytes: latest.unpersisted_bytes ?? null, next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: fromSeq, byteOffset: fromOffset }) });
      }
      await this.waitForOutput(row.id, fromSeq, Math.min(400, Math.max(0, deadline - Date.now())));
    }
    return failResult(ReasonCode.WAIT_TIMEOUT, "Timed out waiting for terminal event", {
      next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: fromSeq, byteOffset: fromOffset })
    });
  }

  async search(input: { id?: string; name?: string; projectRoot: string; query: string; regex?: boolean; maxHits?: number }): Promise<ToolResult<{ hits?: unknown[]; count?: number }>> {
    const query = input.query ?? "";
    if (!query || query.length > 4096) return failResult(ReasonCode.INVALID_ARGUMENT, "Search requires a query up to 4096 characters");
    const resolved = await this.resolve({ id: input.id, name: input.name, projectRoot: input.projectRoot });
    if (!resolved.ok || !resolved.id) return resolved;
    if (isNativeTerminalId(resolved.id)) return this.native.search({ ...input, id: resolved.id });
    const row = this.registry.get(resolved.id)!;
    if (input.regex) {
      try { compileUserRegex(input.query); }
      catch (error) { return failResult(ReasonCode.INVALID_ARGUMENT, error instanceof Error ? error.message : "Invalid regular expression"); }
    }
    const maxHits = clampSearchHits(input.maxHits);
    const live = this.workers.get(row.id);
    if (live) {
      try {
        const remote = await live.worker.call("search", {
          query: input.query,
          regex: Boolean(input.regex),
          max_hits: maxHits
        });
        if (remote.ok === false) return failResult(ReasonCode.SEARCH_FAILED, remote.message || "Search failed");
        const hits = remote.hits ?? [];
        return okResult({ hits, count: hits.length }, hits.length ? "Matches found" : "No matches");
      } catch {
        // Fall back to retained output if the live worker becomes unavailable.
      }
    }
    const store = OutputStore.open(row.id, row.generation);
    if (!store) return failResult(ReasonCode.NOT_FOUND, "No retained output to search");
    try {
      const hits = await store.search({ query: input.query, regex: input.regex, maxHits });
      return okResult({ hits, count: hits.length }, hits.length ? "Matches found" : "No matches");
    } catch (error) {
      return failResult(ReasonCode.SEARCH_FAILED, error instanceof Error ? error.message : "Search failed");
    }
  }

  prepareClaim(input: {
    name: string;
    projectRoot: string;
    cwd?: string;
    command?: string;
    cols?: number;
    rows?: number;
    clientId?: string;
  }): ToolResult<Record<string, unknown>> {
    if (!NAME_PATTERN.test(input.name)) {
      return failResult(ReasonCode.INVALID_NAME, "Terminal name must be alphanumeric with . _ -");
    }
    const project = normalizePath(input.projectRoot);
    if (!isPathAllowed(project.display, this.config.security.allowed_roots)) {
      return failResult(ReasonCode.PATH_NOT_ALLOWED, "project_root is outside allowed_roots");
    }
    const shellDenied = this.rejectIfShellDisallowed();
    if (shellDenied) return shellDenied;
    const existing = this.registry.findByName(project.key, input.name);
    if (existing && (existing.status === TerminalStatus.RUNNING || existing.status === TerminalStatus.DETACHED) && this.workers.has(existing.id)) {
      return failResult(ReasonCode.NAME_IN_USE, "A managed terminal with this name is already running. Use inspect instead.", {
        terminal: this.toSummary(existing, true),
        history_recoverable: false
      });
    }
    const token = randomBytes(24).toString("hex");
    const now = Date.now();
    const claim = {
      token,
      name: input.name,
      projectRoot: project.display,
      cwd: input.cwd ? normalizePath(input.cwd).display : undefined,
      command: input.command,
      cols: input.cols,
      rows: input.rows,
      createdAt: now,
      expiresAt: now + CLAIM_TTL_MS,
      clientId: input.clientId
    };
    this.claims.add(claim);
    const command = claimPasteCommand(token);
    this.registry.audit({
      clientId: input.clientId,
      action: "claim_prepare",
      argumentDigest: digest(`${input.name}:${project.key}`),
      resultCode: ReasonCode.OK
    });
    return okResult(
      {
        name: input.name,
        token,
        expires_at: claim.expiresAt,
        expires_in_ms: CLAIM_TTL_MS,
        command,
        history_recoverable: false,
        recoveries: [
          {
            action: "paste_and_run",
            tool: "terminal_claim_prepare",
            history_recoverable: false as const,
            suggested_command: command,
            suggested_name: input.name
          }
        ]
      },
      "Paste the command into the visible native terminal. Output from before that point will not be imported."
    );
  }

  async completeClaim(input: {
    token: string;
    cwd?: string;
    cols?: number;
    rows?: number;
    clientId?: string;
  }): Promise<ToolResult<Record<string, unknown>>> {
    this.claims.sweep();
    const pending = this.claims.get(input.token);
    if (!pending) {
      return failResult(ReasonCode.CLAIM_INVALID, "Unknown claim token. Call terminal_claim_prepare again.");
    }
    if (pending.consumed) {
      return failResult(ReasonCode.CLAIM_CONSUMED, "This claim token was already used.");
    }
    if (pending.expiresAt <= Date.now()) {
      this.claims.delete(input.token);
      return failResult(ReasonCode.CLAIM_EXPIRED, "Claim token expired. Call terminal_claim_prepare again.");
    }
    if (pending.inFlight) {
      return failResult(ReasonCode.CLAIM_CONSUMED, "This claim token is already being completed.");
    }
    pending.inFlight = true;
    try {
      const created = await this.create({
        name: pending.name,
        projectRoot: pending.projectRoot,
        cwd: input.cwd || pending.cwd,
        command: pending.command,
        cols: input.cols ?? pending.cols,
        rows: input.rows ?? pending.rows,
        clientId: input.clientId || pending.clientId
      });
      this.registry.audit({
        clientId: input.clientId || pending.clientId,
        terminalId: created.terminal?.id,
        action: "claim_complete",
        argumentDigest: digest(pending.name),
        resultCode: created.code
      });
      if (!created.ok) {
        return {
          ...created,
          history_recoverable: false
        };
      }
      pending.consumed = true;
      return {
        ...created,
        claimed: true,
        history_recoverable: false,
        message: "Nested shell claimed. Output from before this point was not imported."
      };
    } finally {
      pending.inFlight = false;
    }
  }

  disconnectAll(): void {
    this.flushSeqUpdates();
    this.workers.disconnectAll();
  }

  killAllWorkers(): Promise<void> {
    return this.workers.killAll();
  }

  /** Live workers, and whether each is still the process that was adopted. */
  workerHealth(): Promise<Array<{ id: string; worker_pid: number; ok: boolean }>> {
    return this.workers.health();
  }

  /** Whether the terminal's worker (of `generation`, when given) is still running. */
  workerAlive(id: string, generation?: number): Promise<boolean> {
    return this.workers.workerAlive(id, generation);
  }

  hasLive(id: string): boolean {
    return this.workers.has(id);
  }

  liveIds(): string[] {
    return this.workers.ids();
  }

  async disposeAll(): Promise<void> {
    await this.workers.stop();
    this.native.dispose();
    this.flushSeqUpdates();
    await this.workers.killAll();
    await this.states.settled();
  }

  async sweepLogs(): Promise<{ deletedSegments: number; deletedDirs: number; bytes: number }> {
    this.registry.pruneAudit();
    const owned = await this.workers.ownedLogIds();
    const result = sweepRetention({
      maxDiskBytes: this.config.retention.max_disk_mb_total * 1024 * 1024,
      maxAgeMs: this.config.retention.max_age_days * 24 * 60 * 60 * 1000,
      protectDirs: owned.map((worker) => logDirFor(worker.id, worker.generation))
    });
    // Checkpoints for EXITED/LOST/DELETED-keep_logs terminals are the inspect
    // fallback. Only drop screen trees that have no terminals row at all, and
    // never one a worker still being spawned (no row yet) may be writing.
    sweepScreenCheckpoints(new Set([...this.registry.allIds(), ...this.workers.spawningIds()]));
    return result;
  }

  private async createUnlocked(input: CreateInput, project = normalizePath(input.projectRoot)): Promise<CreateResult> {
    if (!NAME_PATTERN.test(input.name)) {
      return failResult(ReasonCode.INVALID_NAME, "Terminal name must be alphanumeric with . _ -");
    }
    if (!isPathAllowed(project.display, this.config.security.allowed_roots)) {
      return failResult(ReasonCode.PATH_NOT_ALLOWED, "project_root is outside allowed_roots");
    }
    const cwd = normalizePath(input.cwd || project.display);
    // cwd goes through the same allowlist as project_root; otherwise a caller could
    // spawn a shell outside every configured root.
    if (!isPathAllowed(cwd.display, this.config.security.allowed_roots)) {
      return failResult(ReasonCode.PATH_NOT_ALLOWED, "cwd is outside allowed_roots");
    }
    const shellDenied = this.rejectIfShellDisallowed();
    if (shellDenied) return shellDenied;
    const existing = this.registry.findByName(project.key, input.name);
    const git = existing && existing.project_root_key === project.key
      ? { worktreeRoot: existing.worktree_root, gitCommonDir: existing.git_common_dir }
      : detectGitRoots(cwd.display);
    if (existing && (existing.status === TerminalStatus.RUNNING || existing.status === TerminalStatus.DETACHED)) {
      if (!this.workers.has(existing.id)) await this.workers.reconnect(existing);
      const reused = await this.reuseLive(existing, input.keepAwake);
      if (reused) return reused;
      if (await this.workers.workerAlive(existing.id)) {
        this.states.markConnectionLost(existing.id);
        return failResult(ReasonCode.WORKER_UNREACHABLE, "The existing worker is still alive; retry when its connection recovers. It has not been restarted.", {
          terminal: this.toSummary(this.registry.get(existing.id) ?? existing, false), reused: true
        });
      }
    }
    // A stopped/lost terminal consumes a new active slot on respawn. An
    // unreachable active row already counts, so exclude only that same slot.
    const replacesActive = existing && this.registry.listActive().some((row) => row.id === existing.id);
    if (
      !tryReserveCreateSlot(
        this.createSlots,
        this.registry.listActive().length - (replacesActive ? 1 : 0),
        this.config.terminal.max_total
      )
    ) {
      return failResult(
        ReasonCode.TERMINAL_LIMIT,
        `Active terminal limit reached (${this.config.terminal.max_total}). Stop or delete a terminal before creating another.`,
        undefined,
        [
          { action: "list", tool: "terminal_list", history_recoverable: false },
          { action: "delete", tool: "terminal_delete", history_recoverable: false }
        ]
      );
    }

    try {
      if (existing && existing.status !== TerminalStatus.DELETED) {
        await this.workers.shutdown(existing.id);
        return await this.respawn(existing, cwd.display, input);
      }
      const cols = clampPositiveInt(input.cols ?? this.config.terminal.default_cols, this.config.terminal.default_cols, 400, 20);
      const rows = clampPositiveInt(input.rows ?? this.config.terminal.default_rows, this.config.terminal.default_rows, 120, 5);
      const id = randomUUID();
      const createdAt = Date.now();
      const started = await this.workers.start({ id, generation: 1, cwd: cwd.display, cols, rows, command: input.command, keepAwake: input.keepAwake, env: input.env });
      if (!started.ok) {
        return failResult(ReasonCode.WORKER_UNREACHABLE, started.error instanceof Error ? started.error.message : "Worker failed to start");
      }
      const meta = started.meta;
      const row = {
        id,
        project_root: project.display,
        project_root_key: project.key,
        worktree_root: git.worktreeRoot,
        git_common_dir: git.gitCommonDir,
        name: input.name,
        shell: meta.shellKind,
        cwd: cwd.display,
        status: TerminalStatus.RUNNING,
        generation: 1,
        pid: meta.ptyPid,
        pid_started_at: meta.ptyStartedAt,
        worker_pid: meta.pid,
        worker_started_at: meta.startedAt,
        created_at: createdAt,
        last_output_at: null,
        exit_code: null,
        latest_seq: 0,
        oldest_seq: 1
      };
      try {
        this.states.markCreated(row, input.command ?? null);
      } catch {
        await this.workers.shutdown(id);
        await killProcessIfAlive(meta.pid, meta.startedAt);
        const again = this.registry.findByName(project.key, input.name);
        if (again) {
          if (!this.workers.has(again.id)) await this.workers.reconnect(again);
          const reused = await this.reuseLive(again, input.keepAwake);
          if (reused) return reused;
        }
        return failResult(ReasonCode.NAME_IN_USE, "A managed terminal with this name already exists");
      }
      await this.workers.adopt(row, meta);
      this.registry.audit({ clientId: input.clientId, terminalId: id, action: "create", resultCode: ReasonCode.OK });
      return okResult({ terminal: this.toSummary(row, true), reused: false }, "Terminal created");
    } finally {
      this.createSlots.creating -= 1;
    }
  }

  private async respawn(existing: TerminalRow, cwd: string, input: CreateInput): Promise<CreateResult> {
    const shellDenied = this.rejectIfShellDisallowed();
    if (shellDenied) return shellDenied;
    const cols = clampPositiveInt(input.cols ?? this.config.terminal.default_cols, this.config.terminal.default_cols, 400, 20);
    const rows = clampPositiveInt(input.rows ?? this.config.terminal.default_rows, this.config.terminal.default_rows, 120, 5);
    const generation = existing.generation + 1;
    const started = await this.workers.start({ id: existing.id, generation, cwd, cols, rows, command: input.command, keepAwake: input.keepAwake, env: input.env });
    if (!started.ok) {
      return failResult(ReasonCode.WORKER_UNREACHABLE, started.error instanceof Error ? started.error.message : "Worker failed to start");
    }
    const meta = started.meta;
    let applied: boolean;
    try {
      applied = this.states.markRespawned(existing.id, generation, {
        shell: meta.shellKind,
        pid: meta.ptyPid,
        pid_started_at: meta.ptyStartedAt,
        worker_pid: meta.pid,
        worker_started_at: meta.startedAt,
        cwd,
        exit_code: null,
        exit_signal: null,
        termination_reason: null,
        output_complete: null,
        unpersisted_bytes: null,
        latest_seq: 0,
        oldest_seq: 1
      }, input.command ?? null);
    } catch (error) {
      await killProcessIfAlive(meta.pid, meta.startedAt);
      throw error;
    }
    if (!applied) {
      await killProcessIfAlive(meta.pid, meta.startedAt);
      return failResult(ReasonCode.NOT_FOUND, "Terminal was deleted while it was being recreated");
    }
    const row = this.registry.get(existing.id)!;
    await this.workers.adopt(row, meta);
    this.registry.audit({ clientId: input.clientId, terminalId: existing.id, action: "respawn", resultCode: ReasonCode.OK });
    return okResult({ terminal: this.toSummary(row, true), reused: false }, "Terminal recreated with a new generation");
  }

  private async writeLive(id: string, text: string, submit: boolean): Promise<void> {
    const live = this.workers.get(id);
    if (!live) throw new Error("worker is not attached");
    let result: { ok: boolean; message: string };
    try {
      result = await live.worker.call("send", { text, submit });
    } catch {
      // Lost acknowledgements cannot distinguish an unexecuted input from one
      // already delivered to the PTY. Reconnect for future calls, never replay.
      void this.workers.handleConnectionLost(id);
      throw Object.assign(new Error("Input may have executed; acknowledgement was lost. Inspect output before retrying."), { code: ReasonCode.INPUT_UNCONFIRMED });
    }
    if (result.ok === false) throw new Error(result.message || "Worker rejected input");
  }

  releaseClient(clientId: string): void {
    this.leases.releaseClient(clientId);
  }

  private rejectIfShellDisallowed(): ToolResult | null {
    try {
      const launch = resolveShell();
      if (!this.config.security.allowed_shells.includes(launch.kind)) {
        return failResult(ReasonCode.UNSUPPORTED_SHELL, `Shell ${launch.kind} is not in security.allowed_shells`);
      }
    } catch (error) {
      return failResult(ReasonCode.UNSUPPORTED_SHELL, error instanceof Error ? error.message : "Unsupported shell");
    }
    return null;
  }

  private assertWrite(
    id: string,
    generation: number,
    clientId?: string,
    options?: { skipLease?: boolean }
  ): ToolResult {
    const row = this.registry.get(id);
    if (!row || row.status === TerminalStatus.DELETED) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    if (generation !== row.generation) return failResult(ReasonCode.GENERATION_MISMATCH, "Write targeted an old generation");
    if (row.status === TerminalStatus.EXITED) {
      return failResult(
        ReasonCode.TERMINAL_EXITED,
        "Process has exited. Recreate the terminal before sending input.",
        undefined,
        [recreateRecovery(this.registry.lastCommand(id, row.generation), row.name)]
      );
    }
    if (row.status === TerminalStatus.LOST) {
      return failResult(
        ReasonCode.STALE_REGISTRY,
        "PTY is gone. Recreate in a managed terminal to continue.",
        undefined,
        [recreateRecovery(this.registry.lastCommand(id, row.generation), row.name)]
      );
    }
    if (!this.workers.has(id)) return failResult(ReasonCode.WORKER_UNREACHABLE, "Cannot write: worker is not attached");
    if (options?.skipLease) return okResult({});
    return this.leases.claimForWrite(id, clientId);
  }

  /** Reuse used to return before spawn, so keep_awake never reached the worker.
   *  Null means the worker is gone and the caller should spawn.
   *
   *  An undefined keepAwake leaves the worker's assertion exactly as it is: a
   *  caller that reuses a terminal just to get a handle must not silently drop
   *  the assertion someone else asked for. */
  private async reuseLive(row: TerminalRow, keepAwake: boolean | undefined): Promise<CreateResult | null> {
    if (!this.workers.has(row.id)) return null;
    if (keepAwake !== undefined) {
      try {
        await this.workers.get(row.id)!.worker.call("set_keep_awake", { keep_awake: keepAwake });
      } catch {
        await this.workers.handleConnectionLost(row.id);
      }
    }
    if (!this.workers.has(row.id)) return null;
    return okResult(
      { terminal: this.toSummary(this.registry.get(row.id) ?? row, true), reused: true },
      "Reusing running terminal with the same name"
    );
  }

  private noteOutput(id: string, seq: number): void {
    if (seq > 0 && Date.now() - (this.eventOutputAt.get(id) ?? 0) >= 1000) {
      this.eventOutputAt.set(id, Date.now());
      this.registry.activity.terminalEvent(id, "output.ready", { latest_seq: seq });
    }
    this.wakeOutputWaiters(id);
    const current = this.pendingSeq.get(id);
    if (current) {
      current.seq = Math.max(current.seq, seq);
      return;
    }
    const entry = {
      seq,
      timer: setTimeout(() => {
        this.flushSeq(id);
      }, SEQ_FLUSH_MS)
    };
    entry.timer.unref();
    this.pendingSeq.set(id, entry);
  }

  private flushSeq(id: string): void {
    const pending = this.pendingSeq.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingSeq.delete(id);
    this.registry.update(id, { last_output_at: Date.now(), latest_seq: pending.seq });
  }

  private flushSeqUpdates(): void {
    for (const id of [...this.pendingSeq.keys()]) this.flushSeq(id);
  }

  private wakeRunWaiters(runId: string): void {
    for (const wake of this.runWaiters.get(runId) ?? []) wake();
  }

  /**
   * Resolves when the worker reports a change to this run, or after `ms`.
   * Subscribes synchronously, so a caller can take this before reading the
   * run's state and not miss an update that lands in between.
   */
  waitForRunChange(runId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      let waiters = this.runWaiters.get(runId);
      if (!waiters) { waiters = new Set(); this.runWaiters.set(runId, waiters); }
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (!waiters.size) this.runWaiters.delete(runId);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      waiters.add(wake);
    });
  }

  private wakeOutputWaiters(id: string): void {
    for (const wake of this.outputWaiters.get(id) ?? []) wake();
  }

  private waitForOutput(id: string, fromSeq: number, ms: number): Promise<void> {
    // Subscribe before checking the watermark so output between read and wait is not missed.
    return new Promise((resolve) => {
      let waiters = this.outputWaiters.get(id);
      if (!waiters) { waiters = new Set(); this.outputWaiters.set(id, waiters); }
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        if (!waiters.size) this.outputWaiters.delete(id);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      waiters.add(wake);
      const row = this.registry.get(id);
      const seq = Math.max(row?.latest_seq ?? 0, this.pendingSeq.get(id)?.seq ?? 0);
      if (seq >= fromSeq || !row) wake();
    });
  }

  private attachCount(id: string): number {
    return this.workers.has(id) ? this.attachListeners.get(id)?.size ?? 0 : 0;
  }

  private addListener(id: string, listener: AttachListener): void {
    let set = this.attachListeners.get(id);
    if (!set) {
      set = new Set();
      this.attachListeners.set(id, set);
    }
    const first = set.size === 0;
    set.add(listener);
    if (first) void this.workers.ensureBodySubscribed(id);
  }

  private removeListener(id: string, listener: AttachListener): void {
    const set = this.attachListeners.get(id);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this.attachListeners.delete(id);
      this.workers.maybeUnsubscribeBody(id);
    }
  }

  private forgetTerminalState(id: string): void {
    this.workers.forgetStats(id);
    this.eventOutputAt.delete(id);
    this.wakeOutputWaiters(id);
    this.leases.delete(id);
    this.flushSeq(id);
    for (const listener of this.attachListeners.get(id) ?? []) {
      try {
        listener({ type: "exit", exitCode: null });
      } catch {
        // ignore
      }
    }
    this.attachListeners.delete(id);
  }

  private scopeDenied(id: string, projectRoot: string, source: string): ToolResult {
    const project = normalizePath(projectRoot);
    return failResult(
      ReasonCode.AUTH_SCOPE_DENIED,
      "Terminal is outside this project scope",
      { terminal_id: id },
      undefined,
      { project_root: project.display, project_root_key: project.key, source }
    );
  }

  private denyIfManagedOutOfScope(row: TerminalRow, projectRoot: string): ToolResult | null {
    const project = normalizePath(projectRoot);
    const git = detectGitRoots(project.display);
    if (managedTerminalInScope(row, { key: project.key, gitCommonDir: git.gitCommonDir })) return null;
    return this.scopeDenied(row.id, projectRoot, "termbridge_registry");
  }

  /** Sync path for notifications / lease: managed rows only. */
  private denyIfKnownIdOutOfScope(id: string, projectRoot?: string): ToolResult | null {
    if (!projectRoot || isNativeTerminalId(id)) return null;
    const row = this.registry.get(id);
    if (!row || row.status === TerminalStatus.DELETED) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal");
    return this.denyIfManagedOutOfScope(row, projectRoot);
  }

  private async rejectIfOutOfScope(id: string, projectRoot?: string): Promise<ToolResult | null> {
    if (!projectRoot) return null;
    if (isNativeTerminalId(id)) return this.native.denyIfOutOfScope(id, projectRoot, (nativeId, root, source) => this.scopeDenied(nativeId, root, source));
    const row = this.registry.get(id);
    if (!row || row.status === TerminalStatus.DELETED) return failResult(ReasonCode.NOT_FOUND, "Unknown terminal id");
    return this.denyIfManagedOutOfScope(row, projectRoot);
  }

  private async resolve(input: { id?: string; name?: string; projectRoot: string }): Promise<ToolResult<{ id?: string; terminals?: TerminalSummary[] }>> {
    if (input.id) {
      const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
      if (denied) return denied;
      return okResult({ id: input.id });
    }
    const project = normalizePath(input.projectRoot);
    const natives = await this.native.list(project.display);
    if (input.name) {
      const row = this.registry.findByName(project.key, input.name);
      if (row) return okResult({ id: row.id });
      const native = await this.native.find({ name: input.name, projectRoot: project.display });
      if (native) return okResult({ id: native.id });
      return failResult(
        ReasonCode.NO_MANAGED_TERMINAL,
        "当前项目没有这个名称的 TermBridge 或 Codex 原生终端。短任务请继续用 Codex 内置 exec/shell。",
        { native_terminals: this.native.summaries(natives) },
        unmanagedRecoveries(undefined, input.name),
        { project_root: project.display, project_root_key: project.key, source: "termbridge_registry" }
      );
    }
    const rows = this.registry.listByProject(project.key);
    if (rows.length === 1 && natives.length === 0) return okResult({ id: rows[0]!.id });
    if (rows.length === 0 && natives.length === 1) return okResult({ id: natives[0]!.id });
    if (rows.length + natives.length > 1) {
      return failResult(ReasonCode.MULTIPLE_TERMINALS, "Multiple terminals exist; pass id or name", {
        terminals: rows.map((row) => this.toSummary(row, this.workers.has(row.id))),
        native_terminals: this.native.summaries(natives)
      });
    }
    if (rows.length === 1) return okResult({ id: rows[0]!.id });
    return failResult(
      ReasonCode.NO_MANAGED_TERMINAL,
      "当前项目没有 TermBridge 受管终端，也没有可读取的 Codex 原生标签。短任务请继续用 Codex 内置 exec/shell。",
      { terminals: [], native_terminals: [] },
      unmanagedRecoveries(),
      { project_root: project.display, project_root_key: project.key, source: "termbridge_registry" }
    );
  }

  private toSummary(row: TerminalRow, reachable: boolean): TerminalSummary {
    return {
      id: row.id,
      name: row.name,
      project_root: row.project_root,
      worktree_root: row.worktree_root,
      git_common_dir: row.git_common_dir,
      status: row.status,
      generation: row.generation,
      pid: row.pid,
      worker_pid: row.worker_pid,
      cwd: row.cwd,
      created_at: row.created_at,
      last_output_at: row.last_output_at,
      latest_seq: row.latest_seq,
      reachable,
      exit_code: row.exit_code,
      exit_signal: row.exit_signal ?? null,
      termination_reason: row.termination_reason ?? null,
      output_complete: row.output_complete == null ? null : Boolean(row.output_complete),
      unpersisted_bytes: row.unpersisted_bytes ?? null,
      connectivity: reachable
        ? "CONNECTED"
        : this.workers.isReconnecting(row.id)
          ? "RECONNECTING"
          : "UNREACHABLE"
    };
  }

  /** Recent lifecycle transitions for doctor / ui.status. */
  stateTransitions(limit?: number): StateTransition[] {
    return this.states.recentTransitions(limit);
  }

  connectionDiagnostics(id: string) {
    return this.workers.connectionDiagnostics(id);
  }

  async runCommand(input: { id: string; generation: number; projectRoot: string; clientId?: string; run: CommandRun }): Promise<ToolResult<{ run?: CommandRun }>> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const row = this.registry.get(input.id);
    if (row && !this.workers.has(input.id)) await this.workers.reconnect(row);
    const gate = this.assertWrite(input.id, input.generation, input.clientId);
    if (!gate.ok) return gate;
    try {
      const result = await this.workers.get(input.id)!.worker.call("run", { run: input.run }, 10000);
      const run = result.run ?? undefined;
      return result.ok ? okResult({ run }, "Command accepted") : failResult(reasonCodeOr(result.code, ReasonCode.FEATURE_UNAVAILABLE), result.message ?? "Command runs are unavailable", { run });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failResult(message.includes("unknown method") ? ReasonCode.FEATURE_UNAVAILABLE : ReasonCode.INPUT_UNCONFIRMED, message);
    }
  }

  readWorkerDetails(id: string, method: "diagnostics", timeout = 750): Promise<WorkerDiagnostics | null> {
    return this.workers.readDetails(id, method, timeout);
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
