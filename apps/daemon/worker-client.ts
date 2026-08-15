import net from "node:net";

import { encodeFrame, FrameParser, type JsonRpcNotification, type JsonRpcRequest, type JsonRpcResponse } from "../../packages/protocol/index.js";
import { readOrCreateToken } from "../../packages/security/index.js";

export class WorkerClient {
  private socket: net.Socket | null = null;
  private readonly parser = new FrameParser();
  private pending = new Map<number, (value: JsonRpcResponse) => void>();
  private nextId = 1;
  onNotification: ((note: JsonRpcNotification) => void) | null = null;
  onClose: (() => void) | null = null;

  constructor(
    private readonly pipe: string,
    private readonly token = readOrCreateToken()
  ) {}

  async connect(timeoutMs = 4000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(this.pipe);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("worker connect timeout"));
      }, timeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.socket = socket;
        resolve();
      });
      socket.on("data", (chunk) => {
        let messages: unknown[];
        try {
          messages = this.parser.push(chunk);
        } catch {
          socket.destroy();
          return;
        }
        for (const message of messages) {
          const rec = message as JsonRpcResponse & JsonRpcNotification;
          if ("id" in rec && typeof rec.id === "number" && this.pending.has(rec.id)) {
            this.pending.get(rec.id)!(rec);
            this.pending.delete(rec.id);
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
        this.socket = null;
        for (const resolvePending of this.pending.values()) {
          resolvePending({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "worker closed" } });
        }
        this.pending.clear();
        this.onClose?.();
      });
    });
  }

  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<T> {
    if (!this.socket || this.socket.destroyed) await this.connect();
    const id = this.nextId++;
    const payload: JsonRpcRequest = { jsonrpc: "2.0", id, method, params, auth: this.token };
    const raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("worker RPC timeout"));
      }, timeoutMs);
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      this.socket!.write(encodeFrame(payload));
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
    this.socket?.end();
    this.socket = null;
  }
}
