import { resultExitCode } from "./result.js";

export function jsonMode(): boolean {
  return process.argv.includes("--json") || !process.stdout.isTTY;
}

type RecordResult = Record<string, unknown>;

function asRecord(value: unknown): RecordResult | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordResult : null;
}

function linesOf(text: unknown, limit: number): string {
  const rows = String(text ?? "").replace(/\s+$/, "").split("\n");
  const kept = rows.length > limit ? rows.slice(rows.length - limit) : rows;
  return kept.join("\n");
}

function humanize(result: unknown): string {
  const record = asRecord(result);
  if (!record) return JSON.stringify(result, null, 2);
  if (record.ok === false) {
    const recovery = Array.isArray(record.recoveries) ? record.recoveries.map(item => {
      const row = asRecord(item);
      return row ? `${row.tool ?? row.action ?? "recover"}${row.suggested_command ? `: ${row.suggested_command}` : ""}` : "";
    }).filter(Boolean) : [];
    return [`${record.code ?? "error"}: ${record.message ?? ""}`, ...recovery].join("\n");
  }
  if (Array.isArray(record.terminals)) {
    const rows = record.terminals.map(item => {
      const row = asRecord(item);
      if (!row) return "";
      return `${String(row.name ?? "").padEnd(16)} ${String(row.status ?? "").padEnd(10)} gen ${String(row.generation ?? "").padEnd(3)} ${row.id ?? ""}\n  ${row.project_root ?? ""}`;
    }).filter(Boolean);
    const others = Array.isArray(record.other_worktrees) && record.other_worktrees.length ? `\n\nOther worktrees: ${record.other_worktrees.length}` : "";
    return (rows.join("\n") || "(no terminals)") + others;
  }
  if (Array.isArray(record.removed)) {
    const removed = record.removed.map(item => {
      const row = asRecord(item);
      return row ? `${row.name}  ${row.id}  ${row.project_root}` : "";
    }).filter(Boolean);
    const failed = Array.isArray(record.failed) ? record.failed.length : 0;
    return [`removed ${removed.length}`, ...removed, failed ? `failed ${failed}` : ""].filter(Boolean).join("\n");
  }
  const terminal = asRecord(record.terminal);
  if (terminal && "recent_output_plain" in record) {
    const head = `${terminal.name}  ${terminal.status}  gen ${terminal.generation}\n${terminal.id}\n${terminal.project_root ?? ""}`;
    const recent = linesOf(record.recent_output_plain, 30);
    return recent ? `${head}\n\n${recent}` : head;
  }
  if (Array.isArray(record.findings)) {
    const findings = record.findings.map(item => {
      const row = asRecord(item);
      return row ? `${row.ok ? "ok " : "FAIL"}  ${row.id}  ${row.message}` : "";
    }).filter(Boolean);
    const warnings = record.findings.some(item => asRecord(item)?.ok === false);
    const status = record.ok ? (warnings ? "healthy, with warnings" : "healthy") : `unhealthy  ${record.code ?? ""}`;
    return [status, ...(record.ok && !warnings ? [] : [String(record.message ?? "")]), ...findings].join("\n");
  }
  if (typeof record.cursor === "string" && typeof record.message === "string") {
    return `${record.message}\ncursor ${record.cursor}`;
  }
  if (typeof record.message === "string" && Object.keys(record).every(key => ["ok", "code", "message", "exit_code", "force", "status"].includes(key))) {
    return String(record.message);
  }
  return JSON.stringify(result, null, 2);
}

export function writeResult(result: unknown, inspect = false): void {
  const text = jsonMode() ? JSON.stringify(result, null, 2) : humanize(result);
  process.stdout.write(`${text}\n`);
  process.exitCode = resultExitCode(result, inspect);
}
