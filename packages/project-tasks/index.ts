import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import * as z from "zod/v4";

const name = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,23}$/);
const ready = z.discriminatedUnion("type", [
  z.object({ type: z.literal("log"), pattern: z.string().min(1).max(1000), timeout_ms: z.number().int().min(100).max(300000).default(30000) }).strict(),
  z.object({ type: z.literal("port"), port: z.number().int().min(1).max(65535), timeout_ms: z.number().int().min(100).max(300000).default(30000) }).strict(),
  z.object({ type: z.literal("http"), url: z.string().url(), timeout_ms: z.number().int().min(100).max(300000).default(30000) }).strict()
]);
const task = z.object({
  command: z.string().min(1).max(65536), cwd: z.string().default("."),
  type: z.enum(["command", "service"]).default("command"),
  depends_on: z.array(name).max(30).default([]),
  env: z.record(z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/), z.union([z.string(), z.object({ from_env: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/) }).strict()])).default({}),
  ready: ready.optional(), timeout_ms: z.number().int().min(100).max(3600000).default(300000), keep_awake: z.boolean().optional()
}).strict();
const schema = z.object({ version: z.literal(1), tasks: z.record(name, task), groups: z.record(name, z.array(name).min(1).max(30)).default({}) }).strict();
export type ProjectTask = z.infer<typeof task>;
export type TaskPlan = { project_root: string; file: string; digest: string; group: string | null; order: string[]; tasks: Record<string, ProjectTask> };

export function loadTaskPlan(project: string, selection: { group?: string; tasks?: string[] } = {}): TaskPlan {
  const root = fs.realpathSync(project), file = path.join(root, ".termbridge.json");
  if (fs.statSync(file).size > 1024 * 1024) throw new Error(".termbridge.json exceeds 1 MiB");
  const raw = fs.readFileSync(file, "utf8"), config = schema.parse(JSON.parse(raw));
  if (!Object.keys(config.tasks).length || Object.keys(config.tasks).length > 30) throw new Error("Expected 1–30 project tasks");
  if (selection.group && selection.tasks?.length) throw new Error("Choose a group or task names, not both");
  const selected = selection.group ? config.groups[selection.group] : selection.tasks?.length ? selection.tasks : Object.keys(config.tasks);
  if (!selected) throw new Error(`Unknown task group: ${selection.group}`);
  const order: string[] = [], visiting = new Set<string>(), done = new Set<string>();
  const visit = (key: string) => {
    if (done.has(key)) return;
    const entry = config.tasks[key];
    if (!entry) throw new Error(`Unknown task dependency: ${key}`);
    if (visiting.has(key)) throw new Error(`Task dependency cycle at ${key}`);
    visiting.add(key);
    for (const dep of entry.depends_on) visit(dep);
    visiting.delete(key); done.add(key); order.push(key);
  };
  for (const key of selected) visit(key);
  for (const key of order) {
    const entry = config.tasks[key]!;
    if (!entry.command.trim() || entry.command.includes("\0") || Buffer.byteLength(entry.command) > 65536) throw new Error(`Task ${key}: command must be nonempty, without NUL, and at most 64 KiB`);
    const cwd = fs.realpathSync(path.resolve(root, entry.cwd));
    const relative = path.relative(root, cwd);
    if (relative.startsWith(".." + path.sep) || relative === ".." || path.isAbsolute(relative) || !fs.statSync(cwd).isDirectory()) throw new Error(`Task ${key}: cwd must stay inside the project`);
    entry.cwd = cwd;
    for (const [variable, value] of Object.entries(entry.env)) {
      if (/^TERMBRIDGE_/i.test(variable)) throw new Error(`Task ${key}: reserved environment variable ${variable}`);
      if (typeof value === "string" && value.includes("\0")) throw new Error(`Task ${key}: environment values must not contain NUL`);
    }
    if (entry.ready?.type === "http") {
      const url = new URL(entry.ready.url);
      if (!['http:', 'https:'].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) throw new Error(`Task ${key}: HTTP readiness must use a loopback URL without credentials`);
    }
    if (entry.type === "command" && entry.ready) throw new Error(`Task ${key}: readiness conditions are only for services; commands wait for exit code 0`);
  }
  return { project_root: root, file, digest: createHash("sha256").update(raw).digest("hex"), group: selection.group ?? null, order, tasks: Object.fromEntries(order.map(key => [key, config.tasks[key]!])) };
}

export function taskEnvironment(task: ProjectTask, source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(task.env)) {
    if (typeof value === "string") result[key] = value;
    else {
      const resolved = source[value.from_env];
      if (resolved === undefined) throw new Error(`Missing environment reference: ${value.from_env}`);
      result[key] = resolved;
    }
  }
  return result;
}

export type TaskEntry = { name: string; type: "command" | "service"; terminal_id: string | null; generation: number | null; run_id: string | null; status: "PENDING" | "STARTING" | "RUNNING" | "READY" | "COMPLETED" | "FAILED" | "STOPPED"; error: string | null };
export type TaskGroup = { group_id: string; operation_id: string; project_root: string; project_key: string; created_at: number; updated_at: number; status: "STARTING" | "READY" | "COMPLETED" | "FAILED" | "STOPPING" | "STOPPED" | "NEEDS_ATTENTION"; plan_digest: string; selection: string[]; tasks: TaskEntry[]; error: string | null };
