import path from "node:path";

/** Resolve in the caller process; the daemon can have a different cwd. */
export function resolveClientPaths(params: Record<string, unknown>, cwd = process.cwd()): Record<string, unknown> {
  return {
    ...params,
    project_root: path.resolve(cwd, typeof params.project_root === "string" ? params.project_root : "."),
    ...(typeof params.cwd === "string" ? { cwd: path.resolve(cwd, params.cwd) } : {})
  };
}
