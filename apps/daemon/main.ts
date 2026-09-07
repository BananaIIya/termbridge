#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

import { DaemonClient } from "../../packages/ipc-client/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import {
  daemonLogPath,
  ensureStateDirs,
  launchAgentLogPath,
  pidPath,
  pipeNameForUser,
  processExists,
  readPidFile,
  readWorkerMeta,
  stateRoot,
  writePidFile
} from "../../packages/security/index.js";
import { killProcessTreeIfStarted, processMatchesStart, processStartTime } from "../../packages/process-control/index.js";
import { IpcServer } from "./ipc.js";
import { Registry } from "./registry.js";
import { SessionManager } from "./sessions.js";

const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024;

// Retention only ever deletes from directories no live worker owns, so sweeping
// more often than this buys nothing against a terminal that is actively writing.
const RETENTION_SWEEP_MS = 60 * 1000;

function rotateLog(file: string): void {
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
    rotateLog(file);
    fs.appendFileSync(file, line);
  } catch {
    // ignore
  }
  if (process.stdout.isTTY) process.stderr.write(line);
}

let gracefulShutdown: ((reason: string, options?: { killWorkers?: boolean }) => Promise<void>) | null = null;

process.on("uncaughtException", (error) => {
  log(`uncaught ${error instanceof Error ? error.stack || error.message : String(error)}`);
  // Internal state may be half-updated after an uncaught exception; serving further
  // requests is unsafe. Exit so the scheduled task restarts a clean daemon. Workers
  // are detached, so terminals keep running.
  void gracefulShutdown?.("uncaughtException").finally(() => process.exit(1));
});
process.on("unhandledRejection", (error) => {
  log(`rejection ${error instanceof Error ? error.stack || error.message : String(error)}`);
});

