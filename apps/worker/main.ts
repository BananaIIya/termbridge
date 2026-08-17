#!/usr/bin/env node
import net from "node:net";
import fs from "node:fs";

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
import { holdExclusiveSlot } from "./exclusive-run.js";

const id = process.env.TERMBRIDGE_WORKER_ID || "";
const generation = Number(process.env.TERMBRIDGE_GENERATION || "1");
const cwd = process.env.TERMBRIDGE_CWD || process.cwd();
const cols = Number(process.env.TERMBRIDGE_COLS || "120");
const rows = Number(process.env.TERMBRIDGE_ROWS || "40");
const initialCommand = process.env.TERMBRIDGE_COMMAND || "";
const token = readOrCreateToken();
const config = loadConfig();
const workerStartedAt = Date.now();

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

const spawned = spawnManagedPty({ cwd, cols, rows, initialCommand });
const store = new OutputStore({
  terminalId: id,
  generation,
  maxMemoryBytes: config.retention.max_memory_mb_per_terminal * 1024 * 1024
});
const screen = new ScreenModel(cols, rows);
// Body subscribers get full terminal.output frames; every connected daemon socket
// gets the tiny coalesced terminal.seq notifications either way.
const bodySubscribers = new Set<net.Socket>();
const clients = new Set<net.Socket>();
let exited: { code: number | null } | null = null;
let pending = "";
let flushTimer: NodeJS.Timeout | null = null;
const FLUSH_MS = 50;
const FLUSH_BYTES = 16 * 1024;
const MAX_PENDING_BYTES = 1024 * 1024;
const SEQ_NOTE_MS = 200;
const CHECKPOINT_MIN_MS = 500;
const PERSIST_RETRY_MIN_MS = 250;
const PERSIST_RETRY_MAX_MS = 5000;
let lastSeqNoteAt = 0;
let seqNoteTimer: NodeJS.Timeout | null = null;
let checkpointTimer: NodeJS.Timeout | null = null;
let checkpointRunning = false;
let checkpointDirty = false;
let checkpointNextDue = 0;
let persistRetryTimer: NodeJS.Timeout | null = null;
let persistRetryDelay = PERSIST_RETRY_MIN_MS;
const flushSlot: { current: Promise<void> | null } = { current: null };

let persistBroken = false;

let finalizePromise: Promise<void> | null = null;

function runCheckpoint(): void {
  checkpointNextDue = Date.now() + CHECKPOINT_MIN_MS;
  checkpointRunning = true;
  void screen
    .snapshotReady()
    .then((snap) => writeScreenCheckpoint(id, generation, snap))
    .catch(() => {})
    .finally(() => {
      checkpointRunning = false;
      if (checkpointDirty) {
        checkpointDirty = false;
        scheduleCheckpoint();
      }
    });
}

function scheduleCheckpoint(): void {
  if (checkpointRunning) {
    checkpointDirty = true;
    return;
  }
  if (checkpointTimer) return;
  const wait = Math.max(0, checkpointNextDue - Date.now());
  // Leading write when due, trailing timer otherwise: the last update inside a
  // throttle window still reaches the checkpoint instead of being dropped.
  checkpointTimer = setTimeout(
    () => {
      checkpointTimer = null;
      if (checkpointRunning) {
        checkpointDirty = true;
        return;
      }
      runCheckpoint();
    },
    wait
  );
  checkpointTimer.unref();
}

function cancelCheckpointTimer(): void {
  if (checkpointTimer) {
    clearTimeout(checkpointTimer);
    checkpointTimer = null;
  }
}

function emitSeqNote(): void {
  lastSeqNoteAt = Date.now();
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.seq",
    params: { id, generation, seq: store.durableSeq }
  };
  const frame = encodeFrame(note);
  for (const socket of [...clients]) {
    if (!writeFrameWithBackpressure(socket, frame) && socket.destroyed) clients.delete(socket);
  }
}

