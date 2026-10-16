import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { createHash } from "node:crypto";
import { atomicWriteFileSync, ensureStateDirs } from "../../packages/fs-safe/index.js";
import { stateRoot } from "../../packages/state-paths/index.js";

// A project's .termbridge.json runs its commands as you, outside any sandbox.
// The daemon starts a task group only when this file records a person's review
// of the exact file content (see plan_trusted in native/daemon/src/tasks.rs).
// Nothing over MCP can write it: only `termbridge tasks trust`, interactively.

type TrustEntry = { project_root: string; digest: string; trusted_at: number };
type TrustStore = { version: 1; entries: TrustEntry[] };

/** Digests kept per project, so switching branches does not ask again every time. */
const KEPT_PER_PROJECT = 10;

export function taskTrustPath(): string {
  return path.join(stateRoot(), "state", "trusted-tasks.json");
}

export function readTaskTrust(): TrustStore {
  try {
    const parsed = JSON.parse(fs.readFileSync(taskTrustPath(), "utf8")) as Partial<TrustStore>;
    if (Array.isArray(parsed.entries)) return { version: 1, entries: parsed.entries.filter(entry => typeof entry?.project_root === "string" && typeof entry?.digest === "string") };
  } catch {
    // Missing or unreadable: nothing is trusted.
  }
  return { version: 1, entries: [] };
}

export function recordTaskTrust(projectRoot: string, digest: string, now = Date.now()): void {
  const store = readTaskTrust();
  const others = store.entries.filter(entry => entry.project_root !== projectRoot);
  const mine = store.entries.filter(entry => entry.project_root === projectRoot && entry.digest !== digest);
  const kept = [...mine, { project_root: projectRoot, digest, trusted_at: now }].slice(-KEPT_PER_PROJECT);
  ensureStateDirs();
  atomicWriteFileSync(taskTrustPath(), JSON.stringify({ version: 1, entries: [...others, ...kept] }, null, 2) + "\n");
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Environment variables the file pulls from the daemon's environment. */
export function environmentReferences(raw: string): string[] {
  const names = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (Object.keys(record).length === 1 && typeof record.from_env === "string") names.add(record.from_env);
    Object.values(record).forEach(visit);
  };
  try { visit(JSON.parse(raw)); } catch { /* the daemon already validated it */ }
  return [...names].sort();
}

/**
 * Show the whole file and ask. Refuses without a terminal on both ends: a
 * model driving a shell must not be able to approve what it is about to run.
 */
export async function reviewAndTrust(plan: { project_root: string; file: string; digest: string }): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("termbridge tasks trust must be run by you, interactively, in your own terminal");
  }
  const raw = fs.readFileSync(plan.file, "utf8");
  if (sha256Text(raw) !== plan.digest) throw new Error(`${plan.file} changed while it was being reviewed; run the command again`);
  const out = process.stdout;
  out.write(`\n${plan.file}\n${"-".repeat(Math.min(80, plan.file.length))}\n${raw.endsWith("\n") ? raw : `${raw}\n`}\n`);
  out.write("These commands will run as you, outside the Codex sandbox, whenever this task group is started.\n");
  const references = environmentReferences(raw);
  if (references.length) out.write(`They also receive these variables from the daemon's environment: ${references.join(", ")}\n`);
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`Trust this file for ${plan.project_root}? [y/N] `)).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") { out.write("Not trusted.\n"); return false; }
  } finally {
    prompt.close();
  }
  recordTaskTrust(plan.project_root, plan.digest);
  out.write("Trusted. Any later edit to the file needs a new review.\n");
  return true;
}
