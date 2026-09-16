import fs from "node:fs";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { readSavedRun, runFinished, preferRunSnapshot, type CommandRun } from "../../packages/command-runs/index.js";
import { loadTaskPlan, taskEnvironment, type TaskGroup, type TaskPlan, type ProjectTask } from "../../packages/project-tasks/index.js";
import { OutputStore, logDirFor } from "../../packages/output-store/index.js";
import { normalizePath } from "../../packages/project-scope/index.js";
import { loadConfig, configLoadError } from "../../packages/config/index.js";
import { nativeSnapshotStatus } from "../../packages/native-console/index.js";
import { cacheHit, cacheMiss, clampPositiveInt, clampReadBytes, clampReadLines, clampSearchHits, stripAnsi, ReasonCode, okResult, failResult, type ToolResult } from "../../packages/protocol/index.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
import type { Registry, TerminalRow } from "./registry.js";
import type { SessionManager } from "./sessions.js";
import { nativeWorkerBuildId } from "./worker-spawn.js";
import { parseEventCursor } from "./activity-store.js";

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const operationValid = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const historyCursor = (id: string, generation: number, seq: number, offset = 0) => `tbh1:${id}:${generation}:${seq}:${offset}`;

export class FeatureService {
  private readonly timer: NodeJS.Timeout;
  private disposed = false;
  private ticking = false;
  private readonly jobs = new Map<string, { cancelled: boolean; done: Promise<void> }>();
  private readonly storageStates = new Map<string, string>();
  private lastDiagAt = 0;
  private diagnosticsCache: { at: number; key: string; data: ToolResult<Record<string, unknown>> } | null = null;

  constructor(private readonly registry: Registry, private readonly sessions: SessionManager) {
    for (const value of registry.activity.activeGroups()) {
      const group = value as unknown as TaskGroup;
      if (group.status === "STARTING" || group.status === "STOPPING") {
        group.status = "NEEDS_ATTENTION";
        group.error = "Daemon restarted during task orchestration. Inspect retained runs; pending commands were not replayed.";
        this.saveGroup(group);
      }
    }
    this.timer = setInterval(() => void this.tick(), 500);
    this.timer.unref();
  }

  close(): void { this.disposed = true; clearInterval(this.timer); for (const job of this.jobs.values()) job.cancelled = true; }

  private scopedRow(id: string, project: string): TerminalRow | null {
    const row = this.registry.get(id);
    // Historical commands/events are confined to the selected project, including
    // deleted terminals. A live cursor never grants access to another project.
    return row?.project_root_key === normalizePath(project).key ? row : null;
  }

  async run(project: string, params: Record<string, unknown>, clientId?: string): Promise<ToolResult<{ run?: CommandRun }>> {
    const id = String(params.id ?? ""), generation = Number(params.generation), command = params.command;
    const row = this.scopedRow(id, project);
    if (!row) return failResult(ReasonCode.NOT_FOUND, "Terminal does not exist in this project");
    if (!operationValid(params.operation_id) || typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 65536 || command.includes("\0")) return failResult(ReasonCode.INVALID_ARGUMENT, "run requires command (up to 64 KiB) and a stable operation_id (1–128 letters, digits, . _ : -)");
    const key = normalizePath(project).key;
    const previous = this.registry.activity.runByOperation(key, params.operation_id);
    if (previous) {
      if (previous.terminal_id !== id || previous.generation !== generation || previous.command !== command) return failResult(ReasonCode.OPERATION_CONFLICT, "operation_id was already used with different command arguments");
      await this.syncRun(previous);
      return okResult({ run: this.registry.activity.run(previous.run_id)! }, "Existing operation; command was not replayed");
    }
    if (row.generation !== generation) return failResult(ReasonCode.GENERATION_MISMATCH, "Run targeted an old generation");
    if (!["RUNNING", "DETACHED"].includes(row.status)) return failResult(ReasonCode.TERMINAL_EXITED, "Create or recreate the terminal before running a command");
    const run: CommandRun = { run_id: randomUUID(), operation_id: params.operation_id, terminal_id: id, generation, command, status: "QUEUED", created_at: Date.now(), started_at: null, ended_at: null, cwd_start: null, cwd_end: null, exit_code: null, reason: null, start_seq: row.latest_seq + 1, end_seq: null };
    const stored = this.registry.activity.reserveRun(key, run);
    if (stored.run_id !== run.run_id) {
      await this.syncRun(stored);
      return okResult({ run: this.registry.activity.run(stored.run_id)! }, "Existing operation; command was not replayed");
    }
    const result = await this.sessions.runCommand({ id, generation, projectRoot: project, clientId, run });
    if (this.disposed) return failResult(ReasonCode.INPUT_UNCONFIRMED, "Daemon is stopping; query the recorded operation after reconnecting", { run });
    if (result.run) this.registry.activity.updateRun(result.run);
    else if (!result.ok && (result.code === ReasonCode.RUN_BUSY || result.code === ReasonCode.CONTROL_CONFLICT)) {
      this.registry.activity.forgetReservation(run.run_id);
      return { ...result, run: undefined };
    } else if (!result.ok) this.registry.activity.updateRun({ ...run, status: result.code === ReasonCode.INPUT_UNCONFIRMED ? "UNCERTAIN" : "REJECTED", reason: result.message, ended_at: result.code === ReasonCode.INPUT_UNCONFIRMED ? null : Date.now() });
    const saved = this.registry.activity.run(run.run_id)!;
    return result.ok ? okResult({ run: saved }, "Command accepted; use wait_run for its result") : { ...result, run: saved };
  }

