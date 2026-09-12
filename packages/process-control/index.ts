import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { execFileHidden, execFileHiddenAsync, processExists, stateRoot } from "../security/index.js";
import { cacheExtra, cacheHit, cacheMiss } from "../protocol/cache-stats.js";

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
  // Interactive Unix shells put foreground/background jobs in separate groups.
  // Killing only -shellPid misses those jobs. Snapshot descendants while the
  // shell still exists and verify their identities before signalling each one.
  const descendants: Array<{ pid: number; startedAt: number | null }> = [];
  try {
    const rows = readProcessTable();
    const visit = (parent: number, seen = new Set<number>([pid])): void => {
      for (const row of rows) {
        if (!row.pid || row.ppid !== parent || seen.has(row.pid)) continue;
        seen.add(row.pid);
        // On macOS the start time came out of the same table read; elsewhere it
        // comes from /proc, which costs no process spawn either way.
        descendants.push({ pid: row.pid, startedAt: row.startedAt ?? processStartTime(row.pid, { fresh: true }) });
        visit(row.pid, seen);
      }
    };
    visit(pid);
  } catch {
    // Group signalling still handles the shell if process enumeration fails.
  }
  // Refresh every descendant's start time in one pass. The identity check below
  // still compares against data read after the snapshot -- so a pid recycled in
  // between is refused -- without spawning `ps` once per descendant.
  const refreshed = primeStartTimes(descendants.map((child) => child.pid));
  const youngestFirst = descendants.slice().reverse();
  const signalTree = (signal: NodeJS.Signals): void => {
    for (const child of youngestFirst) {
      if (!processMatchesStartStrict(child.pid, child.startedAt, { fresh: !refreshed })) continue;
      try { process.kill(child.pid, signal); } catch { /* already exited */ }
    }
    try {
      process.kill(-pid, signal);
    } catch {
      try {
        process.kill(pid, signal);
      } catch {
        // ignore
      }
    }
  };
  signalTree("SIGTERM");
  sleepSync(1500);
  signalTree("SIGKILL");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type ProcessTableRow = { pid: number; ppid: number; startedAt: number | null };

/**
 * One process-table read. macOS has no /proc, so every start time otherwise
 * costs its own synchronous `ps` spawn; asking for lstart alongside ppid here
 * collapses "enumerate the tree" into a single spawn.
 */
function readProcessTable(): ProcessTableRow[] {
  const darwin = process.platform === "darwin";
  const output = execFileHidden(darwin ? "/bin/ps" : "ps", ["-axo", darwin ? "pid=,ppid=,lstart=" : "pid=,ppid="], {
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: 2000
  });
  const rows: ProcessTableRow[] = [];
  for (const line of output.trim().split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      startedAt: parsePsLstartUtc(match[3]!.trim())
    });
  }
  return rows;
}

/** Reading the whole macOS process table costs roughly as much as this many
 *  single-pid `ps` reads, so smaller sets stay on the per-pid path. */
const BATCH_START_TIME_MIN = 8;

/**
 * Warm the start-time cache for pids whose entry has expired, using one process
 * table read instead of one `ps` spawn each. Callers that poll many pids on a
 * timer (the daemon heartbeat) use this so a single read serves the whole round;
 * pids already cached are skipped, so a warm cache costs nothing at all.
 *
 * Returns whether the batch ran. It is a cache warm-up only: every caller still
 * goes through processMatchesStart / processMatchesStartStrict, which keep their
 * own tolerant and fail-closed semantics.
 */
export function refreshStartTimes(pids: number[]): boolean {
  if (process.platform !== "darwin") return false;
  const now = Date.now();
  const stale = pids.filter((pid) => {
    const cached = startTimeCache.get(pid);
    return !cached || now - cached.at >= START_TIME_CACHE_MS;
  });
  return primeStartTimes(stale);
}

/**
 * Refresh the start-time cache for many pids with one process-table read.
 * Returns false when the caller must fall back to per-pid reads, which cost
 * nothing but a /proc read off macOS.
 */
function primeStartTimes(pids: number[]): boolean {
  if (process.platform !== "darwin" || pids.length < BATCH_START_TIME_MIN) return false;
  let output: string;
  try {
    output = execFileHidden("/bin/ps", ["-axo", "pid=,lstart="], {
      env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
      timeout: 2000
    });
  } catch {
    return false;
  }
  const wanted = new Set(pids);
  const at = Date.now();
  const found = new Set<number>();
  for (const line of output.trim().split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const id = Number(match[1]);
    if (!wanted.has(id)) continue;
    rememberStartTime(id, parsePsLstartUtc(match[2]!.trim()));
    found.add(id);
  }
  // A pid that has left the table already exited. Cache it as unknown so the
  // fail-closed identity check refuses it instead of trusting a stale value.
  for (const id of wanted) {
    if (!found.has(id)) startTimeCache.set(id, { at, value: null });
  }
  return true;
}

