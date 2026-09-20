/**
 * A daemon-side client for one worker socket, for tests that talk to a worker
 * directly. Test-only: the production client is native/daemon/src/worker_client.rs.
 * `call` checks params and results against packages/worker-protocol so a worker
 * that drifts from the contract fails here with the offending fields named.
 */
import net from "node:net";

import { currentAuthToken } from "../../packages/auth/index.js";
import { encodeFrame, FrameParser, type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponse } from "../../packages/protocol/index.js";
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
  private pending = new Map<number, { socket: net.Socket; resolve: (value: JsonRpcResponse) => void }>();
  private nextId = 1;
  onNotification: ((note: WorkerNotification) => void) | null = null;
  onClose: (() => void) | null = null;

  constructor(private readonly pipe: string, private readonly tokenOverride?: string) {}

  private auth(): string {
    return this.tokenOverride ?? currentAuthToken();
  }

  async connect(timeoutMs = 4000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    const socket = net.connect(this.pipe);
    const parser = new FrameParser();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; socket.destroy(); reject(new Error("worker connect timeout")); } }, timeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.on("data", (chunk) => {
        let messages: unknown[];
        try { messages = parser.push(chunk); } catch { socket.destroy(); return; }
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
      socket.on("error", (error) => { if (!settled) { settled = true; clearTimeout(timer); reject(error); } });
      socket.on("close", () => {
        if (!settled) { settled = true; clearTimeout(timer); reject(new Error("worker closed during connect")); }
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
  }

  /** A contract method: params and result are checked against packages/worker-protocol. */
  async call<M extends WorkerMethod>(method: M, params: WorkerParams<M>, timeoutMs?: number): Promise<WorkerResult<M>> {
    const schema = WorkerSchemas.methods[method];
    const outgoing = schema.params.safeParse(params);
    if (!outgoing.success) throw new WorkerProtocolError(method, "params", describeIssues(outgoing.error));
    const raw = await this.request(method, outgoing.data as Record<string, unknown>, timeoutMs);
    const incoming = schema.result.safeParse(raw);
    if (!incoming.success) throw new WorkerProtocolError(method, "result", describeIssues(incoming.error));
    return incoming.data as WorkerResult<M>;
  }

  /** Untyped: for probing the wire directly. */
  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    if (!this.socket || this.socket.destroyed) await this.connect();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("worker is not connected");
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: "2.0", id, method, params, auth: this.auth() };
    const raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const entry = { socket, resolve };
      const timer = setTimeout(() => { if (this.pending.get(id) === entry) this.pending.delete(id); reject(new Error("worker RPC timeout")); }, timeoutMs);
      entry.resolve = (value) => { clearTimeout(timer); resolve(value); };
      this.pending.set(id, entry);
      try { socket.write(encodeFrame(payload)); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
    if ("error" in raw) throw new Error(raw.error.message);
    return raw.result as T;
  }

  /** Fire-and-forget: `send` and `unsubscribe` are accepted without an id. */
  notify<M extends "send" | "unsubscribe">(method: M, params: WorkerParams<M>): void {
    if (!this.socket || this.socket.destroyed) return;
    const outgoing = WorkerSchemas.methods[method].params.safeParse(params);
    if (!outgoing.success) throw new WorkerProtocolError(method, "params", describeIssues(outgoing.error));
    this.socket.write(encodeFrame({ jsonrpc: "2.0", method, params: outgoing.data, auth: this.auth() }));
  }

  private dispatchNotification(note: JsonRpcNotification): void {
    if (!this.onNotification || !isWorkerNotificationMethod(note.method)) return;
    const checked = WorkerSchemas.notifications[note.method].safeParse(note.params);
    if (!checked.success) return;
    this.onNotification({ method: note.method, params: checked.data } as WorkerNotification);
  }

  close(): void {
    this.onClose = null;
    this.onNotification = null;
    this.socket?.destroy();
    this.socket = null;
  }
}