  async waitRun(project: string, runId: string, timeout = 5000): Promise<ToolResult<{ run?: CommandRun; finished?: boolean }>> {
    const run = this.registry.activity.run(runId);
    if (!run || !this.scopedRow(run.terminal_id, project)) return failResult(ReasonCode.NOT_FOUND, "Run does not exist in this project");
    const deadline = Date.now() + clampPositiveInt(timeout, 5000, 30000, 0);
    do {
      // Subscribe before reading, so a completion notice in between wakes us.
      // The timeout keeps disk sync and worker-death detection as before.
      const changed = this.sessions.waitForRunChange(runId, 75);
      await this.syncRun(this.registry.activity.run(runId)!);
      const current = this.registry.activity.run(runId)!;
      if (runFinished(current)) return okResult({ run: current, finished: true });
      if (this.disposed || Date.now() >= deadline) return okResult({ run: current, finished: false }, "Run is still active");
      await changed;
    } while (true);
  }

  listRuns(project: string, params: Record<string, unknown>): ToolResult {
    if (params.id && !this.scopedRow(String(params.id), project)) return failResult(ReasonCode.NOT_FOUND, "Terminal does not exist in this project");
    return okResult({ runs: this.registry.activity.runs(normalizePath(project).key, { id: params.id ? String(params.id) : undefined, generation: params.generation ? Number(params.generation) : undefined, limit: clampPositiveInt(params.limit, 50, 200) }) });
  }

  private async syncRun(run: CommandRun): Promise<void> {
    const saved = readSavedRun(run.terminal_id, run.generation, run.run_id);
    const chosen = preferRunSnapshot(this.registry.activity.run(run.run_id) ?? run, saved);
    if (chosen !== this.registry.activity.run(run.run_id)) this.registry.activity.updateRun(chosen);
    const current = this.registry.activity.run(run.run_id)!;
    if (runFinished(current)) return;
    const row = this.registry.get(run.terminal_id);
    // Pid and start time: a reused pid must not keep an ended run "running".
    const alive = await this.sessions.workerAlive(run.terminal_id, run.generation);
    if (!alive && (!row || row.generation !== run.generation || ["EXITED", "LOST", "DELETED"].includes(row.status))) this.registry.activity.updateRun({ ...current, status: "INTERRUPTED", ended_at: Date.now(), exit_code: null, reason: "worker_or_generation_ended" });
  }

