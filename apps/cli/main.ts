#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";

import { DaemonClient, daemonEntry, startDaemonDetached } from "../../packages/ipc-client/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/index.js";
import { pidPath, processExists, readPidFile } from "../../packages/security/index.js";
import { processMatchesStartStrict } from "../../packages/windows-process/index.js";
import { runAttach } from "./attach.js";
import { CODEX_CLI_HELP, runCodexCommand } from "./codex.js";
import { agentsSnippet, runInstall, runUninstall, validatePluginLayout } from "./install.js";
import { runUi } from "./ui.js";

function arg(flag: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  return fallback;
}

function has(flag: string): boolean {
  return process.argv.includes(flag);
}

async function main(): Promise<void> {
  const [cmd, sub] = process.argv.slice(2);
  if (!cmd || cmd === "help" || cmd === "-h" || cmd === "--help") {
    printHelp();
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
    const result = runInstall();
    const client = new DaemonClient();
    startDaemonDetached();
    try {
      await client.ensureReady(10000);
    } catch (error) {
      process.stderr.write(`daemon start warning: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      client.close();
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    process.stdout.write("\nAdd this to AGENTS.md if you want project-local routing:\n\n");
    process.stdout.write(agentsSnippet());
    process.stdout.write(`\nAdd ${result.binDir} to PATH to use termbridge / termbridge-mcp / termbridged.\n`);
    return;
  }
  if (cmd === "uninstall") {
    // Ask a running daemon to exit before removing state; PID killing is reserved
    // for the explicit --purge/--force paths. Uninstall passes kill_workers so the
    // daemon stops managed terminals and their PTYs first — otherwise detached
    // workers would outlive every management entry point. `daemon stop` (restart)
    // intentionally does NOT pass it: terminals must survive daemon restarts.
    const stopClient = new DaemonClient();
    try {
      await stopClient.request("daemon.shutdown", { kill_workers: true }, 8000);
      await new Promise((resolve) => setTimeout(resolve, 1500));
    } catch {
      // daemon not running; nothing to stop
    } finally {
      stopClient.close();
    }
    const result = runUninstall({ purge: has("--purge") });
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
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
      const entry = daemonEntry();
      const child = spawn(process.execPath, nodeLaunchArgs(entry), { stdio: "inherit" });
      process.exitCode = await new Promise((resolve) => child.on("exit", (code) => resolve(code ?? 1)));
      return;
    }
    startDaemonDetached();
    const client = new DaemonClient();
    try {
      await client.ensureReady(10000);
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
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } catch (error) {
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
  const project = arg("--project", process.cwd())!;

  if (cmd === "doctor") {
    const result = await client.request("terminal.doctor", { project_root: project });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "list") {
    const result = await client.request("terminal.list", { project_root: project });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "create") {
    const name = arg("--name");
    if (!name) throw new Error("--name is required");
    const result = await client.request("terminal.create", {
      name,
      project_root: project,
      cwd: arg("--cwd", project),
      command: arg("--command")
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "inspect") {
    const result = await client.request("terminal.inspect", {
      project_root: project,
      id: arg("--id") || (sub && !sub.startsWith("--") ? sub : undefined),
      name: arg("--name")
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "send") {
    const id = arg("--id") || sub;
    const text = arg("--text");
    const generation = Number(arg("--generation"));
    if (!id || !text || !generation) throw new Error("send requires --id, --generation and --text");
    const result = await client.request("terminal.send", {
      id,
      generation,
      text,
      submit: !has("--no-submit"),
      project_root: project
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "stop") {
    const id = arg("--id") || sub;
    const generation = Number(arg("--generation"));
    if (!id || !generation) throw new Error("stop requires --id and --generation");
    const result = await client.request("terminal.stop", {
      id,
      generation,
      force: has("--force"),
      project_root: project
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "delete") {
    const id = arg("--id") || sub;
    if (!id) throw new Error("delete requires an id");
    const result = await client.request("terminal.delete", {
      id,
      keep_logs: has("--keep-logs"),
      project_root: project
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "audit") {
    const result = await client.request("audit.list", { limit: Number(arg("--limit", "50")) });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "claim-prepare") {
    const name = arg("--name");
    if (!name) throw new Error("claim-prepare requires --name");
    const result = await client.request("terminal.claim_prepare", {
      name,
      project_root: project,
      cwd: arg("--cwd", project),
      command: arg("--command")
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (cmd === "claim") {
    const token = arg("--token") || (sub && !sub.startsWith("--") ? sub : undefined);
    if (!token) throw new Error("claim requires --token");
    const result = await client.request<{ terminal?: { id: string; generation: number } }>(
      "terminal.claim_complete",
      {
        token,
        cwd: process.cwd(),
        cols: process.stdout.columns || undefined,
        rows: process.stdout.rows || undefined
      },
      35000
    );
    if (!result.ok || !result.terminal) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }
    if (has("--no-attach") || !process.stdin.isTTY || !process.stdout.isTTY) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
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
    await runUi(Number(arg("--port", "17890")));
    return;
  }
  if (cmd === "attach" || cmd === "attach-or-create") {
    const code = await runAttach({
      project,
      id: arg("--id"),
      name: arg("--name") || (sub && !sub.startsWith("--") ? sub : undefined),
      create: cmd === "attach-or-create" || has("--create"),
      readOnly: has("--read-only")
    });
    process.exitCode = code;
    return;
  }
  throw new Error(`Unknown command: ${cmd}`);
}

function nodeLaunchArgs(entry: string): string[] {
  return entry.endsWith(".js") ? [entry] : ["--import", "tsx", entry];
}

function printHelp(): void {
  process.stdout.write(`termbridge ${PRODUCT_VERSION}

Usage:
  termbridge install
  termbridge uninstall [--purge]
  termbridge plugin validate
  termbridge daemon start [--foreground]
  termbridge daemon stop
  termbridge doctor [--project PATH]
  termbridge list [--project PATH]
  termbridge create --name NAME [--project PATH] [--command CMD]
  termbridge inspect [--id ID|--name NAME] [--project PATH]
  termbridge read --cursor CURSOR
  termbridge send --id ID --generation N --text TEXT
  termbridge stop --id ID --generation N
  termbridge delete --id ID [--keep-logs]
  termbridge attach [--name NAME|--id ID] [--project PATH] [--create] [--read-only]
  termbridge attach-or-create [--name NAME] [--project PATH]
  termbridge claim-prepare --name NAME [--project PATH] [--command CMD]
  termbridge claim --token TOKEN [--no-attach]
  termbridge wait [--id ID|--name NAME] [--pattern TEXT] [--regex] [--timeout MS] [--exit]
  termbridge search --query TEXT [--id ID|--name NAME] [--regex]
  termbridge lease --id ID --generation N [--ttl MS] [--release]
  termbridge ui [--port 17890]
  termbridge audit [--limit N]
  termbridge codex list [--project PATH] [--limit N]
  termbridge codex read --thread ID [--project PATH] [--limit N]
  termbridge codex read --latest [--project PATH] [--limit N]

Read local Codex chats (not TermBridge terminals):
${CODEX_CLI_HELP.split("\n").slice(3).join("\n")}`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
