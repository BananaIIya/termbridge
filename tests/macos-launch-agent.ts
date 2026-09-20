import { joinedOutput } from "./helpers/shell.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";

if (process.platform !== "darwin") {
  console.log("LaunchAgent verification is macOS-only");
  process.exit(0);
}
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-launchd-"));
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../packages/ipc-client/index.js");
const { launchAgentPlist } = await import("../apps/cli/launch-agent.js");
const { processExists } = await import("../packages/process-control/index.js");
const { readPidFile } = await import("../packages/fs-safe/index.js");
const { killHomeWorkers } = await import("./helpers/cleanup.js");
const { daemonCommand } = await import("./helpers/daemon-process.js");
const { installLibexec } = await import("../apps/cli/install.js");
const { LAUNCH_AGENT_LABEL } = await import("../packages/platform/index.js");
const label = `${LAUNCH_AGENT_LABEL}.test-${randomUUID()}`;
const domain = `gui/${process.getuid!()}`;
const target = `${domain}/${label}`;
const file = path.join(home, `${label}.plist`);
const client = new DaemonClient();
const ctl = (...args: string[]) => execFileSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let loaded = false;
try {
  // The same daemon the black-box suites run (native/target/release or
  // TERMBRIDGE_DAEMON_BIN), copied into the state tree exactly as `termbridge
  // install` does: a launchd job cannot execute a binary that lives under a
  // TCC-protected folder such as ~/Desktop, its dyld open() blocks forever.
  const executable = installLibexec(daemonCommand().executable);
  const plist = launchAgentPlist({ executable, args: [], cwd: home, state: home,
    env: { ...process.env, TERMBRIDGE_SHELL: "/bin/zsh" }, label }).replace("<integer>10</integer>", "<integer>1</integer>");
  // Isolate interactive startup files for workers in this temporary service.
  // The worker only keeps ZDOTDIR via TERMBRIDGE_ZDOTDIR (copied into the
  // plist from the test helper) -- injecting ZDOTDIR here would be stripped.
  fs.writeFileSync(file, plist, { mode: 0o600 });
  ctl("bootstrap", domain, file);
  loaded = true;
  await client.ensureReady(15000);
  const health = await client.request<{ independent: boolean }>("health");
  assert.equal(health.independent, true);
  const created = await client.request<{ terminal: { id: string; generation: number; worker_pid: number } }>("terminal.create", {
    name: "launchd-test", project_root: home, command: joinedOutput("launchd-", "ready")
  });
  assert.equal(created.ok, true, created.message);
  const { id, generation, worker_pid: workerPid } = created.terminal;
  const before = readPidFile()!;
  assert.equal((await client.request("daemon.shutdown")).ok, true);
  client.close();
  const deadline = Date.now() + 5000;
  while (processExists(before.pid) && Date.now() < deadline) await pause(50);
  assert.equal(processExists(before.pid), false);
  await pause(1100);
  assert.match(ctl("print", target), /state = not running/, "a clean stop must not restart the launch agent");
  assert.equal(processExists(workerPid), true, "worker must survive daemon stop");

  ctl("kickstart", target);
  await client.ensureReady(15000);
  const view = await client.request<{ terminal: { generation: number; worker_pid: number } }>("terminal.inspect", { id, project_root: home });
  assert.equal(view.ok, true, view.message);
  assert.equal(view.terminal.worker_pid, workerPid);
  assert.equal(view.terminal.generation, generation);
  const running = readPidFile()!;
  process.kill(running.pid, "SIGKILL");
  client.close();
  await client.ensureReady(15000);
  assert.notEqual(readPidFile()!.pid, running.pid);
  const recovered = await client.request<{ terminal: { worker_pid: number } }>("terminal.inspect", { id, project_root: home });
  assert.equal(recovered.ok, true, recovered.message);
  assert.equal(recovered.terminal.worker_pid, workerPid, "worker must survive an automatically restarted daemon");
  const doctor = await client.request<{ capabilities: { native_screen_capture: boolean } }>("terminal.doctor", { project_root: home });
  assert.equal(doctor.capabilities.native_screen_capture, false);
  assert.equal((await client.request("terminal.delete", { generation: 1, id, project_root: home })).ok, true);
  await client.request("daemon.shutdown", { kill_workers: true });
  console.log(JSON.stringify({ ok: true, bootstrap: true, clean_stop: true, worker_survived: true, restart_recovered: true, crash_restart: true }));
} catch (error) {
  for (const name of ["launch-agent.log", "daemon.log"]) {
    const log = path.join(home, name);
    if (fs.existsSync(log)) console.error(name, fs.readFileSync(log, "utf8").slice(-6000));
  }
  try { console.error(ctl("print", target).split("\n").filter((line) => /state =|last exit|runs =/.test(line)).join("\n")); } catch { /* not registered */ }
  throw error;
} finally {
  client.close();
  if (loaded) { try { ctl("bootout", target); } catch { /* already stopped */ } }
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true });
}
