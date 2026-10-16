import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { atomicWriteFileSync } from "../../packages/fs-safe/index.js";

type Snapshot = { data: string; mode: number } | null;
/** A regenerable file (a build output) is never inlined: its rollback copy sits
 *  next to before.json, and uninstall removes it instead of restoring bytes. */
type ManagedFile = { file: string; before: Snapshot; installed: string | null; installedData?: Snapshot; regenerable?: true };
type Manifest = { version: 1; files: ManagedFile[] };
type Backup = { file: string; before: Snapshot; regenerable?: true; copy?: string; mode?: number };
export type InstallOptions = { regenerable?: string[]; keepBackups?: number };
const BACKUPS_KEPT = 2;
const hash = (snapshot: Snapshot) => snapshot ? createHash("sha256").update(snapshot.data).digest("hex") : null;
function snapshot(file: string): Snapshot {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Install target must be a regular file: ${file}`);
    return { data: fs.readFileSync(file).toString("base64"), mode: stat.mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
function restore(file: string, value: Snapshot): void {
  if (!value) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, Buffer.from(value.data, "base64"));
  fs.chmodSync(file, value.mode);
}
function previousManifest(root: string): Manifest | null {
  const file = path.join(root, "install-manifest.json");
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (parsed.version !== 1 || !Array.isArray(parsed.files)) throw new Error("Invalid install manifest; restore its backup before reinstalling");
  return parsed;
}

/** Back up every owned file before the first mutation, then atomically record ownership. */
export function installFiles<T>(files: string[], root: string, run: () => T, rollbackSideEffects?: () => void, options: InstallOptions = {}): T {
  const regenerable = new Set(options.regenerable ?? []);
  const previous = previousManifest(root);
  const backup = path.join(root, "install-backups", randomUUID());
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const before: Backup[] = [...new Set(files)].map((file, index) => regenerable.has(file) ? backupCopy(file, backup, index) : { file, before: snapshot(file) });
  atomicWriteFileSync(path.join(backup, "before.json"), JSON.stringify(before));
  try {
    const result = run();
    const managed: ManagedFile[] = before.map(entry => {
      if (entry.regenerable) return { file: entry.file, before: null, installed: hash(snapshot(entry.file)), regenerable: true };
      const old = previous?.files.find(item => item.file === entry.file);
      const installedData = snapshot(entry.file);
      return { file: entry.file, before: old && old.installed === hash(entry.before) ? old.before : entry.before, installed: hash(installedData), installedData };
    });
    atomicWriteFileSync(path.join(root, "install-manifest.json"), JSON.stringify({ version: 1, files: managed }));
    pruneBackups(path.dirname(backup), options.keepBackups ?? BACKUPS_KEPT);
    return result;
  } catch (error) {
    const errors: unknown[] = [error];
    for (const entry of [...before].reverse()) {
      try { rollback(entry, backup); } catch (rollbackError) { errors.push(rollbackError); }
    }
    try { rollbackSideEffects?.(); } catch (rollbackError) { errors.push(rollbackError); }
    if (errors.length > 1) throw new AggregateError(errors, `Install failed; incomplete rollback. Backup: ${backup}`);
    throw error;
  }
}

function backupCopy(file: string, backup: string, index: number): Backup {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { file, before: null, regenerable: true };
    throw error;
  }
  if (!stat.isFile()) throw new Error(`Install target must be a regular file: ${file}`);
  const copy = `${index}-${path.basename(file)}`;
  fs.copyFileSync(file, path.join(backup, copy), fs.constants.COPYFILE_FICLONE);
  return { file, before: null, regenerable: true, copy, mode: stat.mode & 0o777 };
}

function rollback(entry: Backup, backup: string): void {
  if (!entry.regenerable) { restore(entry.file, entry.before); return; }
  if (!entry.copy) { fs.rmSync(entry.file, { force: true }); return; }
  // Rename a complete copy into place, never rewrite the inode of a binary a
  // running process may have mapped.
  const temporary = `${entry.file}.${randomUUID()}.tmp`;
  try {
    fs.copyFileSync(path.join(backup, entry.copy), temporary, fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(temporary, entry.mode ?? 0o755);
    fs.renameSync(temporary, entry.file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

/** Only the newest backups are kept; a failed install keeps every backup and names its own. */
function pruneBackups(dir: string, keep: number): void {
  const entries = fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => ({ name: entry.name, mtime: fs.statSync(path.join(dir, entry.name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  for (const entry of entries.slice(Math.max(1, keep))) fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
}

/** Restore only unchanged files from the manifest; retain later user edits. */
export function uninstallFiles(root: string, reconcile?: (file: string, before: Buffer | null, installed: Buffer | null, current: Buffer | null) => Buffer | undefined): string[] | null {
  const manifest = previousManifest(root);
  if (!manifest) return null;
  const retained: string[] = [];
  const plans = manifest.files.map(entry => {
    const current = snapshot(entry.file);
    if (hash(current) === entry.installed) return { entry, restore: entry.before, retained: false };
    if (entry.regenerable) return { entry, restore: current, retained: true };
    const bytes = (value: Snapshot | undefined) => value ? Buffer.from(value.data, "base64") : null;
    const merged = reconcile?.(entry.file, bytes(entry.before), bytes(entry.installedData), bytes(current));
    return merged !== undefined && current
      ? { entry, restore: { data: merged.toString("base64"), mode: current.mode }, retained: false }
      : { entry, restore: current, retained: true };
  });
  // An edited registration may still point at our launcher. Retain its
  // dependencies until that configuration has been reconciled explicitly.
  const keepWrappers = plans.some(plan => plan.retained && path.basename(plan.entry.file) === "config.toml");
  for (const plan of plans.reverse()) {
    if (plan.retained || (keepWrappers && path.dirname(plan.entry.file) === path.join(root, "bin"))) retained.push(plan.entry.file);
    else restore(plan.entry.file, plan.restore);
  }
  // Record only unresolved files so a second uninstall cannot restore twice.
  if (!retained.length) fs.rmSync(path.join(root, "install-manifest.json"));
  else atomicWriteFileSync(path.join(root, "install-manifest.json"), JSON.stringify({
    version: 1, files: manifest.files.filter(entry => retained.includes(entry.file))
  }));
  return retained;
}
