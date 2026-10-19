import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { launchAgentPlist } from "../../apps/cli/launch-agent.js";
import { writeBinWrappers } from "../../apps/cli/install.js";
import { quotePosixArg } from "../../packages/platform/index.js";
import { PRODUCT_VERSION } from "../../packages/protocol/constants.js";
import { holdIdleSleepAssertion, killProcessTreeAsync, processMatchesStartAsync, processMatchesStartStrict, processMatchesStartStrictAsync, processStartTime, processStartTimeAsync, refreshStartTimes, refreshStartTimesAsync, releaseIdleSleepAssertion, processExists } from "../../packages/process-control/index.js";
import { defaultStateRoot, launchAgentLabel, launchAgentPlistPath, pipeNameForUser, prepareSocketDirectory, workerPipeName } from "../../packages/state-paths/index.js";
import { excludeVolatileStateFromBackups, includeVolatileStateInBackups } from "../../packages/fs-safe/index.js";
import { isPathAllowed, normalizePath } from "../../packages/project-scope/index.js";

const mac = { skip: process.platform !== "darwin" };
// Not a literal, so a version bump (scripts/bump-version.mjs) leaves these tests passing.
const VERSION = PRODUCT_VERSION.replace(/\./g, "\\.");

// Shell selection (TERMBRIDGE_SHELL) is the worker's: native/common/src/shell.rs tests.

test("Mac process identity is stable and refuses a different start second", mac, () => {
  const started = processStartTime(process.pid, { fresh: true });
  assert.ok(started);
  assert.equal(processMatchesStartStrict(process.pid, started), true);
  assert.equal(processMatchesStartStrict(process.pid, started + 5000), false);
});

test("Mac socket paths fit sockaddr_un and live in a private directory", mac, () => {
  for (const pipe of [pipeNameForUser(), workerPipeName("id", 2)]) {
    assert.ok(Buffer.byteLength(pipe) < 104, pipe);
    prepareSocketDirectory(pipe);
    assert.equal(fs.statSync(path.dirname(pipe)).mode & 0o777, 0o700);
  }
});

