import fs from "node:fs";
import path from "node:path";

import { ReasonCode } from "../protocol/index.js";
import { CodexAppServerError } from "./types.js";

export type CodexLaunch = {
  command: string;
  prefixArgs: string[];
  transport: "stdio" | "proxy";
};

export function isUnsafeRemoteWebsocket(value: string): boolean {
  const match = value.match(/^wss?:\/\/([^/?#]+)/i);
  if (!match?.[1]) return false;
  const host = match[1].replace(/^\[(.*)\]$/, "$1").split("%")[0]!.toLowerCase();
  const hostname = host.includes("]") ? host : host.split(":")[0]!;
  return hostname !== "127.0.0.1" && hostname !== "localhost" && hostname !== "::1";
}

function pathExists(file: string): boolean {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

/** A regular file we may execute; a directory or unreadable entry is not a candidate. */
function isExecutableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function lookOnPath(name: string, env: NodeJS.ProcessEnv): string | null {
  const pathEnv = env.PATH || env.Path || "";
  // A relative entry (".", "bin", "node_modules/.bin") resolves against the
  // project the MCP server runs in, so a cloned repository could plant "codex".
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir && path.isAbsolute(dir));
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)
      : [""];
  for (const dir of dirs) {
    const names = path.extname(name)
      ? [name]
      : [name, ...exts.map((ext) => `${name}${ext}`), ...exts.map((ext) => `${name}${ext.toLowerCase()}`)];
    for (const candidate of names) {
      const full = path.join(dir, candidate);
      if (process.platform === "win32" ? pathExists(full) : isExecutableFile(full)) return full;
    }
  }
  return null;
}

function npmGlobalCodexJs(env: NodeJS.ProcessEnv): string | null {
  const prefixes: string[] = [];
  if (env.APPDATA) prefixes.push(path.join(env.APPDATA, "npm"));
  if (env.NPM_CONFIG_PREFIX) prefixes.push(env.NPM_CONFIG_PREFIX);
  if (env.npm_config_prefix) prefixes.push(env.npm_config_prefix);
  for (const prefix of prefixes) {
    const js = path.join(prefix, "node_modules", "@openai", "codex", "bin", "codex.js");
    if (pathExists(js)) return js;
  }
  return null;
}

function deriveJsLauncher(found: string): string | null {
  const dir = path.dirname(found);
  const js = path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js");
  return pathExists(js) ? js : null;
}

export function resolveCodexLaunch(env: NodeJS.ProcessEnv = process.env): CodexLaunch {
  const transport = env.TERMBRIDGE_CODEX_TRANSPORT === "proxy" ? "proxy" : "stdio";
  const override = env.TERMBRIDGE_CODEX_BIN?.trim();
  if (override && /^wss?:\/\//i.test(override)) {
    throw new CodexAppServerError(
      ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
      "WebSocket transport is not used. TermBridge talks to Codex via stdio or `codex app-server proxy` only.",
      {
        recoveries: [
          {
            action: "Unset TERMBRIDGE_CODEX_BIN websocket URLs and use the local Codex CLI",
            suggested_command: "termbridge codex list --project ."
          }
        ]
      }
    );
  }
  if (override && isUnsafeRemoteWebsocket(override)) {
    throw new CodexAppServerError(
      ReasonCode.CODEX_APP_SERVER_UNAVAILABLE,
      "Refusing a non-loopback WebSocket Codex endpoint."
    );
  }

  let command = override || "";
  if (!command) {
    const fromPath =
      lookOnPath(process.platform === "win32" ? "codex.cmd" : "codex", env) ||
      lookOnPath("codex", env) ||
      npmGlobalCodexJs(env);
    if (!fromPath) {
      throw new CodexAppServerError(
        ReasonCode.CODEX_BIN_NOT_FOUND,
        "Codex CLI was not found. Install @openai/codex 0.147.0+ or set TERMBRIDGE_CODEX_BIN.",
        {
          recoveries: [
            {
              action: "Install the Codex CLI",
              suggested_command: "npm install -g @openai/codex@latest"
            },
            {
              action: "Point TermBridge at the Codex launcher",
              suggested_command: process.platform === 'win32' ? '$env:TERMBRIDGE_CODEX_BIN="C:\\path\\to\\codex"' : 'export TERMBRIDGE_CODEX_BIN=/path/to/codex'
            }
          ]
        }
      );
    }
    command = fromPath;
  } else if (!pathExists(command)) {
    throw new CodexAppServerError(
      ReasonCode.CODEX_BIN_NOT_FOUND,
      `TERMBRIDGE_CODEX_BIN does not exist: ${command}`,
      {
        recoveries: [
          {
            action: "Set TERMBRIDGE_CODEX_BIN to a real Codex CLI path",
            suggested_command: "codex --version"
          }
        ]
      }
    );
  }

  const ext = path.extname(command).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { command: process.execPath, prefixArgs: [command], transport };
  }
  if (ext === ".cmd" || ext === ".bat" || ext === ".ps1") {
    const js = deriveJsLauncher(command) || npmGlobalCodexJs(env);
    if (js) return { command: process.execPath, prefixArgs: [js], transport };
  }
  return { command, prefixArgs: [], transport };
}

export function appServerArgs(transport: "stdio" | "proxy"): string[] {
  return transport === "proxy" ? ["app-server", "proxy"] : ["app-server", "--stdio"];
}
