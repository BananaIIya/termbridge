import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import {
  encodeFrame,
  failResult,
  FrameParser,
  PROTOCOL_VERSION,
  ReasonCode,
  reasonCodeOr,
  RpcErrorCode,
  type JsonRpcFailure,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ToolResult
} from "../protocol/index.js";
import { execFileHidden } from "../platform/index.js";
import { daemonLaunch, repoRootFromHere } from "../entrypoints/index.js";
import { daemonLogPath, launchAgentLabel, launchAgentPlistPath, pipeNameForUser, stateRoot } from "../state-paths/index.js";
import { processExists, startDetachedProcess } from "../process-control/index.js";
import { recordThrottled } from "../diagnostics/index.js";
import { readOrCreateToken } from "../auth/index.js";
import { readPidFile } from "../fs-safe/index.js";
import { loadConfig } from "../config/index.js";

/** Bytes this client queues for a daemon that is not reading its socket. */
const MAX_OUTBOUND_BYTES = 1024 * 1024;

class OutboundFullError extends Error {
  readonly code = ReasonCode.RESOURCE_EXHAUSTED;
  constructor() {
    super("The daemon is not reading this connection; the request was not sent");
  }
}

function boundedFrame(socket: net.Socket, payload: JsonRpcRequest | JsonRpcNotification): Buffer {
  const frame = encodeFrame(payload);
  if (socket.writableLength + frame.length > MAX_OUTBOUND_BYTES) throw new OutboundFullError();
  return frame;
}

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

  /**
   * Connect and ping until the daemon answers or `timeoutMs` passes. An
   * AUTH_FAILED or protocol mismatch is final: retrying with the same token
   * or client cannot change the answer. `giveUp` lets a caller stop early on a
   * connection error it knows will not resolve (no daemon process at all).
   */
  async ensureReady(timeoutMs = 8000, options: { giveUp?: (error: unknown) => boolean } = {}): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        await this.session.connect(Math.max(100, Math.min(1000, deadline - Date.now())));
        const ping = await this.session.request<{ protocol?: number }>("ping", {}, 1000);
        if (!ping.ok) throw Object.assign(new Error(ping.message || "daemon ping failed"), { code: ping.code });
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
        if (finalReadinessError(error) || options.giveUp?.(error)) throw error;
        await sleep(150);
      }
    }
    throw lastError instanceof Error ? lastError : new Error("daemon not reachable");
  }

  async ensureDaemon(options: { explicitStart?: boolean } = {}): Promise<void> {
    await ensureDaemonRunning(this, options);
  }

  close(): void {
    this.session.close();
  }
}

export async function ensureDaemonRunning(client?: DaemonClient, options: { explicitStart?: boolean } = {}): Promise<void> {
  const probe = client ?? new DaemonClient();
  try {
    // A running daemon owns its configuration policy. Reach it even when a
    // fresh CLI/MCP process cannot parse config.json, so recovery stays usable.
    // With no socket to connect to and no daemon process, stop probing at once
    // instead of spending the whole budget before starting one.
    let unavailable: unknown;
    try {
      await probe.ensureReady(2000, { giveUp: (error) => nothingListening(error) && !daemonProcessAlive() });
      return;
    } catch (error) {
      // A daemon that refuses this process (sandboxed, wrong token) is running:
      // starting another one cannot help, and must not be attempted.
      if (finalReadinessError(error)) throw error;
      unavailable = error;
    }
    // Startup still fails closed: never replace invalid policy with defaults.
    const config = loadConfig();
    const automaticStart = config.daemon.autostart && config.daemon.start_mode !== "manual";
    if (!automaticStart && !options.explicitStart) {
      throw Object.assign(new Error("Daemon is unavailable and automatic startup is disabled; run termbridge daemon start explicitly.", { cause: unavailable }), { code: ReasonCode.DAEMON_UNAVAILABLE });
    }
    await startDaemonAndWait(probe, 10000);
  } finally {
    // The caller keeps an explicitly supplied client. A readiness-only probe
    // must release its socket, including when startup fails.
    if (!client) probe.close();
  }
}

