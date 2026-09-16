import path from "node:path";

import { execFileHiddenAsync } from "../platform/index.js";
import { cacheHit, cacheMiss } from "../protocol/cache-stats.js";

export type ProcessInfo = {
  pid: number;
  ppid: number;
  name: string;
  cmd: string;
};

export type IndependenceReport = {
  independent: boolean;
  reason: string | null;
  ancestry: ProcessInfo[];
};

const FORBIDDEN_NAME = /^(codex|chatgpt|termbridge-mcp)(\.exe)?$/i;
const FORBIDDEN_CMD = /\/(?:Codex|ChatGPT)\.app\/|termbridge-mcp|@openai[\\/]codex|chatgpt\.exe|\\codex\.exe/i;
const INDEPENDENCE_CACHE_MS = 30_000;

let independenceCache: { pid: number; at: number; value: IndependenceReport } | null = null;

/** `pid` and its ancestors, nearest first, without blocking the event loop. */
export function processAncestry(pid: number, depth = 8): Promise<ProcessInfo[]> {
  return process.platform === "win32" ? windowsAncestry(pid, depth) : unixAncestry(pid, depth);
}

/**
 * Whether `pid` runs outside Codex and termbridge-mcp: a daemon started from
 * inside one of them dies with its host. Cached for 30 s, since health and
 * doctor ask often and ancestry does not change under a running process.
 */
export async function independenceReport(pid: number): Promise<IndependenceReport> {
  if (independenceCache && independenceCache.pid === pid && Date.now() - independenceCache.at < INDEPENDENCE_CACHE_MS) {
    cacheHit("process.ancestry");
    return independenceCache.value;
  }
  cacheMiss("process.ancestry");
  const ancestry = await processAncestry(pid);
  let value: IndependenceReport = { independent: true, reason: null, ancestry };
  for (const proc of ancestry.slice(1)) {
    if (FORBIDDEN_NAME.test(proc.name) || FORBIDDEN_CMD.test(proc.cmd)) {
      value = {
        independent: false,
        reason: `ancestor ${proc.name} (${proc.pid}) looks like Codex or termbridge-mcp`,
        ancestry
      };
      break;
    }
  }
  independenceCache = { pid, at: Date.now(), value };
  return value;
}

async function windowsAncestry(pid: number, depth: number): Promise<ProcessInfo[]> {
  const safePid = Math.max(0, Math.floor(pid));
  const safeDepth = Math.max(1, Math.min(16, Math.floor(depth)));
  const script = [
    `$procId = ${safePid}`,
    `$depth = ${safeDepth}`,
    "$seen = @{}",
    "for ($i = 0; $i -lt $depth -and $procId -gt 0; $i++) {",
    "  if ($seen.ContainsKey($procId)) { break }",
    "  $seen[$procId] = $true",
    "  $p = Get-CimInstance Win32_Process -Filter \"ProcessId=$procId\" -ErrorAction SilentlyContinue",
    "  if (-not $p) { break }",
    "  $cmd = if ($null -eq $p.CommandLine) { '' } else { $p.CommandLine }",
    "  Write-Output ($p.ProcessId.ToString() + \"`t\" + $p.ParentProcessId.ToString() + \"`t\" + $p.Name + \"`t\" + $cmd)",
    "  $procId = $p.ParentProcessId",
    "}"
  ].join("; ");
  try {
    const output = (await execFileHiddenAsync("powershell.exe", ["-NoProfile", "-Command", script])).trim();
    if (!output) return [];
    const chain: ProcessInfo[] = [];
    for (const line of output.split(/\r?\n/)) {
      const [id, ppid, name, ...cmd] = line.split("\t");
      if (!id) continue;
      chain.push({ pid: Number(id), ppid: Number(ppid), name: name || "", cmd: cmd.join("\t") || "" });
    }
    return chain;
  } catch {
    return [];
  }
}

async function unixAncestry(pid: number, depth: number): Promise<ProcessInfo[]> {
  const chain: ProcessInfo[] = [];
  let current = pid;
  for (let i = 0; i < depth && current > 1; i += 1) {
    try {
      const stat = (await execFileHiddenAsync("ps", ["-o", "pid=,ppid=,comm=,args=", "-p", String(current)], { timeout: 2000 })).trim();
      const match = stat.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!match) break;
      const args = match[4] || "";
      const name = path.basename((args.split(/\s+/)[0] || match[3] || "").replace(/:$/, ""));
      const info = { pid: Number(match[1]), ppid: Number(match[2]), name, cmd: args };
      chain.push(info);
      current = info.ppid;
    } catch {
      break;
    }
  }
  return chain;
}
