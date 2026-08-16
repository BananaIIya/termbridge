import fs from "node:fs";
import path from "node:path";

import { execFileHidden, execFileHiddenAsync, normalizePath, processExists, stateRoot } from "../security/index.js";
import { looksLikeTuiFrame } from "../session-transcript/index.js";
import { TerminalStatus, type ScreenSnapshot, type TerminalSummary } from "../protocol/index.js";

export const NATIVE_ID_PREFIX = "native-";
export const NATIVE_HISTORY_CAP = 4000;
export const INSPECT_SCROLLBACK_LINES = 800;
export const NATIVE_RECENT_CHARS = 48 * 1024;

export type NativeTerminal = {
  id: string;
  pid: number;
  child_pid: number | null;
  name: string;
  shell: string;
  cwd: string | null;
  command: string;
  child_name: string | null;
  cols: number;
  rows: number;
  cursor: { x: number; y: number };
  screen: string[];
  scrollback: string[];
  screen_text: string;
  buffer_lines: number;
  scrollback_truncated: boolean;
};

type HistoryEntry = { lines: string[]; updatedAt: number };

const histories = new Map<number, HistoryEntry>();

const CACHE_MS = 4000;
const REFRESH_MIN_INTERVAL_MS = 400;
let cache: { at: number; value: NativeTerminal[] } | null = null;
let refreshInFlight: Promise<NativeTerminal[]> | null = null;

export function isNativeTerminalId(id: string): boolean {
  return /^native-\d+$/.test(id);
}

export function nativeIdFromPid(pid: number): string {
  return `${NATIVE_ID_PREFIX}${pid}`;
}

export function pidFromNativeId(id: string): number | null {
  if (!isNativeTerminalId(id)) return null;
  const pid = Number(id.slice(NATIVE_ID_PREFIX.length));
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function isWideChar(ch: string): boolean {
  const code = ch.codePointAt(0) ?? 0;
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2329 && code <= 0x232a) ||
    (code >= 0x2e80 && code <= 0xa4cf) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1faff)
  );
}

export function collapseWideChars(cells: string[]): string {
  let out = "";
  for (let i = 0; i < cells.length; i += 1) {
    const raw = cells[i] ?? " ";
    const ch = raw === "\0" ? " " : raw;
    out += ch;
    if (isWideChar(ch) && i + 1 < cells.length) {
      const next = cells[i + 1] ?? "";
      if (next === ch || next === " " || next === "\0") i += 1;
    }
  }
  return out.replace(/[ \t]+$/g, "");
}

export function matchesNativeProject(native: NativeTerminal, projectRoot: string): boolean {
  const project = normalizePath(projectRoot);
  if (native.cwd) {
    const cwd = normalizePath(native.cwd);
    if (cwd.key === project.key || cwd.key.startsWith(`${project.key}\\`) || cwd.key.startsWith(`${project.key}/`)) {
      return true;
    }
  }
  const hay = `${native.screen_text}\n${native.command}\n${native.cwd ?? ""}`.toLowerCase();
  return hay.includes(project.display.toLowerCase()) || hay.includes(project.key);
}

export function nativeToSummary(native: NativeTerminal): TerminalSummary {
  return {
    id: native.id,
    name: native.name,
    project_root: native.cwd ?? "",
    worktree_root: null,
    git_common_dir: null,
    status: TerminalStatus.RUNNING,
    generation: 1,
    pid: native.pid,
    worker_pid: native.child_pid,
    cwd: native.cwd ?? "",
    last_output_at: Date.now(),
    latest_seq: screenSeq(native.screen_text),
    reachable: true
  };
}

export function nativeScreen(native: NativeTerminal): ScreenSnapshot {
  return {
    cols: native.cols,
    rows: native.rows,
    cursor: native.cursor,
    alt_screen: true,
    visible: native.screen,
    scrollback: native.scrollback.slice(-INSPECT_SCROLLBACK_LINES),
    version: screenSeq(native.screen_text)
  };
}

