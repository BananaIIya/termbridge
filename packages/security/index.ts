import { execFile, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function execFileHidden(file: string, args: readonly string[] = [], options: ExecFileSyncOptions = {}): string {
  return execFileSync(file, args, {
    ...options,
    encoding: "utf8",
    windowsHide: true,
    stdio: options.stdio ?? ["ignore", "pipe", "ignore"]
  });
}

export async function execFileHiddenAsync(
  file: string,
  args: readonly string[] = [],
  options: { timeout?: number; maxBuffer?: number } = {}
): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: "utf8" as const,
    windowsHide: true,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer
  });
  return stdout;
}

export type NormalizedPath = {
  display: string;
  key: string;
  exists: boolean;
};

export function normalizePath(input: string): NormalizedPath {
  const resolved = path.resolve(input);
  let real = resolved;
  let exists = false;
  try {
    real = fs.realpathSync.native(resolved);
    exists = true;
  } catch {
    exists = fs.existsSync(resolved);
  }
  if (real.startsWith("\\\\?\\UNC\\")) {
    real = `\\\\${real.slice("\\\\?\\UNC\\".length)}`;
  } else if (real.startsWith("\\\\?\\")) {
    real = real.slice(4);
  }
  real = path.normalize(real);
  if (/^[a-zA-Z]:/.test(real)) {
    real = real[0]!.toUpperCase() + real.slice(1);
  }
  if (real.length > 3 && (real.endsWith("\\") || real.endsWith("/"))) {
    real = real.slice(0, -1);
  }
  return { display: real, key: real.toLowerCase(), exists };
}

export function isPathAllowed(projectRoot: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) return true;
  const target = normalizePath(projectRoot);
  return allowedRoots.some((root) => {
    const allowed = normalizePath(root);
    return target.key === allowed.key || target.key.startsWith(`${allowed.key}\\`) || target.key.startsWith(`${allowed.key}/`);
  });
}

export type GitRoots = {
  worktreeRoot: string | null;
  gitCommonDir: string | null;
};

const GIT_CACHE_MS = 10_000;
const gitCache = new Map<string, { at: number; value: GitRoots }>();

export const DAEMON_TASK_NAME = "TermBridgeDaemon";

export function detectGitRoots(dir: string): GitRoots {
  const key = normalizePath(dir).key;
  const cached = gitCache.get(key);
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) return cached.value;
  let value: GitRoots;
  try {
    const top = execFileHidden("git", ["-C", dir, "rev-parse", "--show-toplevel"]).trim();
    const commonRaw = execFileHidden("git", ["-C", dir, "rev-parse", "--git-common-dir"]).trim();
    const commonAbs = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(dir, commonRaw);
    value = {
      worktreeRoot: normalizePath(top).display,
      gitCommonDir: normalizePath(commonAbs).display
    };
  } catch {
    value = { worktreeRoot: null, gitCommonDir: null };
  }
  gitCache.set(key, { at: Date.now(), value });
  return value;
}

export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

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
  const runtime = process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), "termbridge");
  return path.join(runtime, `termbridge-v1-${hash}.sock`);
}

export function stateRoot(): string {
  if (process.env.TERMBRIDGE_HOME) {
    return path.resolve(process.env.TERMBRIDGE_HOME);
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "TermBridge");
  }
  return path.join(os.homedir(), ".local", "share", "termbridge");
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

export function workersDir(): string {
  return path.join(stateRoot(), "state", "workers");
}

export function workerLogPath(id: string): string {
  return path.join(workersDir(), `${id}.log`);
}

export function workerMetaPath(id: string): string {
  return path.join(workersDir(), `${id}.json`);
}

