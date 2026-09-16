import { classifyError, recordDiagnostic, recordThrottled } from "../../packages/diagnostics/index.js";
import { loadConfig } from "../../packages/config/index.js";
import { recordHeartbeatResult, TerminalStatus, type CommandRun, type ExitDetails } from "../../packages/protocol/index.js";
import {
  killProcessTreeIfStartedAsync,
  processExists,
  processMatchesStart,
  processMatchesStartAsync,
  processStartTimeAsync,
  refreshStartTimesAsync,
  type KillTreeOptions
} from "../../packages/process-control/index.js";
import { readTerminalExit } from "../../packages/output-store/exit.js";
import { workerPipeName } from "../../packages/state-paths/index.js";
import { listWorkerMetas, readWorkerMeta, removeWorkerMeta, type WorkerMeta } from "../../packages/worker-meta/index.js";
import { checkWorkerProtocol, resolveWorkerConfig, WorkerCapability, type WorkerConfig, type WorkerDiagnostics } from "../../packages/worker-protocol/index.js";
import type { Registry, TerminalRow } from "./registry.js";
import type { TerminalStateMachine } from "./terminal-state.js";
import { WorkerClient } from "./worker-client.js";
import { discardWorkerBoot, killProcessIfAlive, spawnWorkerProcess, sweepStaleWorkerBoots, waitForWorker, type SpawnWorkerInput } from "./worker-spawn.js";

/** A worker this daemon holds an authenticated connection to. */
export type LiveWorker = {
  id: string;
  generation: number;
  worker: WorkerClient;
  workerPid: number;
  workerStartedAt: number | null;
  encoding: string;
  shellKind: string;
  heartbeatMisses: number;
  bodySubscribed: boolean;
  /** From the adoption ping: 1 for a worker that predates the field. */
  protocolVersion: number;
  capabilities: Set<string>;
  workerBuildId: string | null;
  /** The config last pushed with config.update, as JSON; null until the first push. */
  configPushed: string | null;
};

/** What the supervisor reports to the terminal layer above it. */
export type WorkerEvents = {
  /** One durable output batch, only while a body subscription is active. */
  output(id: string, data: string, seq: number): void;
  /** The durable watermark moved (compact notification or adoption ping). */
  seq(id: string, seq: number): void;
  /** A tracked run of this terminal's current generation changed. */
  run(id: string, run: CommandRun): void;
  /** Called before an exit is recorded, so pending watermarks land first. */
  flush(id: string): void;
  /** The shell exited and the registry now says so. */
  exited(id: string, exitCode: number | null, details: ExitDetails): void;
  /** The live connection was dropped, for whatever reason. */
  forgotten(id: string): void;
  /** How many attach listeners want full output frames. */
  listenerCount(id: string): number;
};

export type ConnectionStats = { attempts: number; last_error: string | null; last_error_at: number | null; last_connected_at: number | null };

const HEARTBEAT_MS = 3000;
const HEARTBEAT_CONCURRENCY = 4;
const READOPT_BATCH = 8;
/**
 * A shell whose worker is gone. SIGHUP is what zsh and bash take as a closed
 * terminal; SIGTERM alone is ignored, which held every such kill to its full
 * grace period. No sameTerminal: once the worker has closed the PTY master, its
 * tty name can already belong to another terminal.
 */
const ORPHANED_SHELL_KILL: KillTreeOptions = { hangup: true };

/**
 * Worker processes and the daemon's connections to them: spawn and handshake,
 * adoption, reconnect after a lost pipe, heartbeat, config push, re-adoption of
 * detached workers, orphan and dead-worker cleanup, and shutdown. Lifecycle
 * status is written only through the state machine, serialized per terminal.
 *
 * This is the only part of the daemon that knows workers are processes; the
 * session manager above it deals in terminals.
 */
export class WorkerSupervisor {
  readonly live = new Map<string, LiveWorker>();
  private readonly reconnectInFlight = new Map<string, Promise<boolean>>();
  private readonly reconnectStats = new Map<string, ConnectionStats>();
  /** Terminals whose worker is being spawned: never re-adopted meanwhile. */
  private readonly spawning = new Set<string>();
  private readonly subscribeWaiters = new Map<string, Promise<void>>();
  readonly heartbeat: NodeJS.Timeout;
  private beating = false;
  /** The heartbeat round in progress, so disposal can wait for it instead of
   *  closing the registry under it. */
  private beatRound: Promise<void> = Promise.resolve();
  private disposing = false;

