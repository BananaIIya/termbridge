#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { DaemonClient, daemonEnvironment, startDaemonAndWait } from "../../packages/ipc-client/index.js";
import { daemonLaunch } from "../../packages/entrypoints/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import { pidPath, stateRoot } from "../../packages/state-paths/index.js";
import { processExists, processMatchesStartStrict } from "../../packages/process-control/index.js";
import { readPidFile } from "../../packages/fs-safe/index.js";
import { runAttach } from "./attach.js";
import { confirmClaimCommand } from "./claim-confirm.js";
import { CODEX_CLI_HELP, runCodexCommand } from "./codex.js";
import { agentsSnippet, assertPurgeableStateRoot, runInstall, runUninstall, validatePluginLayout } from "./install.js";
import { stopForUninstall } from "./uninstall-cleanup.js";
import { runUi } from "./ui.js";
import { runExtensionCommand, EXTENSIONS_HELP } from "./extensions.js";
import { writeResult } from "./format.js";

function arg(flag: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

function has(flag: string): boolean {
  return process.argv.includes(flag);
}

function printResult(result: unknown, inspect = false): void {
  writeResult(result, inspect);
}

function wantsHelp(argv: string[]): boolean {
  return argv.includes("--help") || argv.includes("-h");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [cmd, sub] = argv;
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }
  if (wantsHelp(argv)) {
    printCommandHelp(cmd, sub);
    return;
  }
  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    process.stdout.write(`${PRODUCT_VERSION}\n`);
    return;
  }
  if (cmd === "codex") {
    await runCodexCommand(process.argv.slice(3));
    return;
  }
  if (cmd === "install") {
    const result = runInstall({ grok: has("--grok") });
    const client = new DaemonClient();
    try {
      await startDaemonAndWait(client, 10000);
    } catch (error) {
      process.stderr.write(`daemon start warning: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      client.close();
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    process.stdout.write("\nAdd this to AGENTS.md if you want project-local routing:\n\n");
    process.stdout.write(agentsSnippet());
    process.stdout.write(`\nAdd ${result.binDir} to PATH to use termbridge / termbridge-mcp / termbridged.\n`);
    // Install finished, but something (such as launchd refusing the agent)
    // needs the user's attention: say it last, where it is seen.
    if (typeof result.warning === "string" && result.warning) process.stderr.write(`\nwarning: ${result.warning}\n`);
    return;
  }
  if (cmd === "uninstall") {
    // Refuse a bad --purge target before any terminal is stopped.
    if (has("--purge") && fs.existsSync(stateRoot())) assertPurgeableStateRoot(stateRoot());
    try {
      await stopForUninstall({ force: has("--force") });
    } catch (error) {
      process.exitCode = 1;
      process.stdout.write(`uninstall stop failed (${error instanceof Error ? error.message : String(error)}); use --force to continue\n`);
      return;
    }
    const result = runUninstall({ purge: has("--purge") });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return;
  }
  if (cmd === "diagnostics" && sub === "verbose") {
    // A file under the state root; the daemon and MCP servers notice within 2 s.
    const { diagnosticsVerbose, setDiagnosticsVerbose, verboseMarkerPath } = await import("../../packages/diagnostics/index.js");
    const choice = process.argv[process.argv.indexOf("verbose") + 1];
    if (choice === "on" || choice === "off") setDiagnosticsVerbose(choice === "on");
    else if (choice !== undefined && !choice.startsWith("--")) throw new Error("diagnostics verbose takes on or off");
    printResult({ ok: true, verbose: diagnosticsVerbose(), marker: verboseMarkerPath(), env_override: process.env.TERMBRIDGE_DIAGNOSTICS ?? null });
    return;
  }
  if (cmd === "diagnostics" && sub === "log") {
    // Reading the record must never start a daemon; it is a file on disk.
    const { readDiagnostics, summarizeDiagnostics, diagnosticsPath } = await import("../../packages/diagnostics/index.js");
    const rows = readDiagnostics({ kind: arg("--kind"), limit: Number(arg("--limit", "0")) || undefined });
    printResult(has("--summary")
      ? { ok: true, file: diagnosticsPath(), ...summarizeDiagnostics(rows) }
      : { ok: true, file: diagnosticsPath(), records: rows });
    return;
  }
  if (cmd === "plugin" && sub === "validate") {
    const errors = validatePluginLayout();
    if (errors.length) {
      process.stdout.write(`${JSON.stringify({ ok: false, errors }, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }
    process.stdout.write(`${JSON.stringify({ ok: true, errors: [] }, null, 2)}\n`);
    return;
  }
  if (cmd === "daemon" && sub === "start") {
    if (has("--foreground")) {
      const { executable, args } = daemonLaunch();
      const child = spawn(executable, args, { stdio: "inherit", env: daemonEnvironment(process.env) });
      process.exitCode = await new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
      return;
    }
    const client = new DaemonClient();
    try {
      await startDaemonAndWait(client, 10000);
      const health = await client.request("health");
      process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
    } finally {
      client.close();
    }
    return;
  }
  if (cmd === "daemon" && sub === "stop") {
    if (has("--force")) {
      const pid = readPidFile();
      if (pid && processExists(pid.pid)) {
        // The pid may have been reused by an unrelated process since the daemon
        // died. Fail closed: an unknown or unreadable start time is not enough
        // to authorize a kill (processMatchesStart is intentionally fail-open
        // for liveness / reconnect only).
        if (processMatchesStartStrict(pid.pid, pid.startedAt, { fresh: true })) {
          process.kill(pid.pid);
          process.stdout.write(`killed ${pid.pid}\n`);
        } else {
          process.stdout.write(
            `pid file identity could not be verified (pid ${pid.pid}); not killing. Removed the pid file.\n`
          );
          try {
            fs.rmSync(pidPath(), { force: true });
          } catch {
            // ignore
          }
        }
      } else {
        process.stdout.write("daemon was not running\n");
      }
      return;
    }
    const client = new DaemonClient();
    try {
      const result = await client.request("daemon.shutdown", {}, 5000);
      printResult(result);
    } catch (error) {
      process.exitCode = 1;
      process.stdout.write(`daemon did not answer shutdown (${error instanceof Error ? error.message : String(error)}); use --force to kill by pid\n`);
    } finally {
      client.close();
    }
    return;
  }

  const client = new DaemonClient();
  try {
    await runClientCommand(client, cmd, sub);
  } finally {
    client.close();
  }
}

async function runClientCommand(client: DaemonClient, cmd: string, sub?: string): Promise<void> {
  await client.ensureDaemon();
  const project = path.resolve(arg("--project", process.cwd())!);
  if (await runExtensionCommand(client, cmd, sub, project)) return;

  if (cmd === "doctor") {
    const result = await client.request("terminal.doctor", { project_root: project });
    printResult(result);
    return;
  }
  if (cmd === "list") {
    const result = await client.request("terminal.list", { project_root: project, all: has("--all") });
    printResult(result);
    return;
  }
  if (cmd === "prune") {
    const result = await client.request("terminal.prune", { project_root: project, all: has("--all"), keep_logs: has("--keep-logs") });
    printResult(result);
    return;
  }
  if (cmd === "create") {
    const name = arg("--name");
    if (!name) throw new Error("--name is required");
    const result = await client.request("terminal.create", {
      name,
      project_root: project,
      cwd: path.resolve(arg("--cwd", project)!),
      command: arg("--command"),
      // Omitted leaves an existing terminal's assertion untouched.
      keep_awake: has("--keep-awake") ? true : has("--no-keep-awake") ? false : undefined
    });
    printResult(result);
    return;
  }
  if (cmd === "inspect") {
    const result = await client.request("terminal.inspect", {
      project_root: project,
      id: arg("--id") || (sub && !sub.startsWith("--") ? sub : undefined),
      name: arg("--name")
    });
    printResult(result, true);
    return;
  }
  if (cmd === "read") {
    const cursor = arg("--cursor");
    if (!cursor) throw new Error("--cursor is required");
    const result = await client.request("terminal.read", {
      cursor,
      format: arg("--format", "plain"),
      project_root: project
    });
    printResult(result);
    return;
  }
  if (cmd === "send") {
    const text = arg("--text");
    if (!text) throw new Error("send requires --text");
    const target = await resolveWriteTarget(client, project, sub);
    const result = await client.request("terminal.send", {
      id: target.id,
      generation: target.generation,
      text,
      submit: !has("--no-submit"),
      project_root: project
    });
    printResult(result);
    return;
  }
  if (cmd === "stop") {
    const target = await resolveWriteTarget(client, project, sub);
    const result = await client.request("terminal.stop", {
      id: target.id,
      generation: target.generation,
      force: has("--force"),
      project_root: project
    });
    printResult(result);
    return;
  }
  if (cmd === "delete") {
    const target = await resolveWriteTarget(client, project, sub);
    const result = await client.request("terminal.delete", {
      id: target.id, generation: target.generation, keep_logs: has("--keep-logs"), project_root: project
    });
    printResult(result);
    return;
  }
  if (cmd === "audit") {
    const result = await client.request("audit.list", { limit: Number(arg("--limit", "50")) });
    printResult(result);
    return;
  }
  if (cmd === "wait") {
    const timeout = Number(arg("--timeout", "5000"));
    const result = await client.request(
      "terminal.wait",
      {
        project_root: project,
        id: arg("--id") || (sub && !sub.startsWith("--") ? sub : undefined),
        name: arg("--name"),
        cursor: arg("--cursor"),
        pattern: arg("--pattern"),
        regex: has("--regex"),
        timeout_ms: timeout,
        exit: has("--exit")
      },
      Math.max(timeout + 5000, 20000)
    );
    printResult(result);
    return;
  }
  if (cmd === "search") {
    const query = arg("--query") || arg("--pattern");
    if (!query) throw new Error("search requires --query");
    const result = await client.request("terminal.search", {
      project_root: project,
      id: arg("--id"),
      name: arg("--name"),
      query,
      regex: has("--regex"),
      max_hits: arg("--max") ? Number(arg("--max")) : undefined
    });
    printResult(result);
    return;
  }
  if (cmd === "lease") {
    const id = arg("--id") || sub;
    const generation = Number(arg("--generation"));
    if (!id) throw new Error("lease requires --id");
    if (!has("--release") && !generation) throw new Error("lease requires --generation unless --release");
    const result = await client.request("terminal.lease", {
      id,
      generation,
      release: has("--release"),
      ttl_ms: arg("--ttl") ? Number(arg("--ttl")) : undefined,
      project_root: project
    });
    printResult(result);
    return;
  }
  if (cmd === "claim-prepare") {
    const name = arg("--name");
    if (!name) throw new Error("claim-prepare requires --name");
    const result = await client.request("terminal.claim_prepare", {
      name,
      project_root: project,
      cwd: path.resolve(arg("--cwd", project)!),
      command: arg("--command")
    });
    printResult(result);
    return;
  }
  if (cmd === "claim") {
    const token = arg("--token") || (sub && !sub.startsWith("--") ? sub : undefined);
    if (!token) throw new Error("claim requires --token");
    const claimCommand = arg("--command");
    if (claimCommand && !await confirmClaimCommand(claimCommand, process.cwd())) {
      process.exitCode = 1;
      return;
    }
    const result = await client.request<{ terminal?: { id: string; generation: number } }>(
      "terminal.claim_complete",
      {
        token,
        command: claimCommand,
        cwd: process.cwd(),
        cols: process.stdout.columns || undefined,
        rows: process.stdout.rows || undefined
      },
      35000
    );
    if (!result.ok || !result.terminal) {
      printResult(result);
      process.exitCode = 1;
      return;
    }
    if (has("--no-attach") || !process.stdin.isTTY || !process.stdout.isTTY) {
      printResult(result);
      return;
    }
    process.exitCode = await runAttach({
      project,
      id: result.terminal.id,
      create: false,
      readOnly: false,
      banner: `Claimed ${result.terminal.id}. Prior output in this tab was not imported. Ctrl+] detaches.\n`
    });
    return;
  }
  if (cmd === "ui") {
    const port = Number(arg("--port", "17890"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      process.stderr.write("invalid --port; expected an integer 1-65535\n");
      process.exitCode = 2;
      return;
    }
    await runUi(port, project);
    return;
  }
  if (cmd === "attach" || cmd === "attach-or-create") {
    const code = await runAttach({
      project,
      id: arg("--id"),
      name: arg("--name") || (sub && !sub.startsWith("--") ? sub : undefined),
      create: cmd === "attach-or-create" || has("--create"),
      readOnly: has("--read-only"),
      exclusive: has("--exclusive")
    });
    process.exitCode = code;
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

async function resolveWriteTarget(client: DaemonClient, project: string, sub?: string): Promise<{ id: string; generation: number }> {
  const id = arg("--id") || (sub && !sub.startsWith("--") ? sub : undefined);
  const name = arg("--name");
  const generationText = arg("--generation");
  if (!id && !name) throw new Error("pass --id or --name");
  const supplied = generationText ? Number(generationText) : undefined;
  if (id && supplied && Number.isInteger(supplied) && supplied >= 1) return { id, generation: supplied };
  const inspected = await client.request<{ message?: string; terminal?: { id?: string; generation?: number } }>("terminal.inspect", {
    project_root: project,
    id,
    name
  });
  const terminal = inspected.terminal;
  if (!terminal?.id || !terminal.generation) throw new Error(inspected.message || "terminal not found");
  const generation = supplied ?? terminal.generation;
  if (!Number.isInteger(generation) || generation < 1) throw new Error("generation must be a positive integer");
  return { id: terminal.id, generation };
}

function printCommandHelp(cmd: string, sub?: string): void {
  const topic = sub && !sub.startsWith("-") ? `${cmd} ${sub}` : cmd;
  const help: Record<string, string> = {
    list: `termbridge list [--project PATH] [--all] [--json]\n\nList managed terminals. --all includes every project. A terminal shows a table; a pipe or --json prints JSON.`,
    prune: `termbridge prune [--project PATH] [--all] [--keep-logs] [--json]\n\nDelete LOST terminal records. Their logs go too unless --keep-logs; kept logs stay readable with history. --all covers every project.`,
    run: `termbridge run --id ID|--name NAME [--generation N] --command CMD [--operation-id KEY] [--wait] [--project PATH]\n\nRun a tracked command. --generation defaults to the terminal's current generation when you pass --name.`,
    send: `termbridge send (--id ID|--name NAME) [--generation N] --text TEXT [--no-submit] [--project PATH]\n\nWrite to a managed shell. The reply includes the cursor from before the write.`,
    stop: `termbridge stop (--id ID|--name NAME) [--generation N] [--force] [--project PATH]\n\nCtrl+C the foreground job. --force kills the worker.`,
    delete: `termbridge delete (--id ID|--name NAME) [--generation N] [--keep-logs] [--project PATH]\n\nDelete one terminal. Without --generation, the current generation is used.`,
    inspect: `termbridge inspect [--id ID|--name NAME] [--project PATH] [--json]`,
    doctor: `termbridge doctor [--project PATH] [--json]\n\nA LOST record fails the check. termbridge prune removes those records.`,
    wait: `termbridge wait [--id ID|--name NAME] [--cursor CURSOR] [--pattern TEXT] [--regex] [--timeout MS] [--exit]`,
    ui: `termbridge ui [--port 17890]\n\nRead-only status page. The default port is 17890.`,
    create: `termbridge create --name NAME [--project PATH] [--cwd DIR] [--command CMD] [--keep-awake|--no-keep-awake]`,
    search: `termbridge search --query TEXT [--id ID|--name NAME] [--regex] [--max N]`,
    read: `termbridge read --cursor CURSOR [--format plain|ansi|screen|events]\n\nRead forward from a cursor (from inspect, send, wait or an earlier read).`,
    "daemon stop": `termbridge daemon stop [--force]\n\nStop the daemon; managed terminals keep running and the next daemon re-adopts them. --force signals a daemon that no longer answers, after checking its pid still belongs to it.`,
    "daemon start": `termbridge daemon start [--foreground]\n\nStart the daemon in the background, or in this terminal with --foreground.`,
    attach: `termbridge attach [--name NAME|--id ID] [--generation N] [--project PATH] [--create] [--read-only|--exclusive]\n\nShare a managed terminal in this window. Ctrl+] detaches. --read-only neither types nor resizes; --exclusive keeps other clients from typing.`
  };
  const text = help[topic] ?? help[cmd];
  if (text) {
    process.stdout.write(`${text}\n`);
    return;
  }
  // Every other command: its usage lines from the full help ("tasks" also
  // matches "tasks plan|start"; "history read" matches "history read|search").
  const usageFor = (prefix: string) => usageText().split("\n").filter((line) => {
    const rest = line.startsWith(`  termbridge ${prefix}`) ? line.slice(`  termbridge ${prefix}`.length) : null;
    return rest !== null && (rest === "" || rest.startsWith(" ") || rest.startsWith("|"));
  });
  const specific = usageFor(topic);
  const lines = specific.length ? specific : usageFor(cmd);
  if (lines.length) {
    process.stdout.write(`${lines.map((line) => line.trim()).join("\n")}\n`);
    return;
  }
  process.stdout.write(`Unknown command: ${cmd}\n\n`);
  printHelp();
}

function printHelp(): void {
  process.stdout.write(usageText());
}
function usageText(): string {
  return `termbridge ${PRODUCT_VERSION}

Usage:
  termbridge install [--grok]
  termbridge uninstall [--purge] [--force]
  termbridge plugin validate
  termbridge daemon start [--foreground]
  termbridge daemon stop [--force]
  termbridge doctor [--project PATH] [--json]
  termbridge diagnostics log [--summary] [--kind KIND] [--limit N]
  termbridge diagnostics verbose [on|off]   record every request and MCP call (method, code, ms)
  termbridge list [--project PATH] [--all] [--json]
  termbridge prune [--project PATH] [--all] [--keep-logs]
  termbridge create --name NAME [--project PATH] [--cwd DIR] [--command CMD] [--keep-awake|--no-keep-awake]
  termbridge inspect [--id ID|--name NAME] [--project PATH] [--json]
  termbridge read --cursor CURSOR [--format plain|ansi|screen|events]
  termbridge send (--id ID|--name NAME) [--generation N] --text TEXT [--no-submit]
  termbridge stop (--id ID|--name NAME) [--generation N] [--force]
  termbridge delete (--id ID|--name NAME) [--generation N] [--keep-logs]
  termbridge attach [--name NAME|--id ID] [--generation N] [--project PATH] [--create] [--read-only|--exclusive]
  termbridge attach-or-create [--name NAME] [--project PATH] [--exclusive]
  termbridge claim-prepare --name NAME [--project PATH] [--cwd DIR] [--command CMD]
  termbridge claim --token TOKEN [--no-attach]
  termbridge wait [--id ID|--name NAME] [--cursor CURSOR] [--pattern TEXT] [--regex] [--timeout MS] [--exit]
  termbridge search --query TEXT [--id ID|--name NAME] [--regex] [--max N]
  termbridge lease --id ID --generation N [--ttl MS] [--release]
  termbridge ui [--port 17890]
  termbridge audit [--limit N]

Notes:
  attach     Shares the terminal: an agent can still type, and your keys are never blocked. --exclusive locks other clients out.
  stop       Default sends Ctrl+C; the shell stays up. --force kills the worker and PTY.
  delete     Stops a running terminal, then removes its registry row. --name resolves the current generation. --keep-logs retains output logs.
  prune      Deletes LOST records and their logs. --keep-logs keeps the logs. --all is every project, not just --project.
  list       Add --json for the raw object. A terminal gets a short table; a pipe stays JSON.
  install    Configures Grok's CLI too when ~/.grok exists; --grok configures it anyway.
  uninstall  Stops managed terminals first. --purge deletes local state. --force continues if stop fails.

Extended terminal workflows (use --project PATH to select a project):
${EXTENSIONS_HELP}
Read local Codex chats (not TermBridge terminals):
${CODEX_CLI_HELP.split("\n").slice(3).join("\n")}`;
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
