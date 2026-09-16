import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

import { ensurePrivateDir, restrictSqlite } from "../../packages/fs-safe/index.js";
import { stateRoot } from "../../packages/state-paths/index.js";

/** A dedicated SQLite write transaction holds an OS file lock for the
 * daemon's lifetime, including while its event loop is stalled. The kernel
 * releases it after a crash. Never unlink this file to reclaim a lock. */
export function acquireInstanceLock(file = path.join(stateRoot(), "run", "daemon-lock.sqlite")): { close(): void } | null {
  ensurePrivateDir(path.dirname(file));
  const db = new DatabaseSync(file);
  restrictSqlite(file);
  try {
    // The single RESERVED writer lock is sufficient. EXCLUSIVE additionally
    // upgrades past other starters' transient read locks and can make both
    // contenders fail; IMMEDIATE elects one writer without that upgrade.
    db.exec("PRAGMA busy_timeout = 100");
    db.exec("BEGIN IMMEDIATE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5 || /database is locked/.test(String(error))) return null;
    throw error;
  }
  let closed = false;
  return { close() { if (!closed) { closed = true; db.close(); } } };
}

/** Only a refused connection proves a stale Unix socket. A timeout, permission
 * error or a live listener must preserve it. Call while holding the instance lock. */
export async function removeStaleDaemonSocket(pipe: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  let before: fs.Stats;
  try { before = fs.lstatSync(pipe); } catch { return false; }
  if (!before.isSocket()) return false;
  const refused = await new Promise<boolean>((resolve) => {
    const socket = net.connect(pipe);
    const finish = (value: boolean) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    const timer = setTimeout(() => finish(false), 500);
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
  });
  if (!refused) return false;
  try {
    const after = fs.lstatSync(pipe);
    if (!after.isSocket() || after.ino !== before.ino || after.dev !== before.dev) return false;
    fs.unlinkSync(pipe);
    return true;
  } catch { return false; }
}