function noteSeq(): void {
  if (clients.size === 0) return;
  const elapsed = Date.now() - lastSeqNoteAt;
  if (elapsed >= SEQ_NOTE_MS) {
    emitSeqNote();
    return;
  }
  if (seqNoteTimer) return;
  // Trailing edge: the final seq inside a throttle window is still reported.
  seqNoteTimer = setTimeout(() => {
    seqNoteTimer = null;
    if (clients.size > 0) emitSeqNote();
  }, SEQ_NOTE_MS - elapsed);
  seqNoteTimer.unref();
}

function flushSeqNote(): void {
  if (seqNoteTimer) {
    clearTimeout(seqNoteTimer);
    seqNoteTimer = null;
  }
  if (clients.size > 0 && store.durableSeq > 0) emitSeqNote();
}

function schedulePersistRetry(): void {
  if (persistRetryTimer) return;
  // Without output-driven retries, bytes that failed to persist once would sit in
  // `pending` forever (no screen update, no notification, no registry seq).
  persistRetryTimer = setTimeout(
    () => {
      persistRetryTimer = null;
      void flushOutput();
    },
    persistRetryDelay
  );
  persistRetryTimer.unref();
  persistRetryDelay = Math.min(PERSIST_RETRY_MAX_MS, persistRetryDelay * 2);
}

/**
 * One writer at a time. Overlapping flushes used to reverse durable order
 * (failed batch prepended after a newer batch left `pending`). The in-flight
 * slot must be the task promise itself — wrapping it in `.finally()` left
 * the lock stuck and the next PTY batch never flushed.
 */
async function flushOutput(): Promise<void> {
  if (flushSlot.current) {
    await flushSlot.current;
    if (pending) return flushOutput();
    return;
  }
  const run = flushOutputUnlocked();
  holdExclusiveSlot(flushSlot, run);
  try {
    await run;
  } finally {
    // Clear synchronously before the pending re-check. A `run.finally()`
    // microtask would run too late and the recurse would see a stale slot.
    if (flushSlot.current === run) flushSlot.current = null;
  }
  if (pending) return flushOutput();
}

async function flushOutputUnlocked(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  while (pending) {
    const data = pending;
    pending = "";
    try {
      await store.appendAsync(Buffer.from(data, "utf8"));
    } catch (error) {
      // Keep the bytes so the next flush retries instead of silently dropping output.
      if (pending.length + data.length <= MAX_PENDING_BYTES) {
        pending = data + pending;
      } else if (!persistBroken) {
        persistBroken = true;
        try {
          process.stderr.write(
            `worker persist failed and pending buffer overflowed; dropping output: ${error instanceof Error ? error.message : String(error)}\n`
          );
        } catch {
          // ignore
        }
      }
      schedulePersistRetry();
      return;
    }
    persistRetryDelay = PERSIST_RETRY_MIN_MS;
    screen.write(data);
    scheduleCheckpoint();
    const note: JsonRpcNotification = {
      jsonrpc: "2.0",
      method: "terminal.output",
      params: { id, generation, data, seq: store.durableSeq }
    };
    const frame = encodeFrame(note);
    for (const socket of [...bodySubscribers]) {
      if (!writeFrameWithBackpressure(socket, frame)) {
        if (socket.destroyed) bodySubscribers.delete(socket);
      }
    }
    noteSeq();
  }
}

function queueOutput(data: string): void {
  pending += typeof data === "string" ? data : String(data);
  if (pending.length >= FLUSH_BYTES) {
    void flushOutput();
    return;
  }
  if (!flushTimer) {
    flushTimer = setTimeout(() => void flushOutput(), FLUSH_MS);
    flushTimer.unref();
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
  finalizePromise = finalizeExit(exitCode ?? null);
});

