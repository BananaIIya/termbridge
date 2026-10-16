import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { DaemonClient } from "../../packages/ipc-client/index.js";
import { escapeHtml, type ActivityEvent, type CommandRun } from "../../packages/command-runs/index.js";
import { atomicWriteFileSync } from "../../packages/fs-safe/index.js";
import { resultExitCode } from "./result.js";
import { reviewAndTrust } from "./task-trust.js";

const option = (flag: string, fallback?: string): string | undefined => { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : fallback; };
const flag = (name: string) => process.argv.includes(name);
const print = (result: unknown) => { process.stdout.write(JSON.stringify(result, null, 2) + "\n"); process.exitCode = resultExitCode(result); };
const required = (name: string) => { const value = option(name); if (!value) throw new Error(`${name} is required`); return value; };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

export async function runExtensionCommand(client: DaemonClient, command: string, sub: string | undefined, project: string): Promise<boolean> {
  const common = { project_root: project };
  if (command === "run") {
    const operation = option("--operation-id") ?? randomUUID();
    const target = await resolveRunTarget(client, project);
    const result = await client.request<{ run?: CommandRun }>("terminal.run", { ...common, id: target.id, generation: target.generation, command: required("--command"), operation_id: operation }, 15000);
    // Expose the identity even when the transport response was lost.
    if (!result.ok || !result.run || !flag("--wait")) print({ ...result, operation_id: operation });
    else await waitForRun(client, result.run.run_id, project);
    return true;
  }
  if (command === "wait-run" || command === "run-status") {
    await waitForRun(client, option("--run-id") || sub || required("--run-id"), project, command === "run-status" ? 0 : undefined);
    return true;
  }
  if (command === "runs") {
    print(await client.request("terminal.runs", { ...common, id: option("--id"), generation: option("--generation") ? Number(option("--generation")) : undefined, limit: Number(option("--limit", "50")) }));
    return true;
  }
  if (command === "events") { await events(client, project); return true; }
  if (command === "diagnostics") {
    const result = await client.request("terminal.diagnostics", { ...common, bundle: flag("--bundle") || Boolean(option("--output")) }, 15000);
    if (result.ok && option("--output")) { const file = writeArtifact(required("--output"), JSON.stringify(result, null, 2) + "\n"); print({ ok: true, path: file, redacted: true }); }
    else print(result);
    return true;
  }
  if (command === "history") {
    const id = required("--id");
    if (!sub || sub.startsWith("--") || sub === "list") print(await client.request("terminal.history", { ...common, id }));
    else if (sub === "read" || sub === "search") print(await client.request(sub === "read" ? "terminal.history_read" : "terminal.history_search", { ...common, id, generation: option("--generation") ? Number(option("--generation")) : undefined, cursor: option("--cursor"), query: option("--query"), regex: flag("--regex"), format: option("--format", "plain"), max_bytes: Number(option("--max-bytes", "32768")) }));
    else if (sub === "export") await exportHistory(client, project, id, Number(required("--generation")), required("--output"), option("--format", "plain")!);
    else throw new Error("history supports list, read, search and export");
    return true;
  }
  if (command === "tasks") {
    if (sub === "trust") {
      const result = await client.request<{ plan?: { project_root: string; file: string; digest: string } }>("tasks.plan", common);
      if (!result.ok || !result.plan) { print(result); return true; }
      if (!await reviewAndTrust(result.plan)) process.exitCode = 1;
    } else if (sub === "plan" || sub === "start") {
      const operation = sub === "start" ? option("--operation-id") ?? randomUUID() : undefined;
      const params = { ...common, group: option("--group"), tasks: option("--tasks")?.split(","), operation_id: operation };
      let result = await client.request<{ group?: { group_id: string }; code?: string; file?: string; digest?: string }>(`tasks.${sub}`, params);
      // Starting from your own terminal is the moment to review an untrusted file.
      if (sub === "start" && result.code === "AUTH_SCOPE_DENIED" && result.digest && process.stdin.isTTY && process.stdout.isTTY) {
        const plan = await client.request<{ plan?: { project_root: string; file: string; digest: string } }>("tasks.plan", common);
        if (plan.ok && plan.plan && await reviewAndTrust(plan.plan)) result = await client.request(`tasks.${sub}`, params);
      }
      if (result.ok && result.group && flag("--wait")) await waitForGroup(client, project, result.group.group_id);
      else print({ ...result, ...(operation ? { operation_id: operation } : {}) });
    } else if (sub === "stop") print(await client.request("tasks.stop", { ...common, group_id: required("--group-id") }, 120000));
    else if (sub === "status" || !sub) print(await client.request("tasks.status", { ...common, group_id: option("--group-id") }));
    else throw new Error("tasks supports plan, trust, start, status and stop");
    return true;
  }
  return false;
}

