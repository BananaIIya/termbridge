import { execFile, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { cacheHit, cacheInvalidate, cacheMiss } from "../protocol/cache-stats.js";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LAUNCH_AGENT_LABEL } from "../platform/index.js";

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
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) {
    cacheHit("git.roots");
    return cached.value;
  }
  cacheMiss("git.roots");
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

export function defaultStateRoot(): string {
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, "TermBridge");
  }
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Application Support", "TermBridge");
  return path.join(os.homedir(), ".local", "share", "termbridge");
}

export function stateRoot(): string {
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

export function atomicWriteFileSync(file: string, data: string | Buffer, options?: { fsync?: boolean }): void {
  const tmp = tempPathFor(file);
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, Buffer.isBuffer(data) ? data : Buffer.from(data));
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
  restrictToCurrentUser(file, "file");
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
  restrictToCurrentUser(file, "file");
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
let configCache: { at: number; file: string; mtimeMs: number; value: TermBridgeConfig } | null = null;
let configError: string | null = null;
let configWarnings: string[] = [];

export function configLoadError(): string | null { return configError; }
export function configClampWarnings(): string[] { return [...configWarnings]; }

function parseConfig(raw: unknown): TermBridgeConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("config must be an object");
  const value = structuredClone(DEFAULT_CONFIG);
  for (const [section, fields] of Object.entries(raw)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, section) || !fields || typeof fields !== "object" || Array.isArray(fields)) throw new Error(`Invalid config section: ${section}`);
    const defaults = DEFAULT_CONFIG[section as keyof TermBridgeConfig] as Record<string, unknown>;
    for (const [key, field] of Object.entries(fields)) {
      if (!Object.hasOwn(defaults, key)) throw new Error(`Unknown config field: ${section}.${key}`);
      const expected = defaults[key];
      if (Array.isArray(expected)) {
        if (!Array.isArray(field) || field.some(item => typeof item !== "string" || !item.trim() || item.includes("\0"))) throw new Error(`Invalid config array: ${section}.${key}`);
      } else if (typeof field !== typeof expected || (typeof field === "number" && !Number.isFinite(field))) {
        throw new Error(`Invalid config value: ${section}.${key}`);
      }
      (value[section as keyof TermBridgeConfig] as Record<string, unknown>)[key] = field;
    }
  }
  if (!["launch_agent", "logon_task", "detached", "manual"].includes(value.daemon.start_mode)) throw new Error("Invalid daemon.start_mode");
  if (!["auto", "pipe", "socket"].includes(value.daemon.ipc)) throw new Error("Invalid daemon.ipc");
  return value;
}