async function main(): Promise<void> {
  ensureStateDirs();
  // launchd reopens this file by path on every start and never rotates it, so a
  // crash loop would grow it without bound. Cap it here, before anything of this
  // run is written.
  truncateFile(launchAgentLogPath());
  maybeStopCrashLoop();
  const existing = readPidFile();
  if (existing && existing.pid !== process.pid) {
    if (processExists(existing.pid) && processMatchesStart(existing.pid, existing.startedAt)) {
      if (await daemonAlreadyResponding()) {
        if (process.env.TERMBRIDGE_LAUNCHD === "1") {
          log(`launchd taking over from pid=${existing.pid}`);
          await requestPeerShutdown();
        } else {
          log(`already running pid=${existing.pid}`);
          process.stdout.write(`${JSON.stringify({ ok: true, already_running: true, pid: existing.pid })}\n`);
          process.exit(0);
        }
      }
    } else if (!processExists(existing.pid)) {
      try {
        fs.rmSync(pidPath(), { force: true });
      } catch {
        // ignore; it will be overwritten after listen anyway
      }
    }
  }

  const registry = new Registry();
  const sessions = new SessionManager(registry);
  const ipc = new IpcServer(registry, sessions);
  // Bind the singleton pipe BEFORE any recovery work. Named pipe binding is the
  // system-wide lock: a second daemon cannot interleave reconcile/retention while
  // the first one is restoring workers. The pid file stays a diagnostic only.
  let pipe: string;
  try {
    pipe = await ipc.listen(pipeNameForUser());
  } catch (error) {
    if (await daemonAlreadyResponding()) {
      if (process.env.TERMBRIDGE_LAUNCHD === "1") {
        log("another daemon owns the pipe; launchd requesting shutdown then retrying");
        await requestPeerShutdown();
        try {
          pipe = await ipc.listen(pipeNameForUser());
        } catch {
          throw error;
        }
      } else {
        log("another daemon owns the pipe and answers ping");
        process.stdout.write(`${JSON.stringify({ ok: true, already_running: true })}\n`);
        process.exit(0);
      }
    } else if (process.platform !== "win32") {
      // A crashed daemon can leave a stale unix socket behind; retry once after cleanup.
      try {
        fs.rmSync(pipeNameForUser(), { force: true });
      } catch {
        // ignore
      }
      try {
        pipe = await ipc.listen(pipeNameForUser());
      } catch {
        throw error;
      }
    } else {
      throw error;
    }
  }
  writePidFile({ pid: process.pid, startedAt: processStartTime(process.pid) ?? Date.now(), pipe });

  const recovered = await sessions.recover();
  if (recovered) log(`reconnected ${recovered} worker(s)`);
  const lost = registry.reconcile();
  if (lost.length) {
    for (const row of lost) {
      const workerStartedAt = readWorkerMeta(row.id)?.startedAt ?? null;
      if (row.pid) killProcessTreeIfStarted(row.pid, row.pid_started_at);
      if (row.worker_pid) killProcessTreeIfStarted(row.worker_pid, workerStartedAt);
    }
    log(`reconciled ${lost.length} stale terminal(s) to LOST`);
  }
  const swept = sessions.sweepLogs();
  if (swept.deletedDirs || swept.deletedSegments) {
    log(`retention removed dirs=${swept.deletedDirs} segments=${swept.deletedSegments}`);
  }
  const sweepTimer = setInterval(() => {
    const result = sessions.sweepLogs();
    if (result.deletedDirs || result.deletedSegments) {
      log(`retention removed dirs=${result.deletedDirs} segments=${result.deletedSegments}`);
    }
  }, RETENTION_SWEEP_MS);
  sweepTimer.unref();
  log(`termbridged ${PRODUCT_VERSION} listening on ${pipe} pid=${process.pid} ppid=${process.ppid}`);
  process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid, pipe })}\n`);

  const shutdown = async (signal: string, options?: { killWorkers?: boolean }) => {
    log(`shutdown ${signal}${options?.killWorkers ? " kill_workers" : ""}`);
    clearInterval(sweepTimer);
    if (options?.killWorkers) {
      // Uninstall path: terminate workers and their PTYs so nothing outlives the
      // management entry points. Normal daemon stop keeps them alive by design.
      await sessions.killAllWorkers();
    } else {
      sessions.disconnectAll();
    }
    await ipc.close();
    registry.close();
    process.exit(signal === "uncaughtException" ? 1 : 0);
  };
  gracefulShutdown = shutdown;
  ipc.onShutdownRequest = (options) => void shutdown("rpc", options);
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

function truncateFile(file: string): void {
  try {
    fs.writeFileSync(file, "");
  } catch {
    // ignore
  }
}

function maybeStopCrashLoop(): void {
  if (process.env.TERMBRIDGE_LAUNCHD !== "1") return;
  const marker = path.join(stateRoot(), "run", "starts.json");
  let times: number[] = [];
  try {
    times = JSON.parse(fs.readFileSync(marker, "utf8")) as number[];
    if (!Array.isArray(times)) times = [];
  } catch {
    times = [];
  }
  const now = Date.now();
  times = times.filter((stamp) => now - stamp < 60_000).concat(now);
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify(times));
  } catch {
    // ignore
  }
  if (times.length >= 6) {
    log("crash loop detected; exiting 0 so launchd stops restarting");
    process.exit(0);
  }
}

async function requestPeerShutdown(): Promise<void> {
  try {
    const client = new DaemonClient();
    try {
      await client.request("daemon.shutdown", {}, 8000);
    } finally {
      client.close();
    }
  } catch {
    // peer may already be gone
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!(await daemonAlreadyResponding())) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function daemonAlreadyResponding(): Promise<boolean> {
  try {
    const client = new DaemonClient();
    try {
      const pong = await client.request("ping", {}, 1500);
      return Boolean(pong.ok);
    } finally {
      client.close();
    }
  } catch {
    return false;
  }
}

main().catch((error: unknown) => {
  log(`fatal ${error instanceof Error ? error.stack || error.message : String(error)}`);
  process.exit(1);
});
