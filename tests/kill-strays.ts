import { execFileHidden } from "../packages/security/index.js";
import { killHomeWorkers } from "./helpers/cleanup.js";

if (process.env.TERMBRIDGE_HOME) killHomeWorkers();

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
  process.stdout.write("kill-strays is Windows-only besides TERMBRIDGE_HOME workers\n");
}
