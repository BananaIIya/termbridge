import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { execFileHidden } from "../platform/index.js";
import { daemonLogPath, dbPath, launchAgentLogPath, logsRoot, pidPath, screensRoot, stateRoot, tokenPath, configPath, workersDir } from "../state-paths/index.js";

/** File operations on the private state tree: atomic writes, 0700/0600 permissions, symlink guards, state files. */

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

let stateRootLock: { root: string; dev: number; ino: number } | null = null;

/**
 * A worker calls this once its startup is done. From then on nothing in this
 * process may create the state root again: a recursive mkdir for a checkpoint,
 * a diagnostic or a token re-read would otherwise bring back a HOME that was
 * deleted on purpose, and leave it behind after the worker exits. A root that
 * is missing or replaced (new inode) refuses the write instead.
 */
export function lockStateRoot(): void {
  const root = path.resolve(stateRoot());
  try {
    const st = fs.statSync(root);
    stateRootLock = { root, dev: st.dev, ino: st.ino };
  } catch {
    stateRootLock = { root, dev: -1, ino: -1 };
  }
}

function assertStateRootIntact(): void {
  if (!stateRootLock) return;
  let st: fs.Stats;
  try {
    st = fs.statSync(stateRootLock.root);
  } catch {
    throw Object.assign(new Error("TermBridge state root is gone"), { code: "ENOENT" });
  }
  if (st.dev !== stateRootLock.dev || st.ino !== stateRootLock.ino) {
    throw Object.assign(new Error("TermBridge state root was replaced"), { code: "ENOENT" });
  }
}

/** mkdir 0700 and chmod every ancestor up to the state root, ignoring umask. */
export function ensurePrivateDir(dir: string): void {
  assertStateRootIntact();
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

export function restrictSqlite(file: string): void {
  restrictToCurrentUser(file, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const extra = `${file}${suffix}`;
    if (fs.existsSync(extra)) restrictToCurrentUser(extra, "file");
  }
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
  walkPrivateTree(path.join(stateRoot(), "bin"), 0, true);
  for (const file of [tokenPath(), dbPath(), daemonLogPath(), launchAgentLogPath(), pidPath(), configPath()]) {
    if (fs.existsSync(file)) restrictToCurrentUser(file, fs.statSync(file).isDirectory() ? "dir" : "file");
  }
  restrictSqlite(dbPath());
}

function walkPrivateTree(dir: string, depth = 0, launchers = false): void {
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
      else if (launchers && stat.isFile() && ["termbridge", "termbridge-mcp", "termbridged"].includes(name)) {
        // Restore launchers damaged by an older daemon; all other files stay 0600.
        fs.chmodSync(full, 0o700);
      } else restrictToCurrentUser(full, "file");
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
