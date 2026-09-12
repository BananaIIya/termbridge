import { utf8Prefix, jsonTextPrefix } from "../../packages/protocol/text-budget.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { logDirFor, OutputStore, sweepRetention } from "../../packages/output-store/index.js";
import { readTerminalExit } from "../../packages/output-store/exit.js";
import { classifyError, recordDiagnostic, recordThrottled } from "../../packages/diagnostics/index.js";
import { runDirectory, type CommandRun } from "../../packages/command-runs/index.js";
import {
  clampPositiveInt,
  clampReadBytes,
  clampReadLines,
  clampSearchHits,
  compileUserRegex,
  MAX_REGEX_BATCH_CHARS,
  MAX_REGEX_BATCH_LINES,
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
  recordHeartbeatResult,
  stripAnsi,
  TerminalStatus,
  type OutputFormat,
  type TerminalSummary,
  type ExitDetails,
  type ToolResult
} from "../../packages/protocol/index.js";
import { forgetScreenCheckpoint, readScreenCheckpoint } from "../../packages/screen-model/checkpoint.js";
import type { ScreenSnapshot } from "../../packages/protocol/index.js";
import {
  detectGitRoots,
  isPathAllowed,
  listWorkerMetas,
  loadConfig,
  logsRoot,
  normalizePath,
  processExists,
  readWorkerMeta,
  removeWorkerMeta,
  screensRoot,
  workerPipeName,
  type TermBridgeConfig
} from "../../packages/security/index.js";
import { claimPasteCommand } from "../../packages/ipc-client/index.js";
import {
  findNativeTerminalAsync,
  INSPECT_SCROLLBACK_LINES as NATIVE_INSPECT_SCROLLBACK_LINES,
  isNativeTerminalId,
  listNativeTerminalsAsync,
  matchesNativeProject,
  nativeSnapshotAt,
  nativeSnapshotStatus,
  nativeDiscoveryEnabled,
  nativeHistoryLines,
  nativeRecentText,
  nativeScreen,
  nativeSeq,
  nativeToSummary,
  retainNativeHistoryAsync,
  type NativeTerminal
} from "../../packages/native-console/index.js";
import { findTranscriptForNative } from "../../packages/session-transcript/index.js";
import { killProcessTreeIfStarted, processMatchesStart, processStartTime, refreshStartTimes } from "../../packages/process-control/index.js";
import { resolveShell } from "../../packages/terminal-core/index.js";
import { WorkerClient } from "./worker-client.js";
import { killProcessIfAlive, spawnWorkerProcess, waitForWorker } from "./worker-spawn.js";
import { Registry, type TerminalRow } from "./registry.js";
import { TerminalStateMachine, type StateTransition } from "./terminal-state.js";

export type AttachListener = (event: { type: "output" | "exit"; data?: string; seq?: number; exitCode?: number | null; details?: ExitDetails }) => void;

type LiveSession = {
  id: string;
  generation: number;
  worker: WorkerClient;
  workerPid: number;
  workerStartedAt: number | null;
  attachCount: number;
  encoding: string;
  shellKind: string;
  heartbeatMisses: number;
  bodySubscribed: boolean;
};

type Lease = {
  clientId: string;
  until: number;
};

type PendingClaim = {
  token: string;
  name: string;
  projectRoot: string;
  cwd?: string;
  command?: string;
  cols?: number;
  rows?: number;
  createdAt: number;
  expiresAt: number;
  clientId?: string;
  consumed?: boolean;
  inFlight?: boolean;
};

const DEFAULT_LEASE_MS = 15_000;
const MAX_WAIT_MS = 30_000;
const CLAIM_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING_CLAIMS = 16;
const HEARTBEAT_MS = 3000;
const HEARTBEAT_CONCURRENCY = 4;
const READOPT_BATCH = 8;
const SEQ_FLUSH_MS = 200;
const NATIVE_RETAIN_MS = 10_000;

async function nativeRegexHits(
  re: { batch(texts: string[], timeoutMs?: number): Promise<number[]> },
  lines: string[],
  maxHits: number
): Promise<Array<{ line: number; text: string }>> {
  const hits: Array<{ line: number; text: string }> = [];
  for (let offset = 0; offset < lines.length && hits.length < maxHits; ) {
    let end = Math.min(lines.length, offset + MAX_REGEX_BATCH_LINES);
    let chars = 0;
    for (let i = offset; i < end; i += 1) {
      chars += lines[i]!.length;
      if (chars > MAX_REGEX_BATCH_CHARS) {
        end = i > offset ? i : offset + 1;
        break;
      }
    }
    const chunk = lines.slice(offset, end);
    const indexes = await re.batch(chunk);
    for (const index of indexes) {
      hits.push({ line: offset + index + 1, text: chunk[index]! });
      if (hits.length >= maxHits) break;
    }
    offset = end;
  }
  return hits;
}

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

