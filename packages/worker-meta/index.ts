import fs from "node:fs";
import path from "node:path";

import { atomicWriteFileSync, ensureStateDirs } from "../fs-safe/index.js";
import { workerMetaPath, workersDir } from "../state-paths/index.js";
import { WorkerSchemas, type WorkerMetaFile } from "../worker-protocol/index.js";

/** A live worker's meta file (packages/worker-protocol disk.meta). */
export type WorkerMeta = WorkerMetaFile;

/** `<id>.json` directly in the workers directory. Logs and the boot files older
 *  builds left beside them (`<id>.boot.json`) are not meta files. */
const META_FILE = /^([A-Za-z0-9_-]+)\.json$/;

function parseMeta(text: string, id: string): WorkerMeta | null {
  const checked = WorkerSchemas.disk.meta.safeParse(JSON.parse(text));
  return checked.success && checked.data.id === id ? checked.data : null;
}

export function writeWorkerMeta(meta: WorkerMeta, file = workerMetaPath(meta.id)): void {
  ensureStateDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Only meaningful while this worker is alive, and a crash cannot tear a rename;
  // fsync would only protect against power loss, which ends the worker too.
  atomicWriteFileSync(file, `${JSON.stringify(meta)}\n`, { fsync: false });
}

/** The meta file for `id`, or null when it is missing, unreadable or off-contract. */
export function readWorkerMeta(id: string): WorkerMeta | null {
  try {
    return parseMeta(fs.readFileSync(workerMetaPath(id), "utf8"), id);
  } catch {
    return null;
  }
}

export function removeWorkerMeta(id: string, file = workerMetaPath(id)): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // ignore
  }
}

export function listWorkerMetas(dir = workersDir()): WorkerMeta[] {
  if (!fs.existsSync(dir)) return [];
  const rows: WorkerMeta[] = [];
  for (const name of fs.readdirSync(dir)) {
    const match = META_FILE.exec(name);
    if (!match) continue;
    try {
      const meta = parseMeta(fs.readFileSync(path.join(dir, name), "utf8"), match[1]!);
      if (meta) rows.push(meta);
    } catch {
      // skip
    }
  }
  return rows;
}
