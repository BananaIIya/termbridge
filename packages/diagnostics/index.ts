import fs from "node:fs";
import path from "node:path";

import { ensureStateDirs } from "../fs-safe/index.js";
import { stateRoot } from "../state-paths/index.js";

/**
 * Append-only record of events that are too rare to catch by running the suite
 * on purpose, and too infrequent to justify keeping a reproduction harness
 * around. The daemon runs for days at a time, so this accumulates the evidence a
 * one-in-thirty fault never gives up in a single sitting.
 *
 * Three rules keep it something a long-lived daemon can carry:
 *
 * - It never fails a caller. Every entry point swallows its own errors; losing a
 *   diagnostic is always better than breaking the operation being diagnosed.
 * - It is bounded. Rotation at MAX_BYTES keeps GENERATIONS older files, so the
 *   set never exceeds (GENERATIONS + 1) * MAX_BYTES (16 MB).
 * - It records state, never terminal content. Pids, process groups, counts and
 *   flags only. Command text and program output belong to the user and stay in
 *   the terminal's own log, which retention already governs.
 */
export type DiagnosticRecord = {
  at: number;
  kind: string;
} & Record<string, unknown>;

// Same bounds and marker as native/common/src/diag.rs.
const MAX_BYTES = 4 * 1024 * 1024;
const GENERATIONS = 3;
export const VERBOSE_MARKER = "diagnostics-verbose";

/** An off switch that needs no rebuild, for a user who wants nothing recorded
 *  and for A/B runs that have to rule the recorder out as a cause. */
export function diagnosticsEnabled(): boolean {
  return process.env.TERMBRIDGE_DIAGNOSTICS !== "off";
}

export function diagnosticsPath(): string {
  // An override lets a test, or a run being watched deliberately, collect into a
  // file of its own instead of the daemon's.
  return process.env.TERMBRIDGE_DIAGNOSTICS_FILE || path.join(stateRoot(), "diagnostics.jsonl");
}

function rotate(file: string): void {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < MAX_BYTES) return;
    fs.rmSync(`${file}.${GENERATIONS}`, { force: true });
    for (let n = GENERATIONS - 1; n >= 1; n -= 1) {
      try { fs.renameSync(`${file}.${n}`, `${file}.${n + 1}`); } catch { /* missing generation */ }
    }
    fs.renameSync(file, `${file}.1`);
  } catch {
    // ignore
  }
}

export function verboseMarkerPath(): string {
  return path.join(stateRoot(), VERBOSE_MARKER);
}

let verboseCache: { at: number; value: boolean } | null = null;

/**
 * Verbose adds one record per call (method, result code, duration; never
 * parameters or text). On with TERMBRIDGE_DIAGNOSTICS=verbose, or while the
 * marker file exists (`termbridge diagnostics verbose on`); re-checked every 2 s.
 */
export function diagnosticsVerbose(now = Date.now()): boolean {
  if (!diagnosticsEnabled()) return false;
  if (process.env.TERMBRIDGE_DIAGNOSTICS === "verbose") return true;
  if (verboseCache && now - verboseCache.at < 2000) return verboseCache.value;
  let value = false;
  try { value = fs.existsSync(verboseMarkerPath()); } catch { /* treat as off */ }
  verboseCache = { at: now, value };
  return value;
}

export function setDiagnosticsVerbose(on: boolean): void {
  if (on) {
    ensureStateDirs();
    fs.writeFileSync(verboseMarkerPath(), "", { mode: 0o600 });
  } else {
    fs.rmSync(verboseMarkerPath(), { force: true });
  }
  verboseCache = null;
}

/** Results a client sees all the time; recorded only in verbose mode. */
const ROUTINE_CODES = new Set(["NO_OUTPUT_YET", "WAIT_TIMEOUT", "NO_MANAGED_TERMINAL"]);

/**
 * One call's outcome: every call when verbose, otherwise only failures that are
 * not routine, throttled per method and code. Never parameters or text.
 */
