import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import pty, { type IPty } from "node-pty";

import { execFileHidden } from "../platform/index.js";
import { loadConfig } from "../config/index.js";
import {
  interruptForegroundGroup,
  processStartTime,
  watchForForegroundHandoff,
  type InterruptContext,
  type PendingInterrupt
} from "../process-control/index.js";

export { processStartTime };

export type ShellKind = "pwsh" | "powershell" | "zsh" | "bash";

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
  /** security.allowed_shells; read from config.json when omitted. */
  allowedShells?: readonly string[];
};

type WindowsProxySettings = {
  enabled: boolean;
  server: string;
};

const RUN_INITIAL_COMMAND = "$tbInitialCommand = $env:TERMBRIDGE_INITIAL_COMMAND; Remove-Item Env:TERMBRIDGE_INITIAL_COMMAND -ErrorAction SilentlyContinue; if ($tbInitialCommand) { Invoke-Expression $tbInitialCommand }; Remove-Variable tbInitialCommand -ErrorAction SilentlyContinue";

/**
 * The one line typed into a POSIX interactive shell to run the initial command.
 * It is a fixed literal: an interactive shell records every line it reads into
 * the user's history file, and the leading space only suppresses that when the
 * user has zsh's HIST_IGNORE_SPACE or bash's HISTCONTROL=ignorespace set —
 * macOS sets neither by default, so a command typed inline would persist any
 * secret it carries to ~/.zsh_history. The command text travels in the
 * environment instead, exactly as the PowerShell startup above does, and eval
 * keeps its cd/exports in this session.
 *
 * The environment variable is cleared *before* eval and the copy is a plain
 * shell variable, which children never inherit. Clearing it afterwards would
 * leave a long-running initial command -- a dev server, a watch -- and every
 * process it spawns carrying the command text in their environment, where `ps
 * -E` can read it.
 */
const RUN_INITIAL_COMMAND_POSIX =
  ' tb_init="$TERMBRIDGE_INITIAL_COMMAND"; unset TERMBRIDGE_INITIAL_COMMAND;'
  + ' eval "$tb_init"; unset tb_init\r';

let cachedLaunch: ShellLaunch | null = null;

export function resolveShell(env: NodeJS.ProcessEnv = process.env): ShellLaunch {
  if (process.platform === "win32") return resolvePowerShell();
  // A dedicated override is predictable even when launched by launchd (no SHELL).
  const requested = env.TERMBRIDGE_SHELL?.trim();
  const executable = requested || (process.platform === "darwin" ? "/bin/zsh" : "/bin/bash");
  const kind = path.basename(executable);
  if (!path.isAbsolute(executable) || (kind !== "zsh" && kind !== "bash")) {
    throw new Error("TERMBRIDGE_SHELL must be an absolute path to zsh or bash");
  }
  fs.accessSync(executable, fs.constants.X_OK);
  return { executable, args: ["-il"], kind, encoding: "utf-8" };
}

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

export function spawnManagedPty(options: SpawnTerminalOptions): { pty: IPty; launch: ShellLaunch; initialCommandReady: Promise<void> } {
  const launch = resolveShell(options.env ? { ...process.env, ...options.env } : process.env);
  // A worker passes the allowlist from its boot file; only direct callers read config.json.
  const allowedShells = options.allowedShells ?? loadConfig().security.allowed_shells;
  if (!allowedShells.includes(launch.kind)) throw new Error(`Shell ${launch.kind} is not in security.allowed_shells`);
  const inheritedEnv = resolveManagedProxyEnvironment({
    ...process.env,
    ...options.env
  });
  const env: NodeJS.ProcessEnv = {
    ...sanitizeManagedEnv(inheritedEnv),
    TERM: "xterm-256color",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "termbridge",
    SHELL_SESSIONS_DISABLE: "1",
    // Always assigned, so an inherited value can never leak into the shell.
    TERMBRIDGE_INITIAL_COMMAND: options.initialCommand ?? ""
  };
  delete env.TERMBRIDGE_COMMAND;
  delete env.TERMBRIDGE_EXTRA_ENV;
  // Spawn plumbing for the worker only; nothing the shell should inherit.
  delete env.TERMBRIDGE_WORKER_BOOT;
  if (process.platform !== "win32") {
    env.SHELL = launch.executable;
    // A launch agent may have no locale. Keep valid user UTF-8 locales intact.
    const utf8Locale = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
    if (env.LC_ALL && !/utf-?8/i.test(env.LC_ALL)) env.LC_ALL = utf8Locale;
    if (!/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || "")) {
      env.LANG = utf8Locale;
      env.LC_CTYPE = utf8Locale;
    } else if (!env.LANG) {
      env.LANG = env.LC_ALL || env.LC_CTYPE || utf8Locale;
    }
  }
  const previousUmask = process.platform !== "win32" ? process.umask(0o022) : null;
  try {
    const instance = pty.spawn(launch.executable, launch.args, {
      name: "xterm-256color",
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd,
      env,
      ...(process.platform === "win32" ? { useConpty: true, useConptyDll: conptyDllAvailable() } : {})
    });
    const initialCommandReady = process.platform !== "win32" && options.initialCommand
      ? queueInitialCommand(instance)
      : Promise.resolve();
    return { pty: instance, launch, initialCommandReady };
  } finally {
    if (previousUmask !== null) process.umask(previousUmask);
  }
}

