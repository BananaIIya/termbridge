import { execFile, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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

export function execFileCaptured(
  file: string,
  args: readonly string[] = [],
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}
): { stdout: string; stderr: string; status: number | null } {
  try {
    const stdout = execFileSync(file, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { stdout, stderr: "", status: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; status?: number | null };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", status: err.status ?? 1 };
  }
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
    // Resolve the nearest existing parent too: /var -> /private/var on macOS,
    // including when a requested child directory has not been created yet.
    let parent = path.dirname(resolved);
    while (parent !== path.dirname(parent)) {
      try {
        real = path.join(fs.realpathSync.native(parent), path.relative(parent, resolved));
        break;
      } catch {
        parent = path.dirname(parent);
      }
    }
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
  if (real.length > path.parse(real).root.length && real.endsWith(path.sep)) {
    real = real.slice(0, -1);
  }
  return { display: real, key: process.platform === "win32" ? real.toLowerCase() : real, exists };
}

export function isPathAllowed(projectRoot: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) return true;
  const target = normalizePath(projectRoot);
  return allowedRoots.some((root) => {
    const allowed = normalizePath(root);
    const relative = path.relative(allowed.display, target.display);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  });
}

export type GitRoots = {
  worktreeRoot: string | null;
  gitCommonDir: string | null;
};

const GIT_CACHE_MS = 10_000;
const gitCache = new Map<string, { at: number; value: GitRoots }>();
let gitBinary: string | null | undefined;

export const DAEMON_TASK_NAME = "TermBridgeDaemon";

export function resolveGitBinary(): string | null {
  if (gitBinary !== undefined) return gitBinary;
  if (process.platform === "darwin") {
    const brew = "/opt/homebrew/bin/git";
    if (fs.existsSync(brew)) {
      gitBinary = brew;
      return gitBinary;
    }
    try {
      execFileHidden("/usr/bin/xcode-select", ["-p"], { timeout: 2000, stdio: "ignore" });
    } catch {
      gitBinary = null;
      return null;
    }
  }
  gitBinary = "git";
  return gitBinary;
}

export function detectGitRoots(dir: string): GitRoots {
  const key = normalizePath(dir).key;
  const cached = gitCache.get(key);
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) return cached.value;
  const git = resolveGitBinary();
  let value: GitRoots;
  if (!git) {
    value = { worktreeRoot: null, gitCommonDir: null };
  } else {
    try {
      const top = execFileHidden(git, ["-C", dir, "rev-parse", "--show-toplevel"]).trim();
      const commonRaw = execFileHidden(git, ["-C", dir, "rev-parse", "--git-common-dir"]).trim();
      const commonAbs = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(dir, commonRaw);
      value = {
        worktreeRoot: normalizePath(top).display,
        gitCommonDir: normalizePath(commonAbs).display
      };
    } catch {
      value = { worktreeRoot: null, gitCommonDir: null };
    }
  }
  gitCache.set(key, { at: Date.now(), value });
  return value;
}

export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

export function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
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

export function stateRoot(): string {
  if (process.env.TERMBRIDGE_HOME) {
    return path.resolve(process.env.TERMBRIDGE_HOME);
  }
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "TermBridge");
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "TermBridge");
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

export type WorkerMeta = {
  id: string;
  generation: number;
  pid: number;
  startedAt: number | null;
  pipe: string;
  ptyPid: number | null;
  ptyStartedAt: number | null;
  encoding: string;
  shellKind: string;
};

// Replacement for writeFileSync on metadata files (pid file, worker meta, config,
// indexes): write a sibling temp file, fsync, then atomically rename it over the
// target so a crash can never leave a truncated file behind.
//
// This survives a process crash on every platform. It is not a power-loss
// guarantee on macOS: fsync(2) there only pushes the data to the drive, and only
// fcntl(F_FULLFSYNC) flushes the drive's own write cache -- Node exposes no
// binding for it. The upside is that these fsyncs are correspondingly cheap on
// macOS, so the write path pays little for the crash safety it does provide.
// Date.now() alone repeats within a millisecond, so two overlapping async writes
// to the same target could share a temp path and interleave. The counter makes
// the name unique per call; the pid keeps it unique across processes.
let tempFileCounter = 0;