// Windows reuses PIDs quickly, so a live PID is not proof it is still our process.
// The process start time is the cheap identity check used before every kill.
const START_TIME_CACHE_MS = 60_000;
const START_TIME_CACHE_MAX = 4096;
const START_TIME_TOLERANCE_MS = process.platform === "win32" ? 10_000 : process.platform === "darwin" ? 1500 : 0;
const startTimeCache = new Map<number, { at: number; value: number | null }>();

function rememberStartTime(pid: number, value: number | null): number | null {
  const now = Date.now();
  if (startTimeCache.size >= START_TIME_CACHE_MAX) {
    for (const [id, entry] of startTimeCache) {
      if (now - entry.at >= START_TIME_CACHE_MS) startTimeCache.delete(id);
    }
    if (startTimeCache.size >= START_TIME_CACHE_MAX) {
      const oldest = startTimeCache.keys().next().value;
      if (oldest !== undefined) startTimeCache.delete(oldest);
    }
  }
  startTimeCache.set(pid, { at: now, value });
  return value;
}

/** Parse `ps -o lstart=` when the process ran with TZ=UTC. */
export function parsePsLstartUtc(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const ms = Date.parse(`${trimmed} GMT`);
  return Number.isFinite(ms) ? ms : null;
}

export function processStartTime(pid: number, options?: { fresh?: boolean }): number | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!options?.fresh) {
    const cached = startTimeCache.get(pid);
    if (cached && Date.now() - cached.at < START_TIME_CACHE_MS) {
      cacheHit("process.startTime");
      return cached.value;
    }
  }
  cacheMiss("process.startTime");
  cacheExtra("process.startTime", "ps", 1);
  return rememberStartTime(pid, readProcessStartTime(pid));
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
  if (process.platform === "darwin") {
    try {
      const output = execFileHidden("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, timeout: 2000
      }).trim();
      return parsePsLstartUtc(output);
    } catch {
      return null;
    }
  }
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
  return current === startedAt;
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

export type TerminalGroups = {
  /** Process group of the shell itself. */
  own: number;
  /** Process group the terminal currently sends its signals to. */
  foreground: number;
};

const PS_GROUP_ARGS = ["-o", "pgid=,tpgid="] as const;

function parsePsGroups(text: string): TerminalGroups | null {
  const [own, foreground] = text.trim().split(/\s+/).map(Number);
  return own! > 0 && foreground! > 0 ? { own: own!, foreground: foreground! } : null;
}

/** Linux /proc/<pid>/stat: field 5 is pgrp and field 8 is tpgid; fields start
 *  after the last ')' because comm can contain spaces and parens. */
function procGroups(pid: number): TerminalGroups | null {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const own = Number(afterComm[2]);
  const foreground = Number(afterComm[5]);
  return own > 0 && foreground > 0 ? { own, foreground } : null;
}

/** The shell's own process group and the foreground group of its terminal. */
export function terminalProcessGroups(pid: number): TerminalGroups | null {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === "win32") return null;
  try {
    if (process.platform === "darwin") {
      return parsePsGroups(execFileHidden("/bin/ps", ["-p", String(pid), ...PS_GROUP_ARGS], { timeout: 2000 }));
    }
    return procGroups(pid);
  } catch {
    return null;
  }
}

/**
 * Same reading, without blocking the event loop.
 *
 * On darwin this is a fork/exec of ps, which costs about 1 ms idle and 3 ms
 * under load -- enough that polling it synchronously on the worker's loop
 * starves the very output pump whose progress the interrupt is meant to
 * restore. Linux reads /proc, so it stays a cheap synchronous file read.
 */
export async function terminalProcessGroupsAsync(pid: number): Promise<TerminalGroups | null> {
  if (!Number.isInteger(pid) || pid <= 0 || process.platform === "win32") return null;
  try {
    if (process.platform === "darwin") {
      return parsePsGroups(await execFileHiddenAsync("/bin/ps", ["-p", String(pid), ...PS_GROUP_ARGS], { timeout: 2000 }));
    }
    return procGroups(pid);
  } catch {
    return null;
  }
}