  constructor(
    private readonly registry: Registry,
    private readonly states: TerminalStateMachine,
    private readonly events: WorkerEvents
  ) {
    this.heartbeat = setInterval(() => void this.beat(), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  get(id: string): LiveWorker | undefined {
    return this.live.get(id);
  }

  has(id: string): boolean {
    return this.live.has(id);
  }

  ids(): string[] {
    return [...this.live.keys()];
  }

  isReconnecting(id: string): boolean {
    return this.reconnectInFlight.has(id);
  }

  /** Ids with a spawn in flight (their row may not exist yet). */
  spawningIds(): string[] {
    return [...this.spawning];
  }

  connectionDiagnostics(id: string): ConnectionStats {
    return this.reconnectStats.get(id) ?? { attempts: 0, last_error: null, last_error_at: null, last_connected_at: null };
  }

  forgetStats(id: string): void {
    this.reconnectStats.delete(id);
  }

  /** Startup: clear what dead spawns and orphans left, then re-adopt every active terminal. */
  async recover(): Promise<number> {
    sweepStaleWorkerBoots();
    await this.sweepOrphans();
    let recovered = 0;
    for (const row of this.registry.listActive()) {
      if (await this.reconnect(row)) {
        recovered += 1;
        continue;
      }
      await this.states.synchronized(row.id, async () => {
        if (this.live.has(row.id)) return;
        if (await this.workerAlive(row.id)) this.states.markConnectionLost(row.id);
        else await this.reapGoneWorker(row.id, { lost: true });
      });
    }
    return recovered;
  }

  /**
   * Spawn a worker and wait for its handshake. A spawn that throws (no such
   * executable, say) propagates; a worker that never answers is cleaned up --
   * process tree, meta and boot file -- and reported as `{ ok: false }`.
   */
  async start(input: SpawnWorkerInput): Promise<{ ok: true; meta: WorkerMeta } | { ok: false; error: unknown }> {
    this.spawning.add(input.id);
    try {
      const spawned = spawnWorkerProcess(input);
      try {
        return { ok: true, meta: await waitForWorker(input.id, 20000, input.generation, spawned.child) };
      } catch (error) {
        await this.shutdown(input.id);
        await killProcessIfAlive(spawned.pid, readWorkerMeta(input.id)?.startedAt ?? null);
        discardWorkerBoot(input.id);
        recordDiagnostic("worker_spawn", { id: input.id, generation: input.generation, outcome: "failed", reason: classifyError(error) });
        return { ok: false, error };
      }
    } finally {
      this.spawning.delete(input.id);
    }
  }

  /**
   * Whether this terminal's worker process is still running: pid and start time,
   * so a pid the system gave to another process does not count. Identity that
   * cannot be read is not evidence of death. With `generation`, only a worker of
   * that generation counts.
   */
  async workerAlive(id: string, generation?: number): Promise<boolean> {
    const live = this.live.get(id);
    if (live && (generation === undefined || live.generation === generation)) {
      return processMatchesStartAsync(live.workerPid, live.workerStartedAt);
    }
    const meta = readWorkerMeta(id);
    if (meta && (generation === undefined || meta.generation === generation) && await processMatchesStartAsync(meta.pid, meta.startedAt)) return true;
    const row = this.registry.get(id);
    if (!row?.worker_pid || (generation !== undefined && row.generation !== generation)) return false;
    return processMatchesStartAsync(row.worker_pid, row.worker_started_at ?? null);
  }

  /** Live workers and whether each process is still the one adopted. */
  async health(): Promise<Array<{ id: string; worker_pid: number; ok: boolean }>> {
    return Promise.all([...this.live.values()].map(async (live) => ({
      id: live.id,
      worker_pid: live.workerPid,
      ok: await processMatchesStartAsync(live.workerPid, live.workerStartedAt)
    })));
  }

  /** Log directories a live worker owns, which retention must not touch. */
  async ownedLogIds(): Promise<Array<{ id: string; generation: number }>> {
    const metas = listWorkerMetas();
    await refreshStartTimesAsync(metas.map((meta) => meta.pid));
    return metas.filter((meta) => processMatchesStart(meta.pid, meta.startedAt)).map((meta) => ({ id: meta.id, generation: meta.generation }));
  }

  reconnect(row: TerminalRow): Promise<boolean> {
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
    const stats = this.connectionDiagnostics(row.id);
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
    if (!(await processMatchesStartAsync(meta.pid, meta.startedAt))) return refuse("identity_mismatch");
    try {
      await this.adopt(row, meta);
      this.states.markReadopted(row.id, { worker_pid: meta.pid, worker_started_at: meta.startedAt, pid: meta.ptyPid });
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

  /** Connect, authenticate and handshake with a worker, then publish it as live. */
  async adopt(row: Pick<TerminalRow, "id" | "generation">, meta: Pick<WorkerMeta, "pipe" | "pid" | "encoding" | "shellKind" | "startedAt">): Promise<void> {
    const worker = new WorkerClient(meta.pipe);
    try {
      await worker.connect(3000);
      const identity = await worker.call("ping", {}, 2500);
      if (identity.generation !== row.generation) {
        throw new Error(`worker generation mismatch: expected ${row.generation}, found ${identity.generation}`);
      }
      if (identity.pid !== meta.pid) {
        throw new Error("worker pid mismatch during handshake");
      }
      const protocol = checkWorkerProtocol(identity);
      worker.onNotification = (note) => {
        const live = this.live.get(row.id);
        if (!live || live.worker !== worker) return;
        // Ignore notifications from a worker of a previous generation (e.g. a delayed
        // exit that would otherwise mark a respawned terminal as EXITED).
        if (note.params.generation !== live.generation) return;
        switch (note.method) {
          case "terminal.output":
            this.events.output(row.id, note.params.data, note.params.seq);
            return;
          case "terminal.seq":
            this.events.seq(row.id, note.params.seq);
            return;
          case "terminal.run": {
            const run = note.params.run;
            if (run.terminal_id === row.id && run.generation === row.generation) this.events.run(row.id, run);
            return;
          }
          case "terminal.exit": {
            this.events.flush(row.id);
            const { exit_code: exitCode, ...exit } = note.params;
            const details: ExitDetails = {
              exit_signal: exit.exit_signal,
              termination_reason: exit.termination_reason,
              output_complete: exit.output_complete,
              unpersisted_bytes: exit.unpersisted_bytes
            };
            this.states.markExited(row.id, row.generation, exitCode, "worker_exit", details);
            this.events.exited(row.id, exitCode, details);
            this.forget(row.id);
            return;
          }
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
        workerPid: meta.pid,
        workerStartedAt: meta.startedAt ?? null,
        encoding: meta.encoding,
        shellKind: meta.shellKind,
        heartbeatMisses: 0,
        bodySubscribed: false,
        protocolVersion: protocol.version,
        capabilities: protocol.capabilities,
        workerBuildId: protocol.buildId,
        configPushed: null
      });
      if (this.events.listenerCount(row.id) > 0) void this.ensureBodySubscribed(row.id);
      // Output can precede the initial connection or arrive during its handshake.
      // Read the watermark after installing notification handlers to close that gap.
      const watermark = await worker.call("ping", {}, 2500);
      if (watermark.durable_seq) this.events.seq(row.id, watermark.durable_seq);
      // A re-adopted worker may have booted with a config that changed while no
      // daemon was connected. Not awaited: a slow push must not hold up adoption.
      void this.pushConfig(row.id);
    } catch (error) {
      // Includes both handshake pings, and failures after tentative publication.
      if (this.live.get(row.id)?.worker === worker) this.forget(row.id);
      else worker.close();
      throw error;
    }
  }

  /**
   * The daemon lost its IPC connection to a worker. One lost pipe is not proof the
   * worker died: reconnect while it is alive and keep the terminal recoverable
   * instead of killing the PTY (P0 invariant: no terminal dies from IPC jitter).
   * Serialized per terminal through the state machine so a concurrent stop,
   * heartbeat or readopt cannot interleave its status writes with ours.
   */
  handleConnectionLost(id: string): Promise<void> {
    return this.states.synchronized(id, async () => {
      this.forget(id);
      const row = this.registry.get(id);
      if (!row || row.status === TerminalStatus.EXITED || row.status === TerminalStatus.DELETED) return;
      if (await this.workerAlive(id)) {
        if (await this.reconnect(row)) return;
        this.states.markConnectionLost(id);
        return;
      }
      // Already holding the per-terminal lock; reap here instead of re-entering.
      await this.reapGoneWorker(id, { lost: true });
    });
  }

  handleWorkerGone(id: string, options?: { lost?: boolean }): Promise<void> {
    return this.states.synchronized(id, async () => {
      await this.reapGoneWorker(id, options);
    });
  }

  /**
   * Caller must already hold the per-terminal state lock. The kills wait out a
   * grace period without blocking the event loop, so other terminals and clients
   * keep being served while a stubborn tree is ended.
   */
  async reapGoneWorker(id: string, options?: { lost?: boolean }): Promise<void> {
    const row = this.registry.get(id);
    const meta = readWorkerMeta(id);
    this.forget(id);
    // Kills must pass the PID + start-time identity check so a reused PID can never
    // make us terminate an unrelated process.
    if (row?.pid) await killProcessTreeIfStartedAsync(row.pid, row.pid_started_at, ORPHANED_SHELL_KILL);
    if (meta?.pid) await killProcessTreeIfStartedAsync(meta.pid, meta.startedAt);
    if (meta?.ptyPid) await killProcessTreeIfStartedAsync(meta.ptyPid, meta.ptyStartedAt, ORPHANED_SHELL_KILL);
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

  async shutdown(id: string, expectedGeneration?: number): Promise<{ shutdown_forced: boolean; output_complete: boolean | null }> {
    const live = this.live.get(id);
    const meta = readWorkerMeta(id);
    const row = this.registry.get(id);
    if (expectedGeneration !== undefined && row?.generation !== expectedGeneration) throw new Error("Shutdown targeted an old generation");
    try {
      if (live) await live.worker.call("shutdown", {}, 2000);
    } catch {
      // ignore
    }
    const pid = live?.workerPid ?? meta?.pid;
    const startedAt = live?.workerStartedAt ?? meta?.startedAt ?? null;
    const stillOwned = async (candidate: number | null | undefined, identity: number | null | undefined): Promise<boolean> => {
      if (!candidate || !processExists(candidate)) return false;
      const actual = await processStartTimeAsync(candidate, { fresh: true });
      // An unreadable identity is not evidence that the process exited.
      return identity == null || actual == null || actual === identity;
    };
    if (live && pid) {
      // Worker shutdown ACKs first, then waits 100ms + up to 1500ms for
      // finalizeExit (checkpoint, journal, exit file) before process.exit.
      // In-flight PTY work is drained before that. 1800ms sat on 200+100+1500
      // and mis-classified a still-finalizing worker as shutdown_forced.
      const deadline = Date.now() + 3500;
      while (processExists(pid) && Date.now() < deadline) await sleep(5);
    }
    const forced = await stillOwned(pid, startedAt);
    if (pid) await killProcessTreeIfStartedAsync(pid, startedAt);
    if (row?.pid) await killProcessTreeIfStartedAsync(row.pid, row.pid_started_at, ORPHANED_SHELL_KILL);
    if (meta?.ptyPid) await killProcessTreeIfStartedAsync(meta.ptyPid, meta.ptyStartedAt, ORPHANED_SHELL_KILL);
    const targets = [[pid, startedAt], [row?.pid, row?.pid_started_at], [meta?.ptyPid, meta?.ptyStartedAt]] as const;
    const anyStillOwned = async (): Promise<boolean> => {
      for (const [p, time] of targets) if (await stillOwned(p, time)) return true;
      return false;
    };
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && (await anyStillOwned())) await sleep(10);
    if (await anyStillOwned()) {
      throw new Error("Shutdown could not confirm process exit; terminal metadata and logs were preserved");
    }
    const completion = row ? readTerminalExit(id, row.generation) : null;
    const outputComplete = forced ? null : completion?.output_complete ?? null;
    recordDiagnostic("worker_shutdown", { id, generation: row?.generation, forced, output_complete: outputComplete });
    this.forget(id);
    removeWorkerMeta(id);
    return { shutdown_forced: forced, output_complete: outputComplete };
  }

  /** Only forward full output frames from the worker while someone is listening. */
  ensureBodySubscribed(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live || live.bodySubscribed) return Promise.resolve();
    const existing = this.subscribeWaiters.get(id);
    if (existing) return existing;
    const pending = (async () => {
      try {
        await live.worker.call("subscribe", {});
        if (this.live.get(id) !== live) return;
        if (this.events.listenerCount(id) > 0) live.bodySubscribed = true;
        else {
          live.bodySubscribed = false;
          live.worker.notify("unsubscribe", {});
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

  maybeUnsubscribeBody(id: string): void {
    const live = this.live.get(id);
    if (!live || !live.bodySubscribed) return;
    if (this.events.listenerCount(id) > 0) return;
    live.bodySubscribed = false;
    live.worker.notify("unsubscribe", {});
  }

  /** Drop the connection (not the worker) and tell the terminal layer. */
  forget(id: string): void {
    const live = this.live.get(id);
    if (live) {
      live.worker.onClose = null;
      live.worker.onNotification = null;
      live.worker.close();
    }
    this.live.delete(id);
    this.subscribeWaiters.delete(id);
    this.events.forgotten(id);
  }

  disconnectAll(): void {
    for (const id of [...this.live.keys()]) this.forget(id);
  }

  async killAll(): Promise<void> {
    for (const id of [...this.live.keys()]) await this.shutdown(id);
    for (const row of this.registry.listActive()) await this.shutdown(row.id);
  }

  async readDetails(id: string, method: "diagnostics", timeout = 750): Promise<WorkerDiagnostics | null> {
    const live = this.live.get(id);
    if (!live) return null;
    try { return await live.worker.call(method, {}, timeout); }
    catch { return null; }
  }

  /** Stop the heartbeat and wait out a round in progress. Workers keep running. */
  async stop(): Promise<void> {
    clearInterval(this.heartbeat);
    this.disposing = true;
    await this.beatRound.catch(() => undefined);
  }

  private beat(): Promise<void> {
    if (this.beating || this.disposing) return this.beatRound;
    this.beating = true;
    this.beatRound = this.beatOnce().finally(() => {
      this.beating = false;
    });
    return this.beatRound;
  }

  private async beatOnce(): Promise<void> {
    const lives = [...this.live.values()];
    // macOS has no /proc, so each beatOne liveness check would otherwise spawn
    // its own synchronous `ps`. One asynchronous `ps -p` warms them all; pids
    // still inside the cache window are skipped, so a warm round costs nothing.
    await refreshStartTimesAsync(lives.map((live) => live.workerPid));
    for (let i = 0; i < lives.length; i += HEARTBEAT_CONCURRENCY) {
      if (this.disposing) return;
      const chunk = lives.slice(i, i + HEARTBEAT_CONCURRENCY);
      await Promise.all(chunk.map((live) => this.beatOne(live)));
    }
    if (this.disposing) return;
    await this.readoptPending();
  }

  private async beatOne(live: LiveWorker): Promise<void> {
    if (!(await processMatchesStartAsync(live.workerPid, live.workerStartedAt))) {
      await this.handleWorkerGone(live.id, { lost: true });
      return;
    }
    try {
      await live.worker.call("ping", {}, 1500);
      live.heartbeatMisses = 0;
    } catch {
      const result = recordHeartbeatResult(live.heartbeatMisses, false);
      live.heartbeatMisses = result.misses;
      if (result.declareLost) {
        // Repeated misses still do not justify a kill on their own: drop the session
        // and let handleConnectionLost decide based on real process liveness.
        await this.handleConnectionLost(live.id);
      }
      return;
    }
    await this.pushConfig(live.id);
  }

  /**
   * Give a live worker the current worker config when it differs from what it
   * last received. From protocol 2 on, workers never read config.json: this is
   * how a retention change reaches a running terminal (within one heartbeat).
   * A protocol-1 worker still reads the file itself and is left alone.
   */
  private async pushConfig(id: string): Promise<void> {
    const live = this.live.get(id);
    if (!live || !live.capabilities.has(WorkerCapability.CONFIG_UPDATE)) return;
    const config: WorkerConfig = resolveWorkerConfig(loadConfig());
    const serialized = JSON.stringify(config);
    if (serialized === live.configPushed) return;
    try {
      await live.worker.call("config.update", { config }, 1500);
      if (this.live.get(id) === live) live.configPushed = serialized;
    } catch {
      // The next heartbeat tries again; a worker that stopped answering is the
      // heartbeat's business, not this push's.
    }
  }

  /**
   * Workers we lost contact with (pipe hiccup, daemon was busy, worker event loop
   * stalled) stay DETACHED and are re-adopted here until they are proven dead.
   */
  private async readoptPending(): Promise<void> {
    const candidates = this.registry
      .listActive()
      .filter((row) => !this.live.has(row.id) && !this.spawning.has(row.id))
      .slice(0, READOPT_BATCH);
    for (const row of candidates) {
      if (this.live.has(row.id)) continue;
      if (!(await this.workerAlive(row.id))) {
        await this.handleWorkerGone(row.id, { lost: true });
        continue;
      }
      await this.reconnect(row);
    }
  }

  private async sweepOrphans(): Promise<void> {
    const active = this.registry.listActive();
    // An empty registry after a reset/corruption must not massacre live workers.
    if (active.length === 0) return;
    const known = new Set(active.map((row) => row.id));
    for (const meta of listWorkerMetas()) {
      if (known.has(meta.id)) continue;
      await killProcessTreeIfStartedAsync(meta.pid, meta.startedAt);
      if (meta.ptyPid) await killProcessTreeIfStartedAsync(meta.ptyPid, meta.ptyStartedAt, ORPHANED_SHELL_KILL);
      removeWorkerMeta(meta.id);
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