export function nativeRecentText(native: NativeTerminal, maxChars = NATIVE_RECENT_CHARS): string {
  const text = native.screen_text.trimEnd();
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

export function nativeHistoryLines(native: NativeTerminal): string[] {
  return native.scrollback.concat(native.screen);
}

export function resetNativeHistory(): void {
  histories.clear();
}

export function retainNativeHistory(): number {
  if (!nativeDiscoveryEnabled()) return 0;
  scheduleNativeRefresh();
  return cache?.value.length ?? 0;
}

export async function retainNativeHistoryAsync(): Promise<number> {
  if (!nativeDiscoveryEnabled()) return 0;
  return (await snapshotNativesReady(true)).length;
}

export function splitConsoleBuffer(
  buffer: string[],
  windowTop: number,
  windowRows: number
): { visible: string[]; scrollback: string[]; below: string[] } {
  const top = Math.max(0, Math.min(buffer.length, Math.floor(windowTop)));
  const height = Math.max(1, Math.floor(windowRows) || 1);
  const bottom = Math.max(top, Math.min(buffer.length, top + height));
  return {
    scrollback: buffer.slice(0, top),
    visible: buffer.slice(top, bottom),
    below: buffer.slice(bottom)
  };
}

export function longestSuffixPrefixOverlap(left: string[], right: string[]): number {
  const n = Math.min(left.length, right.length);
  if (n === 0) return 0;
  const leftH = left.map(hashLine);
  const rightH = right.map(hashLine);
  outer: for (let k = n; k > 0; k -= 1) {
    const start = left.length - k;
    for (let i = 0; i < k; i += 1) {
      if (leftH[start + i] !== rightH[i]) continue outer;
    }
    for (let i = 0; i < k; i += 1) {
      if (left[start + i] !== right[i]) continue outer;
    }
    return k;
  }
  return 0;
}

export function mergeNativeHistory(previous: string[], incoming: string[]): string[] {
  if (!incoming.length) return capLines(previous, NATIVE_HISTORY_CAP);
  if (!previous.length) return capLines(incoming, NATIVE_HISTORY_CAP);
  if (looksLikeTuiFrame(incoming) && (looksLikeTuiFrame(previous) || previous.length <= incoming.length + 8)) {
    if (incoming.length <= previous.length && indexOfLines(previous, incoming) >= 0) return previous;
    return incoming;
  }
  if (incoming.length <= previous.length && indexOfLines(previous, incoming) >= 0) {
    return previous;
  }

  const maxSkip = Math.min(8, Math.max(0, incoming.length - 1));
  let bestK = 0;
  let bestSkip = 0;
  for (let skip = 0; skip <= maxSkip; skip += 1) {
    const k = longestSuffixPrefixOverlap(previous, incoming.slice(skip));
    if (k > bestK) {
      bestK = k;
      bestSkip = skip;
    }
  }

  if (bestK === 0) {
    const tailLen = Math.min(5, incoming.length, previous.length);
    if (tailLen && previous.slice(-tailLen).join("\n") === incoming.slice(-tailLen).join("\n")) {
      return capLines(previous.slice(0, Math.max(0, previous.length - incoming.length)).concat(incoming), NATIVE_HISTORY_CAP);
    }
    return capLines(previous.concat(incoming), NATIVE_HISTORY_CAP);
  }

  const keep = Math.max(0, previous.length - bestK - bestSkip);
  return capLines(previous.slice(0, keep).concat(incoming), NATIVE_HISTORY_CAP);
}

export function applyNativeCapture(input: {
  pid: number;
  buffer: string[];
  windowTop: number;
  rows: number;
}): { screen: string[]; scrollback: string[]; screen_text: string; buffer_lines: number; scrollback_truncated: boolean } {
  const buffer = input.buffer.map((line) => String(line ?? ""));
  const split = splitConsoleBuffer(buffer, input.windowTop, input.rows);
  const visible = split.visible.length ? split.visible : buffer.slice(-Math.max(1, input.rows));
  const history = rememberHistory(input.pid, buffer);
  const histTop = Math.max(0, history.length - buffer.length + Math.max(0, Math.floor(input.windowTop)));
  const scrollback = history.slice(0, Math.min(histTop, Math.max(0, history.length - visible.length)));
  return {
    screen: visible,
    scrollback,
    screen_text: history.join("\n"),
    buffer_lines: history.length,
    scrollback_truncated: history.length >= NATIVE_HISTORY_CAP
  };
}

export function screenSeq(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 2147483646 || 1;
}

export function listNativeTerminals(projectRoot?: string, options?: { refresh?: boolean }): NativeTerminal[] {
  const all = snapshotNatives(options?.refresh);
  const scoped = projectRoot ? all.filter((item) => matchesNativeProject(item, projectRoot)) : all;
  return withUniqueNames(scoped);
}

export async function listNativeTerminalsAsync(
  projectRoot?: string,
  options?: { refresh?: boolean }
): Promise<NativeTerminal[]> {
  const all = await snapshotNativesReady(options?.refresh);
  const scoped = projectRoot ? all.filter((item) => matchesNativeProject(item, projectRoot)) : all;
  return withUniqueNames(scoped);
}

export function findNativeTerminal(input: {
  id?: string;
  name?: string;
  projectRoot?: string;
  refresh?: boolean;
}): NativeTerminal | null {
  if (input.id) {
    const all = snapshotNatives(input.refresh);
    return all.find((item) => item.id === input.id) ?? null;
  }
  const scoped = listNativeTerminals(input.projectRoot, { refresh: input.refresh });
  if (input.name) {
    const wanted = input.name.toLowerCase();
    return scoped.find((item) => item.name.toLowerCase() === wanted) ?? null;
  }
  return scoped.length === 1 ? scoped[0]! : null;
}

export async function findNativeTerminalAsync(input: {
  id?: string;
  name?: string;
  projectRoot?: string;
  refresh?: boolean;
}): Promise<NativeTerminal | null> {
  if (input.id) {
    const all = await snapshotNativesReady(input.refresh);
    return all.find((item) => item.id === input.id) ?? null;
  }
  const scoped = await listNativeTerminalsAsync(input.projectRoot, { refresh: input.refresh });
  if (input.name) {
    const wanted = input.name.toLowerCase();
    return scoped.find((item) => item.name.toLowerCase() === wanted) ?? null;
  }
  return scoped.length === 1 ? scoped[0]! : null;
}

export function writeNativeTerminal(id: string, text: string, submit = true): { ok: boolean; message: string } {
  const pid = pidFromNativeId(id);
  if (!pid || !processExists(pid)) return { ok: false, message: "Native terminal process is gone" };
  invalidateNativeCache();
  const raw = runHelper(["-Action", "write", "-TargetPid", String(pid), "-Text", text, ...(submit ? ["-Submit"] : [])]);
  try {
    const parsed = JSON.parse(raw) as { ok?: boolean; error?: string };
    if (parsed.ok) return { ok: true, message: "Input written" };
    return { ok: false, message: parsed.error || "Write to native console failed" };
  } catch {
    return { ok: false, message: raw || "Write to native console failed" };
  }
}

export function invalidateNativeCache(): void {
  cache = null;
}

function snapshotFresh(refresh: boolean, now: number): boolean {
  if (!cache) return false;
  return now - cache.at < (refresh ? REFRESH_MIN_INTERVAL_MS : CACHE_MS);
}

function snapshotNatives(refresh = false): NativeTerminal[] {
  if (!nativeDiscoveryEnabled()) return [];
  if (snapshotFresh(refresh, Date.now())) return cache!.value;
  scheduleNativeRefresh();
  return cache?.value ?? [];
}

async function snapshotNativesReady(refresh = false): Promise<NativeTerminal[]> {
  if (!nativeDiscoveryEnabled()) return [];
  if (snapshotFresh(refresh, Date.now())) return cache!.value;
  if (refreshInFlight && (refresh || !cache)) return refreshInFlight;
  if (cache && !refresh) {
    scheduleNativeRefresh();
    return cache.value;
  }
  return runNativeRefresh();
}

function scheduleNativeRefresh(): void {
  if (!nativeDiscoveryEnabled() || refreshInFlight) return;
  void runNativeRefresh();
}

async function runNativeRefresh(): Promise<NativeTerminal[]> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    const raw = await runHelperAsync(["-Action", "snapshot"]);
    return applySnapshotRaw(raw);
  })()
    .catch(() => cache?.value ?? [])
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