  async events(project: string, params: Record<string, unknown>): Promise<ToolResult> {
    const key = normalizePath(project).key;
    let cursor = typeof params.cursor === "string" ? params.cursor : undefined;
    if (params.from_now === true && !cursor) cursor = this.registry.activity.latestEventCursor(key);
    try { parseEventCursor(key, cursor); } catch (error) { return failResult(ReasonCode.INVALID_CURSOR, String(error)); }
    const timeout = clampPositiveInt(params.timeout_ms, 0, 30000, 0), deadline = Date.now() + timeout;
    do {
      const page = this.registry.activity.events(key, cursor, clampPositiveInt(params.limit, 100, 500));
      if (page.events.length || page.gap || this.disposed || Date.now() >= deadline) return okResult(page, page.gap ? "Some events expired; continue from next_cursor" : "ok");
      await sleep(Math.min(200, Math.max(1, deadline - Date.now())));
    } while (true);
  }

  history(project: string, id: string): ToolResult {
    const row = this.scopedRow(id, project);
    if (!row) return failResult(ReasonCode.NOT_FOUND, "Terminal does not exist in this project");
    return okResult({ terminal_id: id, deleted: row.status === "DELETED", generations: this.registry.generations(id).map(entry => ({ ...entry, logs_available: fs.existsSync(logDirFor(id, Number(entry.generation))), cursor: historyCursor(id, Number(entry.generation), 1) })) });
  }

  async historyRead(project: string, params: Record<string, unknown>, search = false): Promise<ToolResult> {
    let id = String(params.id ?? ""), generation = Number(params.generation), seq = 1, offset = 0;
    if (params.cursor) {
      const match = /^tbh1:([A-Za-z0-9-]+):(\d+):(\d+):(\d+)$/.exec(String(params.cursor));
      if (!match) return failResult(ReasonCode.INVALID_CURSOR, "Expected a history cursor from terminal.history or history_read");
      if ((params.id && params.id !== match[1]) || (params.generation && Number(params.generation) !== Number(match[2]))) return failResult(ReasonCode.INVALID_CURSOR, "Cursor does not match the requested terminal generation");
      id = match[1]!; generation = Number(match[2]); seq = Number(match[3]); offset = Number(match[4]);
    }
    if (!Number.isSafeInteger(generation) || generation < 1 || !Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(offset) || offset < 0) return failResult(ReasonCode.INVALID_ARGUMENT, "Invalid generation or history cursor");
    const row = this.scopedRow(id, project);
    if (!row || !this.registry.generations(id).some(entry => entry.generation === generation)) return failResult(ReasonCode.NOT_FOUND, "Generation does not exist in this project");
    const store = OutputStore.open(id, generation);
    if (!store) return failResult(ReasonCode.NOT_FOUND, "Logs were not retained for this generation");
    try {
      if (search) {
        const query = String(params.query ?? "");
        if (!query || query.length > 4096) return failResult(ReasonCode.INVALID_ARGUMENT, "Search requires a query up to 4096 characters");
        return okResult({ id, generation, hits: await store.search({ query, regex: params.regex === true, maxHits: clampSearchHits(params.max_hits) }) });
      }
      const slice = store.read({ fromSeq: seq, fromOffset: offset, maxBytes: clampReadBytes(params.max_bytes), maxLines: clampReadLines(params.max_lines) });
      if (slice.requiredBytes) {
        return failResult(ReasonCode.READ_LIMIT_TOO_SMALL, "max_bytes cannot hold the next UTF-8 character", {
          required_bytes: slice.requiredBytes,
          next_cursor: historyCursor(id, generation, slice.nextSeq, slice.nextOffset ?? 0),
          gap: slice.gap,
          truncated: slice.truncated,
          oldest_seq: slice.oldestSeq,
          latest_seq: slice.latestSeq
        });
      }
      const raw = Buffer.concat(slice.events.map(event => event.bytes)).toString("utf8");
      return okResult({
        id,
        generation,
        content: params.format === "ansi" ? raw : stripAnsi(raw),
        events: params.format === "events" ? slice.events.map(event => ({ seq: event.seq, ts: event.ts, data: event.bytes.toString("utf8") })) : undefined,
        next_cursor: historyCursor(id, generation, slice.nextSeq, slice.nextOffset ?? 0),
        gap: slice.gap,
        truncated: slice.truncated,
        oldest_seq: slice.oldestSeq,
        latest_seq: slice.latestSeq,
        done: !slice.truncated && slice.nextSeq > slice.latestSeq
      });
    } catch (error) { return failResult(ReasonCode.SEARCH_FAILED, error instanceof Error ? error.message : String(error)); }
    finally { store.close(); }
  }

