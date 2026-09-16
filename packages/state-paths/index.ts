import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileHidden, LAUNCH_AGENT_LABEL } from "../platform/index.js";

/**
 * The state-tree layout: where every TermBridge file and socket lives. Pure path
 * computation owned by the daemon; workers receive the resolved paths in their
 * boot file (packages/worker-protocol) and derive nothing from here.
 */

let cachedSid: string | null = null;

export function currentUserSid(): string {
  if (cachedSid) return cachedSid;
  if (process.platform !== "win32") {
    cachedSid = `${os.userInfo().uid}`;
    return cachedSid;
  }
  try {
    const output = execFileHidden("whoami", ["/user"]);
    const match = output.match(/S-\d+(-\d+)+/);
    if (match) {
      cachedSid = match[0];
      return cachedSid;
    }
  } catch {
    // fall through
  }
  cachedSid = os.userInfo().username;
  return cachedSid;
}

export function pipeNameForUser(sid = currentUserSid()): string {
  const material = `${sid}:${stateRoot()}`;
  const hash = createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\termbridge-v1-${hash}`;
  }
  const runtime = socketDirectory();
  return path.join(runtime, `termbridge-v1-${hash}.sock`);
}

/**
 * Short per-user path stays below macOS's 104-byte Unix socket address limit.
 *
 * macOS deliberately uses /tmp rather than $TMPDIR even though the per-user
 * /var/folders/.../T is already 0700 and still fits the limit: a sandboxed host
 * gets a container-private $TMPDIR, so the daemon and an MCP server started from
 * inside such a host would each compute a different socket path and never find
 * each other. prepareSocketDirectory() is what makes /tmp safe -- it refuses a
 * directory that is a symlink or not owned by this user.
 */
let cachedSocketDirectory: string | null = null;

function socketDirUsable(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === os.userInfo().uid;
  } catch {
    return false;
  }
}

export function socketDirectory(): string {
  if (cachedSocketDirectory) return cachedSocketDirectory;
  const preferred = path.join(process.env.XDG_RUNTIME_DIR || (process.platform === "darwin" ? "/tmp" : os.tmpdir()), `termbridge-${currentUserSid()}`);
  if (socketDirUsable(preferred)) {
    cachedSocketDirectory = preferred;
    return preferred;
  }
  const fallback = path.join(stateRoot(), "run");
  if (!socketDirUsable(fallback)) {
    throw new Error(`IPC directory is not owned by the current user: ${preferred}`);
  }
  cachedSocketDirectory = fallback;
  return fallback;
}

export function prepareSocketDirectory(pipe: string): void {
  const dir = path.dirname(pipe);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== os.userInfo().uid) {
    throw new Error(`IPC directory is not owned by the current user: ${dir}`);
  }
  fs.chmodSync(dir, 0o700);
}

export function defaultStateRoot(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "TermBridge");
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "TermBridge");
  return path.join(os.homedir(), ".local", "share", "termbridge");
}

let pinnedStateRoot: string | null = null;

/**
 * A worker's state root is whatever its boot file says, not what its
 * environment would derive. Pinned once at startup; every path computed in the
 * process afterwards (private-dir guards, diagnostics) agrees with the daemon's.
 */
export function pinStateRoot(root: string): void {
  pinnedStateRoot = path.resolve(root);
}

export function stateRoot(): string {
  if (pinnedStateRoot) return pinnedStateRoot;
  if (process.env.TERMBRIDGE_HOME) {
    return path.resolve(process.env.TERMBRIDGE_HOME);
  }
  return defaultStateRoot();
}

export function isDefaultStateRoot(): boolean {
  return path.resolve(stateRoot()) === path.resolve(defaultStateRoot());
}

/** User-global Codex/Grok files and the production LaunchAgent label. Isolated HOME skips them. */
export function shouldInstallUserIntegrations(): boolean {
  return process.env.TERMBRIDGE_INSTALL_USER_DOTFILES === "1" || isDefaultStateRoot();
}

const PRODUCTION_LAUNCH_AGENT = LAUNCH_AGENT_LABEL;

export function launchAgentLabel(): string {
  const override = process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL?.trim();
  if (override) {
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(override) || override.length > 80) {
      throw new Error("TERMBRIDGE_LAUNCH_AGENT_LABEL must be a short launchd label");
    }
    if (override === PRODUCTION_LAUNCH_AGENT && !isDefaultStateRoot()) {
      throw new Error("Refusing to use the production LaunchAgent label with a non-default TERMBRIDGE_HOME");
    }
    return override;
  }
  if (isDefaultStateRoot()) return PRODUCTION_LAUNCH_AGENT;
  const digest = createHash("sha256").update(stateRoot()).digest("hex").slice(0, 12);
  return `${PRODUCTION_LAUNCH_AGENT}.home-${digest}`;
}

/** Isolated homes keep their plist inside TERMBRIDGE_HOME, never ~/Library/LaunchAgents/io.termbridge.daemon.plist. */
export function launchAgentPlistPath(): string {
  const label = launchAgentLabel();
  if (label === PRODUCTION_LAUNCH_AGENT) {
    return path.join(os.homedir(), "Library", "LaunchAgents", `${PRODUCTION_LAUNCH_AGENT}.plist`);
  }
  return path.join(stateRoot(), `${label}.plist`);
}

export function configPath(): string {
  return path.join(stateRoot(), "config.json");
}

export function tokenPath(): string {
  return path.join(stateRoot(), "auth.token");
}

export function pidPath(): string {
  return path.join(stateRoot(), "daemon.pid");
}

export function dbPath(): string {
  return path.join(stateRoot(), "state", "terminals.db");
}

export function logsRoot(): string {
  return path.join(stateRoot(), "state", "logs");
}

export function screensRoot(): string {
  return path.join(stateRoot(), "state", "screens");
}

export function daemonLogPath(): string {
  return path.join(stateRoot(), "daemon.log");
}

/** launchd's own capture of the daemon's stdout/stderr. launchd never rotates
 *  this file, so the daemon caps it itself on every start. */
export function launchAgentLogPath(): string {
  return path.join(stateRoot(), "launch-agent.log");
}

export function workersDir(): string {
  return path.join(stateRoot(), "state", "workers");
}

export function workerLogPath(id: string): string {
  return path.join(workersDir(), `${id}.log`);
}

export function workerMetaPath(id: string): string {
  return path.join(workersDir(), `${id}.json`);
}

/** Boot files wait here for their worker, which unlinks its own on start. A
 *  directory of their own keeps them apart from the meta files beside it. */
export function workerBootDir(): string {
  return path.join(workersDir(), "boot");
}

export function workerBootPath(id: string): string {
  return path.join(workerBootDir(), `${id}.json`);
}

export function workerPipeName(id: string, generation = 1): string {
  // The generation is part of the pipe identity so a respawned worker can never be
  // confused with a lingering worker from the previous generation.
  const material = `${currentUserSid()}:${stateRoot()}:${id}:${generation}`;
  const hash = createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\termbridge-worker-${hash}`;
  }
  const runtime = socketDirectory();
  return path.join(runtime, `termbridge-worker-${hash}.sock`);
}
