import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { createHash } from "node:crypto";
import { atomicWriteFileSync, ensureStateDirs } from "../../packages/fs-safe/index.js";
import { stateRoot } from "../../packages/state-paths/index.js";
import { processAncestry, type ProcessInfo } from "../../packages/process-control/ancestry.js";
import { escapeForDisplay } from "../../packages/protocol/display-safety.js";

// A project's .termbridge.json runs its commands as you, outside any sandbox.
// The daemon starts a task group only when this file records a person's review
// of the exact file content (see plan_trusted in native/daemon/src/tasks.rs).
// No MCP tool or daemon RPC records trust; `termbridge tasks trust` does, and
// it refuses to run without a terminal on both ends or inside a managed
// terminal. That keeps a model calling MCP tools from approving a file. It is
// not a boundary against code already running as you: such a process, an agent
// in a managed terminal included, can write this file directly.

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
 * Why this process looks like it runs inside a TermBridge-managed terminal, or
 * null. The worker sets TERM_PROGRAM=termbridge (and TERMBRIDGE_INTEGRATION)
 * on every managed shell; the ancestry catches a shell that unset them.
 */
export function managedTerminalReason(env: NodeJS.ProcessEnv, ancestry: Pick<ProcessInfo, "name">[] = []): string | null {
  if (env.TERM_PROGRAM === "termbridge") return "TERM_PROGRAM is termbridge";
  if (env.TERMBRIDGE_INTEGRATION) return "TERMBRIDGE_INTEGRATION is set";
  if (ancestry.some(proc => proc.name === "termbridge-worker")) return "a termbridge-worker is an ancestor of this process";
  return null;
}

type TaskSummary = { name: string; cwd: string; command: string; type: string; depends_on: string[] };

/** Each task's name, resolved cwd and command, for the person to read. */
export function taskSummaries(raw: string, projectRoot: string): TaskSummary[] {
  try {
    const tasks = (JSON.parse(raw) as { tasks?: Record<string, Record<string, unknown>> }).tasks;
    if (!tasks || typeof tasks !== "object") return [];
    return Object.entries(tasks).map(([name, task]) => ({
      name,
      cwd: path.resolve(projectRoot, typeof task?.cwd === "string" ? task.cwd : "."),
      command: typeof task?.command === "string" ? task.command : String(task?.command),
      type: typeof task?.type === "string" ? task.type : "command",
      depends_on: Array.isArray(task?.depends_on) ? task.depends_on.map(String) : []
    }));
  } catch {
    return [];
  }
}

/** The summary printed right above the question, every value escaped. */
export function formatTaskSummary(raw: string, projectRoot: string): string {
  const tasks = taskSummaries(raw, projectRoot);
  if (!tasks.length) return "No tasks could be listed from this file; read it above.\n";
  const rows = tasks.map(task => [
    `  ${escapeForDisplay(task.name)}${task.type === "service" ? " (service)" : ""}${task.depends_on.length ? `, after ${task.depends_on.map(name => escapeForDisplay(name)).join(", ")}` : ""}`,
    `    cwd:     ${escapeForDisplay(task.cwd)}`,
    `    command: ${escapeForDisplay(task.command)}`
  ].join("\n"));
  return `Tasks in this file (control and bidirectional formatting characters are shown as \\u{...}):\n${rows.join("\n")}\n`;
}

type TrustIo = {
  input: NodeJS.ReadStream;
  output: NodeJS.WriteStream;
  env: NodeJS.ProcessEnv;
  ancestry: () => Promise<Pick<ProcessInfo, "name">[]>;
};

/**
 * Show the whole file, then a per-task summary, and ask. Refuses without a
 * terminal on both ends, and inside a TermBridge-managed terminal, where the
 * model driving that shell has a terminal too: it must not be able to approve
 * what it is about to run.
 */
export async function reviewAndTrust(plan: { project_root: string; file: string; digest: string }, io: TrustIo = {
  input: process.stdin, output: process.stdout, env: process.env, ancestry: () => processAncestry(process.pid, 32)
}): Promise<boolean> {
  const managed = managedTerminalReason(io.env, await io.ancestry().catch(() => []));
  if (managed) {
    throw new Error(`termbridge tasks trust refuses to run inside a TermBridge-managed terminal (${managed}); an agent may be driving it. Run it in your own terminal app.`);
  }
  if (!io.input.isTTY || !io.output.isTTY) {
    throw new Error("termbridge tasks trust must be run by you, interactively, in your own terminal");
  }
  const raw = fs.readFileSync(plan.file, "utf8");
  if (sha256Text(raw) !== plan.digest) throw new Error(`${plan.file} changed while it was being reviewed; run the command again`);
  const out = io.output;
  const shown = escapeForDisplay(raw, { layout: true });
  out.write(`\n${escapeForDisplay(plan.file)}\n${"-".repeat(Math.min(80, plan.file.length))}\n${shown.endsWith("\n") ? shown : `${shown}\n`}\n`);
  out.write(formatTaskSummary(raw, plan.project_root));
  out.write("\nThese commands will run as you, outside the Codex sandbox, whenever this task group is started.\n");
  const references = environmentReferences(raw);
  if (references.length) out.write(`They also receive these variables from the daemon's environment: ${references.map(name => escapeForDisplay(name)).join(", ")}\n`);
  const prompt = readline.createInterface({ input: io.input, output: io.output });
  try {
    const answer = (await prompt.question(`Trust this file for ${escapeForDisplay(plan.project_root)}? [y/N] `)).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") { out.write("Not trusted.\n"); return false; }
  } finally {
    prompt.close();
  }
  recordTaskTrust(plan.project_root, plan.digest);
  out.write("Trusted. Any later edit to the file needs a new review.\n");
  return true;
}
