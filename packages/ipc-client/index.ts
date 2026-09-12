import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  encodeFrame,
  failResult,
  FrameParser,
  PROTOCOL_VERSION,
  ReasonCode,
  RpcErrorCode,
  type JsonRpcFailure,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ToolResult
} from "../protocol/index.js";
import { DAEMON_TASK_NAME, execFileHidden, launchAgentLabel, launchAgentPlistPath, pipeNameForUser, processExists, readOrCreateToken, readPidFile, stateRoot } from "../security/index.js";
import { startDetachedProcess } from "../process-control/index.js";
import { quotePosixArg } from "../platform/index.js";

export class DaemonClient {
  private readonly session: IpcSession;

  constructor(
    token = readOrCreateToken(),
    pipe = pipeNameForUser(),
    clientId = `cli-${randomUUID()}`
  ) {
    this.session = new IpcSession(token, pipe, clientId);
  }

  async request<T extends object = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 20000
  ): Promise<ToolResult<T>> {
    return this.session.request<T>(method, params, timeoutMs);
  }

  async ensureReady(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        await this.session.connect(Math.max(100, Math.min(1000, deadline - Date.now())));
        const ping = await this.session.request<{ protocol?: number }>("ping", {}, 1000);
        if (!ping.ok) throw new Error(ping.message || "daemon ping failed");
        const advertised = Number(ping.protocol);
        if (Number.isFinite(advertised) && advertised !== PROTOCOL_VERSION) {
          throw Object.assign(
            new Error(`Incompatible daemon protocol ${advertised} (client ${PROTOCOL_VERSION})`),
            { code: ReasonCode.PROTOCOL_MISMATCH }
          );
        }
        return;
      } catch (error) {
        lastError = error;
        this.session.close();
        await sleep(150);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("daemon not reachable");
  }

  async ensureDaemon(): Promise<void> {
    await ensureDaemonRunning(this);
  }

  close(): void {
    this.session.close();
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
  private connecting: { socket: net.Socket; promise: Promise<void> } | null = null;
  private pending = new Map<string | number, { socket: net.Socket; resolve: (value: JsonRpcResponse) => void }>();
  private nextId = 1;
  onNotification: ((note: JsonRpcNotification) => void) | null = null;
  /** Called when the active transport connection is lost (daemon restart, pipe error). */
  onClose: (() => void) | null = null;

  constructor(
    private readonly token = readOrCreateToken(),
    private readonly pipe = pipeNameForUser(),
    private readonly clientId = `cli-${randomUUID()}`
  ) {}

  async connect(timeoutMs = 5000): Promise<void> {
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
        reject(new Error("IPC connect timeout"));
      }, timeoutMs);
      socket.once("connect", () => {
        if (settled) return;
        if (this.connecting?.socket !== socket) {
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          reject(new Error("IPC connect cancelled"));
          return;
        }
        settled = true;
        clearTimeout(timer);
        socket.unref();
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
          const responseId = "id" in rec && rec.id !== undefined && rec.id !== null ? rec.id : null;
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
          reject(new Error("IPC closed during connect"));
        }
        const wasCurrent = this.socket === socket;
        if (wasCurrent) {
          this.socket = null;
          this.onClose?.();
        }
        for (const [id, pending] of this.pending) {
          if (pending.socket !== socket) continue;
          pending.resolve({
            jsonrpc: "2.0",
            id,
            error: { code: -32000, message: "IPC closed" }
          });
          this.pending.delete(id);
        }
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
    try {
      if (!this.socket || this.socket.destroyed) await this.connect();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failResult(ReasonCode.DAEMON_UNAVAILABLE, message) as ToolResult<T>;
    }
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error("IPC is not connected");
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      params,
      auth: this.token,
      client_id: this.clientId
    };
    let raw: JsonRpcResponse;
    try {
      raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
        const entry = { socket, resolve };
        const timer = setTimeout(() => {
          if (this.pending.get(id) === entry) this.pending.delete(id);
          reject(new Error("IPC timeout"));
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
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return failResult(ReasonCode.DAEMON_UNAVAILABLE, message) as ToolResult<T>;
    }
    if ("error" in raw) {
      return mapRpcError(raw) as ToolResult<T>;
    }
    return raw.result as ToolResult<T>;
  }

  close(): void {
    const connecting = this.connecting;
    this.connecting = null;
    connecting?.socket.destroy();
    this.socket?.destroy();
    this.socket = null;
  }
}

function mapRpcError(raw: JsonRpcFailure): ReturnType<typeof failResult> {
  const dataCode = (raw.error.data as { code?: string } | undefined)?.code;
  if (dataCode === ReasonCode.AUTH_FAILED) return failResult(ReasonCode.AUTH_FAILED, raw.error.message);
  if (dataCode && dataCode !== ReasonCode.DAEMON_UNAVAILABLE) {
    return failResult(dataCode as typeof ReasonCode.INVALID_ARGUMENT, raw.error.message);
  }
  if (raw.error.code === RpcErrorCode.AUTH) return failResult(ReasonCode.AUTH_FAILED, raw.error.message);
  if (raw.error.code === RpcErrorCode.METHOD_NOT_FOUND || raw.error.code === RpcErrorCode.INTERNAL) {
    return failResult(ReasonCode.INVALID_ARGUMENT, raw.error.message);
  }
  const message = raw.error.message || "";
  if (/IPC (closed|timeout)|not connected/i.test(message)) {
    return failResult(ReasonCode.DAEMON_UNAVAILABLE, message);
  }
  return failResult(ReasonCode.INVALID_ARGUMENT, raw.error.message);
}

export function launchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", import.meta.resolve("tsx"), entry];
}

export function startDaemonDetached(): number | undefined {
  if (process.platform === "darwin") {
    try {
      const file = launchAgentPlistPath();
      if (fs.existsSync(file)) {
        const installedHome = execFileHidden("/usr/bin/plutil", ["-extract", "EnvironmentVariables.TERMBRIDGE_HOME", "raw", "-o", "-", file]).trim();
        // Installed wrappers/MCP set TERMBRIDGE_HOME too. Use the launch agent
        // only when it manages this same instance, never a different home.
        if (path.resolve(installedHome) === stateRoot()) {
          const pid = readPidFile();
          const alive = Boolean(pid?.pid && processExists(pid.pid));
          if (alive) {
            execFileHidden("/bin/launchctl", ["kickstart", `gui/${process.getuid!()}/${launchAgentLabel()}`]);
            return undefined;
          }
          // A clean shutdown leaves the LaunchAgent loaded but not running
          // (KeepAlive SuccessfulExit=false). kickstart is then a no-op, so
          // fall through and spawn a detached daemon for this HOME.
        }
      }
    } catch {
      // No installed agent (e.g. repository development); start a detached daemon.
    }
  }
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
  if (fileURLToPath(import.meta.url).endsWith(".ts") && fs.existsSync(source)) return source;
  if (fs.existsSync(compiled)) return compiled;
  return source;
}

export function cliEntry(): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", "cli", "main.js");
  const source = path.join(root, "apps", "cli", "main.ts");
  if (fileURLToPath(import.meta.url).endsWith(".ts") && fs.existsSync(source)) return source;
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

function quoteCmdArg(value: string): string {
  if (process.platform !== "win32") return /^[A-Za-z0-9_.:/-]+$/.test(value) ? value : quotePosixArg(value);
  if (/^[A-Za-z0-9_.:\\/-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
