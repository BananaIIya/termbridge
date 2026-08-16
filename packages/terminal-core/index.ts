import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import pty, { type IPty } from "node-pty";

import { execFileHidden } from "../security/index.js";
import { processStartTime } from "../windows-process/index.js";

export { processStartTime };

export type ShellKind = "pwsh" | "powershell";

export type ShellLaunch = {
  executable: string;
  args: string[];
  kind: ShellKind;
  encoding: "utf-8";
};

export type SpawnTerminalOptions = {
  cwd: string;
  cols: number;
  rows: number;
  env?: NodeJS.ProcessEnv;
  initialCommand?: string;
};

type WindowsProxySettings = {
  enabled: boolean;
  server: string;
};

const RUN_INITIAL_COMMAND = "$tbInitialCommand = $env:TERMBRIDGE_INITIAL_COMMAND; Remove-Item Env:TERMBRIDGE_INITIAL_COMMAND -ErrorAction SilentlyContinue; if ($tbInitialCommand) { Invoke-Expression $tbInitialCommand }; Remove-Variable tbInitialCommand -ErrorAction SilentlyContinue";

let cachedLaunch: ShellLaunch | null = null;

export function resolvePowerShell(): ShellLaunch {
  if (cachedLaunch && fs.existsSync(cachedLaunch.executable)) {
    return cachedLaunch;
  }
  const pwsh = firstExisting([
    findOnPath("pwsh.exe"),
    findOnPath("pwsh"),
    path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe")
  ]);
  if (pwsh) {
    cachedLaunch = {
      executable: pwsh,
      args: [
        "-NoLogo",
        "-NoExit",
        "-Command",
        `$OutputEncoding = [System.Text.UTF8Encoding]::new(); [Console]::InputEncoding = $OutputEncoding; [Console]::OutputEncoding = $OutputEncoding; $tbPsrl = Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue; if ($tbPsrl -and $tbPsrl.Parameters.ContainsKey('PredictionSource')) { Set-PSReadLineOption -PredictionSource None }; ${RUN_INITIAL_COMMAND}`
      ],
      kind: "pwsh",
      encoding: "utf-8"
    };
    return cachedLaunch;
  }
  const windowsPowerShell = firstExisting([
    findOnPath("powershell.exe"),
    path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  ]);
  if (!windowsPowerShell) {
    throw new Error("PowerShell was not found on this machine");
  }
  cachedLaunch = {
    executable: windowsPowerShell,
    args: [
      "-NoLogo",
      "-NoExit",
      "-Command",
      `[Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding; $tbPsrl = Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue; if ($tbPsrl -and $tbPsrl.Parameters.ContainsKey('PredictionSource')) { Set-PSReadLineOption -PredictionSource None }; ${RUN_INITIAL_COMMAND}`
    ],
    kind: "powershell",
    encoding: "utf-8"
  };
  return cachedLaunch;
}

export function spawnManagedPty(options: SpawnTerminalOptions): { pty: IPty; launch: ShellLaunch } {
  const launch = resolvePowerShell();
  const inheritedEnv = resolveManagedProxyEnvironment({
    ...process.env,
    ...options.env
  });
  const env: NodeJS.ProcessEnv = {
    ...inheritedEnv,
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERMBRIDGE_INITIAL_COMMAND: options.initialCommand ?? ""
  };
  delete env.TERMBRIDGE_COMMAND;
  const instance = pty.spawn(launch.executable, launch.args, {
    name: "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env,
    useConpty: true,
    useConptyDll: conptyDllAvailable()
  });
  return { pty: instance, launch };
}

