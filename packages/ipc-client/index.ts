import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodeFrame,
  failResult,
  FrameParser,
  ReasonCode,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ToolResult
} from "../protocol/index.js";
import { DAEMON_TASK_NAME, execFileHidden, pipeNameForUser, processExists, readOrCreateToken, readPidFile, stateRoot } from "../security/index.js";
import { startDetachedProcess } from "../windows-process/index.js";

export class DaemonClient {
  constructor(
    private readonly token = readOrCreateToken(),
    private readonly pipe = pipeNameForUser(),
    private readonly clientId = `cli-${randomUUID()}`
  ) {}

  async request<T extends object = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20000
  ): Promise<ToolResult<T>> {
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id: Date.now(),
      method,
      params,
      auth: this.token,
      client_id: this.clientId
    };
    const raw = await this.roundTrip(payload, timeoutMs);
    if ("error" in raw) {
      const code = (raw.error.data as { code?: string } | undefined)?.code;
      return failResult((code as typeof ReasonCode.AUTH_FAILED) || ReasonCode.DAEMON_UNAVAILABLE, raw.error.message) as ToolResult<T>;
    }
    return raw.result as ToolResult<T>;
  }

  async ensureReady(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        await this.request("ping", {}, 1000);
        return;
      } catch (error) {
        lastError = error;
        await sleep(150);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("daemon not reachable");
  }

  async ensureDaemon(): Promise<void> {
    await ensureDaemonRunning(this);
  }

  private roundTrip(payload: JsonRpcRequest, timeoutMs: number): Promise<JsonRpcResponse> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(this.pipe);
      const parser = new FrameParser();
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => {
          socket.destroy();
          reject(new Error("IPC timeout"));
        });
      }, timeoutMs);
      socket.on("connect", () => {
        socket.write(encodeFrame(payload));
      });
      socket.on("data", (chunk) => {
        try {
          const messages = parser.push(chunk);
          const first = messages[0] as JsonRpcResponse | undefined;
          if (first) {
            finish(() => {
              socket.end();
              resolve(first);
            });
          }
        } catch (error) {
          finish(() => {
            socket.destroy();
            reject(error);
          });
        }
      });
      socket.on("error", (error) => {
        finish(() => reject(error));
      });
    });
  }
}

export async function ensureDaemonRunning(client = new DaemonClient()): Promise<void> {
  const pid = readPidFile();
  if (pid && processExists(pid.pid)) {
    try {
      await client.ensureReady(2000);
      return;
    } catch {
      // fall through to restart
    }
  }
  startDaemonDetached();
  await client.ensureReady(10000);
}

export class IpcSession {
  private socket: net.Socket | null = null;
  private readonly parser = new FrameParser();
  private pending = new Map<string | number, (value: JsonRpcResponse) => void>();
  private nextId = 1;
  onNotification: ((note: JsonRpcNotification) => void) | null = null;

  constructor(
    private readonly token = readOrCreateToken(),
    private readonly pipe = pipeNameForUser(),
    private readonly clientId = `cli-${randomUUID()}`
  ) {}

  async connect(timeoutMs = 5000): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(this.pipe);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error("IPC connect timeout"));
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
          if ("id" in rec && rec.id !== undefined && rec.id !== null && this.pending.has(rec.id)) {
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
          resolvePending({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32000, message: "IPC closed" }
          });
        }
        this.pending.clear();
      });
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    if (!this.socket || this.socket.destroyed) return;
    this.socket.write(
      encodeFrame({
        jsonrpc: "2.0",
        method,
        params,
        auth: this.token,
        client_id: this.clientId
      })
    );
  }

  async request<T extends object = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20000
  ): Promise<ToolResult<T>> {
    if (!this.socket || this.socket.destroyed) await this.connect();
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
      auth: this.token,
      client_id: this.clientId
    };
    const raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("IPC timeout"));
      }, timeoutMs);
      this.pending.set(id, (value) => {
        clearTimeout(timer);
        resolve(value);
      });
      this.socket!.write(encodeFrame(payload));
    });
    if ("error" in raw) {
      const code = (raw.error.data as { code?: string } | undefined)?.code;
      return failResult((code as typeof ReasonCode.AUTH_FAILED) || ReasonCode.DAEMON_UNAVAILABLE, raw.error.message) as ToolResult<T>;
    }
    return raw.result as ToolResult<T>;
  }

  close(): void {
    this.socket?.end();
    this.socket = null;
  }
}

export function launchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", "tsx", entry];
}

export function startDaemonDetached(): number | undefined {
  if (process.platform === "win32" && !process.env.TERMBRIDGE_HOME) {
    try {
      execFileHidden("schtasks.exe", ["/Run", "/TN", DAEMON_TASK_NAME], { stdio: "ignore" });
      return undefined;
    } catch {
      // task not installed; fall through
    }
  }
  const entry = daemonEntry();
  return startDetachedProcess({
    executable: process.execPath,
    args: launchArgs(entry),
    cwd: repoRootFromHere(),
    env: { ...process.env }
  });
}

export function repoRootFromHere(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "apps", "daemon"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

export function daemonEntry(): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", "daemon", "main.js");
  const source = path.join(root, "apps", "daemon", "main.ts");
  if (fs.existsSync(compiled)) return compiled;
  return source;
}

export function cliEntry(): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", "cli", "main.js");
  const source = path.join(root, "apps", "cli", "main.ts");
  if (fs.existsSync(compiled)) return compiled;
  return source;
}

export function claimPasteCommand(token: string): string {
  const shim = process.platform === "win32"
    ? path.join(stateRoot(), "bin", "termbridge.cmd")
    : path.join(stateRoot(), "bin", "termbridge");
  const parts = fs.existsSync(shim)
    ? [shim, "claim", "--token", token]
    : [process.execPath, ...launchArgs(cliEntry()), "claim", "--token", token];
  const quoted = parts.map(quoteCmdArg).join(" ");
  const home = process.env.TERMBRIDGE_HOME;
  if (process.platform === "win32") {
    const prefix = home ? `$env:TERMBRIDGE_HOME='${home.replace(/'/g, "''")}'; ` : "";
    return `${prefix}& ${quoted}`;
  }
  const prefix = home ? `TERMBRIDGE_HOME='${home.replace(/'/g, `'\\''`)}' ` : "";
  return `${prefix}${quoted}`;
}

function quote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function quoteCmdArg(value: string): string {
  if (/^[A-Za-z0-9_.:\\/-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