function applySnapshotRaw(raw: string): NativeTerminal[] {
  let rows: NativeTerminal[] = [];
  let snapshotOk = false;
  try {
    const parsed = JSON.parse(raw) as Array<
      Partial<NativeTerminal> & { pid?: number; screen?: string[]; buffer?: string[]; window_top?: number }
    >;
    if (Array.isArray(parsed)) {
      snapshotOk = true;
      rows = parsed.map(normalizeRow).filter((item): item is NativeTerminal => Boolean(item));
    }
  } catch {
    rows = [];
  }
  if (!snapshotOk) return cache?.value ?? [];
  forgetMissing(new Set(rows.map((row) => row.pid)));
  cache = { at: Date.now(), value: rows };
  return rows;
}

function nativeDiscoveryEnabled(): boolean {
  if (process.env.TERMBRIDGE_DISABLE_NATIVE === "1") return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  if (process.execArgv.some((arg) => arg.includes("--test"))) return false;
  return process.platform === "win32";
}

function normalizeRow(
  row: Partial<NativeTerminal> & { pid?: number; screen?: string[]; buffer?: string[]; window_top?: number }
): NativeTerminal | null {
  const pid = Number(row.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const visibleFallback = asStringArray(row.screen);
  const buffer = asStringArray(row.buffer);
  const used = buffer.length ? buffer : visibleFallback;
  const windowTop = Number.isFinite(Number(row.window_top)) ? Number(row.window_top) : 0;
  const rows = Number(row.rows) || visibleFallback.length || 0;
  const captured = applyNativeCapture({ pid, buffer: used, windowTop, rows });
  return {
    id: nativeIdFromPid(pid),
    pid,
    child_pid: row.child_pid ?? null,
    name: sanitizeName(row.name || row.child_name || "powershell"),
    shell: row.shell || "powershell",
    cwd: row.cwd || null,
    command: row.command || "",
    child_name: row.child_name ?? null,
    cols: Number(row.cols) || 0,
    rows,
    cursor: row.cursor ?? { x: 0, y: 0 },
    screen: captured.screen.length ? captured.screen : visibleFallback,
    scrollback: captured.scrollback,
    screen_text: captured.screen_text || visibleFallback.join("\n"),
    buffer_lines: captured.buffer_lines,
    scrollback_truncated: captured.scrollback_truncated
  };
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((line) => String(line ?? ""));
  if (typeof value === "string") return [value];
  return [];
}

function rememberHistory(pid: number, buffer: string[]): string[] {
  const prev = histories.get(pid)?.lines ?? [];
  const merged = mergeNativeHistory(prev, buffer);
  histories.set(pid, { lines: merged, updatedAt: Date.now() });
  return merged;
}

function forgetMissing(livePids: Set<number>): void {
  const now = Date.now();
  for (const [pid, entry] of histories) {
    if (livePids.has(pid)) continue;
    if (now - entry.updatedAt > 60_000) histories.delete(pid);
  }
}

function capLines(lines: string[], max: number): string[] {
  if (lines.length <= max) return lines;
  return lines.slice(lines.length - max);
}

function hashLine(line: string): number {
  return screenSeq(line);
}

function indexOfLines(haystack: string[], needle: string[]): number {
  if (!needle.length || needle.length > haystack.length) return -1;
  const first = needle[0]!;
  const lastStart = haystack.length - needle.length;
  for (let i = 0; i <= lastStart; i += 1) {
    if (haystack[i] !== first) continue;
    let ok = true;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

function withUniqueNames(rows: NativeTerminal[]): NativeTerminal[] {
  const used = new Map<string, number>();
  return rows.map((row) => {
    const base = row.name;
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    return count > 1 ? { ...row, name: `${base}-${count}` } : { ...row };
  });
}

function sanitizeName(input: string): string {
  const stem = input.replace(/\.exe$/i, "").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return stem || "powershell";
}

function helperArgs(args: string[]): string[] {
  return ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", helperPath(), ...args];
}

function runHelper(args: string[]): string {
  if (process.platform !== "win32") return "[]";
  try {
    return execFileHidden("powershell.exe", helperArgs(args), {
      timeout: 12_000,
      windowsHide: true
    }).trim();
  } catch {
    return "[]";
  }
}

async function runHelperAsync(args: string[]): Promise<string> {
  if (process.platform !== "win32") return "[]";
  try {
    return (await execFileHiddenAsync("powershell.exe", helperArgs(args), { timeout: 12_000 })).trim();
  } catch {
    return "[]";
  }
}

function helperPath(): string {
  const dir = path.join(stateRoot(), "bin");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "termbridge-native-console.ps1");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== NATIVE_HELPER_SCRIPT) {
      fs.writeFileSync(file, NATIVE_HELPER_SCRIPT, "utf8");
    }
  } catch {
    // best effort
  }
  return file;
}