const MANAGED_ENV_DENY = /^(TERM_PROGRAM|TERM_SESSION_ID|ITERM_|TMUX|STY|ZDOTDIR|VSCODE_|CURSOR_|GIT_ASKPASS|XPC_|VIRTUAL_ENV|CONDA_|__CFBundleIdentifier)(=|$)/;

export function sanitizeManagedEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || MANAGED_ENV_DENY.test(key)) continue;
    env[key] = value;
  }
  const home = source.TERMBRIDGE_HOME;
  const zdotdir = source.TERMBRIDGE_ZDOTDIR
    || (home && source.ZDOTDIR?.startsWith(home) ? source.ZDOTDIR : undefined);
  if (zdotdir) env.ZDOTDIR = zdotdir;
  return env;
}

function queueInitialCommand(instance: IPty): Promise<void> {
  return new Promise((resolve) => {
    let written = false;
    const write = (): void => {
      if (written) return;
      written = true;
      instance.write(RUN_INITIAL_COMMAND_POSIX);
      resolve();
    };
    const timer = setTimeout(write, 2500);
    timer.unref();
    const disposable = instance.onData(() => {
      disposable.dispose();
      clearTimeout(timer);
      // The shell's first output is its prompt being drawn; neither zsh nor bash
      // discards input queued before its line editor starts. A short beat keeps
      // the typed line from echoing ahead of that first prompt.
      setTimeout(write, 5).unref();
    });
  });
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

/**
 * Deliver an interrupt the way pressing Ctrl+C in a real terminal does.
 *
 * A job that already holds the terminal is signalled directly: that is what the
 * tty driver does for VINTR. Signalling the group bypasses the driver, so
 * nothing echoes "^C" -- `onSignalled` is how a caller restores that echo.
 *
 * The shell's own group is never signalled, because an idle interactive shell
 * then cannot read the next command. That refusal is not proof of an idle
 * shell: it also owns the terminal while it runs a builtin and forks the next
 * job. `printf x; sleep 60` can lose a stop that arrives after the builtin has
 * printed and before the child has taken the foreground -- the interrupt byte
 * hits the shell, zsh keeps waiting for the child it goes on to start, and no
 * prompt comes back. Writing the byte and watching for that handoff covers both
 * the idle prompt and the in-flight job.
 *
 * Returns a handle whenever a deferred interrupt is still pending. The caller
 * owns it and must cancel it once anything else reaches the terminal.
 */
export function sendCtrlC(
  instance: IPty,
  startedAt?: number | null,
  onSignalled?: () => void,
  context?: InterruptContext
): PendingInterrupt | null {
  if (process.platform === "win32") {
    instance.write("\u0003");
    return null;
  }
  // A job already holding the terminal is interrupted directly; that is what the
  // tty driver would do. Signalling the group bypasses the driver, so nothing
  // echoes "^C" -- onSignalled is how a caller restores that echo.
  if (interruptForegroundGroup(instance.pid, startedAt)) {
    onSignalled?.();
    return null;
  }
  // Otherwise the shell owns the terminal. It is either idle at its prompt --
  // where this character is exactly right and the line editor consumes it -- or
  // it is between commands and about to hand the terminal to a job that has not
  // forked yet, where this character interrupts the shell instead of the job.
  // The two are indistinguishable from here, so write it and watch for a handoff.
  instance.write("\u0003");
  return watchForForegroundHandoff(instance.pid, startedAt, onSignalled, context);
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