function tempPathFor(file: string): string {
  tempFileCounter = (tempFileCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${file}.${process.pid}.${Date.now()}.${tempFileCounter}.tmp`;
}

export function atomicWriteFileSync(file: string, data: string, options?: { fsync?: boolean }): void {
  const tmp = tempPathFor(file);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, data);
    if (options?.fsync !== false) fs.fsyncSync(fd);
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
export async function atomicWriteFileAsync(file: string, data: string, options?: { fsync?: boolean }): Promise<void> {
  const fsp = fs.promises;
  const tmp = tempPathFor(file);
  const handle = await fsp.open(tmp, "w", 0o600);
  try {
    await handle.write(data, null, "utf8");
    if (options?.fsync !== false) await handle.sync();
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
  terminal: { default_cols: number; default_rows: number; max_total: number; scrollback_lines: number; checkpoint_interval_ms: number };
};

export const DEFAULT_CONFIG: TermBridgeConfig = {
  daemon: { autostart: true, start_mode: process.platform === "darwin" ? "launch_agent" : process.platform === "win32" ? "logon_task" : "detached", ipc: "auto" },
  retention: { max_memory_mb_per_terminal: 4, max_disk_mb_total: 200, max_age_days: 2 },
  security: { allowed_roots: [], allowed_shells: process.platform === "win32" ? ["powershell", "pwsh"] : ["zsh", "bash"] },
  terminal: { default_cols: 120, default_rows: 40, max_total: 24, scrollback_lines: 1000, checkpoint_interval_ms: 2000 }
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
  for (const [key, min, max] of [["scrollback_lines", 500, 20000], ["checkpoint_interval_ms", 250, 60000]] as const) {
    const configured = Number(value.terminal[key]);
    value.terminal[key] = Number.isFinite(configured) ? Math.max(min, Math.min(max, Math.floor(configured))) : DEFAULT_CONFIG.terminal[key];
  }
  const memory = Number(value.retention.max_memory_mb_per_terminal);
  value.retention.max_memory_mb_per_terminal = Number.isFinite(memory) && memory >= 1 ? Math.min(1024, memory) : DEFAULT_CONFIG.retention.max_memory_mb_per_terminal;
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
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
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

/** Spotlight skips a directory tree that contains this marker file. */
const NEVER_INDEX_MARKER = ".metadata_never_index";

/** The volatile half of the state tree: terminal logs, screen checkpoints,
 *  worker metadata and the registry. All of it is rebuilt from scratch after a
 *  reboot, so backing it up or indexing it is pure churn. */
function volatileStateDir(): string {
  return path.join(stateRoot(), "state");
}

/**
 * Keep the churning half of the state tree out of Time Machine and Spotlight.
 *
 * Terminal logs are append-only and capped at retention.max_disk_mb_total, so
 * without this every hourly Time Machine run copies whatever changed and mds
 * reindexes it -- for data that cannot outlive a reboot anyway. tmutil's
 * per-item exclusion is the sticky-xattr form, which needs no admin rights and
 * travels with the directory; the -p path form would need them.
 *
 * Both halves are best effort and independently reported: Time Machine may be
 * unconfigured, and the Spotlight marker is only a hint to mds.
 */
export function excludeVolatileStateFromBackups(): { timeMachine: boolean; spotlight: boolean } {
  const result = { timeMachine: false, spotlight: false };
  if (process.platform !== "darwin") return result;
  const dir = volatileStateDir();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return result;
  }
  try {
    execFileHidden("/usr/bin/tmutil", ["addexclusion", dir], { stdio: "ignore" });
    result.timeMachine = true;
  } catch {
    // Time Machine is not configured, or refused; the logs stay in backups.
  }
  try {
    fs.writeFileSync(path.join(dir, NEVER_INDEX_MARKER), "", { mode: 0o600 });
    result.spotlight = true;
  } catch {
    // ignore
  }
  return result;
}

/** Undo excludeVolatileStateFromBackups so uninstall leaves no trace behind. */
export function includeVolatileStateInBackups(): void {
  if (process.platform !== "darwin") return;
  const dir = volatileStateDir();
  if (!fs.existsSync(dir)) return;
  try {
    execFileHidden("/usr/bin/tmutil", ["removeexclusion", dir], { stdio: "ignore" });
  } catch {
    // ignore
  }
  try {
    fs.rmSync(path.join(dir, NEVER_INDEX_MARKER), { force: true });
  } catch {
    // ignore
  }
}

export function writePidFile(info: { pid: number; startedAt: number | null; pipe: string }): void {
  ensureStateDirs();
  atomicWriteFileSync(pidPath(), `${JSON.stringify(info)}\n`);
}

export function readPidFile(): { pid: number; startedAt: number | null; pipe: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(pidPath(), "utf8")) as { pid: number; startedAt: number | null; pipe: string };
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

/** Trusted cwd ownership only. Display text is never evidence of project scope. */
export function cwdInProject(cwd: string | null | undefined, projectRoot: string): boolean {
  if (!cwd?.trim() || !projectRoot.trim()) return false;
  const project = normalizePath(projectRoot).key;
  const key = normalizePath(cwd).key;
  const relative = path.relative(project, key);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}
