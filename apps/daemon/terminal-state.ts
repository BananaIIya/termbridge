import { AsyncLocalStorage } from "node:async_hooks";

import { TerminalStatus, type ExitDetails } from "../../packages/protocol/index.js";
import { exitColumns, type Registry, type TerminalPatch, type TerminalRow } from "./registry.js";

const heldLocks = new AsyncLocalStorage<Set<string>>();
let nextMachineId = 0;

/**
 * Terminal lifecycle state machine.
 *
 * Every persisted status change goes through here so that:
 *  1. only legal transitions apply (an EXITED/LOST row can never be flipped back
 *     to DETACHED by a racing reconnect, a stop cannot overwrite a respawn, ...);
 *  2. writes are compare-and-swap on the current status, so concurrent writers
 *     (stop vs reconnect vs heartbeat-lost vs worker exit notification) cannot
 *     blindly overwrite each other's outcome;
 *  3. transitions are serialized per terminal via `synchronized`, giving the
 *     reconciler a single place where state actually changes;
 *  4. every transition is recorded in an in-memory ring buffer that doctor and
 *     ui.status expose (the "why did this terminal change state" trail).
 *
 * The persisted enum is RUNNING/DETACHED/EXITED/LOST/DELETED;
 * connectivity (CONNECTED/RECONNECTING/UNREACHABLE) is a live in-memory projection
 * layered on top instead of a new persisted dimension.
 */

export type LifecycleReason =
  | "created"
  | "attached"
  | "detached"
  | "connection_lost"
  | "readopted"
  | "worker_exit"
  | "stop_confirmed_dead"
  | "worker_gone"
  | "respawned"
  | "deleted";

export type StateTransition = {
  ts: number;
  id: string;
  from: string;
  to: string;
  reason: LifecycleReason;
  revision: number;
};

const MAX_TRANSITIONS = 200;
const ALIVE: TerminalStatus[] = [TerminalStatus.RUNNING, TerminalStatus.DETACHED];

export class TerminalStateMachine {
  private readonly transitions: StateTransition[] = [];
  private readonly revisions = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly machineId = `m${++nextMachineId}`;

  constructor(private readonly registry: Registry) {}

