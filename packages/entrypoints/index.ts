import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { quotePosixArg } from "../platform/index.js";
import { stateRoot } from "../state-paths/index.js";

/**
 * Where the TermBridge programs live and how to start one: the repository root,
 * each Node app's entry file (compiled under dist/ or TypeScript source), the
 * Node arguments that run it, and the native daemon binary. Shared by the CLI
 * (daemon start, installers) and the IPC client.
 */

export type AppName = "cli" | "mcp-server";

const runningFromSource = fileURLToPath(import.meta.url).endsWith(".ts");

export function repoRootFromHere(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, "package.json")) && fs.existsSync(path.join(dir, "native", "Cargo.toml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

/**
 * An app's entry file. `running` (the default) follows how this process runs:
 * TypeScript source under tsx, the compiled file otherwise. `compiled` prefers
 * dist/ whenever it exists, for launchers installed outside the repository
 * (wrappers, LaunchAgent, Task Scheduler) that must not need tsx.
 */
export function appEntry(app: AppName, prefer: "running" | "compiled" = "running"): string {
  const root = repoRootFromHere();
  const compiled = path.join(root, "dist", "apps", app, "main.js");
  const source = path.join(root, "apps", app, "main.ts");
  if (prefer === "running" && runningFromSource && fs.existsSync(source)) return source;
  return fs.existsSync(compiled) ? compiled : source;
}

function isExecutable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function namedDaemonBin(): string | null {
  const named = process.env.TERMBRIDGE_DAEMON_BIN?.trim();
  if (!named) return null;
  const resolved = path.resolve(named);
  if (!isExecutable(resolved)) {
    throw new Error(`TERMBRIDGE_DAEMON_BIN is not an executable file: ${resolved}`);
  }
  return resolved;
}

const BUILD_HINT = "build it with `npm run build` (needs cargo) or point TERMBRIDGE_DAEMON_BIN at a termbridged binary";

/**
 * Built `termbridged` to copy from: `TERMBRIDGE_DAEMON_BIN`, then
 * `dist/native`, then `native/target/release`. Does not consult the
 * already-installed `libexec` copy (that is the destination, not a source).
 */
export function nativeDaemonSource(): string {
  const named = namedDaemonBin();
  if (named) return named;
  const candidates = [
    path.join(repoRootFromHere(), "dist", "native", "termbridged"),
    path.join(repoRootFromHere(), "native", "target", "release", "termbridged")
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }
  throw new Error(`no termbridged binary under ${candidates.map((c) => path.dirname(c)).join(" or ")}; ${BUILD_HINT}`);
}

/**
 * How to start the daemon. Order: `TERMBRIDGE_DAEMON_BIN` → installed
 * `libexec/termbridged` → `dist/native/termbridged` →
 * `native/target/release/termbridged`. There is no other implementation.
 */
export function daemonLaunch(): { executable: string; args: string[] } {
  const named = namedDaemonBin();
  if (named) return { executable: named, args: [] };
  const candidates = [
    path.join(stateRoot(), "libexec", "termbridged"),
    path.join(repoRootFromHere(), "dist", "native", "termbridged"),
    path.join(repoRootFromHere(), "native", "target", "release", "termbridged")
  ];
  for (const candidate of candidates) {
    if (isExecutable(candidate)) return { executable: candidate, args: [] };
  }
  throw new Error(`termbridged not found (looked in ${candidates.map((c) => path.dirname(c)).join(", ")}); run \`termbridge install\`, or ${BUILD_HINT}`);
}

export function cliEntry(): string {
  return appEntry("cli");
}

/** Node arguments that run `entry`: TypeScript source goes through tsx. */
export function launchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", import.meta.resolve("tsx"), entry];
}

/** The command a user pastes into a visible terminal to complete a claim. */
export function claimPasteCommand(token: string): string {
  const shim = process.platform === "win32"
    ? path.join(stateRoot(), "bin", "termbridge.cmd")
    : path.join(stateRoot(), "bin", "termbridge");
  const parts = fs.existsSync(shim)
    ? [shim, "claim", "--token", token]
    : [process.execPath, ...launchArgs(cliEntry()), "claim", "--token", token];
  const quoted = parts.map(quoteCmdArg).join(" ");
  const home = process.env.TERMBRIDGE_HOME;
  if (process.platform === "win32") {
    const prefix = home ? `$env:TERMBRIDGE_HOME='${home.replace(/'/g, "''")}'; ` : "";
    return `${prefix}& ${quoted}`;
  }
  const prefix = home ? `TERMBRIDGE_HOME='${home.replace(/'/g, `'\\''`)}' ` : "";
  return `${prefix}${quoted}`;
}

function quoteCmdArg(value: string): string {
  if (process.platform !== "win32") return /^[A-Za-z0-9_.:/-]+$/.test(value) ? value : quotePosixArg(value);
  if (/^[A-Za-z0-9_.:\\/-]+$/.test(value)) return value;
  return `"${value.replace(/"/g, '\\"')}"`;
}
