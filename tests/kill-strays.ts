import { execFileHidden } from "../packages/platform/index.js";
import { killHomeWorkers, removeTemporaryTestHome } from "./helpers/cleanup.js";

if (process.env.TERMBRIDGE_HOME) {
  killHomeWorkers();
  removeTemporaryTestHome();
}

if (process.platform === "win32") {
  const script = `
Get-CimInstance Win32_Process |
  Where-Object { $_.CommandLine -match 'apps\\\\worker\\\\main' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $_.ProcessId }
`;
  try {
    const out = execFileHidden("powershell.exe", ["-NoProfile", "-Command", script]).trim();
    process.stdout.write(out ? `killed workers:\n${out}\n` : "no stray workers\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
} else {
  try {
    const home = process.env.TERMBRIDGE_HOME;
    const args = process.platform === "darwin"
      ? ["-axwwE", "-o", "pid=,command="]
      : ["-axww", "-o", "pid=,args="];
    const out = execFileHidden("ps", args);
    const killed: string[] = [];
    for (const line of out.split("\n")) {
      if (!/apps[/\\]worker[/\\]main\.(ts|js)|termbridge-worker(\s|$)/.test(line)) continue;
      if (home && !line.includes(home)) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      try {
        process.kill(pid, "SIGKILL");
        killed.push(String(pid));
      } catch {
        // ignore
      }
    }
    process.stdout.write(killed.length ? `killed workers:\n${killed.join("\n")}\n` : "no stray workers\n");
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