async function finalizeExit(code: number | null): Promise<void> {
  if (exited) return;
  exited = { code };
  if (persistRetryTimer) {
    clearTimeout(persistRetryTimer);
    persistRetryTimer = null;
  }
  cancelCheckpointTimer();
  await flushOutput();
  // The exit path is the last chance to report the true final seq; bypass the
  // throttle so the daemon registry is not left behind by up to SEQ_NOTE_MS.
  flushSeqNote();
  try {
    await writeScreenCheckpoint(id, generation, await screen.snapshotReady());
  } catch {
    // ignore
  }
  await store.closeAsync();
  const note: JsonRpcNotification = {
    jsonrpc: "2.0",
    method: "terminal.exit",
    params: { id, generation, exit_code: exited.code }
  };
  const frame = encodeFrame(note);
  const pendingWrites: Promise<void>[] = [];
  for (const socket of clients) {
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

/** Wait (bounded) for the exit path to flush checkpoint, seq and notifications. */
async function waitForFinalize(ms: number): Promise<void> {
  if (!finalizePromise) return;
  await Promise.race([finalizePromise, new Promise((resolve) => setTimeout(resolve, ms))]);
}

async function reply(req: JsonRpcRequest): Promise<unknown> {
  const params = req.params ?? {};
  switch (req.method) {
    case "ping":
      return {
        ok: true,
        pid: process.pid,
        worker_started_at: workerStartedAt,
        generation,
        ptyPid: spawned.pty.pid,
        exited
      };
    case "inspect":
      await flushOutput();
      return {
        ok: true,
        pid: spawned.pty.pid,
        worker_pid: process.pid,
        generation,
        latest_seq: store.latestSeq,
        durable_seq: store.durableSeq,
        persistence_state: store.persistenceState,
        oldest_seq: store.oldestSeq,
        encoding: spawned.launch.encoding,
        shell: spawned.launch.kind,
        screen: await screen.snapshotReady(),
        recent_output: store.recentText(8 * 1024),
        recent_output_plain: stripAnsi(store.recentText(8 * 1024)),
        last_output_at: store.lastEventTs(),
        exited
      };
    case "read": {
      await flushOutput();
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
      await flushOutput();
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
      // Reply first (the daemon RPC has a 2s timeout), then give finalizeExit
      // time to flush checkpoint, final seq and the exit notification before
      // the process disappears.
      setTimeout(
        () => {
          void waitForFinalize(1500).finally(() => process.exit(0));
        },
        100
      );
      return { ok: true };
    }
    case "subscribe":
      return { ok: true };
    case "unsubscribe":
      return { ok: true };
    default:
      throw Object.assign(new Error(`unknown method ${req.method}`), { rpcCode: RpcErrorCode.METHOD_NOT_FOUND });
  }
}

const server = net.createServer((socket) => {
  const parser = new FrameParser();
  clients.add(socket);
  socket.on("error", () => socket.destroy());
  socket.on("close", () => {
    clients.delete(socket);
    bodySubscribers.delete(socket);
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
      if (req.method === "subscribe") bodySubscribers.add(socket);
      if (req.method === "unsubscribe") bodySubscribers.delete(socket);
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

const pipe = workerPipeName(id, generation);
if (process.platform !== "win32") {
  // Unix socket parent directory (XDG_RUNTIME_DIR / tmp) may not exist yet.
  const dir = pipe.slice(0, pipe.lastIndexOf("/"));
  if (dir) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // listen will surface the real error
    }
  }
}
server.listen(pipe, () => {
  writeWorkerMeta({
    id,
    generation,
    pid: process.pid,
    startedAt: workerStartedAt,
    pipe,
    ptyPid: spawned.pty.pid,
    ptyStartedAt: processStartTime(spawned.pty.pid),
    encoding: spawned.launch.encoding,
    shellKind: spawned.launch.kind
  });
});

process.on("SIGTERM", () => {
  void (async () => {
    try {
      spawned.pty.kill();
    } catch {
      // ignore
    }
    await waitForFinalize(1500);
    try {
      jobHolder?.stdin.end();
    } catch {
      // ignore
    }
    removeWorkerMeta(id);
    process.exit(0);
  })();
});
