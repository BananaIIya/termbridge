import net from "node:net";

import { encodeFrame, FrameParser, type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponse } from "../../packages/protocol/index.js";
import { readOrCreateToken } from "../../packages/security/index.js";

export class WorkerClient {
  private socket: net.Socket | null = null;
  private connecting: { socket: net.Socket; promise: Promise<void> } | null = null;
  private pending = new Map<number, { socket: net.Socket; resolve: (value: JsonRpcResponse) => void }>();
  private nextId = 1;
  onNotification: ((note: JsonRpcNotification) => void) | null = null;
  onClose: (() => void) | null = null;

  constructor(
    private readonly pipe: string,
    private readonly token = readOrCreateToken()
  ) {}

  async connect(timeoutMs = 4000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    if (this.connecting) return this.connecting.promise;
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
            this.onNotification?.(rec);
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

  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    if (!this.socket || this.socket.destroyed) await this.connect();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("worker is not connected");
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: "2.0", id, method, params, auth: this.token };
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
        socket.write(encodeFrame(payload));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
    if ("error" in raw) {
      throw new Error(raw.error.message);
    }
    return raw.result as T;
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(encodeFrame({ jsonrpc: "2.0", method, params, auth: this.token }));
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
