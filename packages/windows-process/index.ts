import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { execFileHidden, processExists, stateRoot } from "../security/index.js";

const JOB_HOLDER_SCRIPT = `
param([Parameter(Mandatory=$true)][int]$ParentPid)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TbJob {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateJobObject(IntPtr a, string n);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool SetInformationJobObject(IntPtr h, int c, IntPtr i, uint s);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool AssignProcessToJobObject(IntPtr h, IntPtr p);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint a, bool inherit, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [StructLayout(LayoutKind.Sequential)]
  public struct BASIC {
    public long PerProcessUserTimeLimit;
    public long PerJobUserTimeLimit;
    public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize;
    public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit;
    public long Affinity;
    public uint PriorityClass;
    public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO {
    public ulong A; public ulong B; public ulong C;
    public ulong D; public ulong E; public ulong F;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct EXT {
    public BASIC BasicLimitInformation;
    public IO IoInfo;
    public UIntPtr ProcessMemoryLimit;
    public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed;
    public UIntPtr PeakJobMemoryUsed;
  }
}
"@
$job = [TbJob]::CreateJobObject([IntPtr]::Zero, $null)
if ($job -eq [IntPtr]::Zero) { Write-Output 'ERR create'; exit 2 }
$info = New-Object TbJob+EXT
$info.BasicLimitInformation.LimitFlags = 0x2000
$size = [Runtime.InteropServices.Marshal]::SizeOf($info)
$ptr = [Runtime.InteropServices.Marshal]::AllocHGlobal($size)
[Runtime.InteropServices.Marshal]::StructureToPtr($info, $ptr, $false)
if (-not [TbJob]::SetInformationJobObject($job, 9, $ptr, $size)) {
  [Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
  Write-Output 'ERR set'
  exit 3
}
[Runtime.InteropServices.Marshal]::FreeHGlobal($ptr)
$proc = [TbJob]::OpenProcess(0x1F0FFF, $false, $ParentPid)
if ($proc -eq [IntPtr]::Zero) { Write-Output 'ERR open'; exit 4 }
if (-not [TbJob]::AssignProcessToJobObject($job, $proc)) { Write-Output 'ERR assign'; exit 5 }
[TbJob]::CloseHandle($proc) | Out-Null
Write-Output 'OK'
[Console]::OpenStandardInput().ReadToEnd() | Out-Null
`.trim();

export function killProcessTree(pid?: number | null): void {
  if (!pid || !processExists(pid)) return;
  if (process.platform === "win32") {
    try {
      execFileHidden("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore" });
    } catch {
      try {
        process.kill(pid);
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

// Windows reuses PIDs quickly, so a live PID is not proof it is still our process.
// The process start time is the cheap identity check used before every kill.
const START_TIME_CACHE_MS = 60_000;
const START_TIME_TOLERANCE_MS = 10_000;
const startTimeCache = new Map<number, { at: number; value: number | null }>();

export function processStartTime(pid: number, options?: { fresh?: boolean }): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!options?.fresh) {
    const cached = startTimeCache.get(pid);
    if (cached && Date.now() - cached.at < START_TIME_CACHE_MS) return cached.value;
  }
  const value = readProcessStartTime(pid);
  startTimeCache.set(pid, { at: Date.now(), value });
  return value;
}

/** Linux /proc/<pid>/stat field 22 is ticks since boot; convert to wall-clock ms. */
function procStartTimeMs(pid: number): number | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm can contain spaces and parens; fields start after the last ')'.
    const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const ticks = Number(afterComm[19]); // field 22; afterComm[0] is field 3
    if (!Number.isFinite(ticks) || ticks <= 0) return null;
    const bootLine = fs.readFileSync("/proc/stat", "utf8").split("\n").find((line) => line.startsWith("btime "));
    const bootSec = Number(bootLine?.split(/\s+/)[1]);
    if (!Number.isFinite(bootSec) || bootSec <= 0) return null;
    return Math.round(bootSec * 1000 + (ticks * 1000) / 100); // CLK_TCK is 100 on Linux
  } catch {
    return null;
  }
}

