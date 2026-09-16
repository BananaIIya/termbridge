/**
 * A daemon in its own process, for black-box tests that must hold for every
 * daemon implementation: the TypeScript daemon under tsx, or the binary named
 * by TERMBRIDGE_DAEMON_BIN, or the native binary auto-selected by daemonLaunch.
 * TERMBRIDGE_DAEMON_IMPL=typescript pins the TypeScript daemon.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { daemonLaunch, launchedDaemonImpl } from "../../packages/entrypoints/index.js";

export type DaemonProcess = { child: ChildProcess; pid: number; pipe: string; impl: "rust" | "typescript"; exited: Promise<number | null> };

export function daemonImpl(): "rust" | "typescript" {
  return launchedDaemonImpl();
}

export function daemonCommand(): { executable: string; args: string[] } {
  return daemonLaunch();
}

/** Start a daemon for `home` and wait for its startup line. */
export async function startDaemon(home: string, extraEnv: Record<string, string> = {}, timeoutMs = 20000): Promise<DaemonProcess> {
  const { executable, args } = daemonCommand();
  const child = spawn(executable, args, { env: { ...process.env, TERMBRIDGE_HOME: home, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"], cwd: path.resolve(".") });
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  const line = await new Promise<{ ok: boolean; pid?: number; pipe?: string }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`daemon did not start in ${timeoutMs}ms: ${stdout}${stderr}`)), timeoutMs);
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try { resolve(JSON.parse(stdout.slice(0, newline))); } catch (error) { reject(error); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`daemon exited ${code}: ${stdout}${stderr}`)); });
  });
  if (!line.ok || !line.pid || !line.pipe) throw new Error(`daemon failed to start: ${JSON.stringify(line)} ${stderr}`);
  return { child, pid: line.pid, pipe: line.pipe, impl: daemonImpl(), exited };
}

export async function waitForExit(daemon: DaemonProcess, timeoutMs = 15000): Promise<number | null> {
  return Promise.race([daemon.exited, new Promise<null>((resolve) => setTimeout(() => { try { daemon.child.kill("SIGKILL"); } catch { /* gone */ } resolve(null); }, timeoutMs))]);
}

export function removeHome(home: string): void {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Stop a daemon started by `startDaemon` and wait for the process to exit. */
export async function stopDaemon(daemon: DaemonProcess, timeoutMs = 8000): Promise<void> {
  const { DaemonClient } = await import("../../packages/ipc-client/index.js");
  const closer = new DaemonClient();
  try {
    await closer.request("daemon.shutdown", { kill_workers: true }, 5000);
  } catch {
    try { daemon.child.kill("SIGTERM"); } catch { /* gone */ }
  }
  closer.close();
  await waitForExit(daemon, timeoutMs);
}
