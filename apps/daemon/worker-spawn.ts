import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runDirectory } from "../../packages/command-runs/index.js";
import { diagnosticsPath } from "../../packages/diagnostics/index.js";
import { launchArgs, repoRootFromHere, workerEntry } from "../../packages/entrypoints/index.js";
import { logDirFor } from "../../packages/output-store/index.js";
import { exitFilePath } from "../../packages/output-store/exit.js";
import { checkpointPath } from "../../packages/screen-model/checkpoint.js";
import { atomicWriteFileSync, ensurePrivateDir, ensureStateDirs } from "../../packages/fs-safe/index.js";
import { loadConfig } from "../../packages/config/index.js";
import { processExists, killProcessTreeIfStartedAsync } from "../../packages/process-control/index.js";
import { readWorkerMeta, type WorkerMeta } from "../../packages/worker-meta/index.js";
import { stateRoot, tokenPath, workerBootDir, workerBootPath, workerLogPath, workerMetaPath, workerPipeName, workersDir } from "../../packages/state-paths/index.js";
import { RUNTIME } from "../../packages/protocol/runtime.js";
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

export type SpawnedWorker = {
  pid?: number;
  child: ChildProcess;
};

/** Native worker (native/worker) when TERMBRIDGE_WORKER_BIN names an executable;
 *  otherwise the TypeScript worker under Node. Same boot file, env and protocol. */
export function nativeWorkerBinary(): string | null {
  const bin = process.env.TERMBRIDGE_WORKER_BIN?.trim();
  if (!bin) return null;
  const resolved = path.resolve(bin);
  try {
    fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    throw new Error(`TERMBRIDGE_WORKER_BIN is not an executable file: ${resolved}`);
  }
}

/**
 * The compiled-in build id of the native worker binary the daemon would spawn
 * now, so a worker started from an older binary shows up as a mixed build.
 * Cached per binary identity; null without a native worker or when the binary
 * cannot report one.
 */
let nativeBuildIdCache: { key: string; value: Promise<string | null> } | null = null;
export function nativeWorkerBuildId(): Promise<string | null> {
  let bin: string | null;
  let key: string;
  try {
    bin = nativeWorkerBinary();
    if (!bin) return Promise.resolve(null);
    const stat = fs.statSync(bin);
    key = `${bin}:${stat.size}:${stat.mtimeMs}:${stat.ino}`;
  } catch {
    return Promise.resolve(null);
  }
  if (nativeBuildIdCache?.key === key) return nativeBuildIdCache.value;
  const executable = bin;
  const value = new Promise<string | null>((resolve) => {
    execFile(executable, ["--build-id"], { timeout: 2000, windowsHide: true }, (error, stdout) => {
      const id = String(stdout ?? "").trim();
      resolve(!error && /^[0-9a-f]{8,64}$/.test(id) ? id : null);
    });
  });
  nativeBuildIdCache = { key, value };
  return value;
}

/** A boot file its worker never consumed: the spawn failed before the worker read it. */
export function discardWorkerBoot(id: string): void {
  try {
    fs.rmSync(workerBootPath(id), { force: true });
  } catch {
    // ignore
  }
}

/**
 * Boot files carry the initial command and extra environment. A worker unlinks
 * its own within milliseconds of starting, so one that is still here after
 * `maxAgeMs` belongs to a spawn that failed while no daemon was left to clean
 * up. Also removes the `<id>.boot.json` files builds before the boot directory
 * wrote next to the meta files.
 */
export function sweepStaleWorkerBoots(maxAgeMs = 5 * 60_000): number {
  const now = Date.now();
  let removed = 0;
  const sweep = (dir: string, matches: (name: string) => boolean) => {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!matches(name)) continue;
      const file = path.join(dir, name);
      try {
        if (now - fs.statSync(file).mtimeMs < maxAgeMs) continue;
        fs.rmSync(file, { force: true });
        removed += 1;
      } catch {
        // gone already
      }
    }
  };
  sweep(workerBootDir(), (name) => name.endsWith(".json"));
  sweep(workersDir(), (name) => name.endsWith(".boot.json"));
  return removed;
}

/**
 * Everything a worker needs to know about where things live and how it is
 * configured. Workers derive nothing from TERMBRIDGE_HOME or config.json: the
 * daemon owns the state-tree layout and the config, and hands both over here.
 */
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
      // The orphan watch's "the state root is gone" exit applies to an explicit
      // TERMBRIDGE_HOME (isolated instances and tests), as it always has.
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