function readProcessStartTime(pid: number): number | null {
  if (process.platform !== "win32") {
    return procStartTimeMs(pid);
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

export function processMatchesStart(
  pid: number,
  startedAt: number | null | undefined,
  options?: { fresh?: boolean }
): boolean {
  if (!pid || !processExists(pid)) return false;
  if (startedAt == null) return true;
  const current = processStartTime(pid, options);
  // A null read means we could not verify; never treat that as proof of a PID reuse.
  if (current == null) return true;
  return Math.abs(current - startedAt) <= START_TIME_TOLERANCE_MS;
}

/**
 * Fail-closed identity check for destructive operations (kill, CLI --force).
 * An unknown start time or an unreadable one refuses the match, and the start
 * time is re-read fresh so a cached value from a dead process can never
 * authorize acting on the unrelated process that reused its PID.
 */
export function processMatchesStartStrict(
  pid: number,
  startedAt: number | null | undefined,
  options?: { fresh?: boolean }
): boolean {
  if (!pid || !processExists(pid)) return false;
  if (startedAt == null) return false;
  const current = processStartTime(pid, { fresh: options?.fresh ?? true });
  if (current == null) return false;
  return Math.abs(current - startedAt) <= START_TIME_TOLERANCE_MS;
}

/**
 * Destructive variant: fail closed. Unlike processMatchesStart, an unknown
 * start time or an unreadable one refuses the kill.
 */
export function killProcessTreeIfStarted(pid?: number | null, startedAt?: number | null): boolean {
  if (!processMatchesStartStrict(pid ?? 0, startedAt, { fresh: true })) return false;
  killProcessTree(pid!);
  return true;
}

const IN_JOB_CACHE_MS = 30_000;
let inJobCache: { pid: number; at: number; value: boolean } | null = null;

export function isProcessInJob(pid: number): boolean {
  if (process.platform !== "win32") return false;
  if (inJobCache && inJobCache.pid === pid && Date.now() - inJobCache.at < IN_JOB_CACHE_MS) {
    return inJobCache.value;
  }
  const value = queryProcessInJob(pid);
  inJobCache = { pid, at: Date.now(), value };
  return value;
}

function queryProcessInJob(pid: number): boolean {
  const safe = Math.max(0, Math.floor(pid));
  const script = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class TbInJob {
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool IsProcessInJob(IntPtr p, IntPtr j, out bool r);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@
$p = [TbInJob]::OpenProcess(0x0400, $false, ${safe})
if ($p -eq [IntPtr]::Zero) { Write-Output '0'; exit 0 }
$r = $false
[void][TbInJob]::IsProcessInJob($p, [IntPtr]::Zero, [ref]$r)
[TbInJob]::CloseHandle($p) | Out-Null
if ($r) { '1' } else { '0' }
`;
  try {
    return execFileHidden("powershell.exe", ["-NoProfile", "-Command", script]).trim() === "1";
  } catch {
    return false;
  }
}

export function startDetachedProcess(input: {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): number | undefined {
  if (process.platform === "win32" && canInheritCurrentEnvironment(input.env)) {
    try {
      const pid = startBreakawayProcess(input);
      if (pid) return pid;
    } catch {
      // Fall back to Node's detached process behavior when the host Job Object
      // does not allow breakaway or the native helper cannot start.
    }
  }
  const child = spawn(input.executable, input.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: input.cwd,
    env: (input.env as NodeJS.ProcessEnv) ?? process.env
  });
  // spawn() reports failures (ENOENT, EPERM) asynchronously; without a listener the
  // error event would crash the caller's process.
  child.on("error", () => {});
  child.unref();
  return child.pid;
}

function startBreakawayProcess(input: {
  executable: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): number | undefined {
  const script = breakawayScriptPath();
  const commandLine = [input.executable, ...input.args].map(quoteWindowsArg).join(" ");
  const output = execFileHidden("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    script,
    "-ApplicationName",
    input.executable,
    "-CommandLine",
    commandLine,
    "-WorkingDirectory",
    input.cwd
  ]).trim();
  const pid = Number(output.split(/\r?\n/).pop() ?? "");
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function canInheritCurrentEnvironment(env?: NodeJS.ProcessEnv): boolean {
  if (!env) return true;
  const keys = new Set([...Object.keys(process.env), ...Object.keys(env)]);
  for (const key of keys) {
    if (env[key] !== process.env[key]) return false;
  }
  return true;
}

function breakawayScriptPath(): string {
  const dir = path.join(stateRoot(), "bin");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "termbridge-breakaway.ps1");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== BREAKAWAY_SCRIPT) {
      fs.writeFileSync(file, BREAKAWAY_SCRIPT, "utf8");
    }
  } catch {
    // Let the caller fall back to Node's detached process path.
  }
  return file;
}

function quoteWindowsArg(value: string): string {
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let result = '"';
  let slashes = 0;
  for (const char of value) {
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    if (char === '"') {
      result += "\\".repeat(slashes * 2 + 1);
      result += '"';
      slashes = 0;
      continue;
    }
    result += "\\".repeat(slashes);
    result += char;
    slashes = 0;
  }
  result += "\\".repeat(slashes * 2);
  return `${result}"`;
}

const BREAKAWAY_SCRIPT = String.raw`
param(
  [Parameter(Mandatory=$true)][string]$ApplicationName,
  [Parameter(Mandatory=$true)][string]$CommandLine,
  [Parameter(Mandatory=$true)][string]$WorkingDirectory
)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
public static class TbBreakaway {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX;
    public int dwY;
    public int dwXSize;
    public int dwYSize;
    public int dwXCountChars;
    public int dwYCountChars;
    public int dwFillAttribute;
    public int dwFlags;
    public short wShowWindow;
    public short cbReserved2;
    public IntPtr lpReserved2;
    public IntPtr hStdInput;
    public IntPtr hStdOutput;
    public IntPtr hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CreateProcess(
    string lpApplicationName,
    [In, Out] StringBuilder lpCommandLine,
    IntPtr lpProcessAttributes,
    IntPtr lpThreadAttributes,
    bool bInheritHandles,
    uint dwCreationFlags,
    IntPtr lpEnvironment,
    string lpCurrentDirectory,
    ref STARTUPINFO lpStartupInfo,
    out PROCESS_INFORMATION lpProcessInformation
  );
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr hObject);
}
"@
$startup = New-Object TbBreakaway+STARTUPINFO
$startup.cb = [Runtime.InteropServices.Marshal]::SizeOf($startup)
$info = New-Object TbBreakaway+PROCESS_INFORMATION
$flags = 0x00000008 -bor 0x00000200 -bor 0x01000000
$command = New-Object System.Text.StringBuilder $CommandLine
$created = [TbBreakaway]::CreateProcess(
  $ApplicationName,
  $command,
  [IntPtr]::Zero,
  [IntPtr]::Zero,
  $false,
  [uint32]$flags,
  [IntPtr]::Zero,
  $WorkingDirectory,
  [ref]$startup,
  [ref]$info
)
if (-not $created) {
  $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
  throw "CreateProcess breakaway failed with Win32 error $code"
}
[void][TbBreakaway]::CloseHandle($info.hThread)
[void][TbBreakaway]::CloseHandle($info.hProcess)
Write-Output $info.dwProcessId
`.trim();

export async function startKillJobHolder(
  parentPid = process.pid
): Promise<{ stdin: NodeJS.WritableStream; pid?: number } | null> {
  if (process.platform !== "win32") return null;
  const scriptPath = jobHolderPath();
  try {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-ParentPid", String(parentPid)],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true }
    );
    child.on("error", () => {});
    child.unref();
    if (!child.stdin) return null;
    let acc = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      acc += chunk;
    });
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (/^OK\b/m.test(acc)) return { stdin: child.stdin, pid: child.pid };
      if (/^ERR/m.test(acc) || child.exitCode != null) return null;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { stdin: child.stdin, pid: child.pid };
  } catch {
    return null;
  }
}

function jobHolderPath(): string {
  const dir = path.join(stateRoot(), "bin");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "termbridge-job-holder.ps1");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== JOB_HOLDER_SCRIPT) {
      fs.writeFileSync(file, JOB_HOLDER_SCRIPT, "utf8");
    }
  } catch {
    return file;
  }
  return file;
}