export function parseWindowsProxyServer(value: string): NodeJS.ProcessEnv {
  const source = value.trim();
  if (!source) return {};
  if (!source.includes("=")) {
    const proxy = normalizeProxyUrl(source, "http");
    return proxy ? { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } : {};
  }

  const result: NodeJS.ProcessEnv = {};
  for (const item of source.split(";")) {
    const separator = item.indexOf("=");
    if (separator <= 0) continue;
    const protocol = item.slice(0, separator).trim().toLowerCase();
    const endpoint = item.slice(separator + 1).trim();
    if (!endpoint) continue;
    if (protocol === "http") result.HTTP_PROXY = normalizeProxyUrl(endpoint, "http");
    if (protocol === "https") result.HTTPS_PROXY = normalizeProxyUrl(endpoint, "http");
    if (protocol === "socks" || protocol === "socks5") result.ALL_PROXY = normalizeProxyUrl(endpoint, "socks5");
  }
  return result;
}

export function mergeWindowsProxyEnvironment(
  base: NodeJS.ProcessEnv,
  enabled: boolean,
  server: string
): NodeJS.ProcessEnv {
  const result = { ...base };
  if (!enabled) return result;
  const discovered = parseWindowsProxyServer(server);
  for (const [key, value] of Object.entries(discovered)) {
    if (!value || hasProxyVariable(result, key)) continue;
    result[key] = value;
  }
  return result;
}

export function resolveManagedProxyEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const result = { ...base };
  if (process.platform !== "win32") return result;
  if (hasProxyVariable(result, "HTTP_PROXY") && hasProxyVariable(result, "HTTPS_PROXY")) return result;
  const settings = readWindowsProxySettings();
  return settings ? mergeWindowsProxyEnvironment(result, settings.enabled, settings.server) : result;
}

function readWindowsProxySettings(): WindowsProxySettings | null {
  const script = "$tbProxy = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction Stop; [pscustomobject]@{ enabled = [bool]$tbProxy.ProxyEnable; server = [string]$tbProxy.ProxyServer } | ConvertTo-Json -Compress";
  try {
    const parsed = JSON.parse(execFileHidden("powershell.exe", ["-NoProfile", "-Command", script])) as {
      enabled?: unknown;
      server?: unknown;
    };
    return { enabled: parsed.enabled === true, server: typeof parsed.server === "string" ? parsed.server : "" };
  } catch {
    return null;
  }
}

function hasProxyVariable(env: NodeJS.ProcessEnv, key: string): boolean {
  const lower = key.toLowerCase();
  return Boolean(env[key] || env[lower]);
}

function normalizeProxyUrl(value: string, scheme: "http" | "socks5"): string {
  const endpoint = value.trim();
  if (!endpoint) return "";
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(endpoint) ? endpoint : `${scheme}://${endpoint}`;
}

export function sendCtrlC(instance: IPty): void {
  instance.write("\u0003");
}

export function sendSubmit(instance: IPty, text: string): void {
  instance.write(text.endsWith("\r") || text.endsWith("\n") ? text : `${text}\r`);
}

function findOnPath(name: string): string | null {
  const dirs = `${process.env.PATH || process.env.Path || ""}`.split(path.delimiter).filter(Boolean);
  const names = new Set<string>([name]);
  if (process.platform === "win32") {
    const exts = `${process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM"}`.split(";").filter(Boolean);
    const lower = name.toLowerCase();
    if (!exts.some((ext) => lower.endsWith(ext.toLowerCase()))) {
      for (const ext of exts) names.add(`${name}${ext}`);
    }
  }
  for (const dir of dirs) {
    for (const candidateName of names) {
      const candidate = path.join(dir, candidateName);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function firstExisting(candidates: Array<string | null>): string | null {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function conptyDllAvailable(): boolean {
  if (process.platform !== "win32") return false;
  try {
    const require = createRequire(import.meta.url);
    const pkg = path.dirname(require.resolve("node-pty/package.json"));
    return (
      fs.existsSync(path.join(pkg, "prebuilds", `${process.platform}-${process.arch}`, "conpty", "conpty.dll")) ||
      fs.existsSync(path.join(pkg, "build", "Release", "conpty", "conpty.dll"))
    );
  } catch {
    return false;
  }
}