function configMtimeMs(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

export function loadConfig(): TermBridgeConfig {
  const now = Date.now();
  const file = configPath();
  const mtimeMs = configMtimeMs(file);
  if (
    configCache &&
    configCache.file === file &&
    now - configCache.at < CONFIG_CACHE_MS &&
    configCache.mtimeMs === mtimeMs
  ) {
    cacheHit("config");
    return configCache.value;
  }
  cacheMiss("config");
  let value: TermBridgeConfig;
  if (!fs.existsSync(file)) {
    value = structuredClone(DEFAULT_CONFIG);
  } else {
    try {
      value = parseConfig(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (error) {
      configError = `Invalid TermBridge configuration: ${error instanceof Error ? error.message : "cannot read config"}`;
      if (configCache?.file === file) {
        configCache = { ...configCache, at: now, mtimeMs };
        return configCache.value;
      }
      throw new Error(configError);
    }
  }
  configError = null;
  const warnings: string[] = [];
  if (!fs.existsSync(file)) warnings.push("config.json is missing; using defaults");
  const configuredMax = Number(value.terminal.max_total);
  if (!Number.isInteger(configuredMax) || configuredMax <= 0) {
    warnings.push(`terminal.max_total=${String(value.terminal.max_total)} is invalid; using ${DEFAULT_CONFIG.terminal.max_total}`);
  }
  value.terminal.max_total = Number.isInteger(configuredMax) && configuredMax > 0 ? configuredMax : DEFAULT_CONFIG.terminal.max_total;
  for (const [key, min, max] of [["scrollback_lines", 500, 20000], ["checkpoint_interval_ms", 250, 60000]] as const) {
    const configured = Number(value.terminal[key]);
    const next = Number.isFinite(configured) ? Math.max(min, Math.min(max, Math.floor(configured))) : DEFAULT_CONFIG.terminal[key];
    if (next !== configured) warnings.push(`terminal.${key}=${String(value.terminal[key])} was clamped to ${next}`);
    value.terminal[key] = next;
  }
  const memory = Number(value.retention.max_memory_mb_per_terminal);
  const nextMemory = Number.isFinite(memory) && memory >= 1 ? Math.min(1024, memory) : DEFAULT_CONFIG.retention.max_memory_mb_per_terminal;
  if (nextMemory !== memory) warnings.push(`retention.max_memory_mb_per_terminal=${String(value.retention.max_memory_mb_per_terminal)} was clamped to ${nextMemory}`);
  value.retention.max_memory_mb_per_terminal = nextMemory;
  const age = Number(value.retention.max_age_days);
  const nextAge = Number.isFinite(age) && age >= 1 ? Math.min(3650, Math.floor(age)) : DEFAULT_CONFIG.retention.max_age_days;
  if (nextAge !== age) warnings.push(`retention.max_age_days=${String(value.retention.max_age_days)} is invalid; using ${nextAge} (logs are not wiped)`);
  value.retention.max_age_days = nextAge;
  for (const [key, min, max] of [["default_cols", 20, 400], ["default_rows", 5, 120], ["max_total", 1, 1024]] as const) {
    const before = value.terminal[key];
    value.terminal[key] = Math.max(min, Math.min(max, Math.floor(value.terminal[key])));
    if (value.terminal[key] !== before) warnings.push(`terminal.${key}=${String(before)} was clamped to ${value.terminal[key]}`);
  }
  const disk = value.retention.max_disk_mb_total;
  const nextDisk = disk > 0 ? Math.min(disk, 1024 * 1024) : DEFAULT_CONFIG.retention.max_disk_mb_total;
  if (nextDisk !== disk) warnings.push(`retention.max_disk_mb_total=${String(disk)} was clamped to ${nextDisk}`);
  value.retention.max_disk_mb_total = nextDisk;
  if (!value.security.allowed_shells.length) warnings.push("security.allowed_shells is empty; create/spawn will be refused");
  configWarnings = warnings;
  configCache = { at: now, file, mtimeMs, value };
  return value;
}

export function saveConfig(config: TermBridgeConfig): void {
  parseConfig(config);
  ensureStateDirs();
  const file = configPath();
  atomicWriteFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  // Drop the cache so the next loadConfig() re-reads and applies clamps
  // (max_age_days, max_total, ...). Storing the raw object here used to
  // serve unsanitized values for the next 2s.
  configCache = null;
  cacheInvalidate("config");
}

export function ensureStateDirs(): void {
  for (const dir of [stateRoot(), path.join(stateRoot(), "state"), logsRoot(), screensRoot(), workersDir(), path.join(stateRoot(), "bin"), path.join(stateRoot(), "run")]) {
    ensurePrivateDir(dir);
  }
}

/**
 * Refuse to mkdir/chmod through a symlink that lands outside the state tree.
 * An operator (or leftover test) replacing `state/logs` with a link to /tmp
 * must not make TermBridge write tblogs or checkpoints off the tree.
 */
export function assertInsideStateTree(target: string): void {
  const root = path.resolve(stateRoot());
  let rootReal = root;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    // state root does not exist yet
  }
  const abs = path.resolve(target);
  const rel = path.relative(root, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    // Callers such as tests may mkdir outside the state tree. The check is
    // only for paths that claim to live under TERMBRIDGE_HOME and then jump
    // out through a symlink.
    return;
  }
  let acc = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    acc = path.join(acc, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(acc);
    } catch {
      return;
    }
    if (!st.isSymbolicLink()) continue;
    let real: string;
    try {
      real = fs.realpathSync(acc);
    } catch {
      throw new Error("Refusing dangling symlink in the TermBridge state tree");
    }
    const escaped = path.relative(rootReal, real);
    if (escaped.startsWith("..") || path.isAbsolute(escaped)) {
      throw new Error("Refusing symlink that escapes the TermBridge state tree");
    }
  }
}

/** mkdir 0700 and chmod every ancestor up to the state root, ignoring umask. */
export function ensurePrivateDir(dir: string): void {
  assertInsideStateTree(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertInsideStateTree(dir);
  if (process.platform === "win32") return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    return;
  }
  const stop = path.resolve(stateRoot());
  let current = path.dirname(path.resolve(dir));
  for (let i = 0; i < 12; i++) {
    if (current !== stop && !current.startsWith(`${stop}${path.sep}`)) break;
    try {
      fs.chmodSync(current, 0o700);
    } catch {
      break;
    }
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/** Re-read auth.token so replacing the file rotates the secret without a restart. */
export function currentAuthToken(): string {
  return readOrCreateToken();
}

export function restrictSqlite(file: string): void {
  restrictToCurrentUser(file, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const extra = `${file}${suffix}`;
    if (fs.existsSync(extra)) restrictToCurrentUser(extra, "file");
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
  walkPrivateTree(path.join(stateRoot(), "state"));
  walkPrivateTree(path.join(stateRoot(), "run"));
  walkPrivateTree(path.join(stateRoot(), "bin"));
  for (const file of [tokenPath(), dbPath(), daemonLogPath(), launchAgentLogPath(), pidPath(), configPath()]) {
    if (fs.existsSync(file)) restrictToCurrentUser(file, fs.statSync(file).isDirectory() ? "dir" : "file");
  }
  restrictSqlite(dbPath());
}

function walkPrivateTree(dir: string, depth = 0): void {
  if (depth > 16 || process.platform === "win32") {
    if (fs.existsSync(dir)) restrictToCurrentUser(dir, "dir");
    return;
  }
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink()) return;
    if (!stat.isDirectory()) {
      restrictToCurrentUser(dir, "file");
      return;
    }
  } catch {
    return;
  }
  restrictToCurrentUser(dir, "dir");
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = path.join(dir, name);
    try {
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walkPrivateTree(full, depth + 1);
      else restrictToCurrentUser(full, "file");
    } catch {
      // ignore
    }
  }
}

/** Spotlight skips a directory tree that contains this marker file. */
const NEVER_INDEX_MARKER = ".metadata_never_index";

function volatileStateDir(): string {
  return path.join(stateRoot(), "state");
}

function tmutilExclude(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    execFileHidden("/usr/bin/tmutil", ["addexclusion", dir], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function tmutilInclude(dir: string): void {
  try {
    execFileHidden("/usr/bin/tmutil", ["removeexclusion", dir], { stdio: "ignore" });
  } catch {
    // ignore
  }
}

function writeNeverIndex(dir: string): boolean {
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, NEVER_INDEX_MARKER), "", { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Time Machine must keep the recovery set: registry sqlite, tblogs, screen
 * checkpoints, command-run files and exit.json. Those survive a reboot (the
 * PTY does not). Only worker runtime metadata is excluded from TM.
 *
 * Spotlight still skips the large append-only log tree. tmutil uses the
 * sticky-xattr form (no admin). Time Machine may be unconfigured.
 *
 * Calling this also clears a previous whole-`state/` TM exclusion so an
 * upgraded install starts backing up the recovery set.
 */
export function excludeVolatileStateFromBackups(): { timeMachine: boolean; spotlight: boolean } {
  const result = { timeMachine: false, spotlight: false };
  if (process.platform !== "darwin") return result;
  const state = volatileStateDir();
  try {
    fs.mkdirSync(state, { recursive: true, mode: 0o700 });
  } catch {
    return result;
  }
  tmutilInclude(state);
  result.timeMachine = tmutilExclude(workersDir());
  result.spotlight = writeNeverIndex(logsRoot()) || writeNeverIndex(workersDir());
  try {
    fs.rmSync(path.join(state, NEVER_INDEX_MARKER), { force: true });
  } catch {
    // ignore
  }
  return result;
}

/** Undo excludeVolatileStateFromBackups so uninstall leaves no trace behind. */
export function includeVolatileStateInBackups(): void {
  if (process.platform !== "darwin") return;
  tmutilInclude(workersDir());
  tmutilInclude(volatileStateDir());
  for (const dir of [volatileStateDir(), logsRoot(), workersDir()]) {
    try {
      fs.rmSync(path.join(dir, NEVER_INDEX_MARKER), { force: true });
    } catch {
      // ignore
    }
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
  if (relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) return true;
  // Local process metadata uses the host filesystem's path syntax. Backslashes
  // on POSIX are filename characters and must not authorize sibling paths.
  return false;
}
