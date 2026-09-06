import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { repoRootFromHere } from "../../packages/ipc-client/index.js";
import { ensureStateDirs, processExists, readWorkerMeta, workerLogPath, workerPipeName, type WorkerMeta } from "../../packages/security/index.js";
import { killProcessTreeIfStarted } from "../../packages/process-control/index.js";
import { WorkerClient } from "./worker-client.js";

export type SpawnWorkerInput = {
  id: string;
  generation: number;
  cwd: string;
  cols: number;
  rows: number;
  command?: string;
  keepAwake?: boolean;
};

export function workerEntry(): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", "worker", "main.js");
  const source = path.join(root, "apps", "worker", "main.ts");
  if (fileURLToPath(import.meta.url).endsWith(".ts") && fs.existsSync(source)) return source;
  return fs.existsSync(compiled) ? compiled : source;
}

export function launchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", import.meta.resolve("tsx"), entry];
}

export function killProcessIfAlive(pid?: number, startedAt?: number | null): void {
  killProcessTreeIfStarted(pid, startedAt ?? null);
}

export function spawnWorkerProcess(input: SpawnWorkerInput): number | undefined {
  const entry = workerEntry();
  ensureStateDirs();
  let stdio: "ignore" | Array<"ignore" | number> = "ignore";
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(workerLogPath(input.id), "a");
    stdio = ["ignore", logFd, logFd];
  } catch {
    stdio = "ignore";
    logFd = null;
  }
  const child = spawn(process.execPath, launchArgs(entry), {
    detached: true,
    stdio,
    windowsHide: true,
    cwd: repoRootFromHere(),
    env: {
      ...process.env,
      TERMBRIDGE_WORKER_ID: input.id,
      TERMBRIDGE_GENERATION: String(input.generation),
      TERMBRIDGE_CWD: input.cwd,
      TERMBRIDGE_COLS: String(input.cols),
      TERMBRIDGE_ROWS: String(input.rows),
      TERMBRIDGE_COMMAND: input.command ?? "",
      TERMBRIDGE_KEEP_AWAKE: input.keepAwake ? "1" : ""
    }
  });
  // spawn failures surface asynchronously; without a listener the error event would
  // crash the daemon.
  child.on("error", (error) => {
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
  return child.pid;
}

export async function waitForWorker(id: string, timeoutMs = 20000, generation?: number): Promise<WorkerMeta> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const meta = readWorkerMeta(id);
    const generationOk = generation === undefined || meta?.generation === generation;
    if (meta && generationOk && meta.pipe === workerPipeName(id, meta.generation) && processExists(meta.pid)) {
      const client = new WorkerClient(meta.pipe);
      try {
        await client.connect(800);
        const pong = await client.request<{ generation?: number; pid?: number }>("ping", {}, 800);
        if (generation !== undefined && pong.generation !== undefined && pong.generation !== generation) {
          throw new Error(`worker generation mismatch: expected ${generation}, found ${pong.generation}`);
        }
        if (pong.pid !== undefined && pong.pid !== meta.pid) {
          throw new Error("worker pid mismatch");
        }
        return meta;
      } catch (error) {
        lastError = error;
      } finally {
        client.close();
      }
      await sleep(150);
    } else {
      await sleep(80);
    }
  }
  throw lastError instanceof Error ? lastError : new Error("worker handshake timed out");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
