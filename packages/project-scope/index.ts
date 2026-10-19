import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Project identity and scope: path normalization and allowed_roots. */

export type NormalizedPath = {
  display: string;
  key: string;
  exists: boolean;
};

export function normalizePath(input: string): NormalizedPath {
  const resolved = path.resolve(input);
  let real = resolved;
  let exists = false;
  try {
    real = fs.realpathSync.native(resolved);
    exists = true;
  } catch {
    exists = fs.existsSync(resolved);
    // Resolve the nearest existing parent too: /var -> /private/var on macOS,
    // including when a requested child directory has not been created yet.
    let parent = path.dirname(resolved);
    while (parent !== path.dirname(parent)) {
      try {
        real = path.join(fs.realpathSync.native(parent), path.relative(parent, resolved));
        break;
      } catch {
        parent = path.dirname(parent);
      }
    }
  }
  if (real.startsWith("\\\\?\\UNC\\")) {
    real = `\\\\${real.slice("\\\\?\\UNC\\".length)}`;
  } else if (real.startsWith("\\\\?\\")) {
    real = real.slice(4);
  }
  real = path.normalize(real);
  if (/^[a-zA-Z]:/.test(real)) {
    real = real[0]!.toUpperCase() + real.slice(1);
  }
  if (real.length > path.parse(real).root.length && real.endsWith(path.sep)) {
    real = real.slice(0, -1);
  }
  return { display: real, key: process.platform === "win32" ? real.toLowerCase() : real, exists };
}

export function isPathAllowed(projectRoot: string, allowedRoots: string[]): boolean {
  if (allowedRoots.length === 0) return true;
  const target = normalizePath(projectRoot);
  return allowedRoots.some((root) => {
    const allowed = normalizePath(root);
    const relative = path.relative(allowed.display, target.display);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
  });
}

/** Trusted cwd ownership only. Display text is never evidence of project scope. */
export function cwdInProject(cwd: string | null | undefined, projectRoot: string): boolean {
  if (!cwd?.trim() || !projectRoot.trim()) return false;
  const project = normalizePath(projectRoot).key;
  const key = normalizePath(cwd).key;
  const relative = path.relative(project, key);
  if (relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) return true;
  // Local process metadata uses the host filesystem's path syntax. Backslashes
  // on POSIX are filename characters and must not authorize sibling paths.
  return false;
}

/**
 * A project_root that would scope nothing: a filesystem root, the home
 * directory, or one of its ancestors. Every local Codex chat has a cwd under
 * one of these, so a caller naming one would read all of them.
 */
export function isOverbroadProjectRoot(projectRoot: string, home = os.homedir()): boolean {
  const target = normalizePath(projectRoot).key;
  if (path.parse(target).root === target) return true;
  const relative = path.relative(target, normalizePath(home).key);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}
