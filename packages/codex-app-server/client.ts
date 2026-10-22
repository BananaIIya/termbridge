import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { PRODUCT_VERSION, ReasonCode } from "../protocol/index.js";
import { appServerArgs, resolveCodexLaunch } from "./resolve-bin.js";
import { CODEX_CLIENT_INFO, CODEX_OPT_OUT_NOTIFICATIONS, CodexAppServerError, isRecord } from "./types.js";

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_BYTES = 8 * 1024;

export type CodexChild = {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
};

export type CodexAppServerClientOptions = {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  experimentalApi?: boolean;
};

export class CodexAppServerClient {
  private buf = "";
  private bufferBytes = 0;
  private closing: Promise<void> | null = null;
  private stderrTail = "";
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closed = false;
  private exited = false;
  private started = false;
  readonly experimentalApi: boolean;

  constructor(
    private readonly child: CodexChild,
    private readonly options: CodexAppServerClientOptions = {}
  ) {
    this.experimentalApi = options.experimentalApi !== false;
  }

  static async connectTo(
    child: CodexChild,
    options: CodexAppServerClientOptions = {}
  ): Promise<CodexAppServerClient> {
    const client = new CodexAppServerClient(child, options);
    client.start();
    try {
      await client.handshake();
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: Buffer | string) => {
      this.feed(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    this.child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.closed) return;
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.stderrTail = `${this.stderrTail}${text}`.slice(-STDERR_TAIL_BYTES);
    });
    this.child.on("exit", () => {
      this.exited = true;
      if (!this.closed) {
        this.failAll(
          new CodexAppServerError(
            ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
            `codex app-server exited before the request finished.${this.stderrHint()}`
          )
        );
      }
    });
    this.child.on("error", (error) => {
      this.terminate(
        new CodexAppServerError(
          ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
          `codex app-server spawn failed: ${error.message}`
        )
      );
    });
  }

  async handshake(): Promise<void> {
    const timeout = this.options.connectTimeoutMs ?? 15_000;
    const params = {
      clientInfo: { ...CODEX_CLIENT_INFO, version: PRODUCT_VERSION },
      capabilities: {
        experimentalApi: this.experimentalApi,
        requestAttestation: false,
        optOutNotificationMethods: CODEX_OPT_OUT_NOTIFICATIONS
      }
    };
    await this.request("initialize", params, timeout);
    this.notify("initialized");
  }

  async request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
    if (this.closed || this.exited) {
      throw new CodexAppServerError(ReasonCode.CODEX_APP_SERVER_UNAVAILABLE, "codex app-server connection is closed");
    }
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.options.requestTimeoutMs ?? 20_000;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CodexAppServerError(
            ReasonCode.CODEX_APP_SERVER_TIMEOUT,
            `codex app-server timed out waiting for ${method} (${timeout}ms).${this.stderrHint()}`,
            {
              recoveries: [
                {
                  action: "Retry, or check that `codex app-server --stdio` starts locally",
                  suggested_command: "codex app-server --help"
                }
              ]
            }
          )
        );
      }, timeout);
      // Kept referenced: a pending request is work in progress, and every way
      // it settles (reply, write failure, close, child exit) clears the timer.
      // An unref'd timer let a process with no other handles end before the
      // timeout fired (Node 22's test runner cancelled the tests that wait).
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.write({ method, id, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  close(): Promise<void> {
    return this.dispose(new CodexAppServerError(ReasonCode.CODEX_APP_SERVER_UNAVAILABLE, "codex app-server client closed"));
  }

  private terminate(error: CodexAppServerError): void { void this.dispose(error, true); }

  private dispose(error: CodexAppServerError, immediate = false): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.buf = "";
    this.bufferBytes = 0;
    this.stderrTail = "";
    this.failAll(error);
    this.closing = new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => { clearTimeout(timer); resolve(); };
      if (this.exited) { done(); return; }
      this.child.once("exit", done);
      timer = setTimeout(() => {
        try { this.child.kill("SIGTERM"); } catch { /* already gone */ }
        if (this.exited) { done(); return; }
        timer = setTimeout(() => {
          try { this.child.kill("SIGKILL"); } catch { /* already gone */ }
          done();
        }, 800);
      }, immediate ? 0 : 800);
      try { this.child.stdin.end(); } catch { /* continue bounded shutdown */ }
    });
    return this.closing;
  }

  lastStderr(): string {
    return this.stderrTail.trim();
  }

  private write(value: unknown): void {
    if (this.closed || this.exited || !this.child.stdin.writable) {
      throw new CodexAppServerError(ReasonCode.CODEX_APP_SERVER_UNAVAILABLE, "codex app-server stdin is not writable");
    }
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  private feed(chunk: string): void {
    if (this.closed) return;
    let start = 0;
    while (start < chunk.length && !this.closed) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      const bytes = Buffer.byteLength(part);
      if (this.bufferBytes + bytes > MAX_BUFFER_BYTES) {
        this.terminate(new CodexAppServerError(ReasonCode.CODEX_PROTOCOL_ERROR, "codex app-server frame exceeded 16 MiB"));
        return;
      }
      this.buf += part;
      this.bufferBytes += bytes;
      if (end < 0) return;
      const line = this.buf.trim();
      this.buf = "";
      this.bufferBytes = 0;
      if (line) this.handleLine(line);
      start = end + 1;
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.terminate(new CodexAppServerError(ReasonCode.CODEX_PROTOCOL_ERROR, "codex app-server sent invalid JSON"));
      return;
    }
    if (!isRecord(message)) return;
    if (message.id != null && this.pending.has(Number(message.id))) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      this.pending.delete(Number(message.id));
      clearTimeout(pending.timer);
      if (message.error != null) {
        pending.reject(this.rpcError(message.error));
        return;
      }
      pending.resolve(message.result);
      return;
    }
    if (typeof message.method === "string" && message.id != null) {
      try {
        this.write({
          id: message.id,
          error: { code: -32601, message: "Method not supported by TermBridge read-only client" }
        });
      } catch {
        // ignore
      }
    }
  }

  private rpcError(error: unknown): CodexAppServerError {
    const record = isRecord(error) ? error : {};
    const message = typeof record.message === "string" ? record.message : "codex app-server JSON-RPC error";
    const lower = message.toLowerCase();
    const notFound =
      lower.includes("not found") ||
      lower.includes("unknown thread") ||
      lower.includes("no such thread") ||
      lower.includes("no rollout");
    return new CodexAppServerError(notFound ? ReasonCode.CODEX_THREAD_NOT_FOUND : ReasonCode.CODEX_PROTOCOL_ERROR, message, {
      details: record
    });
  }

  private failAll(error: CodexAppServerError): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private stderrHint(): string {
    const tail = this.lastStderr();
    return tail ? ` stderr: ${tail.slice(0, 400)}` : "";
  }
}

export type OpenCodexOptions = CodexAppServerClientOptions & {
  env?: NodeJS.ProcessEnv;
  spawnImpl?: typeof spawn;
};

export async function openCodexAppServer(options: OpenCodexOptions = {}): Promise<CodexAppServerClient> {
  const env = options.env ?? process.env;
  const launch = resolveCodexLaunch(env);
  const args = [...launch.prefixArgs, ...appServerArgs(launch.transport)];
  const spawnImpl = options.spawnImpl ?? spawn;
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnImpl(launch.command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...env, RUST_LOG: env.TERMBRIDGE_CODEX_LOG || env.RUST_LOG || "error" }
    });
  } catch (error) {
    throw new CodexAppServerError(
      ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
      `failed to spawn Codex app-server: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  return CodexAppServerClient.connectTo(child, options);
}
