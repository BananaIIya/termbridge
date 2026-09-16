import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

import { atomicWriteFileSync, ensureStateDirs, restrictToCurrentUser } from "../fs-safe/index.js";
import { tokenPath } from "../state-paths/index.js";

export function generateToken(): string {
  return randomBytes(32).toString("hex");
}

export function tokensEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Re-read auth.token so replacing the file rotates the secret without a restart. */
export function currentAuthToken(file = tokenPath()): string {
  return readOrCreateToken(file);
}

export function readOrCreateToken(file = tokenPath()): string {
  ensureStateDirs();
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
