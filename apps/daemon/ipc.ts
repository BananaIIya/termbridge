import { prepareSocketDirectory, dbPath, pipeNameForUser } from "../../packages/state-paths/index.js";
import { tokensEqual, currentAuthToken, readOrCreateToken } from "../../packages/auth/index.js";
import net from "node:net";
import fs from "node:fs";
import { randomUUID } from "node:crypto";

import {
  encodeCursor,
  encodeFrame,
  failResult,
  FrameParser,
  cacheEnabled,
  cacheStatsSnapshot,
  PROTOCOL_VERSION,
  PRODUCT_VERSION,
  ReasonCode,
  RpcErrorCode,
  SequencedOutputWriter,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse
} from "../../packages/protocol/index.js";
import { loadConfig } from "../../packages/config/index.js";
import { normalizePath } from "../../packages/project-scope/index.js";
import { isProcessInJob } from "../../packages/process-control/index.js";
import { buildDoctor } from "./doctor.js";
import { independenceReport } from "../../packages/process-control/ancestry.js";
import { Registry } from "./registry.js";
import { SessionManager, type AttachListener } from "./sessions.js";
import { FeatureService } from "./features.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
import { ClientMethods, describeClientIssues, isClientMethod, type ClientMethod, type ClientParams } from "../../packages/client-protocol/index.js";

type SocketAttach = {
  id: string;
  listener: AttachListener;
};

type DispatchContext = {
  socket: net.Socket;
  state: ConnectionState;
  clientId: string;
  projectRoot: string;
  isNotification: boolean;
};

type ConnectionState = {
  clientId: string;
  projectRoot?: string;
  abort: AbortController;
  attachChain: Promise<unknown>;
};

