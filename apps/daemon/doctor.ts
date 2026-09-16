import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { diskUsageBytes } from "../../packages/output-store/index.js";
import { cacheHit, cacheMiss, ReasonCode, type ReasonCode as Code, type Recovery, type ToolResult } from "../../packages/protocol/index.js";
import { dbPath, launchAgentLabel, logsRoot, pipeNameForUser, stateRoot, tokenPath } from "../../packages/state-paths/index.js";
import { detectGitRoots, normalizePath } from "../../packages/project-scope/index.js";
import { execFileCaptured } from "../../packages/platform/index.js";
import { loadConfig, configLoadError, configClampWarnings } from "../../packages/config/index.js";
import { listWorkerMetas } from "../../packages/worker-meta/index.js";
import { processExists, isProcessInJob } from "../../packages/process-control/index.js";
import { resolveShell } from "../../packages/terminal-core/index.js";

import { listNativeTerminalsAsync } from "../../packages/native-console/index.js";
import { independenceReport } from "../../packages/process-control/ancestry.js";
import type { Registry } from "./registry.js";
import { managedTerminalInScope, type SessionManager } from "./sessions.js";

let launchdCache: { at: number; status: number | null } | null = null;

export type DoctorFinding = {
  id: string;
  ok: boolean;
  code: Code;
  message: string;
};