  async diagnostics(project: string, bundle = false): Promise<ToolResult<Record<string, unknown>>> {
    loadConfig();
    const key = normalizePath(project).key;
    const rows = this.registry.listByProject(key);
    const fingerprint = `${key}:${rows.map((row) => `${row.id}:${row.generation}:${row.status}`).join(",")}`;
    if (!bundle && this.diagnosticsCache?.key === fingerprint && Date.now() - this.diagnosticsCache.at < 1000) {
      cacheHit("diagnostics");
      return this.diagnosticsCache.data;
    }
    cacheMiss("diagnostics");
    const terminals: Record<string, unknown>[] = [];
    const nativeBuildId = await nativeWorkerBuildId();
    const batch = 8;
    for (let i = 0; i < rows.length; i += batch) {
      const entries = await Promise.all(rows.slice(i, i + batch).map(async row => {
        const worker = await this.sessions.readWorkerDetails(row.id, "diagnostics");
        const reconnect = this.sessions.connectionDiagnostics(row.id);
        return { id: row.id, name: row.name, generation: row.generation, status: row.status, reachable: this.sessions.hasLive(row.id), exit_code: row.exit_code, exit_signal: row.exit_signal ?? null, termination_reason: row.termination_reason ?? null, output_complete: row.output_complete == null ? null : Boolean(row.output_complete), unpersisted_bytes: row.unpersisted_bytes ?? null, reconnect_attempts: reconnect.attempts, last_error: reconnect.last_error, last_error_at: reconnect.last_error_at, last_connected_at: reconnect.last_connected_at, worker };
      }));
      terminals.push(...entries);
    }
    const data = okResult({ project_root: normalizePath(project).display, runtime: RUNTIME, generated_at: Date.now(), configuration_valid: configLoadError() === null, audit: this.registry.auditStatus(), native_snapshot: nativeSnapshotStatus(), terminals, history_terminals: this.registry.historyTerminals(key), mixed_builds: terminals.some(entry => mixedWorkerBuild(entry.worker as WorkerRuntimeView | null, nativeBuildId)), unknown_builds: terminals.some(entry => ["RUNNING", "DETACHED"].includes(String(entry.status)) && !(entry.worker as { runtime?: { build_id?: string } } | null)?.runtime?.build_id), runs: this.registry.activity.runs(key, { limit: 30 }), groups: this.registry.activity.groups(key), event_cursor: this.registry.activity.latestEventCursor(key) });
    this.diagnosticsCache = { at: Date.now(), key: fingerprint, data };
    if (!bundle) return data;
    // Explicit allowlist. No raw errors, commands, terminal text, environment,
    // paths, names or auth tokens are included in a shareable diagnostic bundle.
    return okResult({ format: "termbridge-diagnostics-v1", runtime: RUNTIME, generated_at: Date.now(), mixed_builds: data.mixed_builds, unknown_builds: data.unknown_builds, omitted: ["commands", "output", "environment", "paths", "names", "tokens", "raw_errors"], terminals: terminals.map(entry => {
      const worker = entry.worker as Record<string, unknown> | null;
      return { id: entry.id, generation: entry.generation, status: entry.status, reachable: entry.reachable, exit_code: entry.exit_code, exit_signal: entry.exit_signal, output_complete: entry.output_complete, unpersisted_bytes: entry.unpersisted_bytes, reconnect_attempts: entry.reconnect_attempts, last_error_at: entry.last_error_at, worker: worker ? { runtime: worker.runtime, pending_bytes: worker.pending_bytes, output_dropped_bytes: worker.output_dropped_bytes, persistence_state: worker.persistence_state, latest_seq: worker.latest_seq, memory_bytes: worker.memory_bytes } : null };
    }) });
  }