/**
 * Send SIGINT to the foreground process group of `shellPid`'s terminal, which is
 * what the tty driver does for Ctrl+C while ISIG is enabled.
 *
 * Only a group other than the shell's own is signalled, because signalling an
 * idle interactive zsh leaves it unable to read the next command. That guard is
 * necessary but it is not evidence of an idle shell: the shell also owns the
 * terminal while it is running a builtin or forking the next job, and it hands
 * the terminal over only once that child has its own process group. A caller
 * that gets `false` here has learned nothing about which of those two states it
 * is in -- see watchForForegroundHandoff.
 *
 * The shell's identity is verified first, and node-pty puts it in its own
 * session, so the signal never reaches the caller.
 */
export function interruptForegroundGroup(shellPid: number, startedAt?: number | null): boolean {
  if (process.platform === "win32") return false;
  if (!processMatchesStart(shellPid, startedAt)) return false;
  const groups = terminalProcessGroups(shellPid);
  if (!groups || groups.foreground === groups.own) return false;
  try {
    process.kill(-groups.foreground, "SIGINT");
    return true;
  } catch {
    return false;
  }
}

/** Bounded watch for a job that takes the terminal after the interrupt byte was
 *  already written. 500 ms covers a fork/exec handoff without keeping a stale
 *  interrupt alive long enough to hit a command the user typed afterwards. */
const HANDOFF_WINDOW_MS = 500;
/** A fork/exec handoff is not worth finer resolution than this, and each poll
 *  costs a ps on darwin -- 1 ms idle, 3 ms under load. */
const HANDOFF_POLL_MS = 25;

export type PendingInterrupt = { cancel(): void };

/**
 * Deliver a deferred SIGINT to a job that takes the terminal foreground just
 * after an interrupt was written.
 *
 * `printf x; sleep 60` reaches the terminal from the shell itself, so a stop
 * request can arrive while the shell still owns the foreground and the job has
 * not forked yet. The written \u0003 then interrupts the shell rather than the
 * job, and zsh keeps waiting for the child it goes on to start: the job runs to
 * completion and no prompt comes back. Watching for the handoff closes that
 * window.
 *
 * The caller must cancel this as soon as anything else reaches the terminal --
 * new input, an exit -- so a late interrupt can never land on an unrelated
 * command.
 */
