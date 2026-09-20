/**
 * Start a native worker directly, the way the daemon does, for tests that hold
 * the worker to packages/worker-protocol on its own socket. Test-only: the
 * production spawner is native/daemon/src/spawn.rs, and this file mirrors its
 * boot file and environment so the worker under test cannot tell the difference.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runDirectory } from "../../packages/command-runs/index.js";
import { loadConfig } from "../../packages/config/index.js";
import { diagnosticsPath } from "../../packages/diagnostics/index.js";
import { atomicWriteFileSync, ensurePrivateDir, ensureStateDirs } from "../../packages/fs-safe/index.js";
import { processExists } from "../../packages/process-control/index.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
import { logsRoot, screensRoot, stateRoot, tokenPath, workerBootDir, workerBootPath, workerLogPath, workerMetaPath, workerPipeName, workersDir } from "../../packages/state-paths/index.js";
import { readWorkerMeta, type WorkerMeta } from "../../packages/worker-meta/index.js";
import { checkWorkerProtocol, resolveWorkerConfig, WORKER_BOOT_VERSION, WorkerProtocolVersionError, type WorkerBoot } from "../../packages/worker-protocol/index.js";
import { WorkerClient } from "./worker-client.js";

export type SpawnWorkerInput = {
  id: string;
  generation: number;
  cwd: string;
  cols: number;
  rows: number;
  command?: string;
  keepAwake?: boolean;
  env?: Record<string, string>;
};

export type SpawnedWorker = { pid?: number; child: ChildProcess };

/** The worker binary under test: TERMBRIDGE_WORKER_BIN, or the release build. */
export function nativeWorkerBin(): string {
  const bin = path.resolve(process.env.TERMBRIDGE_WORKER_BIN?.trim() || "native/target/release/termbridge-worker");
  fs.accessSync(bin, fs.constants.X_OK);
  return bin;
}

// The per-generation layout the daemon assigns (native/daemon/src/layout.rs).
export const logDirFor = (id: string, generation: number) => path.join(logsRoot(), id, String(generation));
export const exitFilePath = (id: string, generation: number) => path.join(logDirFor(id, generation), "exit.json");
export const checkpointPath = (id: string, generation: number) => path.join(screensRoot(), id, String(generation), "checkpoint.json");

/** The boot file the daemon would write for this terminal. */
export function workerBoot(input: SpawnWorkerInput): WorkerBoot {
  return {
    boot_version: WORKER_BOOT_VERSION,
    id: input.id,
    generation: input.generation,
    command: input.command ?? "",
    cwd: input.cwd,
    cols: input.cols,
    rows: input.rows,
    keep_awake: Boolean(input.keepAwake),
    env: input.env ?? null,
    daemon_build_id: RUNTIME.build_id,
    paths: {
      state_root: stateRoot(),
      watch_state_root: Boolean(process.env.TERMBRIDGE_HOME),
      socket: workerPipeName(input.id, input.generation),
      token_file: tokenPath(),
      diagnostics_file: diagnosticsPath(),
      workers_dir: workersDir(),
      meta_file: workerMetaPath(input.id),
      log_dir: logDirFor(input.id, input.generation),
      exit_file: exitFilePath(input.id, input.generation),
      checkpoint_file: checkpointPath(input.id, input.generation),
      run_dir: runDirectory(input.id, input.generation)
    },
    config: resolveWorkerConfig(loadConfig())
  };
}

export function spawnWorkerProcess(input: SpawnWorkerInput): SpawnedWorker {
  const bin = nativeWorkerBin();
  ensureStateDirs();
  let stdio: "ignore" | Array<"ignore" | number> = "ignore";
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(workerLogPath(input.id), "a", 0o600);
    stdio = ["ignore", logFd, logFd];
  } catch {
    logFd = null;
  }
  const bootFile = workerBootPath(input.id);
  ensurePrivateDir(workerBootDir());
  atomicWriteFileSync(bootFile, `${JSON.stringify(workerBoot(input))}\n`);
  const child = spawn(bin, [], {
    detached: true,
    stdio,
    cwd: stateRoot(),
    env: {
      ...process.env,
      TERMBRIDGE_WORKER_ID: input.id,
      TERMBRIDGE_GENERATION: String(input.generation),
      TERMBRIDGE_WORKER_BOOT: bootFile
    }
  });
  child.on("error", (error) => {
    try { fs.rmSync(bootFile, { force: true }); } catch { /* gone */ }
    try { fs.appendFileSync(workerLogPath(input.id), `spawn failed: ${error.message}\n`); } catch { /* ignore */ }
  });
  if (logFd != null) {
    try { fs.closeSync(logFd); } catch { /* child keeps its own handle */ }
  }
  child.unref();
  return { pid: child.pid, child };
}

/** Until the worker's meta names the expected pipe and its ping answers for the expected generation and pid. */
export async function waitForWorker(id: string, timeoutMs = 20000, generation?: number, child?: ChildProcess): Promise<WorkerMeta> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let exitError: Error | undefined;
  if (child) {
    if (child.exitCode != null || child.signalCode != null) {
      exitError = new Error(`worker process exited before handshake code=${child.exitCode} signal=${child.signalCode}`);
    } else {
      child.once("exit", (code, signal) => { exitError = new Error(`worker process exited during handshake code=${code} signal=${signal}`); });
    }
  }
  while (Date.now() < deadline) {
    if (exitError) throw withWorkerLog(id, exitError);
    const meta = readWorkerMeta(id);
    const generationOk = generation === undefined || meta?.generation === generation;
    if (meta && generationOk && meta.pipe === workerPipeName(id, meta.generation) && processExists(meta.pid)) {
      const client = new WorkerClient(meta.pipe);
      try {
        await client.connect(800);
        const pong = await client.call("ping", {}, 800);
        if (generation !== undefined && pong.generation !== generation) throw new Error(`worker generation mismatch: expected ${generation}, found ${pong.generation}`);
        if (pong.pid !== meta.pid) throw new Error("worker pid mismatch");
        checkWorkerProtocol(pong);
        return meta;
      } catch (error) {
        if (error instanceof WorkerProtocolVersionError) throw withWorkerLog(id, error);
        lastError = error;
      } finally {
        client.close();
      }
      await sleep(20);
    } else {
      await sleep(10);
    }
  }
  throw withWorkerLog(id, exitError ?? (lastError instanceof Error ? lastError : new Error("worker handshake timed out")));
}

function withWorkerLog(id: string, error: Error): Error {
  let tail = "";
  try { tail = fs.readFileSync(workerLogPath(id), "utf8").slice(-4000); } catch { /* no log */ }
  if (tail) error.message = `${error.message}\n--- worker log ---\n${tail}`;
  return error;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