  taskPlan(project: string, params: Record<string, unknown>): ToolResult {
    try {
      const plan = loadTaskPlan(project, this.selection(params));
      return okResult({ plan: { ...plan, tasks: Object.fromEntries(Object.entries(plan.tasks).map(([name, task]) => [name, { ...task, env: Object.fromEntries(Object.entries(task.env).map(([key, value]) => [key, typeof value === "string" ? "<literal>" : value])) }])) } });
    } catch (error) { return failResult(ReasonCode.INVALID_ARGUMENT, error instanceof Error ? error.message : String(error)); }
  }

  startTasks(project: string, params: Record<string, unknown>): ToolResult {
    if (!operationValid(params.operation_id)) return failResult(ReasonCode.INVALID_ARGUMENT, "tasks.start requires a stable operation_id");
    const key = normalizePath(project).key;
    try {
      const plan = loadTaskPlan(project, this.selection(params));
      const previous = this.registry.activity.groupByOperation(key, params.operation_id) as unknown as TaskGroup | null;
      if (previous) return previous.plan_digest === plan.digest && JSON.stringify(previous.selection) === JSON.stringify(plan.order) ? okResult({ group: previous }, "Existing task operation; nothing replayed") : failResult(ReasonCode.OPERATION_CONFLICT, "operation_id was used with a different task plan");
      // Resolve every env reference before any process is started.
      const environments = Object.fromEntries(plan.order.map(name => [name, taskEnvironment(plan.tasks[name]!)]));
      const group: TaskGroup = { group_id: randomUUID(), operation_id: params.operation_id, project_root: plan.project_root, project_key: key, created_at: Date.now(), updated_at: Date.now(), status: "STARTING", plan_digest: plan.digest, selection: plan.order, tasks: plan.order.map(name => ({ name, type: plan.tasks[name]!.type, terminal_id: null, generation: null, run_id: null, status: "PENDING", error: null })), error: null };
      this.saveGroup(group);
      const job = { cancelled: false, done: Promise.resolve() };
      this.jobs.set(group.group_id, job);
      job.done = this.executeTasks(plan, group, environments, job).finally(() => this.jobs.delete(group.group_id));
      return okResult({ group }, "Task group accepted; inspect tasks.status for readiness");
    } catch (error) { return failResult(ReasonCode.INVALID_ARGUMENT, error instanceof Error ? error.message : String(error)); }
  }

  taskStatus(project: string, groupId?: string): ToolResult {
    const key = normalizePath(project).key;
    const group = groupId ? this.registry.activity.group(groupId) : null;
    if (groupId && (!group || group.project_key !== key)) return failResult(ReasonCode.NOT_FOUND, "Task group does not exist in this project");
    return okResult(groupId ? { group } : { groups: this.registry.activity.groups(key) });
  }

  async stopTasks(project: string, groupId: string): Promise<ToolResult> {
    const key = normalizePath(project).key;
    const group = this.registry.activity.group(groupId) as unknown as TaskGroup | null;
    if (!group || group.project_key !== key) return failResult(ReasonCode.NOT_FOUND, "Task group does not exist in this project");
    if (group.status === "STOPPED") return okResult({ group });
    const job = this.jobs.get(groupId);
    if (job) { job.cancelled = true; await job.done; }
    const fresh = this.registry.activity.group(groupId) as unknown as TaskGroup;
    fresh.status = "STOPPING"; this.saveGroup(fresh);
    const failures: string[] = [];
    for (const entry of [...fresh.tasks].reverse()) {
      if (!entry.terminal_id) { entry.status = "STOPPED"; continue; }
      const row = this.registry.get(entry.terminal_id);
      if (row && row.generation !== entry.generation) { failures.push(`${entry.name}: terminal generation changed; not stopped`); continue; }
      if (row && ["RUNNING", "DETACHED"].includes(row.status)) {
        try {
          const stopped = await this.sessions.stop({ id: row.id, generation: row.generation, projectRoot: project, force: true });
          if (!stopped.ok) { failures.push(`${entry.name}: ${stopped.message}`); continue; }
        } catch (error) { failures.push(`${entry.name}: ${String(error)}`); continue; }
      }
      entry.status = "STOPPED";
    }
    fresh.status = failures.length ? "NEEDS_ATTENTION" : "STOPPED"; fresh.error = failures.join("; ") || null; this.saveGroup(fresh);
    return failures.length ? failResult(ReasonCode.TASK_FAILED, fresh.error!, { group: fresh }) : okResult({ group: fresh });
  }

