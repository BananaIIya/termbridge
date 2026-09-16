import fs from "node:fs";
import path from "node:path";

import { execFileHidden } from "../platform/index.js";
import { cacheHit, cacheMiss } from "../protocol/cache-stats.js";

/** Project identity and scope: path normalization, allowed_roots, git worktrees. */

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

export type GitRoots = {
  worktreeRoot: string | null;
  gitCommonDir: string | null;
};

const GIT_CACHE_MS = 10_000;
const gitCache = new Map<string, { at: number; value: GitRoots }>();
let gitBinary: string | null | undefined;

export function resolveGitBinary(): string | null {
  if (gitBinary !== undefined) return gitBinary;
  if (process.platform === "darwin") {
    const brew = "/opt/homebrew/bin/git";
    if (fs.existsSync(brew)) {
      gitBinary = brew;
      return gitBinary;
    }
    try {
      execFileHidden("/usr/bin/xcode-select", ["-p"], { timeout: 2000, stdio: "ignore" });
    } catch {
      gitBinary = null;
      return null;
    }
  }
  gitBinary = "git";
  return gitBinary;
}

export function detectGitRoots(dir: string): GitRoots {
  const key = normalizePath(dir).key;
  const cached = gitCache.get(key);
  if (cached && Date.now() - cached.at < GIT_CACHE_MS) {
    cacheHit("git.roots");
    return cached.value;
  }
  cacheMiss("git.roots");
  const git = resolveGitBinary();
  let value: GitRoots;
  if (!git) {
    value = { worktreeRoot: null, gitCommonDir: null };
  } else {
    try {
      const top = execFileHidden(git, ["-C", dir, "rev-parse", "--show-toplevel"]).trim();
      const commonRaw = execFileHidden(git, ["-C", dir, "rev-parse", "--git-common-dir"]).trim();
      const commonAbs = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(dir, commonRaw);
      value = {
        worktreeRoot: normalizePath(top).display,
        gitCommonDir: normalizePath(commonAbs).display
      };
    } catch {
      value = { worktreeRoot: null, gitCommonDir: null };
    }
  }
  gitCache.set(key, { at: Date.now(), value });
  return value;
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
