#!/usr/bin/env node
import net from "node:net";

import { OutputStore } from "../../packages/output-store/index.js";
import {
  clampReadBytes,
  clampReadLines,
  clampSearchHits,
  compileUserRegex,
  encodeFrame,
  FrameParser,
  ReasonCode,
  RpcErrorCode,
  stripAnsi,
  writeFrameWithBackpressure,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse
} from "../../packages/protocol/index.js";
import { writeScreenCheckpoint } from "../../packages/screen-model/checkpoint.js";
import { ScreenModel } from "../../packages/screen-model/index.js";
import {
  loadConfig,
  readOrCreateToken,
  removeWorkerMeta,
  workerPipeName,
  writeWorkerMeta
} from "../../packages/security/index.js";
import { processStartTime, sendCtrlC, sendSubmit, spawnManagedPty } from "../../packages/terminal-core/index.js";
import { startKillJobHolder } from "../../packages/windows-process/index.js";

const id = process.env.TERMBRIDGE_WORKER_ID || "";
const generation = Number(process.env.TERMBRIDGE_GENERATION || "1");
const cwd = process.env.TERMBRIDGE_CWD || process.cwd();
const cols = Number(process.env.TERMBRIDGE_COLS || "120");
const rows = Number(process.env.TERMBRIDGE_ROWS || "40");
const initialCommand = process.env.TERMBRIDGE_COMMAND || "";
const token = readOrCreateToken();
const config = loadConfig();

if (!id) {
  process.stderr.write("TERMBRIDGE_WORKER_ID is required\n");
  process.exit(2);
}

process.on("uncaughtException", (error) => {
  try {
    process.stderr.write(`worker uncaught ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  } catch {
    // ignore
  }
});
process.on("unhandledRejection", (error) => {
  try {
    process.stderr.write(`worker rejection ${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  } catch {
    // ignore
  }
});

const jobHolder = await startKillJobHolder(process.pid);

const spawned = spawnManagedPty({ cwd, cols, rows });
const store = new OutputStore({
  terminalId: id,
  generation,
  maxMemoryBytes: config.retention.max_memory_mb_per_terminal * 1024 * 1024
});
const screen = new ScreenModel(cols, rows);
const subscribers = new Set<net.Socket>();
let exited: { code: number | null } | null = null;
let pending = "";
let flushTimer: NodeJS.Timeout | null = null;
let initialSent = !initialCommand;
let initialTimer: NodeJS.Timeout | null = null;
const FLUSH_MS = 50;
const FLUSH_BYTES = 16 * 1024;

function looksLikePrompt(text: string): boolean {
  const tail = stripAnsi(text).slice(-120);
  return /(?:^|\n)PS [^\n]*>\s*$/m.test(tail) || /(?:^|\n)[A-Za-z]:\\[^\n]*>\s*$/m.test(tail);
}

let persistBroken = false;

function flushOutput(): void {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pending) return;
  const data = pending;
  pending = "";
  try {
    store.append(Buffer.from(data, "utf8"));
    screen.write(data);
    if (!initialSent && looksLikePrompt(data)) sendInitial();
    if (store.latestSeq % 20 === 0) {
      void screen.snapshotReady().then((snap) => writeScreenCheckpoint(id, generation, snap));
    }
  } catch (error) {
    if (!persistBroken) {
      persistBroken = true;
      try {
        process.stderr.write(
          `worker persist failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`
        );
      } catch {
        // ignore
      }
    }
  }
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.output",
    params: { id, data, seq: store.latestSeq }
  };
  const frame = encodeFrame(note);
  for (const socket of [...subscribers]) {
    if (!writeFrameWithBackpressure(socket, frame)) {
      if (socket.destroyed) subscribers.delete(socket);
    }
  }
}

function queueOutput(data: string): void {
  pending += data;
  if (pending.length >= FLUSH_BYTES) {
    flushOutput();
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(flushOutput, FLUSH_MS);
    flushTimer.unref();
  }
}

function sendInitial(): void {
  if (initialSent || !initialCommand) return;
  initialSent = true;
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  try {
    sendSubmit(spawned.pty, initialCommand);
  } catch {
    // ignore
  }
}

function applySend(params: Record<string, unknown>): { ok: boolean; code?: string; message: string } {
  if (exited) return { ok: false, code: ReasonCode.TERMINAL_EXITED, message: "Worker shell has exited" };
  const text = String(params.text ?? "");
  if (params.submit) sendSubmit(spawned.pty, text);
  else spawned.pty.write(text);
  return { ok: true, message: "Input written" };
}

spawned.pty.onData((data: string) => {
  queueOutput(data);
});

spawned.pty.onExit(({ exitCode }) => {
  void finalizeExit(exitCode ?? null);
});

if (initialCommand) {
  initialTimer = setTimeout(sendInitial, 3000);
  initialTimer.unref();
}

async function finalizeExit(code: number | null): Promise<void> {
  if (exited) return;
  exited = { code };
  flushOutput();
  try {
    writeScreenCheckpoint(id, generation, await screen.snapshotReady());
  } catch {
    // ignore
  }
  store.close();
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.exit",
    params: { id, exit_code: exited.code }
  };
  const frame = encodeFrame(note);
  const pendingWrites: Promise<void>[] = [];
  for (const socket of subscribers) {
    if (socket.destroyed) continue;
    pendingWrites.push(
      new Promise((resolve) => {
        const ok = socket.write(frame, () => resolve());
        if (ok) resolve();
        else socket.once("drain", () => resolve());
        setTimeout(resolve, 150);
      })
    );
  }
  await Promise.all(pendingWrites);
  removeWorkerMeta(id);
  try {
    jobHolder?.stdin.end();
  } catch {
    // ignore
  }
  setTimeout(() => process.exit(0), 20);
}

