import fs from "node:fs";
import path from "node:path";

import { execFileHidden, normalizePath, processExists, stateRoot } from "../security/index.js";
import { TerminalStatus, type ScreenSnapshot, type TerminalSummary } from "../protocol/index.js";

export const NATIVE_ID_PREFIX = "native-";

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
  screen_text: string;
};

const CACHE_MS = 1200;
let cache: { at: number; value: NativeTerminal[] } | null = null;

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
    scrollback: [],
    version: screenSeq(native.screen_text)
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

function nativeDiscoveryEnabled(): boolean {
  if (process.env.TERMBRIDGE_DISABLE_NATIVE === "1") return false;
  if (process.env.NODE_TEST_CONTEXT) return false;
  if (process.execArgv.some((arg) => arg.includes("--test"))) return false;
  return process.platform === "win32";
}

function snapshotNatives(refresh = false): NativeTerminal[] {
  if (!nativeDiscoveryEnabled()) return [];
  if (!refresh && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const raw = runHelper(["-Action", "snapshot"]);
  let rows: NativeTerminal[] = [];
  try {
    const parsed = JSON.parse(raw) as Array<Partial<NativeTerminal> & { pid?: number; screen?: string[] }>;
    if (Array.isArray(parsed)) {
      rows = parsed
        .map(normalizeRow)
        .filter((item): item is NativeTerminal => Boolean(item));
    }
  } catch {
    rows = [];
  }
  cache = { at: Date.now(), value: rows };
  return rows;
}

function normalizeRow(row: Partial<NativeTerminal> & { pid?: number; screen?: string[] }): NativeTerminal | null {
  const pid = Number(row.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const screen = Array.isArray(row.screen) ? row.screen.map((line) => String(line ?? "")) : [];
  const screenText = screen.join("\n");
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
    rows: Number(row.rows) || 0,
    cursor: row.cursor ?? { x: 0, y: 0 },
    screen,
    screen_text: screenText
  };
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

function runHelper(args: string[]): string {
  if (process.platform !== "win32") return "[]";
  const file = helperPath();
  try {
    return execFileHidden("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file, ...args], {
      timeout: 12_000,
      windowsHide: true
    }).trim();
  } catch {
    return "[]";
  }
}

function helperPath(): string {
  const dir = path.join(stateRoot(), "bin");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "termbridge-native-console.ps1");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== HELPER_SCRIPT) {
      fs.writeFileSync(file, HELPER_SCRIPT, "utf8");
    }
  } catch {
    // best effort
  }
  return file;
}

const HELPER_SCRIPT = `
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

function Read-ConsoleScreen([int]$ProcId) {
  [void][TbNative]::FreeConsole()
  if (-not [TbNative]::AttachConsole($ProcId)) { return $null }
  try {
    $h = [TbNative]::CreateFile('CONOUT$', [uint32]3221225472, [uint32]3, [IntPtr]::Zero, [uint32]3, [uint32]0, [IntPtr]::Zero)
    if ($h -eq [IntPtr]::Zero -or $h.ToInt64() -eq -1) { return $null }
    try {
      $info = New-Object TbNative+INFO
      if (-not [TbNative]::GetConsoleScreenBufferInfo($h, [ref]$info)) { return $null }
      $cols = [Math]::Max(1, [int]($info.srWindow.Right - $info.srWindow.Left + 1))
      $rows = [Math]::Max(1, [int]($info.srWindow.Bottom - $info.srWindow.Top + 1))
      $buffer = New-Object TbNative+CHAR_INFO[] ($cols * $rows)
      $size = New-Object TbNative+COORD
      $size.X = [int16]$cols
      $size.Y = [int16]$rows
      $coord = New-Object TbNative+COORD
      $region = New-Object TbNative+SMALL_RECT
      $region.Left = $info.srWindow.Left
      $region.Top = $info.srWindow.Top
      $region.Right = $info.srWindow.Right
      $region.Bottom = $info.srWindow.Bottom
      if (-not [TbNative]::ReadConsoleOutput($h, $buffer, $size, $coord, [ref]$region)) { return $null }
      $lines = New-Object System.Collections.Generic.List[string]
      for ($y = 0; $y -lt $rows; $y++) {
        $sb = New-Object System.Text.StringBuilder
        for ($x = 0; $x -lt $cols; $x++) {
          $ch = $buffer[($y * $cols) + $x].UnicodeChar
          if ([int][char]$ch -eq 0) { $ch = ' ' }
          [void]$sb.Append($ch)
          if ([TbNative]::IsWide($ch) -and ($x + 1) -lt $cols) {
            $next = $buffer[($y * $cols) + $x + 1].UnicodeChar
            if ($next -eq $ch -or [int][char]$next -eq 0 -or $next -eq ' ') { $x++ }
          }
        }
        $lines.Add($sb.ToString().TrimEnd())
      }
      return @{
        cols = $cols
        rows = $rows
        cursor_x = [int]$info.dwCursorPosition.X
        cursor_y = [int]$info.dwCursorPosition.Y
        screen = $lines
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
    screen = if ($screen) { @($screen.screen) } else { @() }
  }
}
$result | ConvertTo-Json -Compress -Depth 6
`.trim();