export class SessionManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly attachListeners = new Map<string, Set<AttachListener>>();
  private readonly outputWaiters = new Map<string, Set<() => void>>();
  private readonly leases = new Map<string, Lease>();
  private readonly claims = new Map<string, PendingClaim>();
  private readonly creates = new Map<string, Promise<ToolResult<{ terminal?: TerminalSummary; reused?: boolean }>>>();
  private readonly pendingSeq = new Map<string, { seq: number; timer: NodeJS.Timeout }>();
  private readonly reconnectInFlight = new Map<string, Promise<boolean>>();
  private readonly reconnectStats = new Map<string, { attempts: number; last_error: string | null; last_error_at: number | null; last_connected_at: number | null }>();
  private readonly eventOutputAt = new Map<string, number>();
  private readonly respawning = new Set<string>();
  /** Concurrent creates with distinct names all pass the quota check before any
   *  registry row exists; this reservation keeps the check honest meanwhile. */
  private readonly createSlots = { creating: 0 };
  /** Single writer for terminal lifecycle state: validated, CAS-guarded, logged. */
  private readonly states: TerminalStateMachine;
  private readonly heartbeat: NodeJS.Timeout;
  /** Null wherever native console capture cannot run (everything but Windows). */
  private readonly nativeRetain: NodeJS.Timeout | null;
  private beating = false;

  /** Live config: loadConfig() already caches for 2s, so edits take effect without a daemon restart. */
  private get config(): TermBridgeConfig {
    return loadConfig();
  }

  constructor(private readonly registry: Registry) {
    this.states = new TerminalStateMachine(registry);
    this.heartbeat = setInterval(() => void this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
    if (nativeDiscoveryEnabled()) {
      void retainNativeHistoryAsync();
      this.nativeRetain = setInterval(() => {
        void retainNativeHistoryAsync();
      }, NATIVE_RETAIN_MS);
      this.nativeRetain.unref();
    } else {
      // retainNativeHistoryAsync() returns immediately on macOS and Linux, so the
      // timer would only ever wake the daemon to do nothing.
      this.nativeRetain = null;
    }
  }

  async recover(): Promise<number> {
    this.sweepOrphans();
    let recovered = 0;
    for (const row of this.registry.listActive()) {
      if (await this.reconnect(row)) {
        recovered += 1;
        continue;
      }
      await this.states.synchronized(row.id, async () => {
        if (this.live.has(row.id)) return;
        if (this.workerPidExists(row.id)) this.states.markConnectionLost(row.id);
        else this.reapGoneWorker(row.id, { lost: true });
      });
    }
    return recovered;
  }

  async create(input: {
    name: string;
    projectRoot: string;
    cwd?: string;
    command?: string;
    cols?: number;
    rows?: string | number;
    keepAwake?: boolean;
    clientId?: string;
    env?: Record<string, string>;
  }): Promise<ToolResult<{ terminal?: TerminalSummary; reused?: boolean }>> {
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
    const natives = await listNativeTerminalsAsync(project.display);
    const others = git.gitCommonDir
      ? this.registry.listByGitCommonDir(git.gitCommonDir, project.key)
      : [];
    if (rows.length === 0 && natives.length === 0) {
      return failResult(
        ReasonCode.NO_MANAGED_TERMINAL,
        "当前项目没有 TermBridge 受管终端，也没有可读取的 Codex 原生标签。短任务请继续用 Codex 内置 exec/shell。",
        { terminals: [], native_terminals: [], other_worktrees: others.map((row) => this.toSummary(row, this.live.has(row.id))) },
        unmanagedRecoveries(),
        { project_root: project.display, project_root_key: project.key, source: "termbridge_registry" }
      );
    }
    return okResult({
      terminals: rows.map((row) => this.toSummary(row, this.live.has(row.id))),
      native_terminals: natives.map(nativeToSummary),
      other_worktrees: others.map((row) => this.toSummary(row, this.live.has(row.id)))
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
    if (isNativeTerminalId(resolved.id)) {
      const native = await findNativeTerminalAsync({ id: resolved.id, projectRoot: input.projectRoot, refresh: true });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
      return this.inspectNative(native, input.projectRoot);
    }
    const row = this.registry.get(resolved.id)!;
    if ((row.status === TerminalStatus.RUNNING || row.status === TerminalStatus.DETACHED) && !this.live.has(row.id)) {
      if (!(await this.reconnect(row))) await this.handleConnectionLost(row.id);
    }
    let live = this.live.get(row.id);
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
        const remote = await live.worker.request<{
          latest_seq: number;
          durable_seq?: number;
          persistence_state?: "healthy" | "degraded";
          pending_bytes?: number;
          output_dropped_bytes?: number;
          output_complete?: boolean;
          oldest_seq: number;
          encoding: string;
          shell: string;
          screen: ScreenSnapshot;
          recent_output?: string;
          recent_output_plain: string;
          pid?: number;
          last_output_at?: number | null;
          keep_awake?: boolean;
          cache?: Record<string, unknown>;
        }>("inspect", { scrollback_lines: INSPECT_SCROLLBACK_LINES, include_recent_ansi: false }, 4000);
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
        void this.handleConnectionLost(row.id);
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
    const screenDroppedBytes = Number((screen as { dropped_bytes?: number } | null)?.dropped_bytes ?? 0);
    const cursor = encodeCursor({ terminalId: row.id, generation, nextSeq: (latestSeq || 0) + 1 || 1 });
    const fresh = this.registry.get(row.id) ?? row;
    // Only a successful worker inspect is live. Disk/checkpoint fallback must
    // not report CONNECTED or the caller will treat stale screen as realtime.
    const reachable = usedWorker && Boolean(this.live.get(row.id));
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
      lease: this.leaseInfo(row.id),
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
      const native = await findNativeTerminalAsync({ id: parsed.terminalId, projectRoot: input.projectRoot ?? process.cwd(), refresh: true });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
      return this.readNative(native, input.format ?? "plain", parsed.nextSeq, parsed.byteOffset ?? 0, clampReadBytes(input.maxBytes), clampReadLines(input.maxLines));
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
    const live = this.live.get(row.id);
    if (live) {
      try {
        const remote = await live.worker.request<{
          events?: Array<{ seq: number; ts: number; b64: string }>;
          nextSeq: number;
          nextOffset?: number;
          requiredBytes?: number;
          truncated: boolean;
          gap: boolean;
          oldestSeq: number;
          latestSeq: number;
        }>("read", { from_seq: parsed.nextSeq, from_offset: parsed.byteOffset, max_bytes: maxBytes, max_lines: maxLines }, input.timeoutMs);
        return this.formatRead(row, input.format ?? "plain", {
          events: (remote.events ?? []).map((event) => ({ seq: event.seq, ts: event.ts, bytes: Buffer.from(event.b64, "base64") })),
          nextSeq: remote.nextSeq,
          nextOffset: remote.nextOffset,
          requiredBytes: remote.requiredBytes,
          truncated: remote.truncated,
          gap: remote.gap,
          oldestSeq: remote.oldestSeq,
          latestSeq: remote.latestSeq
        }, { maxBytes, maxLines, fromSeq: parsed.nextSeq, fromOffset: parsed.byteOffset ?? 0 });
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
    return this.formatRead(
      row,
      input.format ?? "plain",
      store.read({ fromSeq: parsed.nextSeq, fromOffset: parsed.byteOffset, maxBytes, maxLines }),
      { maxBytes, maxLines, fromSeq: parsed.nextSeq, fromOffset: parsed.byteOffset ?? 0 }
    );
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
    if (isNativeTerminalId(input.id)) {
      if (input.generation !== 1) {
        return failResult(ReasonCode.GENERATION_MISMATCH, "Native Codex tabs always use generation 1");
      }
      this.registry.audit({
        clientId: input.clientId,
        terminalId: input.id,
        action: "send",
        argumentDigest: digest(input.text),
        resultCode: ReasonCode.NATIVE_TERMINAL_READ_ONLY
      });
      return nativeReadOnlyResult();
    }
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
    const live = this.live.get(input.id);
    live?.worker.notify("send", { text: input.text, submit: Boolean(input.submit) });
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
    const live = this.live.get(input.id)!;
    const cols = Math.max(20, Math.min(400, Math.floor(input.cols)));
    const rows = Math.max(5, Math.min(120, Math.floor(input.rows)));
    try {
      await live.worker.request("resize", { cols, rows });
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
    if (!this.live.has(row.id)) await this.reconnect(row);
    if (input.signal?.aborted) return failResult(ReasonCode.WORKER_UNREACHABLE, "Attach cancelled");
    const live = this.live.get(input.id);
    if (!live) {
      return failResult(
        row.status === TerminalStatus.LOST ? ReasonCode.STALE_REGISTRY : ReasonCode.WORKER_UNREACHABLE,
        "Cannot attach: worker is not live. Recreate the command in a managed terminal.",
        undefined,
        [{ action: "create", tool: "terminal_create", history_recoverable: false, suggested_name: row.name }]
      );
    }
    live.attachCount += 1;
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
      await this.ensureBodySubscribed(input.id);
      const remote = await live.worker.request<{ latest_seq: number; screen_seq?: number; screen: ScreenSnapshot }>("inspect", {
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
          attach_count: live.attachCount
        },
        "Attached"
      );
    } catch (error) {
      // Roll the listener and counter back so a failed attach does not leave
      // phantom state behind.
      cancel();
      if (!input.signal?.aborted) await this.handleConnectionLost(input.id);
      return failResult(
        ReasonCode.WORKER_UNREACHABLE,
        error instanceof Error ? error.message : "Attach failed while inspecting worker"
      );
    } finally {
      input.signal?.removeEventListener("abort", cancel);
    }
  }

  detach(input: { id: string; listener: AttachListener; clientId?: string }): ToolResult {
    if (input.clientId && this.leases.get(input.id)?.clientId === input.clientId) this.leases.delete(input.id);
    const live = this.live.get(input.id);
    this.removeListener(input.id, input.listener);
    if (live && live.attachCount > 0) live.attachCount -= 1;
    if (live && live.attachCount === 0) {
      this.states.markDetached(input.id);
    }
    this.registry.audit({ clientId: input.clientId, terminalId: input.id, action: "detach", resultCode: ReasonCode.OK });
    return okResult({ attach_count: live?.attachCount ?? 0 }, "Detached");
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
    let live = this.live.get(input.id);
    if (!live) {
      // "Not in the live map" is usually a pipe hiccup, not a dead worker. Try the
      // shared reconnect before concluding anything about the terminal's fate.
      const row = this.registry.get(input.id);
      if (row && (row.status === TerminalStatus.RUNNING || row.status === TerminalStatus.DETACHED)) {
        await this.reconnect(row);
        live = this.live.get(input.id);
      }
    }
    if (!live) {
      const row = this.registry.get(input.id);
      const workerAlive = this.workerPidExists(input.id);
      if (row && workerAlive) {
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
      if (row) await this.handleWorkerGone(input.id);
      this.states.markExited(input.id, input.generation, row?.exit_code ?? null, "stop_confirmed_dead");
      return okResult({ exit_code: row?.exit_code ?? null }, "Terminal was not live; marked exited");
    }
    await live.worker.request("stop", { force: Boolean(input.force) });
    if (input.force) {
      await sleep(80);
      await this.shutdownWorker(input.id, input.generation);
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
    const shutdown = await this.shutdownWorker(input.id, input.generation);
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
    if (isNativeTerminalId(input.id)) return nativeReadOnlyResult();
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
    const current = this.leases.get(input.id);
    if (current && current.until > Date.now() && current.clientId !== clientId) {
      return failResult(ReasonCode.CONTROL_CONFLICT, `Write lease held by ${current.clientId}`, {
        holder: current.clientId,
        until: current.until
      });
    }
    const ttl = Math.max(1000, Math.min(60_000, input.ttlMs ?? DEFAULT_LEASE_MS));
    const lease = { clientId, until: Date.now() + ttl };
    this.leases.set(input.id, lease);
    this.registry.audit({ clientId, terminalId: input.id, action: "lease", resultCode: ReasonCode.OK });
    return okResult({ holder: clientId, until: lease.until, ttl_ms: ttl }, "Lease acquired");
  }

  releaseLease(input: { id: string; clientId?: string; projectRoot?: string }): ToolResult {
    const syncDenied = this.denyIfKnownIdOutOfScope(input.id, input.projectRoot);
    if (syncDenied) return syncDenied;
    if (isNativeTerminalId(input.id)) return nativeReadOnlyResult();
    const current = this.leases.get(input.id);
    if (current && input.clientId && current.clientId !== input.clientId && current.until > Date.now()) {
      return failResult(ReasonCode.CONTROL_CONFLICT, "Cannot release another client's lease");
    }
    this.leases.delete(input.id);
    return okResult({}, "Lease released");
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
      if (isNativeTerminalId(found.id)) {
        const native = await findNativeTerminalAsync({ id: found.id, projectRoot: input.projectRoot, refresh: true });
        if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
        // fromSeq 0 = no baseline yet: the first sample becomes the baseline so wait
        // matches only output produced after the call, never the existing screen.
        return this.waitNative(native.id, input, 0);
      }
      const row = this.registry.get(found.id)!;
      return this.wait({ ...input, id: row.id, cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: row.latest_seq + 1 }) });
    }
    if (isNativeTerminalId(resolved.terminalId)) {
      return this.waitNative(resolved.terminalId, input, resolved.nextSeq);
    }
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
    if (isNativeTerminalId(resolved.id)) {
      const native = await findNativeTerminalAsync({ id: resolved.id, projectRoot: input.projectRoot, refresh: true });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
      const lines = nativeHistoryLines(native);
      const maxHits = clampSearchHits(input.maxHits);
      let hits: Array<{ line: number; text: string }>;
      if (input.regex) {
        let re: ReturnType<typeof compileUserRegex>;
        try {
          re = compileUserRegex(input.query);
        } catch (error) {
          return failResult(ReasonCode.INVALID_NAME, error instanceof Error ? error.message : "Invalid regular expression");
        }
        try {
          hits = await nativeRegexHits(re, lines, maxHits);
        } catch (error) {
          return failResult(ReasonCode.SEARCH_FAILED, error instanceof Error ? error.message : "Search failed");
        }
      } else {
        hits = [];
        for (let i = 0; i < lines.length && hits.length < maxHits; i += 1) {
          if (lines[i]!.includes(input.query)) hits.push({ line: i + 1, text: lines[i]! });
        }
      }
      return okResult(
        { hits, count: hits.length, source: "codex_native", transcript: false },
        hits.length ? "Matches found" : "No matches"
      );
    }
    const row = this.registry.get(resolved.id)!;
    if (input.regex) {
      try { compileUserRegex(input.query); }
      catch (error) { return failResult(ReasonCode.INVALID_ARGUMENT, error instanceof Error ? error.message : "Invalid regular expression"); }
    }
    const maxHits = clampSearchHits(input.maxHits);
    const live = this.live.get(row.id);
    if (live) {
      try {
        const remote = await live.worker.request<{ ok?: boolean; hits?: unknown[]; message?: string }>("search", {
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
    if (existing && (existing.status === TerminalStatus.RUNNING || existing.status === TerminalStatus.DETACHED) && this.live.has(existing.id)) {
      return failResult(ReasonCode.NAME_IN_USE, "A managed terminal with this name is already running. Use inspect instead.", {
        terminal: this.toSummary(existing, true),
        history_recoverable: false
      });
    }
    this.sweepClaims();
    for (const [token, claim] of this.claims) {
      if (claim.projectRoot === project.display && claim.name === input.name) this.claims.delete(token);
    }
    while (this.claims.size >= MAX_PENDING_CLAIMS) {
      const oldest = [...this.claims.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0];
      if (!oldest) break;
      this.claims.delete(oldest[0]);
    }
    const token = randomBytes(24).toString("hex");
    const now = Date.now();
    const claim: PendingClaim = {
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
    this.claims.set(token, claim);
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
    this.sweepClaims();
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

  snapshot(): {
    terminals: Array<TerminalSummary & { worker_pid: number | null; lease: { holder: string; until: number } | null }>;
    workers: Array<{ id: string; worker_pid: number; ok: boolean }>;
  } {
    return {
      terminals: this.registry.listAll().map((row) => ({
        ...this.toSummary(row, this.live.has(row.id)),
        worker_pid: row.worker_pid,
        lease: this.leaseInfo(row.id)
      })),
      workers: this.workerHealth()
    };
  }

  disconnectAll(): void {
    this.flushSeqUpdates();
    for (const id of [...this.live.keys()]) this.forgetLive(id);
  }

  async killAllWorkers(): Promise<void> {
    for (const id of [...this.live.keys()]) await this.shutdownWorker(id);
    for (const row of this.registry.listActive()) await this.shutdownWorker(row.id);
  }

  workerHealth(): Array<{ id: string; worker_pid: number; ok: boolean }> {
    return [...this.live.values()].map((live) => ({
      id: live.id,
      worker_pid: live.workerPid,
      ok: processExists(live.workerPid)
    }));
  }

  hasLive(id: string): boolean {
    return this.live.has(id);
  }

  liveIds(): string[] {
    return [...this.live.keys()];
  }

  async disposeAll(): Promise<void> {
    clearInterval(this.heartbeat);
    if (this.nativeRetain) clearInterval(this.nativeRetain);
    this.flushSeqUpdates();
    await this.killAllWorkers();
  }

  sweepLogs(): { deletedSegments: number; deletedDirs: number; bytes: number } {
    this.registry.pruneAudit();
    const live = listWorkerMetas().filter((meta) => processExists(meta.pid));
    const result = sweepRetention({
      maxDiskBytes: this.config.retention.max_disk_mb_total * 1024 * 1024,
      maxAgeMs: this.config.retention.max_age_days * 24 * 60 * 60 * 1000,
      protectDirs: live.map((meta) => logDirFor(meta.id, meta.generation))
    });
    // Checkpoints for EXITED/LOST/DELETED-keep_logs terminals are the inspect
    // fallback. Only drop screen trees that have no terminals row at all.
    sweepScreenCheckpoints(new Set(this.registry.allIds()));
    return result;
  }

  private async createUnlocked(
    input: {
      name: string;
      projectRoot: string;
      cwd?: string;
      command?: string;
      cols?: number;
      rows?: string | number;
      keepAwake?: boolean;
      clientId?: string;
      env?: Record<string, string>;
    },
    project = normalizePath(input.projectRoot)
  ): Promise<ToolResult<{ terminal?: TerminalSummary; reused?: boolean }>> {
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
      if (!this.live.has(existing.id)) await this.reconnect(existing);
      const reused = await this.reuseLive(existing, input.keepAwake);
      if (reused) return reused;
      if (this.workerPidExists(existing.id)) {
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

    if (existing && existing.status !== TerminalStatus.DELETED) {
      try {
        await this.shutdownWorker(existing.id);
        return await this.respawn(existing, cwd.display, input);
      } finally {
        this.createSlots.creating -= 1;
      }
    }

    const cols = clampPositiveInt(input.cols ?? this.config.terminal.default_cols, this.config.terminal.default_cols, 400, 20);
    const rows = clampPositiveInt(input.rows ?? this.config.terminal.default_rows, this.config.terminal.default_rows, 120, 5);
    const id = randomUUID();
    const createdAt = Date.now();
    try {
      const spawned = spawnWorkerProcess({ id, generation: 1, cwd: cwd.display, cols, rows, command: input.command, keepAwake: input.keepAwake, env: input.env });
      let meta;
      try {
        meta = await waitForWorker(id, 20000, 1, spawned.child);
      } catch (error) {
        await this.shutdownWorker(id);
        killProcessIfAlive(spawned.pid, readWorkerMeta(id)?.startedAt ?? null);
        recordDiagnostic("worker_spawn", { id, generation: 1, outcome: "failed", reason: classifyError(error) });
        return failResult(ReasonCode.WORKER_UNREACHABLE, error instanceof Error ? error.message : "Worker failed to start");
      }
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
        created_at: createdAt,
        last_output_at: null,
        exit_code: null,
        latest_seq: 0,
        oldest_seq: 1
      };
      try {
        this.registry.insert(row, input.command ?? null);
      } catch {
        await this.shutdownWorker(id);
        killProcessIfAlive(spawned.pid, meta.startedAt);
        const again = this.registry.findByName(project.key, input.name);
        if (again) {
          if (!this.live.has(again.id)) await this.reconnect(again);
          const reused = await this.reuseLive(again, input.keepAwake);
          if (reused) return reused;
        }
        return failResult(ReasonCode.NAME_IN_USE, "A managed terminal with this name already exists");
      }
      await this.adoptWorker(row, meta.pipe, meta.pid, meta.encoding, meta.shellKind, meta.startedAt);
      this.registry.audit({ clientId: input.clientId, terminalId: id, action: "create", resultCode: ReasonCode.OK });
      return okResult({ terminal: this.toSummary(row, true), reused: false }, "Terminal created");
    } finally {
      this.createSlots.creating -= 1;
    }
  }

  private formatRead(
    row: TerminalRow,
    format: OutputFormat,
    slice: { events: Array<{ seq: number; ts: number; bytes: Buffer }>; nextSeq: number; nextOffset?: number; requiredBytes?: number; truncated: boolean; gap: boolean; oldestSeq: number; latestSeq: number },
    limits: { maxBytes: number; maxLines: number; fromSeq: number; fromOffset: number }
  ): ToolResult<Record<string, unknown>> {
    if (slice.gap) {
      return failResult(ReasonCode.OUTPUT_GAP, "Requested cursor is older than retained output", {
        oldest_available_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.oldestSeq }),
        next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.oldestSeq }),
        generation: row.generation,
        oldest_seq: slice.oldestSeq,
        latest_seq: slice.latestSeq
      });
    }
    if (slice.requiredBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next UTF-8 character", {
      required_bytes: slice.requiredBytes,
      next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.nextSeq, byteOffset: slice.nextOffset })
    });
    const raw = Buffer.concat(slice.events.map((event) => event.bytes)).toString("utf8");
    let content = raw;
    if (format === "plain") content = stripAnsi(raw);
    if (format === "screen") {
      const snap = readScreenCheckpoint(row.id, row.generation);
      content = snap ? snap.visible.join("\n") : stripAnsi(raw);
      if (Buffer.byteLength(content) > limits.maxBytes || content.split("\n").length > limits.maxLines) {
        return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "Screen snapshot exceeds the requested budget; increase the limits or read plain output with pagination", {
          required_bytes: Buffer.byteLength(content), required_lines: content.split("\n").length,
          next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: limits.fromSeq, byteOffset: limits.fromOffset })
        });
      }
    }
    if (format === "events") {
      const events: Array<{ seq: number; ts: number; text: string }> = [];
      for (const event of slice.events) {
        const rawText = event.bytes.toString("utf8");
        const envelope = Buffer.byteLength(JSON.stringify([...events, { seq: event.seq, ts: event.ts, text: "" }]));
        const prefix = jsonTextPrefix(rawText, Math.max(0, limits.maxBytes - envelope));
        if (envelope > limits.maxBytes || prefix.length < rawText.length) {
          if (!prefix && !events.length) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next event and its metadata", {
            required_bytes: Buffer.byteLength(JSON.stringify([{ seq: event.seq, ts: event.ts, text: [...rawText][0] ?? "" }])),
            next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: limits.fromSeq, byteOffset: limits.fromOffset })
          });
          if (prefix) events.push({ seq: event.seq, ts: event.ts, text: prefix });
          slice = { ...slice, truncated: true, nextSeq: event.seq,
            nextOffset: (event.seq === limits.fromSeq ? limits.fromOffset : 0) + Buffer.byteLength(prefix) };
          break;
        }
        events.push({ seq: event.seq, ts: event.ts, text: rawText });
      }
      content = JSON.stringify(events);
      if (Buffer.byteLength(content) > limits.maxBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold an empty events array", { required_bytes: 2 });
    }
    return okResult({
      content,
      format,
      truncated: slice.truncated,
      next_cursor: encodeCursor({ terminalId: row.id, generation: row.generation, nextSeq: slice.nextSeq, byteOffset: slice.nextOffset }),
      generation: row.generation,
      latest_seq: slice.latestSeq,
      oldest_seq: slice.oldestSeq
    });
  }

  private async writeLive(id: string, text: string, submit: boolean): Promise<void> {
    const live = this.live.get(id);
    if (!live) throw new Error("worker is not attached");
    let result: { ok?: boolean; message?: string };
    try {
      result = await live.worker.request("send", { text, submit });
    } catch {
      // Lost acknowledgements cannot distinguish an unexecuted input from one
      // already delivered to the PTY. Reconnect for future calls, never replay.
      void this.handleConnectionLost(id);
      throw Object.assign(new Error("Input may have executed; acknowledgement was lost. Inspect output before retrying."), { code: ReasonCode.INPUT_UNCONFIRMED });
    }
    if (result.ok === false) throw new Error(result.message || "Worker rejected input");
  }

  releaseClient(clientId: string): void {
    for (const [id, lease] of this.leases) {
      if (lease.clientId === clientId) this.leases.delete(id);
    }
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
    if (!this.live.has(id)) return failResult(ReasonCode.WORKER_UNREACHABLE, "Cannot write: worker is not attached");
    if (options?.skipLease) return okResult({});
    const client = clientId || "anon";
    const current = this.leases.get(id);
    if (current && current.until > Date.now() && current.clientId !== client) {
      return failResult(ReasonCode.CONTROL_CONFLICT, `Write lease held by ${current.clientId} until ${new Date(current.until).toISOString()}`, {
        holder: current.clientId,
        until: current.until
      });
    }
    this.leases.set(id, { clientId: client, until: Date.now() + DEFAULT_LEASE_MS });
    return okResult({});
  }

  private sweepClaims(): void {
    const now = Date.now();
    for (const [token, claim] of this.claims) {
      if (claim.expiresAt <= now) this.claims.delete(token);
    }
  }

  private leaseInfo(id: string): { holder: string; until: number } | null {
    const lease = this.leases.get(id);
    if (!lease || lease.until <= Date.now()) return null;
    return { holder: lease.clientId, until: lease.until };
  }

  /** Reuse used to return before spawn, so keep_awake never reached the worker.
   *  Null means the worker is gone and the caller should spawn.
   *
   *  An undefined keepAwake leaves the worker's assertion exactly as it is: a
   *  caller that reuses a terminal just to get a handle must not silently drop
   *  the assertion someone else asked for. */
  private async reuseLive(
    row: TerminalRow,
    keepAwake: boolean | undefined
  ): Promise<ToolResult<{ terminal?: TerminalSummary; reused?: boolean }> | null> {
    if (!this.live.has(row.id)) return null;
    if (keepAwake !== undefined) {
      try {
        await this.live.get(row.id)!.worker.request("set_keep_awake", { keep_awake: keepAwake });
      } catch {
        await this.handleConnectionLost(row.id);
      }
    }
    if (!this.live.has(row.id)) return null;
    return okResult(
      { terminal: this.toSummary(this.registry.get(row.id) ?? row, true), reused: true },
      "Reusing running terminal with the same name"
    );
  }

  private async respawn(
    existing: TerminalRow,
    cwd: string,
    input: { command?: string; cols?: number; rows?: string | number; keepAwake?: boolean; clientId?: string; env?: Record<string, string> }
  ): Promise<ToolResult<{ terminal?: TerminalSummary; reused?: boolean }>> {
    const shellDenied = this.rejectIfShellDisallowed();
    if (shellDenied) return shellDenied;
    const cols = clampPositiveInt(input.cols ?? this.config.terminal.default_cols, this.config.terminal.default_cols, 400, 20);
    const rows = clampPositiveInt(input.rows ?? this.config.terminal.default_rows, this.config.terminal.default_rows, 120, 5);
    const generation = existing.generation + 1;
    this.respawning.add(existing.id);
    let meta;
    try {
      const spawned = spawnWorkerProcess({ id: existing.id, generation, cwd, cols, rows, command: input.command, keepAwake: input.keepAwake, env: input.env });
      try {
        meta = await waitForWorker(existing.id, 20000, generation, spawned.child);
      } catch (error) {
        await this.shutdownWorker(existing.id);
        killProcessIfAlive(spawned.pid, readWorkerMeta(existing.id)?.startedAt ?? null);
        recordDiagnostic("worker_spawn", { id: existing.id, generation, outcome: "failed", reason: classifyError(error) });
        return failResult(ReasonCode.WORKER_UNREACHABLE, error instanceof Error ? error.message : "Worker failed to start");
      }
    } finally {
      this.respawning.delete(existing.id);
    }
    try {
    this.registry.transaction(() => {
    this.registry.update(existing.id, {
      status: TerminalStatus.RUNNING,
      generation,
      shell: meta.shellKind,
      pid: meta.ptyPid,
      pid_started_at: meta.ptyStartedAt,
      worker_pid: meta.pid,
      cwd,
      exit_code: null,
      exit_signal: null,
      termination_reason: null,
      output_complete: null,
      unpersisted_bytes: null,
      latest_seq: 0,
      oldest_seq: 1
    });
    // Respawn is the sanctioned EXITED/LOST → RUNNING path (new generation).
    this.registry.insertGeneration(existing.id, generation, input.command ?? null);
    });
    } catch (error) {
      killProcessIfAlive(meta.pid, meta.startedAt);
      throw error;
    }
    this.states.markRespawned(existing.id);
    const row = this.registry.get(existing.id)!;
    await this.adoptWorker(row, meta.pipe, meta.pid, meta.encoding, meta.shellKind, meta.startedAt);
    this.registry.audit({ clientId: input.clientId, terminalId: existing.id, action: "respawn", resultCode: ReasonCode.OK });
    return okResult({ terminal: this.toSummary(row, true), reused: false }, "Terminal recreated with a new generation");
  }

  private async reconnect(row: TerminalRow): Promise<boolean> {
    // Concurrent callers (socket loss, inspect, heartbeat, readopt) must share one
    // reconnect: returning false to the losers made them write DETACHED / fail the
    // call while the winner was re-adopting the same worker.
    const existing = this.reconnectInFlight.get(row.id);
    if (existing) return existing;
    const run = this.reconnectWorker(row).finally(() => {
      if (this.reconnectInFlight.get(row.id) === run) this.reconnectInFlight.delete(row.id);
    });
    this.reconnectInFlight.set(row.id, run);
    return run;
  }

  private async reconnectWorker(row: TerminalRow): Promise<boolean> {
    const stats = this.reconnectStats.get(row.id) ?? { attempts: 0, last_error: null, last_error_at: null, last_connected_at: null };
    stats.attempts++;
    this.reconnectStats.set(row.id, stats);
    // Which precondition refused matters more than the refusal itself: a pid that
    // is gone is a dead worker, a generation mismatch is a stale meta file, and a
    // handshake that throws is a worker that is alive but not answering.
    const refuse = (reason: string): boolean => {
      recordThrottled(`reconnect:${row.id}:${reason}`, 30_000, "reconnect", {
        id: row.id,
        generation: row.generation,
        outcome: "refused",
        reason,
        attempts: stats.attempts
      });
      return false;
    };
    const meta = readWorkerMeta(row.id);
    if (!meta) return refuse("no_meta");
    if (meta.generation !== row.generation) return refuse("generation_mismatch");
    if (meta.pipe !== workerPipeName(row.id, row.generation)) return refuse("pipe_mismatch");
    if (!processExists(meta.pid)) return refuse("pid_gone");
    if (!processMatchesStart(meta.pid, meta.startedAt)) return refuse("identity_mismatch");
    try {
      await this.adoptWorker(row, meta.pipe, meta.pid, meta.encoding, meta.shellKind, meta.startedAt);
      this.states.markReadopted(row.id, { worker_pid: meta.pid, pid: meta.ptyPid });
      stats.last_connected_at = Date.now();
      recordDiagnostic("reconnect", { id: row.id, generation: row.generation, outcome: "readopted", attempts: stats.attempts });
      return true;
    } catch (error) {
      stats.last_error = error instanceof Error ? error.message : String(error);
      stats.last_error_at = Date.now();
      recordThrottled(`reconnect:${row.id}:failed`, 30_000, "reconnect", {
        id: row.id,
        generation: row.generation,
        outcome: "failed",
        reason: classifyError(error),
        attempts: stats.attempts
      });
      return false;
    }
  }

  private async adoptWorker(
    row: TerminalRow,
    pipe: string,
    workerPid: number,
    encoding: string,
    shellKind: string,
    workerStartedAt: number | null = null
  ): Promise<void> {
    const worker = new WorkerClient(pipe);
    try {
      await worker.connect(3000);
      const identity = await worker.request<{ generation?: number; pid?: number }>("ping", {}, 2500);
      if (identity.generation !== undefined && identity.generation !== row.generation) {
        throw new Error(`worker generation mismatch: expected ${row.generation}, found ${identity.generation}`);
      }
      if (identity.pid !== undefined && identity.pid !== workerPid) {
        throw new Error("worker pid mismatch during handshake");
      }
      worker.onNotification = (note) => {
        const live = this.live.get(row.id);
        if (!live || live.worker !== worker) return;
        // Ignore notifications from a worker of a previous generation (e.g. a delayed
        // exit that would otherwise mark a respawned terminal as EXITED).
        const noteGeneration = Number(note.params?.generation ?? 0);
        if (noteGeneration && noteGeneration !== live.generation) return;
        if (note.method === "terminal.output") {
          const seq = Number(note.params?.seq ?? 0);
          for (const listener of this.attachListeners.get(row.id) ?? []) {
            listener({ type: "output", data: String(note.params?.data ?? ""), seq });
          }
          this.noteOutput(row.id, seq);
        }
        if (note.method === "terminal.seq") {
          this.noteOutput(row.id, Number(note.params?.seq ?? 0));
        }
        if (note.method === "terminal.run") {
          const run = note.params?.run as CommandRun | undefined;
          if (run?.terminal_id === row.id && run.generation === row.generation) this.registry.activity.updateRun(run);
        }
        if (note.method === "terminal.exit") {
          this.flushSeq(row.id);
          const params = note.params ?? {};
          const exitCode = typeof params.exit_code === "number" && Number.isInteger(params.exit_code) ? params.exit_code : null;
          const exitSignal = typeof params.exit_signal === "number" && Number.isInteger(params.exit_signal) && params.exit_signal > 0 ? params.exit_signal : null;
          const reason = params.termination_reason;
          const details: ExitDetails = {
            exit_signal: exitSignal,
            termination_reason: reason === "exit" || reason === "signal" || reason === "force_stop" || reason === "shutdown" ? reason : exitSignal ? "signal" : exitCode === null ? "unknown" : "exit",
            output_complete: typeof params.output_complete === "boolean" ? params.output_complete : null,
            unpersisted_bytes: typeof params.unpersisted_bytes === "number" && Number.isSafeInteger(params.unpersisted_bytes) && params.unpersisted_bytes >= 0 ? params.unpersisted_bytes : null
          };
          this.states.markExited(row.id, row.generation, exitCode, "worker_exit", details);
          for (const listener of this.attachListeners.get(row.id) ?? []) {
            listener({ type: "exit", exitCode, details });
          }
          this.forgetLive(row.id);
        }
      };
      worker.onClose = () => {
        if (this.live.get(row.id)?.worker === worker) {
          void this.handleConnectionLost(row.id);
        }
      };
      this.live.get(row.id)?.worker.close();
      this.live.set(row.id, {
        id: row.id,
        generation: row.generation,
        worker,
        workerPid,
        workerStartedAt,
        attachCount: this.attachListeners.get(row.id)?.size ?? 0,
        encoding,
        shellKind,
        heartbeatMisses: 0,
        bodySubscribed: false
      });
      if ((this.attachListeners.get(row.id)?.size ?? 0) > 0) this.ensureBodySubscribed(row.id);
      // Output can precede the initial connection or arrive during its handshake.
      // Read the watermark after installing notification handlers to close that gap.
      const watermark = await worker.request<{ durable_seq?: number }>("ping", {}, 2500);
      if (watermark.durable_seq) this.noteOutput(row.id, watermark.durable_seq);
    } catch (error) {
      // Includes both handshake pings, and failures after tentative publication.
      if (this.live.get(row.id)?.worker === worker) this.forgetLive(row.id);
      else worker.close();
      throw error;
    }
  }

  /** PID exists. Identity mismatches are reconnect refusals, not proof of death. */
  private workerPidExists(id: string): boolean {
    const live = this.live.get(id);
    const meta = readWorkerMeta(id);
    const row = this.registry.get(id);
    const pid = live?.workerPid ?? meta?.pid ?? row?.worker_pid ?? null;
    return Boolean(pid && processExists(pid));
  }

  /**
   * The daemon lost its IPC connection to a worker. One lost pipe is not proof the
   * worker died: reconnect while it is alive and keep the terminal recoverable
   * instead of killing the PTY (P0 invariant: no terminal dies from IPC jitter).
   * Serialized per terminal through the state machine so a concurrent stop,
   * heartbeat or readopt cannot interleave its status writes with ours.
   */
  private async handleConnectionLost(id: string): Promise<void> {
    return this.states.synchronized(id, async () => {
      this.forgetLive(id);
      const row = this.registry.get(id);
      if (!row || row.status === TerminalStatus.EXITED || row.status === TerminalStatus.DELETED) return;
      if (this.workerPidExists(id)) {
        if (await this.reconnect(row)) return;
        this.states.markConnectionLost(id);
        return;
      }
      // Already holding the per-terminal lock; reap here instead of re-entering.
      this.reapGoneWorker(id, { lost: true });
    });
  }

  private async handleWorkerGone(id: string, options?: { lost?: boolean }): Promise<void> {
    return this.states.synchronized(id, async () => {
      this.reapGoneWorker(id, options);
    });
  }

  /** Caller must already hold the per-terminal state lock. */
  private reapGoneWorker(id: string, options?: { lost?: boolean }): void {
    const row = this.registry.get(id);
    const meta = readWorkerMeta(id);
    this.forgetLive(id);
    // Kills must pass the PID + start-time identity check so a reused PID can never
    // make us terminate an unrelated process.
    if (row?.pid) killProcessTreeIfStarted(row.pid, row.pid_started_at);
    if (meta?.pid) killProcessTreeIfStarted(meta.pid, meta.startedAt);
    if (meta?.ptyPid) killProcessTreeIfStarted(meta.ptyPid, meta.ptyStartedAt);
    removeWorkerMeta(id);
    if (options?.lost && row && row.status !== TerminalStatus.EXITED && row.status !== TerminalStatus.DELETED) {
      const completion = readTerminalExit(id, row.generation);
      if (completion) this.states.markExited(id, row.generation, completion.exit_code, "worker_exit", completion);
      else this.states.markLost(id);
      // `lost` means the shell never announced an exit: either it left a completion
      // file the daemon had not read yet, or the worker died without writing one.
      recordDiagnostic("worker_lost", {
        id,
        generation: row.generation,
        outcome: completion ? "exited_late" : "lost",
        status_before: row.status,
        had_meta: Boolean(meta),
        exit_code: completion?.exit_code ?? null,
        termination_reason: completion?.termination_reason ?? null,
        output_complete: completion?.output_complete ?? null
      });
    }
  }

  private async shutdownWorker(id: string, expectedGeneration?: number): Promise<{ shutdown_forced: boolean; output_complete: boolean | null }> {
    const live = this.live.get(id);
    const meta = readWorkerMeta(id);
    const row = this.registry.get(id);
    if (expectedGeneration !== undefined && row?.generation !== expectedGeneration) throw new Error("Shutdown targeted an old generation");
    try {
      if (live) await live.worker.request("shutdown", {}, 2000);
    } catch {
      // ignore
    }
    const pid = live?.workerPid ?? meta?.pid;
    const startedAt = live?.workerStartedAt ?? meta?.startedAt ?? null;
    const stillOwned = (candidate: number | null | undefined, identity: number | null | undefined): boolean => {
      if (!candidate || !processExists(candidate)) return false;
      const actual = processStartTime(candidate, { fresh: true });
      // An unreadable identity is not evidence that the process exited.
      return identity == null || actual == null || actual === identity;
    };
    if (live && pid) {
      // Worker shutdown ACKs first, then waits 100ms + up to 1500ms for
      // finalizeExit (checkpoint, journal, exit file) before process.exit.
      // In-flight PTY work is drained before that. 1800ms sat on 200+100+1500
      // and mis-classified a still-finalizing worker as shutdown_forced.
      const deadline = Date.now() + 3500;
      while (processExists(pid) && Date.now() < deadline) await sleep(25);
    }
    const forced = stillOwned(pid, startedAt);
    if (pid) killProcessTreeIfStarted(pid, startedAt);
    if (row?.pid) killProcessTreeIfStarted(row.pid, row.pid_started_at);
    if (meta?.ptyPid) killProcessTreeIfStarted(meta.ptyPid, meta.ptyStartedAt);
    const targets = [[pid, startedAt], [row?.pid, row?.pid_started_at], [meta?.ptyPid, meta?.ptyStartedAt]] as const;
    const deadline = Date.now() + 1500;
    while (targets.some(([p, time]) => stillOwned(p, time)) && Date.now() < deadline) await sleep(25);
    if (targets.some(([p, time]) => stillOwned(p, time))) {
      throw new Error("Shutdown could not confirm process exit; terminal metadata and logs were preserved");
    }
    const completion = row ? readTerminalExit(id, row.generation) : null;
    const outputComplete = forced ? null : completion?.output_complete ?? null;
    recordDiagnostic("worker_shutdown", { id, generation: row?.generation, forced, output_complete: outputComplete });
    this.forgetLive(id);
    removeWorkerMeta(id);
    return { shutdown_forced: forced, output_complete: outputComplete };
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

  private addListener(id: string, listener: AttachListener): void {
    let set = this.attachListeners.get(id);
    if (!set) {
      set = new Set();
      this.attachListeners.set(id, set);
    }
    const first = set.size === 0;
    set.add(listener);
    if (first) this.ensureBodySubscribed(id);
  }

  private removeListener(id: string, listener: AttachListener): void {
    const set = this.attachListeners.get(id);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this.attachListeners.delete(id);
      this.maybeUnsubscribeBody(id);
    }
  }

  private readonly subscribeWaiters = new Map<string, Promise<void>>();

  /** Only forward full output frames from the worker while someone is listening. */
  private ensureBodySubscribed(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live || live.bodySubscribed) return Promise.resolve();
    const existing = this.subscribeWaiters.get(id);
    if (existing) return existing;
    const pending = (async () => {
      try {
        await live.worker.request("subscribe");
        if (this.live.get(id) !== live) return;
        if ((this.attachListeners.get(id)?.size ?? 0) > 0) live.bodySubscribed = true;
        else {
          live.bodySubscribed = false;
          live.worker.notify("unsubscribe");
        }
      } catch {
        if (this.live.get(id) === live) live.bodySubscribed = false;
      } finally {
        this.subscribeWaiters.delete(id);
      }
    })();
    this.subscribeWaiters.set(id, pending);
    return pending;
  }

  private maybeUnsubscribeBody(id: string): void {
    const live = this.live.get(id);
    if (!live || !live.bodySubscribed) return;
    if ((this.attachListeners.get(id)?.size ?? 0) > 0) return;
    live.bodySubscribed = false;
    live.worker.notify("unsubscribe");
  }

  private forgetLive(id: string): void {
    this.wakeOutputWaiters(id);
    const live = this.live.get(id);
    if (live) {
      live.worker.onClose = null;
      live.worker.onNotification = null;
      live.worker.close();
    }
    this.live.delete(id);
    this.subscribeWaiters.delete(id);
    this.flushSeq(id);
  }

  private forgetTerminalState(id: string): void {
    this.reconnectStats.delete(id);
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

  private async beat(): Promise<void> {
    if (this.beating) return;
    this.beating = true;
    try {
      const lives = [...this.live.values()];
      // macOS has no /proc, so each beatOne liveness check would otherwise spawn
      // its own `ps`. One process-table read warms them all; pids still inside
      // the cache window are skipped, so a warm round costs nothing.
      refreshStartTimes(lives.map((live) => live.workerPid));
      for (let i = 0; i < lives.length; i += HEARTBEAT_CONCURRENCY) {
        const chunk = lives.slice(i, i + HEARTBEAT_CONCURRENCY);
        await Promise.all(chunk.map((live) => this.beatOne(live)));
      }
      await this.readoptPending();
    } finally {
      this.beating = false;
    }
  }

  private async beatOne(live: LiveSession): Promise<void> {
    if (!processMatchesStart(live.workerPid, live.workerStartedAt)) {
      await this.handleWorkerGone(live.id, { lost: true });
      return;
    }
    try {
      await live.worker.request("ping", {}, 1500);
      live.heartbeatMisses = 0;
    } catch {
      const result = recordHeartbeatResult(live.heartbeatMisses, false);
      live.heartbeatMisses = result.misses;
      if (result.declareLost) {
        // Repeated misses still do not justify a kill on their own: drop the session
        // and let handleConnectionLost decide based on real process liveness.
        await this.handleConnectionLost(live.id);
      }
    }
  }

  /**
   * Workers we lost contact with (pipe hiccup, daemon was busy, worker event loop
   * stalled) stay DETACHED and are re-adopted here until they are proven dead.
   */
  private async readoptPending(): Promise<void> {
    const candidates = this.registry
      .listActive()
      .filter((row) => row.status !== TerminalStatus.CREATING && !this.live.has(row.id) && !this.respawning.has(row.id))
      .slice(0, READOPT_BATCH);
    for (const row of candidates) {
      if (this.live.has(row.id)) continue;
      if (!this.workerPidExists(row.id)) {
        await this.handleWorkerGone(row.id, { lost: true });
        continue;
      }
      await this.reconnect(row);
    }
  }

  private sweepOrphans(): void {
    const active = this.registry.listActive();
    // An empty registry after a reset/corruption must not massacre live workers.
    if (active.length === 0) return;
    const known = new Set(active.map((row) => row.id));
    for (const meta of listWorkerMetas()) {
      if (known.has(meta.id)) continue;
      killProcessTreeIfStarted(meta.pid, meta.startedAt);
      if (meta.ptyPid) killProcessTreeIfStarted(meta.ptyPid, meta.ptyStartedAt);
      removeWorkerMeta(meta.id);
    }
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

  private denyIfNativeOutOfScope(native: NativeTerminal, projectRoot: string): ToolResult | null {
    if (matchesNativeProject(native, projectRoot)) return null;
    return this.scopeDenied(native.id, projectRoot, "codex_native");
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
    if (isNativeTerminalId(id)) {
      const native = await findNativeTerminalAsync({ id });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Unknown native terminal id");
      return this.denyIfNativeOutOfScope(native, projectRoot);
    }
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
    const natives = await listNativeTerminalsAsync(project.display);
    if (input.name) {
      const row = this.registry.findByName(project.key, input.name);
      if (row) return okResult({ id: row.id });
      const native = await findNativeTerminalAsync({ name: input.name, projectRoot: project.display });
      if (native) return okResult({ id: native.id });
      return failResult(
        ReasonCode.NO_MANAGED_TERMINAL,
        "当前项目没有这个名称的 TermBridge 或 Codex 原生终端。短任务请继续用 Codex 内置 exec/shell。",
        { native_terminals: natives.map(nativeToSummary) },
        unmanagedRecoveries(undefined, input.name),
        { project_root: project.display, project_root_key: project.key, source: "termbridge_registry" }
      );
    }
    const rows = this.registry.listByProject(project.key);
    if (rows.length === 1 && natives.length === 0) return okResult({ id: rows[0]!.id });
    if (rows.length === 0 && natives.length === 1) return okResult({ id: natives[0]!.id });
    if (rows.length + natives.length > 1) {
      return failResult(ReasonCode.MULTIPLE_TERMINALS, "Multiple terminals exist; pass id or name", {
        terminals: rows.map((row) => this.toSummary(row, this.live.has(row.id))),
        native_terminals: natives.map(nativeToSummary)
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

  private async waitNative(
    id: string,
    input: { projectRoot: string; pattern?: string; regex?: boolean; timeoutMs?: number },
    fromSeq = 0
  ): Promise<ToolResult<Record<string, unknown>>> {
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
    const deadline = Date.now() + timeout;
    let last = "";
    // fromSeq 0 means "take the current screen as the baseline"; patterns only match
    // on screens that changed after that baseline.
    let baseline = fromSeq > 0 ? fromSeq : 0;
    while (Date.now() <= deadline) {
      const native = await findNativeTerminalAsync({ id, projectRoot: input.projectRoot, refresh: true });
      if (!native) return failResult(ReasonCode.NOT_FOUND, "Codex native terminal is no longer running");
      last = native.screen_text;
      const seq = nativeSeq(native);
      if (!baseline) baseline = seq;
      const changed = seq !== baseline;
      if (changed && (!matcher || await matcher(last))) {
        return okResult({
          matched: true,
          reason: matcher ? "pattern" : "output",
          content: last.slice(-4000),
          next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq }),
          source: "codex_native"
        });
      }
      await sleep(500);
    }
    return failResult(ReasonCode.WAIT_TIMEOUT, "Timed out waiting for native terminal output", {
      content: last.slice(-4000),
      source: "codex_native"
    });
  }

  private inspectNative(native: NativeTerminal, projectRoot: string): ToolResult<Record<string, unknown>> {
    const seq = nativeSeq(native);
    const transcript = findTranscriptForNative({
      projectRoot,
      name: native.name,
      childName: native.child_name,
      cwd: native.cwd,
      screenText: native.screen_text
    });
    const recent = nativeRecentText(native);
    const scrollbackLines = native.scrollback.length;
    const truncated = native.scrollback_truncated || scrollbackLines > NATIVE_INSPECT_SCROLLBACK_LINES;
    return okResult({
      terminal: nativeToSummary(native),
      screen: nativeScreen(native),
      recent_output: recent,
      recent_output_plain: recent,
      generation: 1,
      latest_seq: seq,
      oldest_seq: 1,
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq }),
      encoding: "utf-16",
      shell: native.shell,
      source: "codex_native",
      native_read_only: true,
      capabilities: { read: true, write: false, lease: false, stop: false },
      history_recoverable: scrollbackLines > 0,
      scrollback_lines: scrollbackLines,
      scrollback_truncated: truncated,
      last_command: native.child_name,
      transcript: null,
      transcript_candidate: transcript
        ? {
            source: transcript.source,
            association: "unverified_cwd_match",
            session_id: transcript.session_id,
            title: transcript.title,
            cwd: transcript.cwd,
            updated_at: transcript.updated_at,
            turn_count: transcript.turn_count,
            truncated: transcript.truncated,
            path: transcript.path
          }
        : null,
      message: scrollbackLines
          ? `Live Codex native tab. Off-screen history is in screen.scrollback and recent_output (${scrollbackLines} line(s)${truncated ? ", truncated" : ""}).`
          : "Live Codex native tab. Only the current screen is available; the console buffer has no extra scrollback yet."
    });
  }

  private readNative(native: NativeTerminal, format: OutputFormat, fromSeq: number, offset = 0, maxBytes = DEFAULT_READ_BYTES, maxLines = DEFAULT_READ_LINES): ToolResult<Record<string, unknown>> {
    const seq = nativeSeq(native);
    if (offset && fromSeq !== seq) return failResult(ReasonCode.OUTPUT_GAP, "Native snapshot changed during pagination; inspect and read the new snapshot", {
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq === 1 ? 2 : 1 })
    });
    const full = format === "screen" ? nativeHistoryLines(native).join("\n") : nativeRecentText(native);
    const bytes = Buffer.from(full);
    if (offset > bytes.length || (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80)) return failResult(ReasonCode.INVALID_CURSOR, "Invalid native snapshot offset");
    const unchanged = fromSeq === seq && offset === 0;
    const remaining = unchanged ? "" : bytes.subarray(offset).toString("utf8");
    let page = utf8Prefix(remaining, maxBytes, maxLines);
    const event = (text: string) => JSON.stringify([{ seq, ts: nativeSnapshotAt(), text }]);
    if (format === "events") page = jsonTextPrefix(page, Math.max(0, maxBytes - Buffer.byteLength(event(""))));
    if (remaining && !page) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next character and format metadata", { next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: fromSeq, byteOffset: offset }), required_bytes: format === "events" ? Buffer.byteLength(event([...remaining][0]!)) : Buffer.byteLength([...remaining][0]!) });
    const more = Buffer.byteLength(page) < Buffer.byteLength(remaining);
    const content = format === "events" ? (page ? event(page) : "[]") : page;
    if (Buffer.byteLength(content) > maxBytes) return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold an empty events array", { required_bytes: 2 });
    return okResult({
      content, format,
      truncated: more || native.scrollback_truncated || (format !== "screen" && native.screen_text.trimEnd().length > full.length),
      next_cursor: encodeCursor({ terminalId: native.id, generation: 1, nextSeq: seq, byteOffset: more ? offset + Buffer.byteLength(page) : 0 }),
      generation: 1, latest_seq: seq, oldest_seq: 1, source: "codex_native", snapshot: nativeSnapshotStatus()
    }, unchanged ? "No new output" : "ok");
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
        : this.reconnectInFlight.has(row.id)
          ? "RECONNECTING"
          : "UNREACHABLE"
    };
  }

  /** Recent lifecycle transitions for doctor / ui.status. */
  stateTransitions(limit?: number): StateTransition[] {
    return this.states.recentTransitions(limit);
  }

  connectionDiagnostics(id: string) {
    return this.reconnectStats.get(id) ?? { attempts: 0, last_error: null, last_error_at: null, last_connected_at: null };
  }

  async runCommand(input: { id: string; generation: number; projectRoot: string; clientId?: string; run: CommandRun }): Promise<ToolResult<{ run?: CommandRun }>> {
    const denied = await this.rejectIfOutOfScope(input.id, input.projectRoot);
    if (denied) return denied;
    const row = this.registry.get(input.id);
    if (row && !this.live.has(input.id)) await this.reconnect(row);
    const gate = this.assertWrite(input.id, input.generation, input.clientId);
    if (!gate.ok) return gate;
    try {
      const result = await this.live.get(input.id)!.worker.request<{ ok: boolean; code?: string; message?: string; run?: CommandRun }>("run", { run: input.run }, 10000);
      return result.ok ? okResult({ run: result.run }, "Command accepted") : failResult((result.code ?? ReasonCode.FEATURE_UNAVAILABLE) as typeof ReasonCode.RUN_BUSY, result.message ?? "Command runs are unavailable", { run: result.run });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failResult(message.includes("unknown method") ? ReasonCode.FEATURE_UNAVAILABLE : ReasonCode.INPUT_UNCONFIRMED, message);
    }
  }

  async readWorkerDetails(id: string, method: "run.get" | "diagnostics", params: Record<string, unknown> = {}, timeout = 750): Promise<Record<string, unknown> | null> {
    const live = this.live.get(id);
    if (!live) return null;
    try { return await live.worker.request(method, params, timeout); }
    catch { return null; }
  }
}