async function resolveRunTarget(client: DaemonClient, project: string): Promise<{ id: string; generation: number }> {
  const id = option("--id");
  const name = option("--name");
  const generationText = option("--generation");
  if (!id && !name) throw new Error("--id or --name is required");
  const supplied = generationText ? Number(generationText) : undefined;
  if (id && supplied && Number.isInteger(supplied) && supplied >= 1) return { id, generation: supplied };
  const inspected = await client.request<{ message?: string; terminal?: { id?: string; generation?: number } }>("terminal.inspect", { project_root: project, id, name });
  const terminal = inspected.terminal;
  if (!terminal?.id || !terminal.generation) throw new Error(inspected.message || "terminal not found");
  const generation = supplied ?? terminal.generation;
  if (!Number.isInteger(generation) || generation < 1) throw new Error("--generation must be a positive integer");
  return { id: terminal.id, generation };
}

async function waitForRun(client: DaemonClient, runId: string, project: string, override?: number) {
  const timeout = override ?? Number(option("--timeout", "30000"));
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("--timeout must be a non-negative number of milliseconds");
  const result = await client.request<{ run?: CommandRun; finished?: boolean }>("terminal.wait_run", { project_root: project, run_id: runId, timeout_ms: Math.min(30000, timeout) }, Math.min(30000, timeout) + 5000);
  print(result);
  if (result.ok && result.finished) process.exitCode = result.run?.status === "COMPLETED" && result.run.exit_code === 0 ? 0 : 1;
  else if (result.ok && override !== 0) process.exitCode = 2;
}

async function waitForGroup(client: DaemonClient, project: string, id: string) {
  const timeout = Number(option("--timeout", "30000"));
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid --timeout");
  const deadline = Date.now() + timeout;
  do {
    const result = await client.request<{ group?: { status: string } }>("tasks.status", { project_root: project, group_id: id });
    const status = result.group?.status;
    if (!result.ok || status !== "STARTING" || Date.now() >= deadline) {
      print(result);
      if (result.ok && status === "STARTING") process.exitCode = 2;
      if (["FAILED", "NEEDS_ATTENTION"].includes(status ?? "")) process.exitCode = 1;
      return;
    }
    await sleep(200);
  } while (true);
}

function writeArtifact(target: string, content: string): string {
  const file = path.resolve(target);
  fs.writeFileSync(file, content, { flag: flag("--force") ? "w" : "wx", mode: 0o600 });
  return file;
}

async function exportHistory(client: DaemonClient, project: string, id: string, generation: number, destination: string, format: string) {
  if (format !== "plain" && format !== "html") throw new Error("Export format must be plain or html");
  const target = path.resolve(destination), partial = target + `.partial-${randomUUID()}`;
  if (!flag("--force") && fs.existsSync(target)) throw new Error("Output already exists; choose another path or pass --force");
  const maxBytes = Number(option("--max-bytes", String(50 * 1024 * 1024)));
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Invalid --max-bytes");
  const fd = fs.openSync(partial, "wx", 0o600);
  let cursor: string | undefined, bytes = 0, gaps = 0;
  try {
    if (format === "html") fs.writeSync(fd, '<!doctype html><meta charset="utf-8"><title>TermBridge history</title><style>body{background:#111;color:#eee;font:14px/1.5 monospace;padding:24px}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><pre>');
    do {
      const page = await client.request<{ content?: string; next_cursor?: string; gap?: boolean; done?: boolean }>("terminal.history_read", { project_root: project, id, generation, cursor, max_bytes: 1024 * 1024, max_lines: 5000, format: "plain" });
      if (!page.ok) throw new Error(page.message);
      let text = page.content ?? "";
      if (page.gap) { gaps++; text = "\n[TermBridge: retained output has a gap]\n" + text; }
      bytes += Buffer.byteLength(text);
      if (bytes > maxBytes) throw new Error("Export exceeds --max-bytes; increase the explicit limit to continue");
      fs.writeSync(fd, format === "html" ? escapeHtml(text) : text);
      if (page.done) break;
      if (!page.next_cursor || page.next_cursor === cursor) throw new Error("History cursor did not advance");
      cursor = page.next_cursor;
    } while (true);
    if (format === "html") fs.writeSync(fd, "</pre>");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    if (flag("--force")) fs.renameSync(partial, target);
    else { fs.linkSync(partial, target); fs.unlinkSync(partial); }
    print({ ok: true, path: target, bytes, gaps, generation, format });
  } catch (error) {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    fs.rmSync(partial, { force: true });
    throw error;
  }
}