export const NATIVE_HELPER_SCRIPT = `
param(
  [ValidateSet('snapshot','write')][string]$Action = 'snapshot',
  [int]$TargetPid = 0,
  [string]$Text = '',
  [switch]$Submit
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = [Console]::OutputEncoding
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class TbNative {
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(int pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern IntPtr CreateFile(string n, uint a, uint s, IntPtr p, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool GetConsoleScreenBufferInfo(IntPtr h, out INFO i);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  public static extern bool ReadConsoleOutput(IntPtr h, [Out] CHAR_INFO[] b, COORD sz, COORD c, ref SMALL_RECT r);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool WriteConsoleInput(IntPtr h, INPUT_RECORD[] b, int n, out int w);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern IntPtr OpenProcess(uint a, bool i, int pid);
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr p, int c, ref PBI b, int s, out int r);
  [DllImport("kernel32.dll", SetLastError=true)] public static extern bool ReadProcessMemory(IntPtr p, IntPtr a, byte[] b, int n, out IntPtr r);
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct INFO { public COORD dwSize; public COORD dwCursorPosition; public ushort wAttributes; public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; }
  [StructLayout(LayoutKind.Explicit, CharSet=CharSet.Unicode)] public struct CHAR_INFO { [FieldOffset(0)] public char UnicodeChar; [FieldOffset(2)] public ushort Attributes; }
  [StructLayout(LayoutKind.Sequential)] public struct PBI { public IntPtr Reserved1; public IntPtr PebBaseAddress; public IntPtr Reserved2_0; public IntPtr Reserved2_1; public IntPtr UniqueProcessId; public IntPtr InheritedFromUniqueProcessId; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUT_RECORD { [FieldOffset(0)] public short EventType; [FieldOffset(4)] public KEY_EVENT_RECORD KeyEvent; }
  [StructLayout(LayoutKind.Sequential)] public struct KEY_EVENT_RECORD {
    public int bKeyDown; public ushort wRepeatCount; public ushort wVirtualKeyCode; public ushort wVirtualScanCode; public char UnicodeChar; public uint dwControlKeyState;
  }
  public static bool IsWide(char ch) {
    int c = (int)ch;
    return (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0xA4CF) || (c >= 0xAC00 && c <= 0xD7A3)
      || (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFE10 && c <= 0xFE6F) || (c >= 0xFF00 && c <= 0xFF60) || (c >= 0xFFE0 && c <= 0xFFE6);
  }
}
"@

function Get-ProcessCwd([int]$ProcId) {
  $h = [TbNative]::OpenProcess(0x0410, $false, $ProcId)
  if ($h -eq [IntPtr]::Zero) { return $null }
  try {
    $pbi = New-Object TbNative+PBI
    $out = 0
    if ([TbNative]::NtQueryInformationProcess($h, 0, [ref]$pbi, [Runtime.InteropServices.Marshal]::SizeOf($pbi), [ref]$out) -ne 0) { return $null }
    $peb = New-Object byte[] 16
    $read = [IntPtr]::Zero
    if (-not [TbNative]::ReadProcessMemory($h, [IntPtr]::Add($pbi.PebBaseAddress, 0x20), $peb, 8, [ref]$read)) { return $null }
    $params = [BitConverter]::ToInt64($peb, 0)
    if ($params -eq 0) { return $null }
    $dir = New-Object byte[] 16
    if (-not [TbNative]::ReadProcessMemory($h, [IntPtr]($params + 0x38), $dir, 16, [ref]$read)) { return $null }
    $len = [BitConverter]::ToUInt16($dir, 0)
    $buf = [BitConverter]::ToInt64($dir, 8)
    if ($len -le 0 -or $buf -eq 0) { return $null }
    $chars = New-Object byte[] $len
    if (-not [TbNative]::ReadProcessMemory($h, [IntPtr]$buf, $chars, $len, [ref]$read)) { return $null }
    return [Text.Encoding]::Unicode.GetString($chars).TrimEnd([char]0).TrimEnd('\\')
  } catch { return $null } finally { [void][TbNative]::CloseHandle($h) }
}

function Read-BufferLine($Cells, [int]$Cols, [int]$Y) {
  $sb = New-Object System.Text.StringBuilder
  for ($x = 0; $x -lt $Cols; $x++) {
    $ch = $Cells[($Y * $Cols) + $x].UnicodeChar
    if ([int][char]$ch -eq 0) { $ch = ' ' }
    [void]$sb.Append($ch)
    if ([TbNative]::IsWide($ch) -and ($x + 1) -lt $Cols) {
      $next = $Cells[($Y * $Cols) + $x + 1].UnicodeChar
      if ($next -eq $ch -or [int][char]$next -eq 0 -or $next -eq ' ') { $x++ }
    }
  }
  return $sb.ToString().TrimEnd()
}

function Read-ConsoleScreen([int]$ProcId) {
  [void][TbNative]::FreeConsole()
  if (-not [TbNative]::AttachConsole($ProcId)) { return $null }
  try {
    $h = [TbNative]::CreateFile('CONOUT$', [uint32]3221225472, [uint32]3, [IntPtr]::Zero, [uint32]3, [uint32]0, [IntPtr]::Zero)
    if ($h -eq [IntPtr]::Zero -or $h.ToInt64() -eq -1) { return $null }
    try {
      $info = New-Object TbNative+INFO
      if (-not [TbNative]::GetConsoleScreenBufferInfo($h, [ref]$info)) { return $null }
      $bufCols = [Math]::Max(1, [int]$info.dwSize.X)
      $bufRows = [Math]::Max(1, [int]$info.dwSize.Y)
      $winTop = [int]$info.srWindow.Top
      $winBottom = [int]$info.srWindow.Bottom
      $winCols = [Math]::Max(1, [int]($info.srWindow.Right - $info.srWindow.Left + 1))
      $winRows = [Math]::Max(1, $winBottom - $winTop + 1)
      $cursorX = [int]$info.dwCursorPosition.X
      $cursorY = [int]$info.dwCursorPosition.Y
      $lastUsed = [Math]::Min($bufRows - 1, [Math]::Max($cursorY, $winBottom))
      $maxKeep = 4000
      $first = 0
      $truncated = $false
      if (($lastUsed - $first + 1) -gt $maxKeep) {
        $first = $lastUsed - $maxKeep + 1
        $truncated = $true
      }
      $chunkRows = [Math]::Max(1, [Math]::Min(80, [Math]::Floor(16000 / $bufCols)))
      $all = New-Object System.Collections.Generic.List[string]
      for ($row = $first; $row -le $lastUsed; $row += $chunkRows) {
        $end = [Math]::Min($lastUsed, $row + $chunkRows - 1)
        $hgt = $end - $row + 1
        $cells = New-Object TbNative+CHAR_INFO[] ($bufCols * $hgt)
        $size = New-Object TbNative+COORD
        $size.X = [int16]$bufCols
        $size.Y = [int16]$hgt
        $coord = New-Object TbNative+COORD
        $region = New-Object TbNative+SMALL_RECT
        $region.Left = [int16]0
        $region.Top = [int16]$row
        $region.Right = [int16]($bufCols - 1)
        $region.Bottom = [int16]$end
        if (-not [TbNative]::ReadConsoleOutput($h, $cells, $size, $coord, [ref]$region)) { continue }
        for ($y = 0; $y -lt $hgt; $y++) {
          $all.Add((Read-BufferLine $cells $bufCols $y))
        }
      }
      $relTop = [Math]::Max(0, $winTop - $first)
      $relCursorY = $cursorY - $winTop
      if ($relCursorY -lt 0) { $relCursorY = 0 }
      if ($relCursorY -ge $winRows) { $relCursorY = $winRows - 1 }
      $visible = New-Object System.Collections.Generic.List[string]
      $visEnd = [Math]::Min($all.Count - 1, $relTop + $winRows - 1)
      if ($all.Count -gt 0 -and $relTop -le $visEnd) {
        for ($i = $relTop; $i -le $visEnd; $i++) { $visible.Add($all[$i]) }
      }
      return @{
        cols = $winCols
        rows = $winRows
        cursor_x = $cursorX
        cursor_y = $relCursorY
        window_top = $relTop
        buffer_rows = $bufRows
        truncated = $truncated
        buffer = @($all)
        screen = @($visible)
      }
    } finally { [void][TbNative]::CloseHandle($h) }
  } finally { [void][TbNative]::FreeConsole() }
}

function Write-ConsoleText([int]$ProcId, [string]$Value, [bool]$DoSubmit) {
  [void][TbNative]::FreeConsole()
  if (-not [TbNative]::AttachConsole($ProcId)) { throw "AttachConsole failed" }
  try {
    $h = [TbNative]::CreateFile('CONIN$', [uint32]3221225472, [uint32]3, [IntPtr]::Zero, [uint32]3, [uint32]0, [IntPtr]::Zero)
    if ($h -eq [IntPtr]::Zero -or $h.ToInt64() -eq -1) { throw "CONIN$ open failed" }
    try {
      $chars = @()
      if ($Value) { $chars += $Value.ToCharArray() }
      if ($DoSubmit) { $chars += [char]13 }
      $recs = New-Object TbNative+INPUT_RECORD[] ($chars.Count * 2)
      $i = 0
      foreach ($ch in $chars) {
        $down = New-Object TbNative+INPUT_RECORD
        $down.EventType = 1
        $down.KeyEvent.bKeyDown = 1
        $down.KeyEvent.wRepeatCount = 1
        $down.KeyEvent.UnicodeChar = $ch
        if ([int][char]$ch -eq 13) { $down.KeyEvent.wVirtualKeyCode = 13 }
        $up = $down
        $up.KeyEvent.bKeyDown = 0
        $recs[$i] = $down
        $recs[$i+1] = $up
        $i += 2
      }
      $written = 0
      if (-not [TbNative]::WriteConsoleInput($h, $recs, $recs.Length, [ref]$written)) { throw "WriteConsoleInput failed" }
    } finally { [void][TbNative]::CloseHandle($h) }
  } finally { [void][TbNative]::FreeConsole() }
}

function Get-CodexParents {
  Get-CimInstance Win32_Process | Where-Object {
    $_.Name -match '^(ChatGPT|Codex)\\.exe$' -and (-not $_.CommandLine -or $_.CommandLine -notmatch '--type=')
  }
}

function Test-InteractiveShell($proc) {
  if ($proc.Name -notmatch '^(powershell|pwsh)\\.exe$') { return $false }
  $cmd = if ($proc.CommandLine) { $proc.CommandLine } else { '' }
  if ($cmd -match 'termbridge| -NonInteractive| -EncodedCommand| -Command | -File ') { return $false }
  return $true
}

if ($Action -eq 'write') {
  try {
    Write-ConsoleText -ProcId $TargetPid -Value $Text -DoSubmit ([bool]$Submit)
    @{ ok = $true } | ConvertTo-Json -Compress
  } catch {
    @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  }
  exit 0
}

$parents = @(Get-CodexParents)
if ($parents.Count -eq 0) { '[]'; exit 0 }
$parentIds = @($parents | ForEach-Object { [int]$_.ProcessId })
$all = @(Get-CimInstance Win32_Process)
$shells = @($all | Where-Object { $parentIds -contains [int]$_.ParentProcessId -and (Test-InteractiveShell $_) })
$result = @()
foreach ($shell in $shells) {
  $kids = @($all | Where-Object { [int]$_.ParentProcessId -eq [int]$shell.ProcessId -and $_.Name -notmatch 'conhost' })
  $child = $kids | Select-Object -First 1
  $name = if ($child) { [IO.Path]::GetFileNameWithoutExtension($child.Name) } else { 'powershell' }
  $screen = Read-ConsoleScreen -ProcId ([int]$shell.ProcessId)
  $cwd = Get-ProcessCwd -ProcId ([int]$shell.ProcessId)
  if (-not $cwd -and $child) { $cwd = Get-ProcessCwd -ProcId ([int]$child.ProcessId) }
  $result += [pscustomobject]@{
    pid = [int]$shell.ProcessId
    child_pid = if ($child) { [int]$child.ProcessId } else { $null }
    name = $name.ToLower()
    shell = if ($shell.Name -match 'pwsh') { 'pwsh' } else { 'powershell' }
    cwd = $cwd
    command = if ($shell.CommandLine) { $shell.CommandLine } else { $shell.Name }
    child_name = if ($child) { $child.Name } else { $null }
    cols = if ($screen) { $screen.cols } else { 0 }
    rows = if ($screen) { $screen.rows } else { 0 }
    cursor = @{ x = $(if ($screen) { $screen.cursor_x } else { 0 }); y = $(if ($screen) { $screen.cursor_y } else { 0 }) }
    window_top = if ($screen) { $screen.window_top } else { 0 }
    buffer_rows = if ($screen) { $screen.buffer_rows } else { 0 }
    truncated = if ($screen) { [bool]$screen.truncated } else { $false }
    buffer = if ($screen) { @($screen.buffer) } else { @() }
    screen = if ($screen) { @($screen.screen) } else { @() }
  }
}
$result | ConvertTo-Json -Compress -Depth 6
`.trim();
