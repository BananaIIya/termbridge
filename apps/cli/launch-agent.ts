import fs from "node:fs";
import path from "node:path";

import { execFileCaptured } from "../../packages/platform/index.js";
import { launchAgentLabel, launchAgentLogPath, launchAgentPlistPath, stateRoot } from "../../packages/state-paths/index.js";
import { sanitizedLaunchPath } from "./node-path.js";

export function launchAgentPath(): string {
  return launchAgentPlistPath();
}

export function escapePlistXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

/**
 * ProcessType Interactive keeps launchd from treating the daemon as a background
 * job: the default band is subject to CPU and I/O throttling, and every managed
 * terminal's worker inherits the daemon's band, so a throttled daemon means
 * throttled builds and dev servers.
 */
export function launchAgentPlist(input: {
  executable: string; args: string[]; cwd: string; state: string; env?: NodeJS.ProcessEnv; label?: string;
}): string {
  const label = input.label ?? launchAgentLabel();
  const env: Record<string, string> = {
    PATH: sanitizedLaunchPath(),
    TERMBRIDGE_HOME: input.state,
    TERMBRIDGE_LAUNCHD: "1"
  };
  // Keep only the settings needed at login; do not persist arbitrary credentials.
  for (const key of ["TERMBRIDGE_SHELL", "TERMBRIDGE_ZDOTDIR", "TERMBRIDGE_CODEX_BIN", "TERMBRIDGE_CODEX_TRANSPORT", "LANG", "LC_CTYPE", "LC_ALL"]) {
    if (input.env?.[key]) env[key] = input.env[key]!;
  }
  // The daemon caps this file on every start; keep both sides on one helper so
  // the path it truncates and the path launchd writes cannot drift apart.
  const logFile = path.join(input.state, path.basename(launchAgentLogPath()));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${escapePlistXml(label)}</string>
<key>ProgramArguments</key><array>${[input.executable, ...input.args].map((v) => `<string>${escapePlistXml(v)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${escapePlistXml(input.cwd)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${escapePlistXml(k)}</key><string>${escapePlistXml(v)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>AbandonProcessGroup</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>Umask</key><integer>63</integer>
<key>ThrottleInterval</key><integer>10</integer>
<key>StandardOutPath</key><string>${escapePlistXml(logFile)}</string>
<key>StandardErrorPath</key><string>${escapePlistXml(logFile)}</string>
</dict></plist>
`;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function launchctl(args: string[]): void {
  const result = execFileCaptured("/bin/launchctl", args);
  if (result.status !== 0) {
    const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`launchctl ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
}

function serviceLoaded(service: string): boolean {
  return execFileCaptured("/bin/launchctl", ["print", service]).status === 0;
}

/**
 * Replace the loaded job, tolerating launchd's asynchronous teardown.
 *
 * `launchctl bootout` returns before launchd has finished removing the job, and
 * bootstrapping over a job that is still going away fails outright -- which made
 * every re-install over a loaded agent fail. Wait for the old job to actually
 * disappear, then bootstrap, retrying briefly for the residual race.
 */
function reloadLaunchAgent(domain: string, service: string, file: string): void {
  try {
    launchctl(["bootout", service]);
  } catch {
    // Not loaded, or already going away.
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && serviceLoaded(service)) sleepSync(100);

  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      launchctl(["bootstrap", domain, file]);
      try { launchctl(["enable", service]); } catch { /* enable is best-effort */ }
      return;
    } catch (error) {
      lastError = error;
      sleepSync(200);
    }
  }
  throw lastError;
}

/** Capture the loaded state before installation; call after restoring the plist. */
export function launchAgentRollback(): () => void {
  const domain = `gui/${process.getuid!()}`;
  const label = launchAgentLabel();
  const service = `${domain}/${label}`;
  const loaded = serviceLoaded(service);
  if (loaded && !fs.existsSync(launchAgentPath())) throw new Error("Loaded TermBridge job has no plist to restore");
  return () => {
    if (loaded) reloadLaunchAgent(domain, service, launchAgentPath());
    else if (serviceLoaded(service)) launchctl(["bootout", service]);
  };
}

export function installLaunchAgent(executable: string, args: string[], cwd: string): string {
  const label = launchAgentLabel();
  const file = launchAgentPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const previous = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.writeFileSync(file, launchAgentPlist({ executable, args, cwd, state: stateRoot(), env: process.env, label }), { mode: 0o600 });
  const lint = execFileCaptured("/usr/bin/plutil", ["-lint", file]);
  if (lint.status !== 0) {
    if (previous) fs.writeFileSync(file, previous);
    else fs.rmSync(file, { force: true });
    throw new Error(lint.stderr || lint.stdout || "plutil lint failed");
  }
  const domain = `gui/${process.getuid!()}`;
  try {
    reloadLaunchAgent(domain, `${domain}/${label}`, file);
  } catch (error) {
    if (previous) fs.writeFileSync(file, previous);
    else fs.rmSync(file, { force: true });
    throw error;
  }
  return file;
}

export function unloadLaunchAgent(): void {
  try {
    launchctl(["bootout", `gui/${process.getuid!()}/${launchAgentLabel()}`]);
  } catch { /* not loaded */ }
}

export function uninstallLaunchAgent(): void {
  unloadLaunchAgent();
  fs.rmSync(launchAgentPath(), { force: true });
}