test("Mac path scope handles symlink parents, nonexistent children and filesystem roots", mac, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-path-"));
  try {
    fs.symlinkSync(root, path.join(root, "alias"));
    assert.equal(isPathAllowed(path.join(root, "alias", "missing"), [root]), true);
    assert.equal(isPathAllowed(path.join(root, "..", "different"), [root]), false);
    assert.equal(isPathAllowed(root, ["/"]), true);
    assert.notEqual(normalizePath(path.join(root, "New")).key, normalizePath(path.join(root, "new")).key);
    fs.symlinkSync("/Users", path.join(root, "outside"));
    assert.equal(isPathAllowed(path.join(root, "outside", "missing"), [root]), false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("POSIX quotes preserve special characters without executing substitutions", mac, () => {
  const value = "中文 space ' \" $HOME $(echo INJECTED) `echo injected`\nnext";
  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    const output = execFileSync(shell, ["-fc", `printf %s ${quotePosixArg(value)}`], { encoding: "utf8" });
    assert.equal(output, value);
  }
});

test("LaunchAgent plist parses with literal paths and restart/worker policies", mac, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-agent-"));
  const file = path.join(root, "test.plist");
  const special = `/Users/test/项目 & ' $x <local>`;
  try {
    fs.writeFileSync(file, launchAgentPlist({ executable: process.execPath, args: [`${special}/daemon.js`], cwd: special, state: root, label: "io.termbridge.daemon" }));
    const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    assert.deepEqual(plist.ProgramArguments, [process.execPath, `${special}/daemon.js`]);
    assert.equal(plist.WorkingDirectory, special);
    assert.equal(plist.KeepAlive.SuccessfulExit, false);
    assert.equal(plist.AbandonProcessGroup, true);
    // Without this launchd puts the daemon -- and every worker that inherits its
    // band -- in a throttleable background class.
    assert.equal(plist.ProcessType, "Interactive");
    assert.equal(plist.StandardOutPath, path.join(root, "launch-agent.log"));
    assert.equal(plist.StandardErrorPath, plist.StandardOutPath);
    assert.equal(plist.EnvironmentVariables.TERMBRIDGE_HOME, root);
    assert.equal(plist.EnvironmentVariables.TERMBRIDGE_LAUNCHD, "1");
    assert.equal(plist.EnvironmentVariables.TERMBRIDGE_ZDOTDIR, undefined);
    assert.match(plist.EnvironmentVariables.PATH, /opt\/homebrew\/bin/);
    // 63 decimal is umask 077: login-start files stay 0600/0700 even if the user umask is 000.
    assert.equal(plist.Umask, 63);

    const zdot = "/tmp/tb-isolated-zdot";
    fs.writeFileSync(file, launchAgentPlist({
      executable: process.execPath, args: [`${special}/daemon.js`], cwd: special, state: root,
      env: { TERMBRIDGE_ZDOTDIR: zdot }, label: "io.termbridge.daemon"
    }));
    const withZdot = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }));
    assert.equal(withZdot.EnvironmentVariables.TERMBRIDGE_ZDOTDIR, zdot);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("installed Unix wrapper runs from another directory with spaces in state path", mac, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-wrapper-"));
  const old = process.env.TERMBRIDGE_HOME;
  process.env.TERMBRIDGE_HOME = path.join(root, "中文 space ' $literal");
  try {
    const bin = writeBinWrappers();
    assert.match(execFileSync(path.join(bin, "termbridge"), ["--version"], { cwd: "/tmp", encoding: "utf8" }), new RegExp(VERSION));
    assert.equal(fs.statSync(path.join(bin, "termbridge")).mode & 0o777, 0o755);
  } finally {
    if (old === undefined) delete process.env.TERMBRIDGE_HOME; else process.env.TERMBRIDGE_HOME = old;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("install copies the native daemon and worker into libexec", { skip: process.platform !== "darwin" || !fs.existsSync("native/target/release/termbridged") }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-native-wrapper-"));
  const saved = { home: process.env.TERMBRIDGE_HOME, bin: process.env.TERMBRIDGE_DAEMON_BIN };
  process.env.TERMBRIDGE_HOME = path.join(root, "state dir");
  delete process.env.TERMBRIDGE_DAEMON_BIN;
  try {
    const bin = writeBinWrappers();
    assert.match(execFileSync(path.join(bin, "termbridged"), ["--version"], { cwd: "/tmp", encoding: "utf8" }), new RegExp(`termbridged ${VERSION} \\(rust`));
    const libexec = path.join(process.env.TERMBRIDGE_HOME, "libexec");
    assert.equal(fs.existsSync(path.join(libexec, "termbridged")), true);
    assert.equal(fs.existsSync(path.join(libexec, "termbridge-worker")), true, "the worker travels with the daemon");
    assert.match(fs.readFileSync(path.join(bin, "termbridged"), "utf8"), /libexec/);
    for (const name of ["termbridge", "termbridge-mcp"]) {
      assert.doesNotMatch(fs.readFileSync(path.join(bin, name), "utf8"), /TERMBRIDGE_DAEMON_BIN/);
    }
    // A missing binary is a loud install failure, not a silent Node fallback.
    process.env.TERMBRIDGE_DAEMON_BIN = path.join(root, "nope");
    assert.throws(() => writeBinWrappers(), /TERMBRIDGE_DAEMON_BIN is not an executable file/);
  } finally {
    if (saved.home === undefined) delete process.env.TERMBRIDGE_HOME; else process.env.TERMBRIDGE_HOME = saved.home;
    if (saved.bin === undefined) delete process.env.TERMBRIDGE_DAEMON_BIN; else process.env.TERMBRIDGE_DAEMON_BIN = saved.bin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The sticky exclusion `tmutil addexclusion` stores on the directory itself.
const TIME_MACHINE_EXCLUDE_XATTR = "com.apple.metadata:com_apple_backup_excludeItem";
function hasStickyExclusion(target: string): boolean {
  try {
    execFileSync("/usr/bin/xattr", ["-p", TIME_MACHINE_EXCLUDE_XATTR, target], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
const tmutilStatus = (target: string) => execFileSync("/usr/bin/tmutil", ["isexcluded", target], { encoding: "utf8" });

test("Mac keeps the volatile state tree out of Time Machine and Spotlight, reversibly", mac, () => {
  const parent = path.join(os.homedir(), "Library", "Application Support");
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, "tb-tmx-"));
  const previous = process.env.TERMBRIDGE_HOME;
  process.env.TERMBRIDGE_HOME = root;
  try {
    const dir = path.join(root, "state");
    const workers = path.join(dir, "workers");
    const logs = path.join(dir, "logs");
    // Under a directory Time Machine already skips (a HOME in /private/tmp, a
    // CI scratch dir), `tmutil isexcluded` says Excluded for every path below
    // it and cannot show what this code changed. The per-directory exclusion
    // attribute is checked either way; the effective status only when the
    // state root itself is backed up.
    const inherited = /Excluded/.test(tmutilStatus(root));
    assert.equal(hasStickyExclusion(root), false);

    const result = excludeVolatileStateFromBackups();
    assert.equal(result.spotlight, true);
    assert.equal(fs.existsSync(path.join(dir, ".metadata_never_index")), false, "whole state/ must not be Spotlight-skipped");
    assert.ok(fs.existsSync(path.join(logs, ".metadata_never_index")));
    if (result.timeMachine) {
      assert.equal(hasStickyExclusion(workers), true, "state/workers carries a Time Machine exclusion");
      assert.equal(hasStickyExclusion(dir), false, "registry and tblogs must stay in Time Machine");
      if (!inherited) {
        assert.match(tmutilStatus(workers), /Excluded/);
        assert.match(tmutilStatus(dir), /Included/, "registry and tblogs must stay in Time Machine");
      }
    }

    includeVolatileStateInBackups();
    assert.equal(fs.existsSync(path.join(logs, ".metadata_never_index")), false);
    if (result.timeMachine) {
      assert.equal(hasStickyExclusion(workers), false, "uninstall removes the exclusion");
      if (!inherited) assert.match(tmutilStatus(workers), /Included/);
    }
  } finally {
    if (previous === undefined) delete process.env.TERMBRIDGE_HOME;
    else process.env.TERMBRIDGE_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Mac holds an idle-sleep assertion only while the watched process lives", mac, async () => {
  const watched = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  watched.unref();
  const assertionPid = holdIdleSleepAssertion(watched.pid!);
  assert.ok(assertionPid, "caffeinate started");
  await new Promise((resolve) => setTimeout(resolve, 600));
  const assertions = execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" });
  assert.match(assertions, new RegExp(`pid ${assertionPid}\\(caffeinate\\).*PreventUserIdleSystemSleep`));

  // caffeinate -w releases the assertion on its own, with no bookkeeping here.
  process.kill(watched.pid!);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(processExists(assertionPid!), false, "caffeinate outlived the process it watches");
});

test("Mac can release an idle-sleep assertion without killing the watched process", mac, async () => {
  const watched = spawn("/bin/sleep", ["30"], { detached: true, stdio: "ignore" });
  watched.unref();
  try {
    const assertionPid = holdIdleSleepAssertion(watched.pid!);
    assert.ok(assertionPid, "caffeinate started");
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal(processExists(assertionPid!), true);
    assert.equal(releaseIdleSleepAssertion(watched.pid!), true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(processExists(assertionPid!), false, "explicit release left caffeinate running");
    assert.equal(processExists(watched.pid!), true, "release killed the watched process");
    assert.equal(releaseIdleSleepAssertion(watched.pid!), true);
  } finally {
    try { process.kill(watched.pid!); } catch { /* already gone */ }
  }
});

test("Mac refreshStartTimes warms many pids without changing identity answers", mac, () => {
  const started = processStartTime(process.pid, { fresh: true });
  assert.ok(started);
  refreshStartTimes([process.pid]);
  assert.equal(processStartTime(process.pid), started);
  assert.equal(processMatchesStartStrict(process.pid, started, { fresh: false }), true);
  // A pid that is not in the process table must fail closed, not inherit a
  // neighbour's cached value.
  refreshStartTimes([process.pid, 999_999]);
  assert.equal(processMatchesStartStrict(999_999, started, { fresh: false }), false);
});

test("Mac asynchronous identity reads give the synchronous answers", mac, async () => {
  const started = processStartTime(process.pid, { fresh: true });
  assert.ok(started);
  assert.equal(await processStartTimeAsync(process.pid, { fresh: true }), started);
  assert.equal(await processMatchesStartStrictAsync(process.pid, started), true);
  assert.equal(await processMatchesStartStrictAsync(process.pid, started + 1000), false);
  assert.equal(await processMatchesStartAsync(process.pid, started + 1000), true, "tolerant check allows the lstart rounding window");
  assert.equal(await processMatchesStartAsync(process.pid, started + 60_000), false);
  // An out-of-range pid in the same batch must not blank out the live one.
  assert.equal(await refreshStartTimesAsync([process.pid, 999_999]), true);
  assert.equal(await processMatchesStartStrictAsync(process.pid, started, { fresh: false }), true);
  assert.equal(await processMatchesStartStrictAsync(999_999, started, { fresh: false }), false);
});

test("Mac killProcessTreeAsync ends a tree that ignores SIGTERM without blocking the event loop", mac, async () => {
  const child = spawn("/bin/sh", ["-c", 'trap "" HUP TERM; /bin/sleep 30 & echo $!; wait'], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  const grandchild = await new Promise<number>((resolve, reject) => {
    child.stdout!.once("data", (chunk: Buffer) => resolve(Number(String(chunk).trim())));
    child.once("error", reject);
  });
  assert.ok(processExists(grandchild));
  let ticks = 0;
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    ticks += 1;
  }, 5);
  const started = performance.now();
  try {
    await killProcessTreeAsync(child.pid!, { waitMs: 400, hangup: true });
  } finally {
    clearInterval(timer);
  }
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 350, `grace period was waited out (${Math.round(elapsed)} ms)`);
  assert.ok(ticks >= 20 && maxGap < 150, `event loop kept running: ${ticks} ticks, max gap ${Math.round(maxGap)} ms`);
  for (let i = 0; i < 100 && (processExists(child.pid!) || processExists(grandchild)); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(processExists(grandchild), false, "a job ignoring SIGHUP and SIGTERM is SIGKILLed");
  assert.equal(processExists(child.pid!), false);
});

test("isolated TERMBRIDGE_HOME must not use the production LaunchAgent plist", mac, () => {
  const isolated = fs.mkdtempSync(path.join(os.tmpdir(), "tb-agent-home-"));
  const previousHome = process.env.TERMBRIDGE_HOME;
  const previousLabel = process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL;
  const productionPlist = path.join(os.homedir(), "Library", "LaunchAgents", "io.termbridge.daemon.plist");
  process.env.TERMBRIDGE_HOME = isolated;
  delete process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL;
  try {
    const label = launchAgentLabel();
    const file = launchAgentPlistPath();
    assert.match(label, /^io\.termbridge\.daemon\.home-[0-9a-f]{12}$/);
    assert.notEqual(file, productionPlist);
    assert.ok(file.startsWith(isolated), file);
    assert.notEqual(path.resolve(isolated), path.resolve(defaultStateRoot()));
    process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL = "io.termbridge.daemon";
    assert.throws(() => launchAgentLabel(), /production LaunchAgent label/);
  } finally {
    if (previousHome === undefined) delete process.env.TERMBRIDGE_HOME;
    else process.env.TERMBRIDGE_HOME = previousHome;
    if (previousLabel === undefined) delete process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL;
    else process.env.TERMBRIDGE_LAUNCH_AGENT_LABEL = previousLabel;
    fs.rmSync(isolated, { recursive: true, force: true });
  }
});