/**
 * Start a daemon and wait until it answers. A daemon that exits before it
 * listens (it refuses to run sandboxed, or cannot take its state directory)
 * is reported at once with the last line it logged, not after the timeout.
 */
export async function startDaemonAndWait(client: DaemonClient, timeoutMs = 10000): Promise<void> {
  const started = startDaemonDetached();
  try {
    await client.ensureReady(timeoutMs, { giveUp: (error) => nothingListening(error) && started.exited() });
  } catch (error) {
    if (!started.exited() || finalReadinessError(error)) throw error;
    if (started.exitCode() === DAEMON_EXIT_SANDBOXED) {
      throw Object.assign(new Error("The daemon can't run inside a sandbox, and this command runs in one (for example Codex's or Claude Code's command sandbox). Start it once from an unsandboxed terminal with `termbridge daemon start`, or let the TermBridge MCP server start it.", { cause: error }), { code: ReasonCode.DAEMON_UNAVAILABLE });
    }
    const reason = lastDaemonLogLine();
    throw Object.assign(new Error(`The daemon exited during startup${reason ? `: ${reason}` : ""}. See ${daemonLogPath()}.`, { cause: error }), { code: ReasonCode.DAEMON_UNAVAILABLE });
  }
}

/** termbridged's exit status when it finds itself sandboxed (EX_NOPERM). */
export const DAEMON_EXIT_SANDBOXED = 77;

function finalReadinessError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === ReasonCode.AUTH_FAILED || code === ReasonCode.PROTOCOL_MISMATCH;
}