export function workerPipeName(id: string, generation = 1): string {
  // The generation is part of the pipe identity so a respawned worker can never be
  // confused with a lingering worker from the previous generation.
  const material = `${currentUserSid()}:${stateRoot()}:${id}:${generation}`;
  const hash = createHash("sha256").update(material, "utf8").digest("hex").slice(0, 16);
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\termbridge-worker-${hash}`;
  }
  const runtime = process.env.XDG_RUNTIME_DIR || path.join(os.tmpdir(), "termbridge");
  return path.join(runtime, `termbridge-worker-${hash}.sock`);
}

export type WorkerMeta = {
  id: string;
  generation: number;
  pid: number;
  startedAt: number;
  pipe: string;
  ptyPid: number | null;
  ptyStartedAt: number | null;
  encoding: string;
  shellKind: string;
};

// Crash-safe replacement for writeFileSync on metadata files (pid file, worker meta,
// config, indexes): write a sibling temp file, fsync, then atomically rename it over
// the target so a crash can never leave a truncated file behind.
export function atomicWriteFileSync(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Async counterpart of atomicWriteFileSync for callers on the hot path. */
export async function atomicWriteFileAsync(file: string, data: string): Promise<void> {
  const fsp = fs.promises;
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fsp.open(tmp, "w");
  try {
    await handle.write(data, null, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.rename(tmp, file);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function writeWorkerMeta(meta: WorkerMeta): void {
  ensureStateDirs();
  fs.mkdirSync(workersDir(), { recursive: true });
  atomicWriteFileSync(workerMetaPath(meta.id), `${JSON.stringify(meta)}\n`);
}

export function readWorkerMeta(id: string): WorkerMeta | null {
  try {
    return JSON.parse(fs.readFileSync(workerMetaPath(id), "utf8")) as WorkerMeta;
  } catch {
    return null;
  }
}

export function removeWorkerMeta(id: string): void {
  try {
    fs.rmSync(workerMetaPath(id), { force: true });
  } catch {
    // ignore
  }
}

export function listWorkerMetas(): WorkerMeta[] {
  const dir = workersDir();
  if (!fs.existsSync(dir)) return [];
  const rows: WorkerMeta[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    try {
      rows.push(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as WorkerMeta);
    } catch {
      // skip
    }
  }
  return rows;
}

export type TermBridgeConfig = {
  daemon: { autostart: boolean; start_mode: string; ipc: string };
  retention: {
    max_memory_mb_per_terminal: number;
    max_disk_mb_total: number;
    max_age_days: number;
  };
  security: { allowed_roots: string[]; allowed_shells: string[] };
  /** max_total bounds how many active terminals exist at once, so a runaway
   *  MCP client cannot spawn unbounded nested shells. */
  terminal: { default_cols: number; default_rows: number; max_total: number };
};

export const DEFAULT_CONFIG: TermBridgeConfig = {
  daemon: { autostart: true, start_mode: "logon_task", ipc: "auto" },
  retention: { max_memory_mb_per_terminal: 32, max_disk_mb_total: 200, max_age_days: 2 },
  security: { allowed_roots: [], allowed_shells: ["powershell"] },
  terminal: { default_cols: 120, default_rows: 40, max_total: 24 }
};

const CONFIG_CACHE_MS = 2000;
let configCache: { at: number; value: TermBridgeConfig } | null = null;

export function loadConfig(): TermBridgeConfig {
  const now = Date.now();
  if (configCache && now - configCache.at < CONFIG_CACHE_MS) return configCache.value;
  const file = configPath();
  let value: TermBridgeConfig;
  if (!fs.existsSync(file)) {
    value = structuredClone(DEFAULT_CONFIG);
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<TermBridgeConfig>;
      value = {
        daemon: { ...DEFAULT_CONFIG.daemon, ...raw.daemon },
        retention: { ...DEFAULT_CONFIG.retention, ...raw.retention },
        security: { ...DEFAULT_CONFIG.security, ...raw.security },
        terminal: { ...DEFAULT_CONFIG.terminal, ...raw.terminal }
      };
    } catch {
      value = structuredClone(DEFAULT_CONFIG);
    }
  }
  const configuredMax = Number(value.terminal.max_total);
  value.terminal.max_total = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_CONFIG.terminal.max_total;
  configCache = { at: now, value };
  return value;
}

export function saveConfig(config: TermBridgeConfig): void {
  ensureStateDirs();
  atomicWriteFileSync(configPath(), `${JSON.stringify(config, null, 2)}\n`);
  configCache = { at: Date.now(), value: structuredClone(config) };
}

export function ensureStateDirs(): void {
  for (const dir of [stateRoot(), path.join(stateRoot(), "state"), logsRoot(), screensRoot(), workersDir(), path.join(stateRoot(), "bin")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readOrCreateToken(): string {
  ensureStateDirs();
  const file = tokenPath();
  const read = (): string => {
    try {
      return fs.readFileSync(file, "utf8").trim();
    } catch {
      return "";
    }
  };
  const existing = read();
  if (existing) return existing;
  const token = generateToken();
  try {
    // "wx" fails the write when another process (daemon, MCP, worker) already won
    // the create race, so everyone converges on the first token instead of each
    // keeping a different one and failing auth later.
    fs.writeFileSync(file, token, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch {
    const winner = read();
    if (winner) return winner;
    // An empty placeholder left by an older crash: replace it and read back so all
    // racing processes still converge on one value.
    atomicWriteFileSync(file, token);
    return read() || token;
  }
  restrictToCurrentUser(file, "file");
  return token;
}

export function restrictToCurrentUser(file: string, mode: "file" | "dir" = "file"): void {
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(file, mode === "dir" ? 0o700 : 0o600);
    } catch {
      // ignore
    }
    return;
  }
  try {
    const user = os.userInfo().username;
    const grant = mode === "dir" ? `${user}:(OI)(CI)F` : `${user}:F`;
    execFileHidden("icacls", [file, "/inheritance:r", "/grant:r", grant], { stdio: "ignore" });
  } catch {
    // Best effort. State still lives in the user's profile directory.
  }
}

export function lockDownStateTree(): void {
  ensureStateDirs();
  restrictToCurrentUser(stateRoot(), "dir");
  restrictToCurrentUser(path.join(stateRoot(), "state"), "dir");
  restrictToCurrentUser(logsRoot(), "dir");
  restrictToCurrentUser(screensRoot(), "dir");
  restrictToCurrentUser(workersDir(), "dir");
  if (fs.existsSync(tokenPath())) restrictToCurrentUser(tokenPath(), "file");
  if (fs.existsSync(dbPath())) restrictToCurrentUser(dbPath(), "file");
}

export function writePidFile(info: { pid: number; startedAt: number; pipe: string }): void {
  ensureStateDirs();
  atomicWriteFileSync(pidPath(), `${JSON.stringify(info)}\n`);
}

export function readPidFile(): { pid: number; startedAt: number; pipe: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pidPath(), "utf8")) as { pid: number; startedAt: number; pipe: string };
    if (!raw.pid) return null;
    return raw;
  } catch {
    return null;
  }
}

export function processExists(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES";
  }
}
