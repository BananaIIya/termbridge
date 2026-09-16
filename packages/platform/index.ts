import { execFile, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Quote one literal argument for POSIX shells, including paths with spaces or $. */
export function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export const LAUNCH_AGENT_LABEL = "io.termbridge.daemon";

export const DAEMON_TASK_NAME = "TermBridgeDaemon";

export function execFileHidden(file: string, args: readonly string[] = [], options: ExecFileSyncOptions = {}): string {
  return execFileSync(file, args, {
    ...options,
    encoding: "utf8",
    windowsHide: true,
    stdio: options.stdio ?? ["ignore", "pipe", "ignore"]
  });
}

export function execFileCaptured(
  file: string,
  args: readonly string[] = [],
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}
): { stdout: string; stderr: string; status: number | null } {
  try {
    const stdout = execFileSync(file, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: options.timeout,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    return { stdout, stderr: "", status: 0 };
  } catch (error) {
    const err = error as { stdout?: string; stderr?: string; status?: number | null };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", status: err.status ?? 1 };
  }
}

export async function execFileHiddenAsync(
  file: string,
  args: readonly string[] = [],
  options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: "utf8" as const,
    windowsHide: true,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer,
    env: options.env
  });
  return stdout;
}
