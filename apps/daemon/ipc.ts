import { prepareSocketDirectory, tokensEqual } from "../../packages/security/index.js";
import net from "node:net";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

import {
  encodeCursor,
  encodeFrame,
  failResult,
  FrameParser,
  PROTOCOL_VERSION,
  PRODUCT_VERSION,
  ReasonCode,
  RpcErrorCode,
  SequencedOutputWriter,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse
} from "../../packages/protocol/index.js";
import { loadConfig, normalizePath, pipeNameForUser, readOrCreateToken } from "../../packages/security/index.js";
import { isProcessInJob } from "../../packages/process-control/index.js";
import { buildDoctor } from "./doctor.js";
import { independenceReport } from "./process-tree.js";
import { Registry } from "./registry.js";
import { SessionManager, type AttachListener } from "./sessions.js";
import { FeatureService } from "./features.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";

type SocketAttach = {
  id: string;
  listener: AttachListener;
};

type ConnectionState = {
  clientId: string;
  projectRoot?: string;
};

export class IpcServer {
  readonly features: FeatureService;
  private server: net.Server | null = null;
  private readonly token: string;
  private readonly startedAt = Date.now();
  private readonly attaches = new WeakMap<net.Socket, SocketAttach>();
  private readonly connections = new WeakMap<net.Socket, ConnectionState>();
  private readonly sockets = new Set<net.Socket>();
  private readonly inflight = new WeakMap<net.Socket, number>();
  /** Invoked (out of band) after a successful daemon.shutdown request. */
  onShutdownRequest: ((options?: { killWorkers?: boolean }) => void) | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly sessions: SessionManager
  ) {
    this.token = readOrCreateToken();
    this.features = new FeatureService(registry, sessions);
  }

  listen(pipe = pipeNameForUser()): Promise<string> {
    return new Promise((resolve, reject) => {
      if (process.platform !== "win32") prepareSocketDirectory(pipe);
      const server = net.createServer((socket) => this.onConnection(socket));
      server.on("error", reject);
      server.listen(pipe, () => {
        if (process.platform !== "win32") fs.chmodSync(pipe, 0o600);
        this.server = server;
        resolve(pipe);
      });
    });
  }

  close(): Promise<void> {
    this.features.close();
    return new Promise((resolve) => {
      for (const socket of this.sockets) {
        try {
          socket.destroy();
        } catch {
          // ignore
        }
      }
      this.sockets.clear();
      const server = this.server;
      this.server = null;
      if (!server) {
        resolve();
        return;
      }
      const timer = setTimeout(() => resolve(), 1000);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private onConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("error", () => socket.destroy());
    const parser = new FrameParser();
    const state: ConnectionState = { clientId: `cli-${randomUUID()}` };
    this.connections.set(socket, state);
    const cleanup = () => {
      this.sockets.delete(socket);
      this.connections.delete(socket);
      this.sessions.releaseClient(state.clientId);
      const attached = this.attaches.get(socket);
      if (attached) {
        this.sessions.detach({ id: attached.id, listener: attached.listener, clientId: state.clientId });
        this.attaches.delete(socket);
      }
    };
    socket.on("close", cleanup);
    socket.on("data", (chunk) => {
      let messages: unknown[];
      try {
        messages = parser.push(chunk);
      } catch (error) {
        writeResponse(socket, {
          jsonrpc: "2.0",
          id: null,
          error: { code: RpcErrorCode.PARSE, message: error instanceof Error ? error.message : "parse error" }
        });
        socket.end();
        return;
      }
      for (const message of messages) {
        void this.handle(socket, message, state);
      }
    });
  }

  private async handle(socket: net.Socket, message: unknown, state: ConnectionState): Promise<void> {
    if (socket.destroyed) return;
    const req = message as JsonRpcRequest & JsonRpcNotification;
    if (!req || req.jsonrpc !== "2.0" || !req.method) {
      writeResponse(socket, {
        jsonrpc: "2.0",
        id: null,
        error: { code: RpcErrorCode.INVALID_REQUEST, message: "Invalid JSON-RPC request" }
      });
      return;
    }
    if (typeof req.auth !== "string" || !tokensEqual(req.auth, this.token)) {
      if (req.id !== undefined) {
        writeResponse(socket, {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: RpcErrorCode.AUTH, message: "Authentication failed", data: { code: ReasonCode.AUTH_FAILED } }
        });
      }
      return;
    }
    const isNotification = req.id === undefined;
    const running = (this.inflight.get(socket) ?? 0) + 1;
    if (running > 32) {
      if (!isNotification) {
        writeResponse(socket, {
          jsonrpc: "2.0",
          id: req.id,
          error: { code: RpcErrorCode.INTERNAL, message: "too many in-flight requests", data: { code: ReasonCode.INVALID_ARGUMENT } }
        });
      }
      return;
    }
    this.inflight.set(socket, running);
    try {
      // client_id on the wire is ignored: the connection-scoped id is the only
      // principal used for lease, audit and attach. Callers cannot impersonate.
      const result = await this.dispatch(socket, req.method, req.params ?? {}, state, isNotification);
      if (!isNotification) writeResponse(socket, { jsonrpc: "2.0", id: req.id, result });
    } catch (error) {
      if (isNotification) return;
      const rpcCode = (error as { rpcCode?: number }).rpcCode ?? RpcErrorCode.INTERNAL;
      writeResponse(socket, {
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: rpcCode,
          message: error instanceof Error ? error.message : String(error),
          data: { code: ReasonCode.INVALID_ARGUMENT }
        }
      });
    } finally {
      this.inflight.set(socket, Math.max(0, (this.inflight.get(socket) ?? 1) - 1));
      if (socket.destroyed) this.sessions.releaseClient(state.clientId);
    }
  }

  private async dispatch(
    socket: net.Socket,
    method: string,
    params: Record<string, unknown>,
    state: ConnectionState,
    isNotification: boolean
  ): Promise<unknown> {
    const clientId = state.clientId;
    const rawProject = params.project_root ?? params.projectRoot;
    if (WRITE_METHODS.has(method) && !(typeof rawProject === "string" && rawProject.trim()) && !state.projectRoot) {
      return failResult(ReasonCode.INVALID_ARGUMENT, "project_root is required");
    }
    const projectRoot = bindProjectRoot(state, params);
    switch (method) {
      case "terminal.run": return this.features.run(projectRoot, params, clientId);
      case "terminal.wait_run": return this.features.waitRun(projectRoot, String(params.run_id ?? ""), Number(params.timeout_ms ?? 5000));
      case "terminal.runs": return this.features.listRuns(projectRoot, params);
      case "terminal.events": return this.features.events(projectRoot, params);
      case "terminal.history": return this.features.history(projectRoot, String(params.id ?? ""));
      case "terminal.history_read": return this.features.historyRead(projectRoot, params);
      case "terminal.history_search": return this.features.historyRead(projectRoot, params, true);
      case "terminal.diagnostics": return this.features.diagnostics(projectRoot, params.bundle === true);
      case "tasks.plan": return this.features.taskPlan(projectRoot, params);
      case "tasks.start": return this.features.startTasks(projectRoot, params);
      case "tasks.status": return this.features.taskStatus(projectRoot, params.group_id ? String(params.group_id) : undefined);
      case "tasks.stop": return this.features.stopTasks(projectRoot, String(params.group_id ?? ""));
      case "ping":
        return { ok: true, pong: true, protocol: PROTOCOL_VERSION };
      case "health":
        return this.health();
      case "terminal.create":
        return this.sessions.create({
          name: String(params.name ?? ""),
          projectRoot,
          cwd: params.cwd ? String(params.cwd) : undefined,
          command: params.command ? String(params.command) : undefined,
          cols: params.cols !== undefined ? Number(params.cols) : undefined,
          rows: params.rows !== undefined ? Number(params.rows) : undefined,
          // Absent means "do not change it"; only an explicit false turns it off.
          keepAwake: params.keep_awake === undefined ? undefined : params.keep_awake === true,
          clientId
        });
      case "terminal.list":
        return this.sessions.list(projectRoot);
      case "terminal.inspect":
        return this.sessions.inspect({
          id: params.id ? String(params.id) : undefined,
          name: params.name ? String(params.name) : undefined,
          projectRoot
        });
      case "terminal.read":
        return this.sessions.read({
          cursor: String(params.cursor ?? ""),
          projectRoot,
          maxBytes: params.max_bytes !== undefined ? Number(params.max_bytes) : undefined,
          maxLines: params.max_lines !== undefined ? Number(params.max_lines) : undefined,
          format: params.format as "plain" | "ansi" | "screen" | "events" | undefined
        });
      case "terminal.send":
        if (isNotification) {
          const sent = this.sessions.sendQuiet({
            id: String(params.id ?? ""),
            generation: Number(params.generation),
            text: String(params.text ?? ""),
            submit: Boolean(params.submit),
            clientId,
            projectRoot
          });
          if (!sent.ok) socket.write(encodeFrame({ jsonrpc: "2.0", method: "terminal.input_rejected", params: { id: String(params.id ?? ""), code: sent.code, message: sent.message, holder: sent.holder, until: sent.until } }));
          return;
        }
        return this.sessions.send({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          text: String(params.text ?? ""),
          submit: Boolean(params.submit),
          clientId,
          projectRoot
        });
      case "terminal.stop":
        return this.sessions.stop({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          force: Boolean(params.force),
          clientId,
          projectRoot
        });
      case "terminal.delete":
        return this.sessions.delete({
          id: String(params.id ?? ""),
          clientId,
          keepLogs: Boolean(params.keep_logs),
          projectRoot
        });
      case "terminal.resize":
        return this.sessions.resize({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          cols: Number(params.cols),
          rows: Number(params.rows),
          clientId,
          projectRoot
        });
      case "terminal.detach": {
        const attached = this.attaches.get(socket);
        if (!attached) return { ok: true, code: ReasonCode.OK, message: "Not attached" };
        const result = this.sessions.detach({ id: attached.id, listener: attached.listener, clientId });
        this.attaches.delete(socket);
        return result;
      }
      case "terminal.attach": {
        const existing = this.attaches.get(socket);
        if (existing) {
          this.sessions.detach({ id: existing.id, listener: existing.listener, clientId });
          this.attaches.delete(socket);
        }
        const id = String(params.id ?? "");
        const generation = params.generation !== undefined ? Number(params.generation) : 1;
        const writer = new SequencedOutputWriter(socket);
        writer.onGap = (gap) => {
          const note: JsonRpcNotification = {
            jsonrpc: "2.0",
            method: "terminal.gap",
            params: {
              id,
              from_seq: gap.fromSeq,
              to_seq: gap.toSeq,
              next_cursor: encodeCursor({ terminalId: id, generation, nextSeq: gap.fromSeq })
            }
          };
          writer.write(encodeFrame(note));
        };
        const listener: AttachListener = (event) => {
          const note: JsonRpcNotification =
            event.type === "exit"
              ? { jsonrpc: "2.0", method: "terminal.exit", params: { id, exit_code: event.exitCode ?? null, ...event.details } }
              : { jsonrpc: "2.0", method: "terminal.output", params: { id, data: event.data, seq: event.seq } };
          writer.write(encodeFrame(note), event.type === "output" ? event.seq : undefined);
        };
        const result = await this.sessions.attach({
          id,
          generation: params.generation !== undefined ? Number(params.generation) : undefined,
          listener,
          clientId,
          projectRoot
        });
        if (result.ok) this.attaches.set(socket, { id, listener });
        return result;
      }
      case "terminal.wait":
        return this.sessions.wait({
          id: params.id ? String(params.id) : undefined,
          name: params.name ? String(params.name) : undefined,
          cursor: params.cursor ? String(params.cursor) : undefined,
          projectRoot,
          pattern: params.pattern ? String(params.pattern) : undefined,
          regex: Boolean(params.regex),
          timeoutMs: params.timeout_ms !== undefined ? Number(params.timeout_ms) : undefined,
          exit: Boolean(params.exit)
        });
      case "terminal.search":
        return this.sessions.search({
          id: params.id ? String(params.id) : undefined,
          name: params.name ? String(params.name) : undefined,
          projectRoot,
          query: String(params.query ?? ""),
          regex: Boolean(params.regex),
          maxHits: params.max_hits !== undefined ? Number(params.max_hits) : undefined
        });
      case "terminal.claim_prepare":
        return this.sessions.prepareClaim({
          name: String(params.name ?? ""),
          projectRoot,
          cwd: params.cwd ? String(params.cwd) : undefined,
          command: params.command ? String(params.command) : undefined,
          cols: params.cols !== undefined ? Number(params.cols) : undefined,
          rows: params.rows !== undefined ? Number(params.rows) : undefined,
          clientId
        });
      case "terminal.claim_complete":
        return this.sessions.completeClaim({
          token: String(params.token ?? ""),
          cwd: params.cwd ? String(params.cwd) : undefined,
          cols: params.cols !== undefined ? Number(params.cols) : undefined,
          rows: params.rows !== undefined ? Number(params.rows) : undefined,
          clientId
        });
      case "terminal.lease":
        if (params.release) {
          return this.sessions.releaseLease({ id: String(params.id ?? ""), clientId, projectRoot });
        }
        return this.sessions.acquireLease({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          clientId,
          ttlMs: params.ttl_ms !== undefined ? Number(params.ttl_ms) : undefined,
          projectRoot
        });
      case "ui.status": {
        const ids = new Set(this.registry.historyTerminals(normalizePath(projectRoot).key).map(row => String(row.id)));
        const workers = this.sessions.workerHealth().filter(worker => ids.has(worker.id));
        return {
          daemon: { ...this.health(), live_terminals: this.sessions.liveIds().filter(id => ids.has(id)), workers },
          state_transitions: this.sessions.stateTransitions(200).filter(transition => ids.has(transition.id)).slice(-20),
          workers,
          ...await this.features.diagnostics(projectRoot)
        };
      }
      case "daemon.shutdown": {
        // Authenticated in-band shutdown so `termbridge daemon stop` never has to
        // kill a PID that Windows may have reused. kill_workers=true is used by
        // uninstall to also terminate managed terminals.
        const requestShutdown = this.onShutdownRequest;
        if (requestShutdown) setTimeout(() => requestShutdown({ killWorkers: Boolean(params.kill_workers) }), 100);
        return { ok: true, code: ReasonCode.OK, message: "Daemon shutting down" };
      }
      case "audit.list":
        return { ok: true, code: ReasonCode.OK, message: "ok", events: this.registry.listAudit(Number(params.limit ?? 50)) };
      case "terminal.doctor":
        return buildDoctor(projectRoot, this.registry, this.sessions, Boolean(this.server?.listening));
      default:
        throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: RpcErrorCode.METHOD_NOT_FOUND });
    }
  }

  health(): Record<string, unknown> {
    const independent = independenceReport(process.pid);
    const inJob = isProcessInJob(process.pid);
    return {
      ok: true,
      product: "termbridged",
      version: PRODUCT_VERSION,
      runtime: RUNTIME,
      protocol: PROTOCOL_VERSION,
      pid: process.pid,
      ppid: process.ppid,
      started_at: this.startedAt,
      uptime_ms: Date.now() - this.startedAt,
      independent: independent.independent,
      independence_reason: independent.reason,
      in_job: inJob,
      live_terminals: this.sessions.liveIds(),
      workers: this.sessions.workerHealth(),
      config: loadConfig().daemon
    };
  }

}

function writeResponse(socket: net.Socket, response: JsonRpcResponse): void {
  if (socket.destroyed) return;
  socket.write(encodeFrame(response));
}

const WRITE_METHODS = new Set([
  "terminal.run",
  "tasks.start",
  "tasks.stop",
  "terminal.create",
  "terminal.send",
  "terminal.stop",
  "terminal.delete",
  "terminal.resize",
  "terminal.attach",
  "terminal.lease",
  "terminal.claim_prepare"
]);

/** Remember project_root on the connection so later id-only calls stay scoped. */
function bindProjectRoot(state: ConnectionState, params: Record<string, unknown>): string {
  const raw = params.project_root ?? params.projectRoot;
  if (typeof raw === "string" && raw.trim()) state.projectRoot = raw;
  return String(state.projectRoot ?? process.cwd());
}
