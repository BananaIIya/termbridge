import net from "node:net";
import { randomUUID } from "node:crypto";

import {
  encodeFrame,
  FrameParser,
  PROTOCOL_VERSION,
  PRODUCT_VERSION,
  ReasonCode,
  RpcErrorCode,
  writeFrameWithBackpressure,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse
} from "../../packages/protocol/index.js";
import { loadConfig, pipeNameForUser, readOrCreateToken } from "../../packages/security/index.js";
import { isProcessInJob } from "../../packages/windows-process/index.js";
import { buildDoctor } from "./doctor.js";
import { independenceReport } from "./process-tree.js";
import { Registry } from "./registry.js";
import { SessionManager } from "./sessions.js";

type SocketAttach = {
  id: string;
  listener: (event: { type: "output" | "exit"; data?: string; seq?: number; exitCode?: number | null }) => void;
};

export class IpcServer {
  private server: net.Server | null = null;
  private readonly token: string;
  private readonly startedAt = Date.now();
  private readonly attaches = new WeakMap<net.Socket, SocketAttach>();
  private readonly sockets = new Set<net.Socket>();
  /** Invoked (out of band) after a successful daemon.shutdown request. */
  onShutdownRequest: (() => void) | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly sessions: SessionManager
  ) {
    this.token = readOrCreateToken();
  }

  listen(pipe = pipeNameForUser()): Promise<string> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      server.on("error", reject);
      server.listen(pipe, () => {
        this.server = server;
        resolve(pipe);
      });
    });
  }

  close(): Promise<void> {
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
    const clientId = `cli-${randomUUID()}`;
    const cleanup = () => {
      this.sockets.delete(socket);
      const attached = this.attaches.get(socket);
      if (attached) {
        this.sessions.detach({ id: attached.id, listener: attached.listener, clientId });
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
        void this.handle(socket, message, clientId);
      }
    });
  }

  private async handle(socket: net.Socket, message: unknown, clientId: string): Promise<void> {
    const req = message as JsonRpcRequest & JsonRpcNotification;
    if (!req || req.jsonrpc !== "2.0" || !req.method) {
      writeResponse(socket, {
        jsonrpc: "2.0",
        id: null,
        error: { code: RpcErrorCode.INVALID_REQUEST, message: "Invalid JSON-RPC request" }
      });
      return;
    }
    if (req.auth !== this.token) {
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
    try {
      const result = await this.dispatch(socket, req.method, req.params ?? {}, req.client_id || clientId, isNotification);
      if (!isNotification) writeResponse(socket, { jsonrpc: "2.0", id: req.id, result });
    } catch (error) {
      if (isNotification) return;
      writeResponse(socket, {
        jsonrpc: "2.0",
        id: req.id,
        error: { code: RpcErrorCode.INTERNAL, message: error instanceof Error ? error.message : String(error) }
      });
    }
  }

  private async dispatch(
    socket: net.Socket,
    method: string,
    params: Record<string, unknown>,
    clientId: string,
    isNotification: boolean
  ): Promise<unknown> {
    const projectRoot = String(params.project_root ?? params.projectRoot ?? process.cwd());
    switch (method) {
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
          maxBytes: params.max_bytes !== undefined ? Number(params.max_bytes) : undefined,
          maxLines: params.max_lines !== undefined ? Number(params.max_lines) : undefined,
          format: params.format as "plain" | "ansi" | "screen" | "events" | undefined
        });
      case "terminal.send":
        if (isNotification) {
          this.sessions.sendQuiet({
            id: String(params.id ?? ""),
            generation: Number(params.generation),
            text: String(params.text ?? ""),
            submit: Boolean(params.submit),
            clientId
          });
          return;
        }
        return this.sessions.send({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          text: String(params.text ?? ""),
          submit: Boolean(params.submit),
          clientId
        });
      case "terminal.stop":
        return this.sessions.stop({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          force: Boolean(params.force),
          clientId
        });
      case "terminal.delete":
        return this.sessions.delete({
          id: String(params.id ?? ""),
          clientId,
          keepLogs: Boolean(params.keep_logs)
        });
      case "terminal.resize":
        return this.sessions.resize({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          cols: Number(params.cols),
          rows: Number(params.rows),
          clientId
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
        const listener = (event: { type: "output" | "exit"; data?: string; seq?: number; exitCode?: number | null }) => {
          const note: JsonRpcNotification =
            event.type === "exit"
              ? { jsonrpc: "2.0", method: "terminal.exit", params: { id, exit_code: event.exitCode ?? null } }
              : { jsonrpc: "2.0", method: "terminal.output", params: { id, data: event.data, seq: event.seq } };
          writeFrameWithBackpressure(socket, encodeFrame(note));
        };
        const result = await this.sessions.attach({
          id,
          generation: params.generation !== undefined ? Number(params.generation) : undefined,
          listener,
          clientId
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
          return this.sessions.releaseLease({ id: String(params.id ?? ""), clientId });
        }
        return this.sessions.acquireLease({
          id: String(params.id ?? ""),
          generation: Number(params.generation),
          clientId,
          ttlMs: params.ttl_ms !== undefined ? Number(params.ttl_ms) : undefined
        });
      case "ui.status": {
        const snap = this.sessions.snapshot();
        return { ok: true, code: ReasonCode.OK, message: "ok", daemon: this.health(), ...snap };
      }
      case "daemon.shutdown": {
        // Authenticated in-band shutdown so `termbridge daemon stop` never has to
        // kill a PID that Windows may have reused.
        const requestShutdown = this.onShutdownRequest;
        if (requestShutdown) setTimeout(requestShutdown, 100);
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
