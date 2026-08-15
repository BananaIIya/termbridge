import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import pty, { type IPty } from "node-pty";

import { execFileHidden } from "../security/index.js";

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
};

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
        "$OutputEncoding = [System.Text.UTF8Encoding]::new(); [Console]::InputEncoding = $OutputEncoding; [Console]::OutputEncoding = $OutputEncoding"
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
      "[Console]::InputEncoding = [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $OutputEncoding = [Console]::OutputEncoding"
    ],
    kind: "powershell",
    encoding: "utf-8"
  };
  return cachedLaunch;
}

export function spawnManagedPty(options: SpawnTerminalOptions): { pty: IPty; launch: ShellLaunch } {
  const launch = resolvePowerShell();
  const env = {
    ...process.env,
    ...options.env,
    TERM: "xterm-256color",
    COLORTERM: "truecolor"
  };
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

export function processStartTime(pid: number): number | null {
  if (process.platform !== "win32") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.split(" ")[21]) || null;
    } catch {
      return null;
    }
  }
  try {
    const output = execFileHidden("powershell.exe", [
      "-NoProfile",
      "-Command",
      `[DateTimeOffset]::new((Get-Process -Id ${Math.floor(pid)} -ErrorAction Stop).StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`
    ]).trim();
    const ms = Number(output);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}