async function reply(req: JsonRpcRequest): Promise<unknown> {
  const params = req.params ?? {};
  switch (req.method) {
    case "ping":
      return { ok: true, pid: process.pid, ptyPid: spawned.pty.pid, exited };
    case "inspect":
      flushOutput();
      return {
        ok: true,
        pid: spawned.pty.pid,
        worker_pid: process.pid,
        generation,
        latest_seq: store.latestSeq,
        oldest_seq: store.oldestSeq,
        encoding: spawned.launch.encoding,
        shell: spawned.launch.kind,
        screen: await screen.snapshotReady(),
        recent_output: store.recentText(8 * 1024),
        recent_output_plain: stripAnsi(store.recentText(8 * 1024)),
        exited
      };
    case "read": {
      flushOutput();
      const fromSeq = Number(params.from_seq ?? params.fromSeq ?? 1);
      const slice = store.read({
        fromSeq,
        maxBytes: clampReadBytes(params.max_bytes ?? 32 * 1024),
        maxLines: clampReadLines(params.max_lines ?? 200)
      });
      return { ok: true, ...slice, events: slice.events.map((event) => ({ seq: event.seq, ts: event.ts, b64: event.bytes.toString("base64") })) };
    }
    case "send": {
      const result = applySend(params);
      return { ok: result.ok, code: result.code ?? (result.ok ? ReasonCode.OK : ReasonCode.TERMINAL_EXITED), message: result.message };
    }
    case "resize": {
      const nextCols = Math.max(20, Math.min(400, Number(params.cols)));
      const nextRows = Math.max(5, Math.min(120, Number(params.rows)));
      spawned.pty.resize(nextCols, nextRows);
      screen.resize(nextCols, nextRows);
      return { ok: true, cols: nextCols, rows: nextRows };
    }
    case "search": {
      flushOutput();
      let matcher: ((text: string) => boolean) | undefined;
      if (params.regex) {
        const re = compileUserRegex(String(params.query ?? ""));
        matcher = (text) => re.test(text);
      }
      return {
        ok: true,
        hits: store.search({
          query: String(params.query ?? ""),
          regex: Boolean(params.regex),
          fromSeq: params.from_seq !== undefined ? Number(params.from_seq) : undefined,
          maxHits: clampSearchHits(params.max_hits),
          matcher
        })
      };
    }
    case "stop": {
      if (!params.force) sendCtrlC(spawned.pty);
      if (params.force) {
        try {
          spawned.pty.kill();
        } catch {
          // ignore
        }
      }
      return { ok: true, message: "Stop requested" };
    }
    case "shutdown": {
      try {
        spawned.pty.kill();
      } catch {
        // ignore
      }
      setTimeout(() => process.exit(0), 100);
      return { ok: true };
    }
    case "subscribe":
      return { ok: true };
    default:
      throw Object.assign(new Error(`unknown method ${req.method}`), { rpcCode: RpcErrorCode.METHOD_NOT_FOUND });
  }
}

const server = net.createServer((socket) => {
  const parser = new FrameParser();
  socket.on("error", () => socket.destroy());
  socket.on("close", () => subscribers.delete(socket));
  socket.on("data", (chunk) => {
    let messages: unknown[];
    try {
      messages = parser.push(chunk);
    } catch {
      socket.destroy();
      return;
    }
    for (const message of messages) {
      const req = message as JsonRpcRequest;
      if (!req || req.jsonrpc !== "2.0" || req.auth !== token) {
        if (req?.id !== undefined) {
          socket.write(
            encodeFrame({
              jsonrpc: "2.0",
              id: req?.id ?? null,
              error: { code: RpcErrorCode.AUTH, message: "worker auth failed" }
            } satisfies JsonRpcResponse)
          );
        }
        continue;
      }
      if (req.method === "subscribe") subscribers.add(socket);
      if (req.id === undefined) {
        if (req.method === "send") applySend(req.params ?? {});
        continue;
      }
      void reply(req)
        .then((result) => {
          if (!socket.destroyed) socket.write(encodeFrame({ jsonrpc: "2.0", id: req.id, result } satisfies JsonRpcResponse));
        })
        .catch((error: unknown) => {
          if (!socket.destroyed) {
            socket.write(
              encodeFrame({
                jsonrpc: "2.0",
                id: req.id,
                error: { code: RpcErrorCode.INTERNAL, message: error instanceof Error ? error.message : String(error) }
              } satisfies JsonRpcResponse)
            );
          }
        });
    }
  });
});

server.on("error", (error) => {
  process.stderr.write(`worker listen failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});

const pipe = workerPipeName(id);
server.listen(pipe, () => {
  writeWorkerMeta({
    id,
    generation,
    pid: process.pid,
    startedAt: Date.now(),
    pipe,
    ptyPid: spawned.pty.pid,
    ptyStartedAt: processStartTime(spawned.pty.pid),
    encoding: spawned.launch.encoding,
    shellKind: spawned.launch.kind
  });
});

process.on("SIGTERM", () => {
  try {
    spawned.pty.kill();
  } catch {
    // ignore
  }
  try {
    jobHolder?.stdin.end();
  } catch {
    // ignore
  }
  removeWorkerMeta(id);
  process.exit(0);
});
