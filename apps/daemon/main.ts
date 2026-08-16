#!/usr/bin/env node
import fs from "node:fs";

import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import {
  daemonLogPath,
  ensureStateDirs,
  pipeNameForUser,
  processExists,
  readPidFile,
  writePidFile
} from "../../packages/security/index.js";
import { killProcessTree } from "../../packages/windows-process/index.js";
import { IpcServer } from "./ipc.js";
import { Registry } from "./registry.js";
import { SessionManager } from "./sessions.js";

const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024;

function rotateDaemonLog(file: string): void {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < MAX_DAEMON_LOG_BYTES) return;
    const rotated = `${file}.1`;
    try {
      fs.rmSync(rotated, { force: true });
    } catch {
      // ignore
    }
    fs.renameSync(file, rotated);
  } catch {
    // ignore
  }
}

function log(message: string): void {
  const line = `${new Date().toISOString()} ${message}\n`;
  try {
    const file = daemonLogPath();
    rotateDaemonLog(file);
    fs.appendFileSync(file, line);
  } catch {
    // ignore
  }
  if (process.stdout.isTTY) process.stderr.write(line);
}

process.on("uncaughtException", (error) => {
  log(`uncaught ${error instanceof Error ? error.stack || error.message : String(error)}`);
});
process.on("unhandledRejection", (error) => {
  log(`rejection ${error instanceof Error ? error.stack || error.message : String(error)}`);
});

async function main(): Promise<void> {
  ensureStateDirs();
  const existing = readPidFile();
  if (existing && existing.pid !== process.pid && processExists(existing.pid)) {
    log(`already running pid=${existing.pid}`);
    process.stdout.write(`${JSON.stringify({ ok: true, already_running: true, pid: existing.pid })}\n`);
    process.exit(0);
  }

  const registry = new Registry();
  const sessions = new SessionManager(registry);
  const recovered = await sessions.recover();
  if (recovered) log(`reconnected ${recovered} worker(s)`);
  const lost = registry.reconcile();
  if (lost.length) {
    for (const row of lost) {
      if (row.pid) killProcessTree(row.pid);
      if (row.worker_pid) killProcessTree(row.worker_pid);
    }
    log(`reconciled ${lost.length} stale terminal(s) to LOST`);
  }
  const swept = sessions.sweepLogs();
  if (swept.deletedDirs || swept.deletedSegments) {
    log(`retention removed dirs=${swept.deletedDirs} segments=${swept.deletedSegments}`);
  }
  const ipc = new IpcServer(registry, sessions);
  const sweepTimer = setInterval(() => {
    const result = sessions.sweepLogs();
    if (result.deletedDirs || result.deletedSegments) {
      log(`retention removed dirs=${result.deletedDirs} segments=${result.deletedSegments}`);
    }
  }, 10 * 60 * 1000);
  sweepTimer.unref();
  const pipe = await ipc.listen(pipeNameForUser());
  writePidFile({ pid: process.pid, startedAt: Date.now(), pipe });
  log(`termbridged ${PRODUCT_VERSION} listening on ${pipe} pid=${process.pid} ppid=${process.ppid}`);
  process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid, pipe })}\n`);

  const shutdown = async (signal: string) => {
    log(`shutdown ${signal}`);
    clearInterval(sweepTimer);
    sessions.disconnectAll();
    await ipc.close();
    registry.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  log(`fatal ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
