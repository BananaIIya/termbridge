import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { repoRootFromHere } from "../../packages/ipc-client/index.js";
import { ensureStateDirs, processExists, readWorkerMeta, workerLogPath, type WorkerMeta } from "../../packages/security/index.js";
import { killProcessTree } from "../../packages/windows-process/index.js";
import { WorkerClient } from "./worker-client.js";

export type SpawnWorkerInput = {
  id: string;
  generation: number;
  cwd: string;
  cols: number;
  rows: number;
  command?: string;
};

export function workerEntry(): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", "worker", "main.js");
  const source = path.join(root, "apps", "worker", "main.ts");
  return fs.existsSync(compiled) ? compiled : source;
}

export function launchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", "tsx", entry];
}

export function killProcessIfAlive(pid?: number): void {
  killProcessTree(pid);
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
      TERMBRIDGE_COMMAND: input.command ?? ""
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

export async function waitForWorker(id: string, timeoutMs = 20000): Promise<WorkerMeta> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    const meta = readWorkerMeta(id);
    if (meta && processExists(meta.pid)) {
      const client = new WorkerClient(meta.pipe);
      try {
        await client.connect(800);
        await client.request("ping", {}, 800);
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