export class IpcServer {
  readonly features: FeatureService;
  private server: net.Server | null = null;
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
    readOrCreateToken();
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
    const state: ConnectionState = { clientId: `cli-${randomUUID()}`, abort: new AbortController(), attachChain: Promise.resolve() };
    this.connections.set(socket, state);
    const cleanup = () => {
      state.abort.abort();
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
    if (typeof req.auth !== "string" || !tokensEqual(req.auth, currentAuthToken())) {
      this.auditDenied(state.clientId, req.method, req.params ?? {}, ReasonCode.AUTH_FAILED);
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
          error: { code: RpcErrorCode.INTERNAL, message: "too many in-flight requests", data: { code: ReasonCode.RESOURCE_EXHAUSTED } }
        });
      }
      return;
    }
    this.inflight.set(socket, running);
    try {
      // client_id on the wire is ignored: the connection-scoped id is the only
      // principal used for lease, audit and attach. Callers cannot impersonate.
      const dispatch = () => socket.destroyed || state.abort.signal.aborted
        ? Promise.resolve(failResult(ReasonCode.WORKER_UNREACHABLE, "Connection closed"))
        : this.dispatch(socket, req.method, req.params ?? {}, state, isNotification);
      const operation = req.method === "terminal.attach" || req.method === "terminal.detach"
        ? state.attachChain.then(dispatch, dispatch) : dispatch();
      if (req.method === "terminal.attach" || req.method === "terminal.detach") state.attachChain = operation.catch(() => {});
      const result = await operation;
      if (result && typeof result === "object" && (result as { ok?: boolean }).ok === false) {
        const code = String((result as { code?: string }).code ?? "");
        if (
          code === ReasonCode.AUTH_FAILED ||
          code === ReasonCode.AUTH_SCOPE_DENIED ||
          code === ReasonCode.CONTROL_CONFLICT ||
          code === ReasonCode.PATH_NOT_ALLOWED
        ) {
          this.auditDenied(state.clientId, req.method, req.params ?? {}, code);
        }
      }
      if (!isNotification) writeResponse(socket, { jsonrpc: "2.0", id: req.id, result });
    } catch (error) {
      if (isNotification) return;
      const rpcCode = (error as { rpcCode?: number }).rpcCode ?? RpcErrorCode.INTERNAL;
      const message = error instanceof Error ? error.message : String(error);
      const exhausted = /EMFILE|ENFILE|ENOSPC|ENOMEM|too many open files/i.test(message);
      writeResponse(socket, {
        jsonrpc: "2.0",
        id: req.id,
        error: {
          code: rpcCode,
          message,
          data: { code: exhausted ? ReasonCode.RESOURCE_EXHAUSTED : ReasonCode.INVALID_ARGUMENT }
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
    if (!isClientMethod(method)) {
      throw Object.assign(new Error(`Method not found: ${method}`), { rpcCode: RpcErrorCode.METHOD_NOT_FOUND });
    }
    const spec = ClientMethods[method];
    const rawProject = params.project_root ?? params.projectRoot;
    if (spec.write && !(typeof rawProject === "string" && rawProject.trim()) && !state.projectRoot) {
      return failResult(ReasonCode.INVALID_ARGUMENT, "project_root is required");
    }
    const checked = spec.params.safeParse(params);
    if (!checked.success) {
      return failResult(ReasonCode.INVALID_ARGUMENT, `invalid params for ${method}: ${describeClientIssues(checked.error)}`);
    }
    const context: DispatchContext = { socket, state, clientId: state.clientId, projectRoot: bindProjectRoot(state, params), isNotification };
    const handler = this.handlers[method] as (params: unknown, context: DispatchContext) => unknown;
    return handler(checked.data, context);
  }

  /** One entry per client method (packages/client-protocol), receiving checked params. */
  private readonly handlers: { [M in ClientMethod]: (params: ClientParams<M>, context: DispatchContext) => unknown } = {
    "terminal.run": (params, { projectRoot, clientId }) => this.features.run(projectRoot, params, clientId),
    "terminal.wait_run": (params, { projectRoot }) => this.features.waitRun(projectRoot, params.run_id, params.timeout_ms),
    "terminal.runs": (params, { projectRoot }) => this.features.listRuns(projectRoot, params),
    "terminal.events": (params, { projectRoot }) => this.features.events(projectRoot, params),
    "terminal.history": (params, { projectRoot }) => this.features.history(projectRoot, params.id),
    "terminal.history_read": (params, { projectRoot }) => this.features.historyRead(projectRoot, params),
    "terminal.history_search": (params, { projectRoot }) => this.features.historyRead(projectRoot, params, true),
    "terminal.diagnostics": (params, { projectRoot }) => this.features.diagnostics(projectRoot, params.bundle),
    "tasks.plan": (params, { projectRoot }) => this.features.taskPlan(projectRoot, params),
    "tasks.start": (params, { projectRoot }) => this.features.startTasks(projectRoot, params),
    "tasks.status": (params, { projectRoot }) => this.features.taskStatus(projectRoot, params.group_id),
    "tasks.stop": (params, { projectRoot }) => this.features.stopTasks(projectRoot, params.group_id),
    ping: () => ({
      ok: true,
      pong: true,
      protocol: PROTOCOL_VERSION,
      ...(cacheEnabled() ? { cache: cacheStatsSnapshot() } : {})
    }),
    health: () => this.health(),
    "terminal.create": (params, { projectRoot, clientId }) => this.sessions.create({
      name: params.name,
      projectRoot,
      cwd: params.cwd,
      command: params.command,
      cols: params.cols,
      rows: params.rows,
      keepAwake: params.keep_awake,
      clientId
    }),
    "terminal.list": (_params, { projectRoot }) => this.sessions.list(projectRoot),
    "terminal.inspect": (params, { projectRoot }) => this.sessions.inspect({ id: params.id, name: params.name, projectRoot }),
    "terminal.read": (params, { projectRoot }) => this.sessions.read({
      cursor: params.cursor,
      projectRoot,
      maxBytes: params.max_bytes,
      maxLines: params.max_lines,
      format: params.format
    }),
    "terminal.send": (params, { socket, projectRoot, clientId, isNotification }) => {
      const input = { id: params.id, generation: params.generation, text: params.text, submit: params.submit, clientId, projectRoot };
      if (!isNotification) return this.sessions.send(input);
      const sent = this.sessions.sendQuiet(input);
      if (!sent.ok) socket.write(encodeFrame({ jsonrpc: "2.0", method: "terminal.input_rejected", params: { id: params.id, code: sent.code, message: sent.message, holder: sent.holder, until: sent.until } }));
      return undefined;
    },
    "terminal.stop": (params, { projectRoot, clientId }) => this.sessions.stop({ id: params.id, generation: params.generation, force: params.force, clientId, projectRoot }),
    "terminal.delete": (params, { projectRoot, clientId }) => this.sessions.delete({ id: params.id, generation: params.generation, clientId, keepLogs: params.keep_logs, projectRoot }),
    "terminal.resize": (params, { projectRoot, clientId }) => this.sessions.resize({ id: params.id, generation: params.generation, cols: params.cols, rows: params.rows, clientId, projectRoot }),
    "terminal.detach": (_params, { socket, clientId }) => {
      const attached = this.attaches.get(socket);
      if (!attached) return { ok: true, code: ReasonCode.OK, message: "Not attached" };
      const result = this.sessions.detach({ id: attached.id, listener: attached.listener, clientId });
      this.attaches.delete(socket);
      return result;
    },
    "terminal.attach": async (params, { socket, state, projectRoot, clientId }) => {
      const existing = this.attaches.get(socket);
      if (existing) {
        this.sessions.detach({ id: existing.id, listener: existing.listener, clientId });
        this.attaches.delete(socket);
      }
      const id = params.id;
      const writer = new SequencedOutputWriter(socket);
      writer.onGap = (gap) => {
        const note: JsonRpcNotification = {
          jsonrpc: "2.0",
          method: "terminal.gap",
          params: {
            id,
            from_seq: gap.fromSeq,
            to_seq: gap.toSeq,
            next_cursor: encodeCursor({ terminalId: id, generation: params.generation ?? 1, nextSeq: gap.fromSeq })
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
        generation: params.generation,
        listener,
        clientId,
        projectRoot,
        signal: state.abort.signal
      });
      if (result.ok) {
        if (socket.destroyed || state.abort.signal.aborted) this.sessions.detach({ id, listener, clientId });
        else this.attaches.set(socket, { id, listener });
      }
      return result;
    },
    "terminal.wait": (params, { projectRoot }) => this.sessions.wait({
      id: params.id,
      name: params.name,
      cursor: params.cursor,
      projectRoot,
      pattern: params.pattern,
      regex: params.regex,
      timeoutMs: params.timeout_ms,
      exit: params.exit
    }),
    "terminal.search": (params, { projectRoot }) => this.sessions.search({
      id: params.id,
      name: params.name,
      projectRoot,
      query: params.query,
      regex: params.regex,
      maxHits: params.max_hits
    }),
    "terminal.claim_prepare": (params, { projectRoot, clientId }) => this.sessions.prepareClaim({
      name: params.name,
      projectRoot,
      cwd: params.cwd,
      command: params.command,
      cols: params.cols,
      rows: params.rows,
      clientId
    }),
    "terminal.claim_complete": (params, { clientId }) => this.sessions.completeClaim({
      token: params.token,
      cwd: params.cwd,
      cols: params.cols,
      rows: params.rows,
      clientId
    }),
    "terminal.lease": (params, { projectRoot, clientId }) => params.release
      ? this.sessions.releaseLease({ id: params.id, clientId, projectRoot })
      : this.sessions.acquireLease({ id: params.id, generation: params.generation, clientId, ttlMs: params.ttl_ms, projectRoot }),
    "ui.status": async (params, { projectRoot }) => {
      const ids = new Set(this.registry.historyTerminals(normalizePath(projectRoot).key).map(row => String(row.id)));
      const workers = (await this.sessions.workerHealth()).filter(worker => ids.has(worker.id));
      const diagnostics = await this.features.diagnostics(projectRoot);
      const events = params.cursor
        ? await this.features.events(projectRoot, { cursor: params.cursor, timeout_ms: 0, limit: 100 })
        : { events: [], next_cursor: (diagnostics as { event_cursor?: string }).event_cursor, gap: false };
      return {
        ...diagnostics,
        workers,
        daemon: { live_terminals: this.sessions.liveIds().filter(id => ids.has(id)) },
        events: events.events ?? [],
        next_cursor: events.next_cursor,
        gap: events.gap ?? false
      };
    },
    "daemon.shutdown": (params) => {
      // Authenticated in-band shutdown so `termbridge daemon stop` never has to
      // kill a PID that Windows may have reused. kill_workers=true is used by
      // uninstall to also terminate managed terminals.
      const requestShutdown = this.onShutdownRequest;
      if (requestShutdown) setTimeout(() => requestShutdown({ killWorkers: params.kill_workers }), 100);
      return { ok: true, code: ReasonCode.OK, message: "Daemon shutting down" };
    },
    "audit.list": (params) => ({ ok: true, code: ReasonCode.OK, message: "ok", events: this.registry.listAudit(params.limit) }),
    "terminal.doctor": (_params, { projectRoot }) => buildDoctor(projectRoot, this.registry, this.sessions, Boolean(this.server?.listening))
  };

  private auditDenied(clientId: string, method: string, params: Record<string, unknown>, resultCode: string): void {
    const id = typeof params.id === "string" ? params.id : undefined;
    this.registry.audit({
      clientId,
      terminalId: id,
      action: method.replace(/^terminal\./, ""),
      resultCode
    });
  }

  async health(): Promise<Record<string, unknown>> {
    const independent = await independenceReport(process.pid);
    const inJob = isProcessInJob(process.pid);
    const listening = Boolean(this.server?.listening);
    const dbFile = dbPath();
    const dbPresent = fs.existsSync(dbFile);
    let registryWritable = dbPresent;
    try {
      if (dbPresent) fs.accessSync(dbFile, fs.constants.W_OK);
    } catch {
      registryWritable = false;
    }
    const workers = await this.sessions.workerHealth();
    const workersUnreachable = workers.filter((worker) => !worker.ok).length;
    const lostTerminals = this.registry.listAll().filter((row) => row.status === "LOST").length;
    const ok = independent.independent && listening && dbPresent && registryWritable && workersUnreachable === 0 && lostTerminals === 0;
    return {
      ok,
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
      workers,
      workers_unreachable: workersUnreachable,
      lost_terminals: lostTerminals,
      registry_writable: registryWritable,
      ipc_listening: listening,
      config: loadConfig().daemon
    };
  }

}

function writeResponse(socket: net.Socket, response: JsonRpcResponse): void {
  if (socket.destroyed) return;
  socket.write(encodeFrame(response));
}


/** Remember project_root on the connection so later id-only calls stay scoped. */
function bindProjectRoot(state: ConnectionState, params: Record<string, unknown>): string {
  const raw = params.project_root ?? params.projectRoot;
  if (typeof raw === "string" && raw.trim()) state.projectRoot = raw;
  return String(state.projectRoot ?? process.cwd());
}
