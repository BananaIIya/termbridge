import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { LAUNCH_AGENT_LABEL } from "../../packages/platform/index.js";
import { execFileHidden, launchAgentLogPath, stateRoot } from "../../packages/security/index.js";

export function launchAgentPath(): string {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`);
}

function xml(value: string): string {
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
  executable: string; args: string[]; cwd: string; state: string; env?: NodeJS.ProcessEnv;
}): string {
  const env: Record<string, string> = {
    PATH: input.env?.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    TERMBRIDGE_HOME: input.state
  };
  // Keep only the settings needed at login; do not persist arbitrary credentials.
  for (const key of ["TERMBRIDGE_SHELL", "TERMBRIDGE_CODEX_BIN", "TERMBRIDGE_CODEX_TRANSPORT", "LANG", "LC_CTYPE", "LC_ALL"]) {
    if (input.env?.[key]) env[key] = input.env[key]!;
  }
  // The daemon caps this file on every start; keep both sides on one helper so
  // the path it truncates and the path launchd writes cannot drift apart.
  const logFile = path.join(input.state, path.basename(launchAgentLogPath()));
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${LAUNCH_AGENT_LABEL}</string>
<key>ProgramArguments</key><array>${[input.executable, ...input.args].map((v) => `<string>${xml(v)}</string>`).join("")}</array>
<key>WorkingDirectory</key><string>${xml(input.cwd)}</string>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>AbandonProcessGroup</key><true/>
<key>ProcessType</key><string>Interactive</string>
<key>ThrottleInterval</key><integer>10</integer>
<key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(logFile)}</string>
<key>StandardErrorPath</key><string>${xml(logFile)}</string>
</dict></plist>
`;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function serviceLoaded(service: string): boolean {
  try {
    execFileHidden("/bin/launchctl", ["print", service], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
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
    execFileHidden("/bin/launchctl", ["bootout", service]);
  } catch {
    // Not loaded, or already going away.
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && serviceLoaded(service)) sleepSync(100);

  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      execFileHidden("/bin/launchctl", ["bootstrap", domain, file]);
      return;
    } catch (error) {
      lastError = error;
      sleepSync(200);
    }
  }
  throw lastError;
}

export function installLaunchAgent(executable: string, args: string[], cwd: string): string {
  const file = launchAgentPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, launchAgentPlist({ executable, args, cwd, state: stateRoot(), env: process.env }), { mode: 0o600 });
  execFileHidden("/usr/bin/plutil", ["-lint", file]);
  const domain = `gui/${process.getuid!()}`;
  reloadLaunchAgent(domain, `${domain}/${LAUNCH_AGENT_LABEL}`, file);
  return file;
}

export function uninstallLaunchAgent(): void {
  try {
    execFileHidden("/bin/launchctl", ["bootout", `gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`]);
  } catch { /* not loaded */ }
  fs.rmSync(launchAgentPath(), { force: true });
}