  /**
   * Run `fn` exclusively for one terminal. Concurrent paths (socket loss,
   * heartbeat, inspect-triggered reconnect, stop) queue here instead of
   * interleaving their status writes. Same-async-context nesting is allowed
   * so a holder (connection-lost) can reap the worker without deadlocking
   * behind its own lock.
   */
  synchronized<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const key = `${this.machineId}:${id}`;
    if (heldLocks.getStore()?.has(key)) return Promise.resolve().then(fn);
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(() => this.runHeld(key, fn), () => this.runHeld(key, fn));
    this.locks.set(
      id,
      run.catch(() => {})
    );
    return run;
  }

  /** Resolves once no transition is queued or running, including ones queued
   *  while waiting. Disposal waits here before the registry closes: a reap
   *  still ending a process tree writes the terminal's final status after it. */
  async settled(): Promise<void> {
    const done = new Set<Promise<unknown>>();
    for (;;) {
      const pending = [...this.locks.values()].filter((lock) => !done.has(lock));
      if (pending.length === 0) return;
      await Promise.all(pending);
      for (const lock of pending) done.add(lock);
    }
  }

  private runHeld<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const next = new Set(heldLocks.getStore());
    next.add(key);
    return heldLocks.run(next, fn);
  }

  /** A new terminal's row, already RUNNING: its worker answered before the row exists. */
  markCreated(row: TerminalRow & { status: typeof TerminalStatus.RUNNING }, command: string | null): void {
    this.registry.insert(row, command);
    this.record(row.id, undefined, TerminalStatus.RUNNING, "created");
  }

  /** Live adopt: RUNNING/DETACHED → RUNNING. */
  markReadopted(id: string, patch: TerminalPatch = {}): boolean {
    const from = this.registry.get(id)?.status;
    const applied = this.registry.transitionStatus(
      id,
      ALIVE,
      { ...patch, status: TerminalStatus.RUNNING }
    );
    if (applied) this.record(id, from, TerminalStatus.RUNNING, "readopted");
    return applied;
  }

  /** Explicit attach of a listener: terminal is confirmed live. */
  markAttached(id: string): boolean {
    const from = this.registry.get(id)?.status;
    const applied = this.registry.transitionStatus(id, ALIVE, { status: TerminalStatus.RUNNING });
    if (applied) this.record(id, from, TerminalStatus.RUNNING, "attached");
    return applied;
  }

  /** Last listener detached: alive but unobserved. */
  markDetached(id: string): boolean {
    const from = this.registry.get(id)?.status;
    const applied = this.registry.transitionStatus(id, [TerminalStatus.RUNNING], { status: TerminalStatus.DETACHED });
    if (applied) this.record(id, from, TerminalStatus.DETACHED, "detached");
    return applied;
  }

  /** Worker pipe lost but the worker process is verified alive. */
  markConnectionLost(id: string): boolean {
    const from = this.registry.get(id)?.status;
    const applied = this.registry.transitionStatus(id, [TerminalStatus.RUNNING], {
      status: TerminalStatus.DETACHED
    });
    if (applied) this.record(id, from, TerminalStatus.DETACHED, "connection_lost");
    return applied;
  }

  /** Confirmed exit (worker exit notification or stop with the worker gone). */
  markExited(id: string, generation: number, exitCode: number | null, reason: LifecycleReason, details?: ExitDetails): boolean {
    return this.registry.transaction(() => {
      const row = this.registry.get(id);
      if (row?.generation !== generation) return false;
      const columns = exitColumns(exitCode, details);
      const applied = this.registry.transitionStatus(id, ALIVE, {
        status: TerminalStatus.EXITED,
        exit_code: exitCode,
        pid: null,
        worker_pid: null,
        worker_started_at: null,
        ...columns
      });
      if (!applied) return false;
      this.registry.recordGenerationEnd(id, generation, exitCode, columns);
      this.record(id, row.status, TerminalStatus.EXITED, reason);
      return true;
    });
  }

  /** Worker gone and cleanup finished: terminal is unrecoverable this generation. */
  markLost(id: string): boolean {
    return this.registry.transaction(() => {
      const row = this.registry.get(id);
      const lost = { exit_signal: null, termination_reason: "worker_lost", output_complete: 0, unpersisted_bytes: null } as const;
      const applied = this.registry.transitionStatus(id, ALIVE, {
        status: TerminalStatus.LOST,
        pid: null,
        worker_pid: null,
        worker_started_at: null,
        exit_code: null,
        ...lost
      });
      if (applied && row) {
        this.registry.recordGenerationEnd(id, row.generation, null, lost);
        this.record(id, row.status, TerminalStatus.LOST, "worker_gone");
      }
      return applied;
    });
  }

  /**
   * Respawn replaces the generation: the sanctioned way back to RUNNING from
   * EXITED or LOST (or from a live status whose worker is already gone). Fails
   * when the row changed underneath, e.g. it was deleted meanwhile.
   */
  markRespawned(id: string, generation: number, patch: TerminalPatch, command: string | null): boolean {
    return this.registry.transaction(() => {
      const from = this.registry.get(id)?.status;
      const applied = this.registry.transitionStatus(
        id,
        [TerminalStatus.RUNNING, TerminalStatus.DETACHED, TerminalStatus.EXITED, TerminalStatus.LOST],
        { ...patch, generation, status: TerminalStatus.RUNNING }
      );
      if (!applied) return false;
      this.registry.insertGeneration(id, generation, command);
      this.record(id, from, TerminalStatus.RUNNING, "respawned");
      return true;
    });
  }

  markDeleted(id: string): boolean {
    const from = this.registry.get(id)?.status;
    const applied = this.registry.transitionStatus(
      id,
      [TerminalStatus.RUNNING, TerminalStatus.DETACHED, TerminalStatus.EXITED, TerminalStatus.LOST],
      { status: TerminalStatus.DELETED, pid: null }
    );
    if (applied) this.record(id, from, TerminalStatus.DELETED, "deleted");
    return applied;
  }

  revision(id: string): number {
    return this.revisions.get(id) ?? 0;
  }

  recentTransitions(limit = 40): StateTransition[] {
    return this.transitions.slice(-limit);
  }

  private record(id: string | undefined, from: string | undefined, to: TerminalStatus, reason: LifecycleReason): void {
    if (!id) return;
    const revision = (this.revisions.get(id) ?? 0) + 1;
    this.revisions.set(id, revision);
    this.transitions.push({ ts: Date.now(), id, from: from ?? "?", to, reason, revision });
    if (this.transitions.length > MAX_TRANSITIONS) this.transitions.splice(0, this.transitions.length - MAX_TRANSITIONS);
  }
}