async function events(client: DaemonClient, project: string) {
  const cursorFile = option("--cursor-file"), watch = flag("--watch");
  let cursor = option("--cursor");
  if (!cursor && cursorFile && fs.existsSync(cursorFile)) cursor = JSON.parse(fs.readFileSync(cursorFile, "utf8")).cursor;
  let stopped = false;
  const stop = () => { stopped = true; client.close(); };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    do {
      const result = await client.request<{ events?: ActivityEvent[]; next_cursor?: string; gap?: boolean }>("terminal.events", { project_root: project, cursor, from_now: watch && !cursor && !flag("--from-start"), timeout_ms: watch ? 25000 : 0, limit: Number(option("--limit", "100")) }, 30000);
      if (stopped) break;
      if (!result.ok) { print(result); break; }
      if (!watch) print(result);
      else {
        if (result.gap) process.stderr.write("Some retained events expired; continuing at the available cursor.\n");
        for (const event of result.events ?? []) {
          process.stdout.write(JSON.stringify(event) + "\n");
          if (flag("--notify") && ["run.completed", "run.interrupted", "terminal.lost", "storage.degraded", "tasks.ready", "tasks.failed"].includes(event.kind)) notify(event);
        }
      }
      cursor = result.next_cursor;
      if (cursorFile && cursor) atomicWriteFileSync(path.resolve(cursorFile), JSON.stringify({ cursor }) + "\n", { keepMode: true });
    } while (watch && !stopped);
  } finally { process.off("SIGINT", stop); process.off("SIGTERM", stop); }
}

function notify(event: ActivityEvent): void {
  const text = `${event.kind}: ${event.terminal_id ?? event.data.group_id ?? ""}${event.data.exit_code != null ? ` (exit ${event.data.exit_code})` : ""}`;
  let executable: string, args: string[];
  if (process.platform === "darwin") { executable = "/usr/bin/osascript"; args = ["-e", `display notification ${JSON.stringify(text)} with title "TermBridge"`]; }
  else if (process.platform === "win32") {
    executable = "powershell.exe";
    const script = `Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; $n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(3000, 'TermBridge', '${text.replace(/'/g, "''")}', [System.Windows.Forms.ToolTipIcon]::Info); Start-Sleep -Seconds 4; $n.Dispose()`;
    args = ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
  } else return;
  const child = spawn(executable, args, { stdio: "ignore", windowsHide: true });
  child.on("error", () => process.stderr.write("Local notification could not be delivered.\n")); child.unref();
}

export const EXTENSIONS_HELP = `
  termbridge run (--id ID|--name NAME) [--generation N] --command CMD [--operation-id KEY] [--wait]
  termbridge wait-run --run-id ID [--timeout 30000]
  termbridge run-status --run-id ID
  termbridge runs [--id ID] [--generation N]
  termbridge tasks trust   review .termbridge.json yourself; start refuses an unreviewed file
  termbridge tasks plan|start [--group NAME|--tasks a,b] [--operation-id KEY] [--wait]
  termbridge tasks status [--group-id ID]
  termbridge tasks stop --group-id ID
  termbridge events [--cursor CURSOR] [--watch] [--cursor-file FILE] [--notify]
  termbridge diagnostics --live|--bundle [--output FILE]
  termbridge history list --id ID
  termbridge history read|search --id ID --generation N [--query TEXT]
  termbridge history export --id ID --generation N --output FILE [--format plain|html]
`;
