import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { atomicWriteFileSync } from "../../packages/security/index.js";

type Snapshot = { data: string; mode: number } | null;
type ManagedFile = { file: string; before: Snapshot; installed: string | null; installedData?: Snapshot };
type Manifest = { version: 1; files: ManagedFile[] };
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
export function installFiles<T>(files: string[], root: string, run: () => T, rollbackSideEffects?: () => void): T {
  const before = [...new Set(files)].map(file => ({ file, before: snapshot(file) }));
  const previous = previousManifest(root);
  const backup = path.join(root, "install-backups", randomUUID());
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(path.join(backup, "before.json"), JSON.stringify(before));
  try {
    const result = run();
    const managed = before.map(entry => {
      const old = previous?.files.find(item => item.file === entry.file);
      const installedData = snapshot(entry.file);
      return { ...entry, before: old && old.installed === hash(entry.before) ? old.before : entry.before, installed: hash(installedData), installedData };
    });
    atomicWriteFileSync(path.join(root, "install-manifest.json"), JSON.stringify({ version: 1, files: managed }));
    return result;
  } catch (error) {
    const errors: unknown[] = [error];
    for (const entry of [...before].reverse()) {
      try { restore(entry.file, entry.before); } catch (rollback) { errors.push(rollback); }
    }
    try { rollbackSideEffects?.(); } catch (rollback) { errors.push(rollback); }
    if (errors.length > 1) throw new AggregateError(errors, `Install failed; incomplete rollback. Backup: ${backup}`);
    throw error;
  }
}

/** Restore only unchanged files from the manifest; retain later user edits. */
export function uninstallFiles(root: string, reconcile?: (file: string, before: Buffer | null, installed: Buffer | null, current: Buffer | null) => Buffer | undefined): string[] | null {
  const manifest = previousManifest(root);
  if (!manifest) return null;
  const retained: string[] = [];
  const plans = manifest.files.map(entry => {
    const current = snapshot(entry.file);
    if (hash(current) === entry.installed) return { entry, restore: entry.before, retained: false };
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