/** No socket file, or a socket file nobody accepts on. */
function nothingListening(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

function daemonProcessAlive(): boolean {
  const pid = readPidFile();
  return Boolean(pid?.pid && processExists(pid.pid));
}

function lastDaemonLogLine(): string | null {
  try {
    const text = fs.readFileSync(daemonLogPath(), "utf8");
    const lines = text.trimEnd().split("\n");
    // Lines start with an ISO timestamp; the reason is what follows it.
    return lines.at(-1)?.replace(/^\S+\s+/, "").slice(0, 400) || null;
  } catch {
    return null;
  }
}

export class IpcSession {
  private socket: net.Socket | null = null;
  private connecting: { socket: net.Socket; promise: Promise<void> } | null = null;
  private pending = new Map<string | number, { socket: net.Socket; resolve: (value: JsonRpcResponse) => void; reject: (error: Error) => void }>();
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
        recordThrottled("ipc_client:connect_timeout", 5000, "ipc_client", { outcome: "connect_timeout", timeout_ms: timeoutMs });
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
          messages = parser.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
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
          recordThrottled("ipc_client:closed", 5000, "ipc_client", { outcome: "closed_with_pending" });
          pending.reject(new Error("IPC closed"));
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

  /**
   * Fire-and-forget. Returns false when nothing was sent: disconnected, or
   * the daemon has stopped reading and the outbound queue is full. Dropped
   * terminal input is reported through onNotification as
   * terminal.input_rejected, the same as a refusal from the daemon.
   */
  notify(method: string, params: Record<string, unknown> = {}): boolean {
    try {
      if (!this.socket || this.socket.destroyed) throw new Error("The daemon is disconnected; this input was not sent");
      this.socket.write(boundedFrame(this.socket, {
        jsonrpc: "2.0",
        method,
        params,
        auth: this.token,
        client_id: this.clientId
      }));
      return true;
    } catch (error) {
      if (method === "terminal.send") {
        this.onNotification?.({
          jsonrpc: "2.0",
          method: "terminal.input_rejected",
          params: {
            id: params.id,
            code: error instanceof OutboundFullError ? error.code : ReasonCode.DAEMON_UNAVAILABLE,
            message: error instanceof Error ? error.message : String(error)
          }
        });
      }
      return false;
    }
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
    let deliveryAttempted = false;
    try {
      raw = await new Promise<JsonRpcResponse>((resolve, reject) => {
        const entry = { socket, resolve, reject: (error: Error) => { clearTimeout(timer); reject(error); } };
        const timer = setTimeout(() => {
          if (this.pending.get(id) === entry) this.pending.delete(id);
          recordThrottled(`ipc_client:timeout:${method}`, 5000, "ipc_client", { method, outcome: "timeout", timeout_ms: timeoutMs });
          reject(new Error("IPC timeout"));
        }, timeoutMs);
        entry.resolve = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        this.pending.set(id, entry);
        try {
          const frame = boundedFrame(socket, payload);
          deliveryAttempted = true;
          socket.write(frame);
        } catch (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Refused locally before any byte was written: definitely not sent.
      if (error instanceof OutboundFullError) {
        return failResult(ReasonCode.RESOURCE_EXHAUSTED, message) as ToolResult<T>;
      }
      if (deliveryAttempted && ["terminal.send", "terminal.run", "tasks.start"].includes(method)) {
        return failResult(ReasonCode.INPUT_UNCONFIRMED,
          `${message}. The request may have executed; inspect its state before retrying.`,
          { delivery: "unconfirmed", ...(typeof params.operation_id === "string" ? { operation_id: params.operation_id } : {}) }) as unknown as ToolResult<T>;
      }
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

export function mapRpcError(raw: JsonRpcFailure): ReturnType<typeof failResult> {
  const dataCode = (raw.error.data as { code?: string } | undefined)?.code;
  if (dataCode === ReasonCode.AUTH_FAILED) return failResult(ReasonCode.AUTH_FAILED, raw.error.message);
  if (dataCode && dataCode !== ReasonCode.DAEMON_UNAVAILABLE) {
    return failResult(reasonCodeOr(dataCode, ReasonCode.INVALID_ARGUMENT), raw.error.message);
  }
  if (raw.error.code === RpcErrorCode.AUTH) return failResult(ReasonCode.AUTH_FAILED, raw.error.message);
  // Neither is the caller's argument: an unknown method means this daemon is a
  // different version, and INTERNAL without a code is a daemon fault. Calling
  // them INVALID_ARGUMENT sends a model off to rewrite correct parameters.
  if (raw.error.code === RpcErrorCode.METHOD_NOT_FOUND) return failResult(ReasonCode.FEATURE_UNAVAILABLE, raw.error.message);
  if (raw.error.code === RpcErrorCode.INTERNAL) return failResult(ReasonCode.DAEMON_INTERNAL_ERROR, raw.error.message);
  const message = raw.error.message || "";
  if (/IPC (closed|timeout)|not connected/i.test(message)) {
    return failResult(ReasonCode.DAEMON_UNAVAILABLE, message);
  }
  return failResult(ReasonCode.INVALID_ARGUMENT, raw.error.message);
}

/**
 * Start the daemon in the background. `exited()` turns true once a daemon this
 * call spawned has exited; it stays false when launchd was asked to start it.
 */
export function startDaemonDetached(): { pid: number | undefined; exited: () => boolean; exitCode: () => number | null } {
  const mode = loadConfig().daemon.start_mode;
  if (process.platform === "darwin" && mode === "launch_agent") {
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
            return { pid: undefined, exited: () => false, exitCode: () => null };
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
  const { executable, args } = daemonLaunch();
  let exited = false;
  let exitCode: number | null = null;
  const pid = startDetachedProcess({
    executable,
    args,
    cwd: repoRootFromHere(),
    env: daemonEnvironment(process.env),
    onExit: (code) => { exited = true; exitCode = code; }
  });
  return { pid, exited: () => exited || pid === undefined, exitCode: () => exitCode };
}

const DAEMON_ENV_NAMES = new Set(["HOME", "USER", "LOGNAME", "PATH", "SHELL", "TMPDIR", "LANG", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING", "XDG_RUNTIME_DIR"]);

/**
 * The environment a daemon started on demand gets. Whoever starts it first
 * (an MCP server inside Codex, a shell that just exported a cloud key) must not
 * hand its variables to every managed shell and task. This matches what the
 * LaunchAgent provides; shells pick up the rest from their rc files.
 */
export function daemonEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (DAEMON_ENV_NAMES.has(name) || name.startsWith("LC_") || name.startsWith("TERMBRIDGE_"))) kept[name] = value;
  }
  return kept;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
