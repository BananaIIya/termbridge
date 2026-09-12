import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { loadTaskPlan, taskEnvironment } from "../../packages/project-tasks/index.js";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-task-plan-"));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (tasks: unknown, groups: unknown = {}) => fs.writeFileSync(path.join(root, ".termbridge.json"), JSON.stringify({ version: 1, tasks, groups }));

test("task plans include dependencies once, preserve order and resolve env references explicitly", () => {
  write({ compile: { command: "build" }, api: { command: "serve", type: "service", depends_on: ["compile"], ready: { type: "port", port: 1234 }, env: { PORT: "1234", TOKEN: { from_env: "API_TOKEN" } } }, web: { command: "web", depends_on: ["compile", "api"] } }, { dev: ["web", "api"] });
  const plan = loadTaskPlan(root, { group: "dev" });
  assert.deepEqual(plan.order, ["compile", "api", "web"]);
  assert.deepEqual(taskEnvironment(plan.tasks.api!, { API_TOKEN: "secret fixture" }), { PORT: "1234", TOKEN: "secret fixture" });
  assert.throws(() => taskEnvironment(plan.tasks.api!, {}), /Missing environment reference/);
  assert.throws(() => loadTaskPlan(root, { group: "missing" }), /Unknown task group/);
});

test("invalid plans fail before execution: cycles, missing dependencies, cwd escapes and invalid readiness", () => {
  for (const [tasks, expected] of [
    [{ a: { command: "a", depends_on: ["b"] }, b: { command: "b", depends_on: ["a"] } }, /cycle/],
    [{ a: { command: "a", depends_on: ["missing"] } }, /Unknown task dependency/],
    [{ a: { command: "a", cwd: ".." } }, /inside the project/],
    [{ a: { command: "a", env: { TERMBRIDGE_HOME: "evil" } } }, /reserved/],
    [{ a: { command: " " } }, /nonempty/],
    [{ a: { command: "中".repeat(30000) } }, /64 KiB/],
    [{ a: { command: "echo a\0b" } }, /NUL/],
    [{ a: { command: "echo a", env: { VALUE: "a\0b" } } }, /NUL/],
    [{ a: { command: "a", type: "service", ready: { type: "http", url: "https://example.com/" } } }, /loopback/],
    [{ a: { command: "a", ready: { type: "port", port: 80 } } }, /only for services/]
  ] as const) { write(tasks); assert.throws(() => loadTaskPlan(root), expected); }
  if (process.platform !== "win32") {
    fs.symlinkSync(path.dirname(root), path.join(root, "outside"));
    write({ a: { command: "a", cwd: "outside" } });
    assert.throws(() => loadTaskPlan(root), /inside the project/);
  }
});
