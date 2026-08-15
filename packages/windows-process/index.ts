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
  const child = spawn(input.executable, input.args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    cwd: input.cwd,
    env: (input.env as NodeJS.ProcessEnv) ?? process.env
  });
  child.unref();
  return child.pid;
}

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


