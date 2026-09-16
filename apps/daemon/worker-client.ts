import net from "node:net";

import { recordThrottled } from "../../packages/diagnostics/index.js";
import { encodeFrame, FrameParser, rpcTrace, type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponse } from "../../packages/protocol/index.js";
import { currentAuthToken } from "../../packages/auth/index.js";
import {
  describeIssues,
  isWorkerNotificationMethod,
  WorkerProtocolError,
  WorkerSchemas,
  type WorkerMethod,
  type WorkerNotification,
  type WorkerParams,
  type WorkerResult
} from "../../packages/worker-protocol/index.js";

export class WorkerClient {
  private socket: net.Socket | null = null;
  private connecting: { socket: net.Socket; promise: Promise<void> } | null = null;
  private pending = new Map<number, { socket: net.Socket; resolve: (value: JsonRpcResponse) => void }>();
  private nextId = 1;
  /** Receives only notifications that match packages/worker-protocol. */
  onNotification: ((note: WorkerNotification) => void) | null = null;
  onClose: (() => void) | null = null;

  constructor(
    private readonly pipe: string,
    private readonly tokenOverride?: string
  ) {}

  private auth(): string {
    return this.tokenOverride ?? currentAuthToken();
  }

  async connect(timeoutMs = 4000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting.promise;
    const t0 = performance.now();
    const socket = net.connect(this.pipe);
    const parser = new FrameParser();
    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("worker connect timeout"));
      }, timeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        if (this.connecting?.socket !== socket) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(new Error("worker connect cancelled"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        rpcTrace({ src: "worker-client", kind: "connect", pipe: this.pipe, ms: Number((performance.now() - t0).toFixed(3)) });
        resolve();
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
          const rec = message as JsonRpcResponse & JsonRpcNotification;
          const responseId = "id" in rec && typeof rec.id === "number" ? rec.id : null;
          const pending = responseId !== null ? this.pending.get(responseId) : undefined;
          if (pending?.socket === socket) {
            pending.resolve(rec);
            this.pending.delete(responseId!);
          } else if ("method" in rec && rec.method) {
            this.dispatchNotification(rec);
          }
        }
      });
      socket.on("error", (error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
      socket.on("close", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("worker closed during connect"));
        }
        const wasCurrent = this.socket === socket;
        if (wasCurrent) this.socket = null;
        for (const [id, pending] of this.pending) {
          if (pending.socket !== socket) continue;
          pending.resolve({ jsonrpc: "2.0", id, error: { code: -32000, message: "worker closed" } });
          this.pending.delete(id);
        }
        if (wasCurrent) this.onClose?.();
      });
    });
    const attempt = { socket, promise };
    this.connecting = attempt;
    try {
      await promise;
    } finally {
      if (this.connecting === attempt) this.connecting = null;
    }
  }

  /**
   * A contract method: params are checked before they are sent and the result
   * is checked before it is returned, so a worker that drifted from
   * packages/worker-protocol fails here with the offending fields named instead
   * of surfacing later as an undefined somewhere in the daemon.
   */
  async call<M extends WorkerMethod>(method: M, params: WorkerParams<M>, timeoutMs?: number): Promise<WorkerResult<M>> {
    const schema = WorkerSchemas.methods[method];
    const outgoing = schema.params.safeParse(params);
    if (!outgoing.success) throw this.violation(method, "params", describeIssues(outgoing.error));
    const raw = await this.request(method, outgoing.data as Record<string, unknown>, timeoutMs);
    const incoming = schema.result.safeParse(raw);
    if (!incoming.success) throw this.violation(method, "result", describeIssues(incoming.error));
    return incoming.data as WorkerResult<M>;
  }

  /** Untyped escape hatch for tests that probe the wire directly. Daemon code uses call(). */
  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    if (!this.socket || this.socket.destroyed) await this.connect();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("worker is not connected");
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: "2.0", id, method, params, auth: this.auth() };
    const reqFrame = encodeFrame(payload);
    const t0 = performance.now();
    const raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const entry = { socket, resolve };
      const timer = setTimeout(() => {
        if (this.pending.get(id) === entry) this.pending.delete(id);
        reject(new Error("worker RPC timeout"));
      }, timeoutMs);
      entry.resolve = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      this.pending.set(id, entry);
      try {
        socket.write(reqFrame);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
    const ms = Number((performance.now() - t0).toFixed(3));
    const respBytes = Buffer.byteLength(JSON.stringify(raw), "utf8") + 4;
    rpcTrace({
      src: "worker-client",
      kind: "rpc",
      method,
      reqBytes: reqFrame.length,
      respBytes,
      ms,
      error: "error" in raw
    });
    if ("error" in raw) {
      throw new Error(raw.error.message);
    }
    return raw.result as T;
  }

  /** Fire-and-forget: `send` (input) and `unsubscribe` are the methods a worker accepts without an id. */
  notify<M extends "send" | "unsubscribe">(method: M, params: WorkerParams<M>): void {
    if (!this.socket || this.socket.destroyed) return;
    const outgoing = WorkerSchemas.methods[method].params.safeParse(params);
    if (!outgoing.success) throw this.violation(method, "params", describeIssues(outgoing.error));
    this.socket.write(encodeFrame({ jsonrpc: "2.0", method, params: outgoing.data, auth: this.auth() }));
  }

  private dispatchNotification(note: JsonRpcNotification): void {
    if (!this.onNotification) return;
    if (!isWorkerNotificationMethod(note.method)) {
      this.violation(note.method, "notification", "unknown notification method");
      return;
    }
    const checked = WorkerSchemas.notifications[note.method].safeParse(note.params);
    if (!checked.success) {
      // Dropping is safe for every notification: output and seq are re-read on
      // the next read or ping, runs are persisted by the worker, and an exit the
      // daemon never hears about is recovered from the exit file once the worker
      // process is gone.
      this.violation(note.method, "notification", describeIssues(checked.error));
      return;
    }
    this.onNotification({ method: note.method, params: checked.data } as WorkerNotification);
  }

  private violation(method: string, direction: "params" | "result" | "notification", issues: string): WorkerProtocolError {
    const error = new WorkerProtocolError(method, direction, issues);
    // Field paths and schema messages only; never the offending values.
    recordThrottled(`worker_protocol:${method}:${direction}`, 30_000, "worker_protocol", { method, direction, issues });
    return error;
  }

  close(): void {
    this.onClose = null;
    this.onNotification = null;
    const connecting = this.connecting;
    this.connecting = null;
    connecting?.socket.destroy();
    this.socket?.destroy();
    this.socket = null;
  }
}