  private selection(params: Record<string, unknown>) { return { group: typeof params.group === "string" ? params.group : undefined, tasks: Array.isArray(params.tasks) ? params.tasks.map(String) : undefined }; }
  private saveGroup(group: TaskGroup): void {
    if (this.disposed) return;
    group.updated_at = Date.now();
    const previous = this.registry.activity.group(group.group_id);
    this.registry.activity.saveGroup(group.project_key, group.operation_id, group);
    if (previous?.status !== group.status) this.registry.activity.append(group.project_key, `tasks.${group.status.toLowerCase()}`, null, null, { group_id: group.group_id, status: group.status });
  }

  private async executeTasks(plan: TaskPlan, group: TaskGroup, environments: Record<string, Record<string, string>>, job: { cancelled: boolean }): Promise<void> {
    const check = () => { if (this.disposed || job.cancelled) throw new Error("Task orchestration cancelled"); };
    try {
      for (const entry of group.tasks) {
        check();
        const task = plan.tasks[entry.name]!;
        for (const dependency of task.depends_on) {
          const prior = group.tasks.find(item => item.name === dependency);
          const run = prior?.run_id ? this.registry.activity.run(prior.run_id) : null;
          if (run) await this.syncRun(run);
          if (prior?.type === "service" && prior.run_id && runFinished(this.registry.activity.run(prior.run_id)!)) throw new Error(`${entry.name}: dependency ${dependency} exited before startup`);
        }
        entry.status = "STARTING"; this.saveGroup(group);
        const created = await this.sessions.create({ name: `tg-${group.group_id.slice(0, 8)}-${entry.name}`, projectRoot: plan.project_root, cwd: task.cwd, env: environments[entry.name], keepAwake: task.keep_awake });
        if (!created.ok || !created.terminal || created.reused) throw new Error(`${entry.name}: ${created.reused ? "terminal name already in use" : created.message}`);
        entry.terminal_id = created.terminal.id; entry.generation = created.terminal.generation; this.saveGroup(group);
        check();
        const accepted = await this.run(plan.project_root, { id: entry.terminal_id, generation: entry.generation, command: task.command, operation_id: `${group.group_id}:${entry.name}` }, `tasks-${group.group_id}`);
        if (!accepted.ok || !accepted.run) throw new Error(`${entry.name}: ${accepted.message}`);
        entry.run_id = accepted.run.run_id; entry.status = "RUNNING"; this.saveGroup(group);
        const deadline = Date.now() + (task.type === "service" ? task.ready?.timeout_ms ?? 30000 : task.timeout_ms);
        let ready = false;
        while (Date.now() < deadline) {
          check();
          const run = this.registry.activity.run(entry.run_id)!; await this.syncRun(run);
          const current = this.registry.activity.run(entry.run_id)!;
          if (runFinished(current)) {
            if (task.type === "command" && current.status === "COMPLETED" && current.exit_code === 0) { ready = true; break; }
            throw new Error(`${entry.name}: command ended (${current.status}, exit ${current.exit_code ?? "unknown"})`);
          }
          if (task.type === "service" && current.status === "RUNNING" && await this.taskReady(task, entry.terminal_id!, entry.generation!)) { ready = true; break; }
          await sleep(150);
        }
        if (!ready) throw new Error(`${entry.name}: ${task.type === "service" ? "readiness" : "command"} timeout`);
        entry.status = task.type === "service" ? "READY" : "COMPLETED"; this.saveGroup(group);
      }
      group.status = group.tasks.some(entry => entry.type === "service") ? "READY" : "COMPLETED"; this.saveGroup(group);
    } catch (error) {
      if (this.disposed) return;
      group.status = job.cancelled ? "NEEDS_ATTENTION" : "FAILED";
      group.error = error instanceof Error ? error.message : String(error);
      const active = group.tasks.find(entry => entry.status === "STARTING" || entry.status === "RUNNING");
      if (active) { active.status = "FAILED"; active.error = group.error; }
      this.saveGroup(group);
      // Keep already-started terminals visible for diagnosis; stopTasks is an
      // explicit, generation-checked cleanup and never stops unrelated shells.
    }
  }