export async function killProcessIfAlive(pid?: number, startedAt?: number | null): Promise<void> {
  await killProcessTreeIfStartedAsync(pid, startedAt ?? null);
}

export function spawnWorkerProcess(input: SpawnWorkerInput): SpawnedWorker {
  // Resolve what to run before anything lands on disk: a bad TERMBRIDGE_WORKER_BIN
  // must not leave a boot file (or a log descriptor) behind.
  const native = nativeWorkerBinary();
  const entry = native ? null : workerEntry();
  ensureStateDirs();
  let stdio: "ignore" | Array<"ignore" | number> = "ignore";
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(workerLogPath(input.id), "a", 0o600);
    try {
      fs.chmodSync(workerLogPath(input.id), 0o600);
    } catch {
      // ignore
    }
    stdio = ["ignore", logFd, logFd];
  } catch {
    stdio = "ignore";
    logFd = null;
  }
  // Command text and extra env never go in the worker's process environment:
  // `ps -E` on macOS would otherwise show the initial command for the worker's
  // whole lifetime. The boot file is 0600 and the worker unlinks it on start.
  const bootFile = workerBootPath(input.id);
  let child: ChildProcess;
  try {
    ensurePrivateDir(workerBootDir());
    atomicWriteFileSync(bootFile, `${JSON.stringify(workerBoot(input))}\n`);
    child = spawn(native ?? process.execPath, entry ? launchArgs(entry) : [], {
      detached: true,
      stdio,
      windowsHide: true,
      cwd: repoRootFromHere(),
      env: {
        ...process.env,
        // Identification only (process listings, test cleanup). The worker takes
        // every setting from the boot file.
        TERMBRIDGE_WORKER_ID: input.id,
        TERMBRIDGE_GENERATION: String(input.generation),
        TERMBRIDGE_WORKER_BOOT: bootFile
      }
    });
  } catch (error) {
    discardWorkerBoot(input.id);
    if (logFd != null) {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
    }
    throw error;
  }
  // spawn failures surface asynchronously; without a listener the error event would
  // crash the daemon.
  child.on("error", (error) => {
    // The worker never started, so nothing will consume its boot file.
    discardWorkerBoot(input.id);
    try {
      fs.appendFileSync(workerLogPath(input.id), `spawn failed: ${error.message}\n`);
    } catch {
      // ignore
    }
  });
  if (logFd != null) {
    try {
      fs.closeSync(logFd);
    } catch {
      // child keeps its own handle
    }
  }
  child.unref();
  return { pid: child.pid, child };
}

export async function waitForWorker(
  id: string,
  timeoutMs = 20000,
  generation?: number,
  child?: ChildProcess
): Promise<WorkerMeta> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  let exitError: Error | undefined;
  if (child) {
    if (child.exitCode != null || child.signalCode != null) {
      exitError = new Error(`worker process exited before handshake code=${child.exitCode} signal=${child.signalCode}`);
    } else {
      child.once("exit", (code, signal) => {
        exitError = new Error(`worker process exited during handshake code=${code} signal=${signal}`);
      });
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
        if (generation !== undefined && pong.generation !== generation) {
          throw new Error(`worker generation mismatch: expected ${generation}, found ${pong.generation}`);
        }
        if (pong.pid !== meta.pid) {
          throw new Error("worker pid mismatch");
        }
        // Not transient: a worker speaking an unsupported protocol never becomes
        // adoptable (usually TERMBRIDGE_WORKER_BIN names a binary from another
        // build), so stop polling and say why.
        checkWorkerProtocol(pong);
        return meta;
      } catch (error) {
        if (error instanceof WorkerProtocolVersionError) throw withWorkerLog(id, error);
        lastError = error;
      } finally {
        client.close();
      }
      // Connect or ping failed right after the meta appeared: the socket is
      // about to accept. A short retry, not a fixed 150 ms.
      await sleep(20);
    } else {
      // A native worker writes its meta ~25 ms after spawn; an 80 ms poll here
      // used to cost more than the worker's whole startup.
      await sleep(10);
    }
  }
  throw withWorkerLog(id, exitError ?? (lastError instanceof Error ? lastError : new Error("worker handshake timed out")));
}

function withWorkerLog(id: string, error: Error): Error {
  const tail = workerLogTail(id);
  if (!tail) return error;
  error.message = `${error.message}\n--- worker log ---\n${tail}`;
  return error;
}

function workerLogTail(id: string, max = 4000): string {
  try {
    const text = fs.readFileSync(workerLogPath(id), "utf8");
    return text.slice(-max);
  } catch {
    return "";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
