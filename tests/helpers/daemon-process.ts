/**
 * A daemon in its own process, for black-box tests: the binary named by
 * TERMBRIDGE_DAEMON_BIN, or this checkout's native release build.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { repoRootFromHere } from "../../packages/entrypoints/index.js";

export type DaemonProcess = { child: ChildProcess; pid: number; pipe: string; home: string; exited: Promise<number | null> };

export function daemonCommand(): { executable: string; args: string[] } {
  const executable = path.resolve(process.env.TERMBRIDGE_DAEMON_BIN?.trim() || path.join(repoRootFromHere(), "native/target/release/termbridged"));
  fs.accessSync(executable, fs.constants.X_OK);
  if (!fs.statSync(executable).isFile()) throw new Error(`daemon is not an executable file: ${executable}`);
  return { executable, args: [] };
}

/** Start a daemon for `home` and wait for its startup line. */
export async function startDaemon(home: string, extraEnv: Record<string, string> = {}, timeoutMs = 20000): Promise<DaemonProcess> {
  const { executable, args } = daemonCommand();
  home = path.resolve(home);
  const child = spawn(executable, args, { env: { ...process.env, ...extraEnv, TERMBRIDGE_HOME: home }, stdio: ["ignore", "pipe", "pipe"], cwd: path.resolve(".") });
  const exited = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => resolve(code));
    child.once("error", () => resolve(null));
  });
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  try {
    const line = await new Promise<{ pid: number; pipe: string }>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout!.off("data", onData);
        child.off("exit", onExit);
        child.off("error", onError);
        child.stdout!.resume();
      };
      const fail = (error: unknown) => { cleanup(); reject(error); };
      const onExit = (code: number | null) => fail(new Error(`daemon exited ${code}: ${stdout}${stderr}`));
      const onError = (error: Error) => fail(error);
      const onData = (chunk: Buffer) => {
        stdout += chunk;
        const newline = stdout.indexOf("\n");
        if (newline < 0) return;
        try {
          const value = JSON.parse(stdout.slice(0, newline));
          if (value?.ok !== true || value.pid !== child.pid || typeof value.pipe !== "string" || !value.pipe) {
            throw new Error(`daemon failed to start: ${JSON.stringify(value)} ${stderr}`);
          }
          cleanup();
          resolve(value);
        } catch (error) { fail(error); }
      };
      const timer = setTimeout(() => fail(new Error(`daemon did not start in ${timeoutMs}ms: ${stdout}${stderr}`)), timeoutMs);
      child.stdout!.on("data", onData);
      child.once("exit", onExit);
      child.once("error", onError);
    });
    return { child, pid: line.pid, pipe: line.pipe, home, exited };
  } catch (error) {
    try { child.kill("SIGKILL"); } catch { /* spawn failed or already exited */ }
    await exited;
    throw error;
  }
}

export async function waitForExit(daemon: DaemonProcess, timeoutMs = 15000): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([daemon.exited, new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        try { daemon.child.kill("SIGKILL"); } catch { /* gone */ }
        daemon.exited.then(() => resolve(null));
      }, timeoutMs);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export function removeHome(home: string): void {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
}

/** Stop a daemon started by `startDaemon` and wait for the process to exit. */
export async function stopDaemon(daemon: DaemonProcess, timeoutMs = 8000): Promise<void> {
  if (daemon.child.exitCode !== null || daemon.child.signalCode !== null) return;
  const { DaemonClient } = await import("../../packages/ipc-client/index.js");
  let closer: InstanceType<typeof DaemonClient> | undefined;
  try {
    const token = fs.readFileSync(path.join(daemon.home, "auth.token"), "utf8").trim();
    closer = new DaemonClient(token, daemon.pipe);
    await closer.request("daemon.shutdown", { kill_workers: true }, 5000);
  } catch {
    try { daemon.child.kill("SIGTERM"); } catch { /* gone */ }
  }
  closer?.close();
  await waitForExit(daemon, timeoutMs);
}