  private async taskReady(task: ProjectTask, id: string, generation: number): Promise<boolean> {
    if (!task.ready) return true;
    if (task.ready.type === "log") {
      const store = OutputStore.open(id, generation);
      try { return Boolean(store && (await store.search({ query: task.ready.pattern, maxHits: 1 })).length); }
      finally { store?.close(); }
    }
    if (task.ready.type === "port") return new Promise(resolve => {
      const socket = net.createConnection({ host: "127.0.0.1", port: task.ready!.type === "port" ? task.ready!.port : 0 });
      const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
      socket.setTimeout(500, () => finish(false)); socket.once("connect", () => finish(true)); socket.once("error", () => finish(false));
    });
    try { const response = await fetch(task.ready.url, { signal: AbortSignal.timeout(1000), redirect: "error" }); await response.body?.cancel(); return response.ok; }
    catch { return false; }
  }

  private async tick(): Promise<void> {
    if (this.ticking || this.disposed) return;
    this.ticking = true;
    try {
      const pending = this.registry.activity.pendingRuns();
      for (const run of pending) await this.syncRun(run);
      for (const value of this.registry.activity.activeGroups()) {
        const group = value as unknown as TaskGroup;
        if (group.status !== "READY") continue;
        for (const entry of group.tasks) {
          const run = entry.run_id ? this.registry.activity.run(entry.run_id) : null;
          if (entry.type === "service" && run && runFinished(run)) { entry.status = "FAILED"; entry.error = "Service exited"; group.status = "FAILED"; group.error = `${entry.name}: service exited`; this.saveGroup(group); break; }
        }
      }
      const liveIds = this.sessions.liveIds();
      const live = new Set(liveIds);
      for (const id of [...this.storageStates.keys()]) if (!live.has(id)) this.storageStates.delete(id);
      // Command tracking stays at 500ms. Worker diagnostics RPCs are skipped on
      // idle ticks so an unused terminal does not get pinged twice a second.
      const now = Date.now();
      const diagEvery = pending.length ? 500 : 5000;
      if (now - this.lastDiagAt < diagEvery) return;
      this.lastDiagAt = now;
      for (const id of liveIds) {
        const detail = await this.sessions.readWorkerDetails(id, "diagnostics", 250);
        if (this.disposed) return;
        const state = typeof detail?.persistence_state === "string" ? detail.persistence_state : null;
        if (state && state !== this.storageStates.get(id)) {
          const previous = this.storageStates.get(id); this.storageStates.set(id, state);
          if (state === "degraded" || previous === "degraded") this.registry.activity.terminalEvent(id, `storage.${state}`, { pending_bytes: detail?.pending_bytes, output_dropped_bytes: detail?.output_dropped_bytes });
        }
      }
    } catch { /* next tick retries; diagnostics must not crash the daemon */ }
    finally { this.ticking = false; }
  }
}

type WorkerRuntimeView = { runtime?: { build_id?: string; worker_impl?: string; worker_build_id?: string } };

/**
 * A worker from another build than the one this daemon would start now: its
 * TermBridge build differs from the daemon's, or it is a native worker whose
 * binary has been rebuilt since it started (the daemon build alone cannot see
 * that, since a native worker reports the build of the daemon that spawned it).
 */
export function mixedWorkerBuild(worker: WorkerRuntimeView | null, nativeBuildId: string | null): boolean {
  const runtime = worker?.runtime;
  if (!runtime?.build_id) return false;
  if (runtime.build_id !== RUNTIME.build_id) return true;
  return runtime.worker_impl === "rust" && Boolean(nativeBuildId && runtime.worker_build_id && runtime.worker_build_id !== nativeBuildId);
}