export function recordCall(kind: string, method: string, ok: boolean, code: string, ms: number): void {
  const data = { method, ok, code, ms };
  if (diagnosticsVerbose()) recordDiagnostic(kind, data);
  else if (!ok && !ROUTINE_CODES.has(code)) recordThrottled(`${kind}:${method}:${code}`, 10_000, kind, data);
}

/** Best effort by design: a diagnostic must never break what it observes. */
let overrideDirEnsured = false;

export function recordDiagnostic(kind: string, data: Record<string, unknown> = {}): void {
  if (!diagnosticsEnabled()) return;
  try {
    const file = diagnosticsPath();
    if (process.env.TERMBRIDGE_DIAGNOSTICS_FILE) {
      // A collection file is the caller's to bound. Rotating it would drop the
      // very events a multi-hour isolated run is trying to keep.
      if (!overrideDirEnsured) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        overrideDirEnsured = true;
      }
    } else {
      ensureStateDirs();
      rotate(file);
    }
    fs.appendFileSync(file, `${JSON.stringify({ at: Date.now(), kind, ...data })}\n`, { mode: 0o600 });
  } catch {
    // ignore
  }
}

/**
 * A fault that repeats every few milliseconds must not be able to spend the
 * whole budget in one burst -- and a hundred identical lines say nothing the
 * first one did not. `key` identifies the recurrence, not the record.
 */
const lastRecordedAt = new Map<string, number>();

export function recordThrottled(
  key: string,
  minIntervalMs: number,
  kind: string,
  data: Record<string, unknown> = {}
): void {
  const now = Date.now();
  const previous = lastRecordedAt.get(key);
  if (previous !== undefined && now - previous < minIntervalMs) return;
  // Keys are per terminal and per fault, so this only grows with terminals seen.
  if (lastRecordedAt.size > 256) lastRecordedAt.clear();
  lastRecordedAt.set(key, now);
  recordDiagnostic(kind, data);
}

/**
 * A fault class, never the error text. A message can carry a path, a command
 * fragment or a name; the classification carries the fault and nothing else.
 * The full text still goes to the daemon and worker logs, which is where the
 * detail belongs once this record says which run to look at.
 */
export function classifyError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,31}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/timed? ?out|timeout/i.test(message)) return "timeout";
  if (/generation mismatch/i.test(message)) return "generation_mismatch";
  if (/pid mismatch/i.test(message)) return "pid_mismatch";
  if (/refused/i.test(message)) return "refused";
  if (/closed|EPIPE|disconnect|socket hang up/i.test(message)) return "closed";
  if (/no such file|not found|ENOENT/i.test(message)) return "not_found";
  if (/permission|EACCES|EPERM/i.test(message)) return "denied";
  if (error instanceof Error && error.name && error.name !== "Error") return error.name;
  return "other";
}

/** Newest last, oldest first, across the rotated generation too. */
export function readDiagnostics(options: { limit?: number; kind?: string } = {}): DiagnosticRecord[] {
  const rows: DiagnosticRecord[] = [];
  const files = [...Array.from({ length: GENERATIONS }, (_, index) => `${diagnosticsPath()}.${GENERATIONS - index}`), diagnosticsPath()];
  for (const file of files) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as DiagnosticRecord;
        if (options.kind && parsed.kind !== options.kind) continue;
        rows.push(parsed);
      } catch {
        // a torn final line after a crash; skip it
      }
    }
  }
  return options.limit && options.limit > 0 ? rows.slice(-options.limit) : rows;
}

/** Counts per kind and per outcome, which is what a long accumulation is for. */
export function summarizeDiagnostics(rows: DiagnosticRecord[] = readDiagnostics()): {
  total: number;
  since: number | null;
  kinds: Record<string, number>;
  outcomes: Record<string, number>;
} {
  const kinds: Record<string, number> = {};
  const outcomes: Record<string, number> = {};
  for (const row of rows) {
    kinds[row.kind] = (kinds[row.kind] ?? 0) + 1;
    const outcome = typeof row.outcome === "string" ? `${row.kind}:${row.outcome}` : null;
    if (outcome) outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
  }
  return { total: rows.length, since: rows[0]?.at ?? null, kinds, outcomes };
}