export function watchForForegroundHandoff(
  shellPid: number,
  startedAt?: number | null,
  onSignalled?: () => void
): PendingInterrupt | null {
  if (process.platform === "win32") return null;
  if (!processMatchesStart(shellPid, startedAt)) return null;
  const initial = terminalProcessGroups(shellPid);
  // The handoff already completed, in the gap between the read that declined the
  // direct interrupt and this one. Nothing has signalled the job -- the gate saw
  // the shell still holding the terminal, and the byte we wrote landed in the
  // same unreliable window -- so signal it here instead of waiting for a handoff
  // that is already behind us.
  if (initial && initial.foreground !== initial.own) {
    try {
      process.kill(-initial.foreground, "SIGINT");
      onSignalled?.();
    } catch {
      // the job finished on its own
    }
    return null;
  }
  // An unreadable first snapshot is not "the shell is idle". Keep watching and
  // lock the group identity on the first successful read instead of dropping
  // the interrupt because one ps failed.
  let shellGroup = initial?.own ?? null;
  const deadline = Date.now() + HANDOFF_WINDOW_MS;
  let timer: NodeJS.Timeout | null = null;
  let cancelled = false;

  const stop = (): void => {
    cancelled = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const poll = async (): Promise<void> => {
    timer = null;
    if (cancelled) return;
    // A dead shell must never let a recycled pid redirect the signal, and the
    // group has to still be the one we watched: same shell, same terminal.
    if (!processMatchesStart(shellPid, startedAt)) return;
    const groups = await terminalProcessGroupsAsync(shellPid);
    // Reading the groups yields, so a cancel can land while ps is running. It
    // means something else has reached the terminal and this interrupt is stale.
    if (cancelled) return;
    if (!processMatchesStart(shellPid, startedAt)) return;
    if (groups) {
      if (shellGroup != null && groups.own !== shellGroup) return;
      if (shellGroup == null) shellGroup = groups.own;
      if (groups.foreground !== groups.own) {
        try {
          process.kill(-groups.foreground, "SIGINT");
          onSignalled?.();
        } catch {
          // the job finished on its own
        }
        return;
      }
    }
    if (Date.now() >= deadline) return;
    timer = setTimeout(() => void poll(), HANDOFF_POLL_MS);
    timer.unref();
  };

  timer = setTimeout(() => void poll(), HANDOFF_POLL_MS);
  timer.unref();
  return { cancel: stop };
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

type HeldIdleSleep = { pid: number; startedAt: number | null; watchedPid: number };

/** caffeinate -w <pid> records, keyed by the watched process, so a later
 *  release can target the same assertion without scanning the process table. */
const idleSleepAssertions = new Map<number, HeldIdleSleep>();

/**
 * Hold a macOS idle-sleep power assertion for as long as `pid` is alive.
 *
 * `caffeinate -w` still exits on its own once the watched process exits, so a
 * crash or force-stop cannot leave the machine pinned awake. The spawned pid is
 * tracked so an explicit release can drop the assertion while the worker lives.
 * Only idle sleep is held: closing the lid still sleeps the machine, and the
 * display is left free to sleep on its own.
 */
export function holdIdleSleepAssertion(pid: number): number | undefined {
  if (process.platform !== "darwin" || !Number.isInteger(pid) || pid <= 0) return undefined;
  const existing = idleSleepAssertions.get(pid);
  if (existing && idleSleepHeld(existing)) return existing.pid;
  try {
    const child = spawn("/usr/bin/caffeinate", ["-i", "-w", String(pid)], {
      detached: true,
      stdio: "ignore"
    });
    // spawn reports ENOENT asynchronously; without a listener it would crash us.
    child.on("error", () => {});
    child.unref();
    if (!child.pid) return undefined;
    const held: HeldIdleSleep = {
      pid: child.pid,
      startedAt: processStartTime(child.pid, { fresh: true }),
      watchedPid: pid
    };
    child.once("exit", () => {
      const current = idleSleepAssertions.get(pid);
      if (current?.pid === child.pid) idleSleepAssertions.delete(pid);
    });
    idleSleepAssertions.set(pid, held);
    return child.pid;
  } catch {
    return undefined;
  }
}

/**
 * Drop the idle-sleep assertion held for `watchedPid`.
 *
 * Kills only the tracked caffeinate, and only after identity checks: a recycled
 * pid must not be signalled, and a failed check must not leave us signalling
 * something else. caffeinate -w still self-exits if the worker dies first.
 */
export function releaseIdleSleepAssertion(watchedPid: number): boolean {
  const held = idleSleepAssertions.get(watchedPid);
  if (!held) return true;
  const pid = held.pid;
  if (!processExists(pid)) {
    idleSleepAssertions.delete(watchedPid);
    return true;
  }
  const ours = isIdleSleepCaffeinate(pid, watchedPid);
  const same = processMatchesStartStrict(pid, held.startedAt, { fresh: true });
  // Command line or start time must confirm this is still the caffeinate we
  // spawned. Neither matching means the pid was reused; deleting the record
  // without signalling avoids killing an unrelated process.
  if (!ours && !same) {
    idleSleepAssertions.delete(watchedPid);
    return false;
  }
  try {
    process.kill(pid);
  } catch {
    // already gone
  }
  idleSleepAssertions.delete(watchedPid);
  return true;
}

function idleSleepHeld(held: HeldIdleSleep): boolean {
  if (!processExists(held.pid)) return false;
  return isIdleSleepCaffeinate(held.pid, held.watchedPid)
    || processMatchesStartStrict(held.pid, held.startedAt, { fresh: true });
}

function isIdleSleepCaffeinate(pid: number, watchedPid: number): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const command = execFileHidden("/bin/ps", ["-p", String(pid), "-o", "command="], {
      env: { ...process.env, LC_ALL: "C" },
      timeout: 2000
    }).trim();
    return /(^|\/)caffeinate(\s|$)/.test(command) && new RegExp(`(^|\\s)-w\\s+${watchedPid}(\\s|$)`).test(command);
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

export function quoteWindowsArg(value: string): string {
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
    if (!child.stdin) { child.kill(); return null; }
    let acc = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      acc += chunk;
    });
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      if (/^OK\b/m.test(acc)) return { stdin: child.stdin, pid: child.pid };
      if (/^ERR/m.test(acc) || child.exitCode != null) { child.stdin.end(); child.kill(); return null; }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // No OK means protection has not been established. Stop the helper before
    // it can attach a kill-on-close job to a worker that has already continued.
    child.stdin.end();
    child.kill();
    return null;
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