function chmodTree(dir: string): void {
  try { fs.chmodSync(dir, 0o700); } catch { return; }
  let entries: string[] = [];
  try { entries = fs.readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).isDirectory()) chmodTree(full);
      else fs.chmodSync(full, 0o600);
    } catch { /* ignore */ }
  }
}

/** Returns true when logs, screens and command dirs for this id are gone. */
function removeTerminalFiles(id: string, generation: number): boolean {
  const targets = [
    path.join(logsRoot(), id),
    path.join(screensRoot(), id),
    path.dirname(runDirectory(id, generation))
  ];
  for (const target of targets) {
    if (!fs.existsSync(target)) continue;
    try {
      chmodTree(target);
      fs.rmSync(target, { recursive: true, force: true });
    } catch { /* continue; logs_retained reflects leftover dirs */ }
  }
  return !fs.existsSync(path.join(logsRoot(), id))
    && !fs.existsSync(path.join(screensRoot(), id))
    && !fs.existsSync(path.dirname(runDirectory(id, generation)));
}

function capInspectScreen(screen: ScreenSnapshot | null, lines: number): ScreenSnapshot | null {
  if (!screen || !Array.isArray(screen.scrollback)) return screen;
  const keep = Math.max(0, Math.floor(Number(lines) || 0));
  if (screen.scrollback.length <= keep) return screen;
  return { ...screen, scrollback: keep === 0 ? [] : screen.scrollback.slice(-keep) };
}