export async function buildDoctor(
  projectRoot: string,
  registry: Registry,
  sessions: SessionManager,
  ipcListening: boolean
): Promise<ToolResult<Record<string, unknown>>> {
  const project = normalizePath(projectRoot);
  const git = detectGitRoots(project.display);
  const independent = await independenceReport(process.pid);
  const inJob = isProcessInJob(process.pid);
  const listed = await sessions.list(project.display);
  const logs = diskUsageBytes();
  const config = loadConfig();
  let shell: { executable: string; kind: string; encoding: string } | { error: string };
  try {
    const launch = resolveShell();
    shell = { executable: launch.executable, kind: launch.kind, encoding: launch.encoding };
  } catch (error) {
    shell = { error: error instanceof Error ? error.message : String(error) };
  }

  const findings: DoctorFinding[] = [];
  const configIssue = configLoadError();
  const clamps = configClampWarnings();
  findings.push({
    id: "configuration",
    ok: configIssue === null,
    code: configIssue ? ReasonCode.INVALID_ARGUMENT : ReasonCode.OK,
    message: configIssue ?? (clamps.length ? clamps.join("; ") : "Configuration is valid")
  });
  if (!independent.independent) {
    findings.push({
      id: "process_tree",
      ok: false,
      code: ReasonCode.DAEMON_NOT_INDEPENDENT,
      message: independent.reason || "Daemon is still parented by Codex or termbridge-mcp"
    });
  } else {
    findings.push({
      id: "process_tree",
      ok: true,
      code: ReasonCode.OK,
      message: inJob
        ? "Daemon ancestry looks independent; process is inside a Windows Job Object"
        : "Daemon is not parented by Codex or termbridge-mcp"
    });
  }
  if (process.platform === "win32") {
    findings.push({
      id: "job_object",
      // Job membership is informational: it does not by itself mean the daemon can
      // be killed with its parent (breakaway is configured at spawn time).
      ok: true,
      code: ReasonCode.OK,
      message: inJob ? "Process is a member of a Windows Job Object" : "Process is not in a Job Object"
    });
  }
  if (process.platform === "darwin") {
    const agentLabel = launchAgentLabel();
    const service = `gui/${process.getuid!()}/${agentLabel}`;
    const now = Date.now();
    if (!launchdCache || now - launchdCache.at > 10_000) {
      cacheMiss("launchd");
      launchdCache = { at: now, status: execFileCaptured("/bin/launchctl", ["print", service]).status };
    } else {
      cacheHit("launchd");
    }
    findings.push({
      id: "launchd",
      ok: true,
      code: ReasonCode.OK,
      message: launchdCache?.status === 0 ? `LaunchAgent ${agentLabel} is loaded` : `LaunchAgent ${agentLabel} is not loaded`
    });
    const cellar = /\/Cellar\/node\//.test(process.execPath);
    findings.push({
      id: "node_path",
      ok: true,
      code: ReasonCode.OK,
      message: cellar
        ? `Node is a Homebrew Cellar path that breaks on upgrade: ${process.execPath}`
        : `Node ${process.execPath}`
    });
    const previous = process.umask();
    process.umask(previous);
    findings.push({
      id: "umask",
      ok: true,
      code: ReasonCode.OK,
      message: previous === 0o077
        ? "Process umask is 077 (inherited from a locked-down LaunchAgent)"
        : `Process umask ${previous.toString(8).padStart(3, "0")}`
    });
    const tccDir = path.join(os.homedir(), "Library", "Application Support");
    let tccOk = true;
    try {
      fs.readdirSync(tccDir);
    } catch {
      tccOk = false;
    }
    findings.push({
      id: "tcc",
      ok: tccOk,
      code: tccOk ? ReasonCode.OK : ReasonCode.PATH_NOT_ALLOWED,
      message: tccOk
        ? "Application Support is readable"
        : "Cannot read Application Support; check Full Disk Access"
    });
  }
  findings.push({
    id: "ipc",
    ok: ipcListening,
    code: ipcListening ? ReasonCode.OK : ReasonCode.DAEMON_UNAVAILABLE,
    message: ipcListening ? `Listening on ${pipeNameForUser()}` : "IPC server is not listening"
  });
  const dbOk = fs.existsSync(dbPath());
  findings.push({
    id: "registry",
    ok: dbOk,
    code: dbOk ? ReasonCode.OK : ReasonCode.STALE_REGISTRY,
    message: dbOk ? "SQLite registry is present" : "Registry database is missing"
  });
  let registryWritable = dbOk;
  if (dbOk) {
    try {
      fs.accessSync(dbPath(), fs.constants.W_OK);
    } catch {
      registryWritable = false;
    }
  }
  findings.push({
    id: "registry_writable",
    ok: registryWritable,
    code: registryWritable ? ReasonCode.OK : ReasonCode.STALE_REGISTRY,
    message: registryWritable ? "SQLite registry is writable" : "SQLite registry is not writable"
  });
  findings.push({
    id: "encoding",
    ok: !("error" in shell),
    code: "error" in shell ? ReasonCode.UNSUPPORTED_SHELL : ReasonCode.OK,
    message: "error" in shell ? shell.error : `${shell.kind} startup protocol is ${shell.encoding}`
  });
  const natives = await listNativeTerminalsAsync(project.display);
  if (!listed.ok && listed.code === ReasonCode.NO_MANAGED_TERMINAL) {
    findings.push({
      id: "managed_terminals",
      ok: natives.length > 0,
      code: natives.length > 0 ? ReasonCode.OK : ReasonCode.NO_MANAGED_TERMINAL,
      message: natives.length
        ? `No TermBridge session; ${natives.length} Codex native tab(s) are readable`
        : listed.message
    });
  } else {
    findings.push({
      id: "managed_terminals",
      ok: true,
      code: ReasonCode.OK,
      message: `Found ${listed.terminals?.length ?? 0} TermBridge terminal(s) in this worktree`
    });
  }
  findings.push({
    id: "codex_native",
    ok: true,
    code: ReasonCode.OK,
    message: natives.length
      ? `Found ${natives.length} visible Codex native tab(s): ${natives.map((item) => item.name).join(", ")}`
      : process.platform === "win32"
        ? "No Codex native tabs matched this project"
        : "Native Codex screen capture is unavailable on this platform. Use terminal_create or paste a claim command into a terminal; earlier scrollback is not imported."
  });

  const scopedRows = registry.listAll().filter((row) => managedTerminalInScope(row, { key: project.key, gitCommonDir: git.gitCommonDir }));
  const scopedIds = new Set(scopedRows.map((row) => row.id));
  const workers = (await sessions.workerHealth()).filter((worker) => scopedIds.has(worker.id));
  const deadWorkers = workers.filter((worker) => !worker.ok);
  if (deadWorkers.length) {
    findings.push({
      id: "workers",
      ok: false,
      code: ReasonCode.WORKER_UNREACHABLE,
      message: `${deadWorkers.length} worker process(es) are gone (recovery will re-adopt or mark them LOST)`
    });
  } else {
    findings.push({
      id: "workers",
      ok: true,
      code: ReasonCode.OK,
      // workerHealth() checks process liveness only, not pipe reachability.
      message: workers.length ? `${workers.length} worker process(es) alive` : "No live workers in this daemon"
    });
  }

  const knownIds = new Set(registry.allIds());
  const leftoverMetas = listWorkerMetas().filter((meta) => !knownIds.has(meta.id));
  if (leftoverMetas.length) {
    findings.push({
      id: "orphan_workers",
      ok: false,
      code: ReasonCode.STALE_REGISTRY,
      message: `${leftoverMetas.length} worker meta file(s) have no terminals row (create aborted after spawn)`
    });
  }
  const leftoverLogs = fs.existsSync(logsRoot())
    ? fs.readdirSync(logsRoot()).filter((name) => !name.startsWith(".") && !knownIds.has(name))
    : [];
  if (leftoverLogs.length) {
    findings.push({
      id: "orphan_logs",
      ok: false,
      code: ReasonCode.STALE_REGISTRY,
      message: `${leftoverLogs.length} log director${leftoverLogs.length === 1 ? "y" : "ies"} have no terminals row`
    });
  }
  const leftoverGens = registry.orphanGenerations();
  const leftoverRuns = registry.activity.orphanRuns();
  if (leftoverGens.length || leftoverRuns.length) {
    findings.push({
      id: "orphan_rows",
      ok: false,
      code: ReasonCode.STALE_REGISTRY,
      message: `${leftoverGens.length} generation row(s) and ${leftoverRuns.length} run row(s) reference missing terminals (no sqlite foreign key)`
    });
  }

  const lost = scopedRows.filter((row) => row.status === "LOST");
  if (lost.length) {
    findings.push({
      id: "lost_terminals",
      ok: false,
      code: ReasonCode.STALE_REGISTRY,
      message: `${lost.length} terminal record(s) are LOST after a worker or PTY exit`
    });
  }

  const blocking = findings.find((finding) => !finding.ok && finding.code === ReasonCode.DAEMON_NOT_INDEPENDENT)
    || findings.find((finding) => !finding.ok && finding.id === "ipc")
    || findings.find((finding) => !finding.ok && finding.code === ReasonCode.NO_MANAGED_TERMINAL)
    || findings.find((finding) => !finding.ok && !String(finding.id).startsWith("orphan_"));

  const recoveries: Recovery[] = [...(listed.recoveries ?? [])];
  if (lost.length && !recoveries.some((item) => item.action === "create")) {
    recoveries.push({
      action: "create",
      tool: "terminal_create",
      history_recoverable: false,
      suggested_command: registry.lastCommand(lost[0]!.id) ?? undefined
    });
  }

  const daemonHealthy = independent.independent && ipcListening && dbOk && registryWritable && deadWorkers.length === 0 && lost.length === 0;
  return {
    ok: daemonHealthy,
    code: blocking?.code ?? ReasonCode.OK,
    message: blocking?.message
      ?? "Daemon, IPC, registry and encoding look healthy. Check scope is TermBridge only.",
    scope: {
      project_root: project.display,
      project_root_key: project.key,
      source: "termbridge_registry"
    },
    recoveries: recoveries.length ? recoveries : undefined,
    daemon_impl: "typescript",
    worker_impl: process.env.TERMBRIDGE_WORKER_BIN?.trim() ? "rust" : "typescript",
    findings,
    daemon: {
      pid: process.pid,
      ppid: process.ppid,
      alive: processExists(process.pid),
      independent: independent.independent,
      in_job: inJob,
      ancestry: independent.ancestry,
      start_mode: config.daemon.start_mode
    },
    ipc: {
      listening: ipcListening,
      pipe: pipeNameForUser(),
      token_present: fs.existsSync(tokenPath())
    },
    registry: listed,
    encoding: {
      startup_protocol: "utf-8",
      shell
    },
    capabilities: {
      platform: process.platform,
      managed_terminals: true,
      native_screen_capture: process.platform === "win32",
      claim: true,
      autostart: process.platform === "darwin" ? "launch_agent" : config.daemon.start_mode
    },
    paths: {
      state_root: stateRoot(),
      project: project,
      worktree_root: git.worktreeRoot,
      git_common_dir: git.gitCommonDir
    },
    logs,
    screens: { state_root: stateRoot() },
    workers,
    // Recent lifecycle transitions answer "why is this terminal DETACHED/LOST"
    // instead of leaving the caller to guess which path flipped the status.
    state_transitions: sessions.stateTransitions(200).filter((item) => scopedIds.has(item.id)).slice(-20)
  };
}