function recreateRecovery(command?: string | null, name?: string) {
  return {
    action: "create",
    tool: "terminal_create",
    history_recoverable: false as const,
    suggested_command: command || undefined,
    suggested_name: name
  };
}

function nativeReadOnlyResult(): ToolResult {
  return failResult(
    ReasonCode.NATIVE_TERMINAL_READ_ONLY,
    "Codex native tabs are read-only because their ConPTY input pipe is owned by Codex. Use terminal_create to start a writable TermBridge-managed terminal.",
    { source: "codex_native", native_read_only: true },
    [recreateRecovery()]
  );
}

function claimRecovery(name?: string) {
  return {
    action: "claim",
    tool: "terminal_claim_prepare",
    history_recoverable: false as const,
    suggested_name: name
  };
}

function unmanagedRecoveries(command?: string | null, name?: string) {
  return [
    recreateRecovery(command, name),
    claimRecovery(name),
    { action: "use_builtin", tool: "exec", history_recoverable: false as const }
  ];
}

function sweepScreenCheckpoints(protectIds: Set<string>): void {
  const root = screensRoot();
  if (!fs.existsSync(root)) return;
  for (const id of fs.readdirSync(root)) {
    if (protectIds.has(id)) continue;
    try {
      fs.rmSync(path.join(root, id), { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
