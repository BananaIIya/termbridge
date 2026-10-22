import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";

// Installer findings from the 2026-10-21 pre-release review: C3 (tmutil without
// a Time Machine destination), C4 (a disabled LaunchAgent label), L-c (moved
// release), L-d (unactionable errors) and L3 (terminal_prune approval).
// launchctl and tmutil are fakes here: no test touches launchd or Time Machine.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tb-installer-review-"));
process.env.TERMBRIDGE_HOME = path.join(sandbox, "state-root");
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const install = await import("../../apps/cli/install.js");
const launchAgent = await import("../../apps/cli/launch-agent.js");
const fsSafe = await import("../../packages/fs-safe/index.js");
const { installFiles } = await import("../../apps/cli/install-files.js");
const { launchAgentLabel, launchAgentPlistPath, stateRoot } = await import("../../packages/state-paths/index.js");

const mac = { skip: process.platform !== "darwin" };
type Call = { file?: string; args: string[]; timeoutMs?: number };

let counter = 0;
function withState<T>(run: (user: string, state: string) => T, options: { dotfiles?: boolean } = {}): T {
  const root = path.join(sandbox, `case-${counter += 1}`);
  const user = path.join(root, "home"), state = path.join(root, "state");
  fs.mkdirSync(user, { recursive: true }); fs.mkdirSync(state, { recursive: true });
  const original = os.homedir, previous = process.env.TERMBRIDGE_HOME, dotfiles = process.env.TERMBRIDGE_INSTALL_USER_DOTFILES;
  os.homedir = () => user;
  process.env.TERMBRIDGE_HOME = state;
  if (options.dotfiles) process.env.TERMBRIDGE_INSTALL_USER_DOTFILES = "1";
  try { return run(user, state); } finally {
    os.homedir = original;
    process.env.TERMBRIDGE_HOME = previous;
    if (dotfiles === undefined) delete process.env.TERMBRIDGE_INSTALL_USER_DOTFILES; else process.env.TERMBRIDGE_INSTALL_USER_DOTFILES = dotfiles;
  }
}

/** A fake launchctl: nothing is loaded, and bootstrap answers as `bootstrap` says. */
function fakeLaunchctl(options: { bootstrap: "ok" | "disabled" | "disabled-until-enabled"; loaded?: boolean }): Call[] {
  const calls: Call[] = [];
  let enabled = false;
  launchAgent.setLaunchctlRunnerForTests((args) => {
    calls.push({ args: [...args] });
    const ok = { stdout: "", stderr: "", status: 0 };
    const refused = { stdout: "", stderr: "Bootstrap failed: 5: Input/output error\nTry re-running the command as root for richer errors.", status: 5 };
    switch (args[0]) {
      case "print": return options.loaded ? ok : { stdout: "", stderr: "Could not find service", status: 113 };
      case "enable": enabled = true; return ok;
      case "bootstrap":
        if (options.bootstrap === "ok") return ok;
        if (options.bootstrap === "disabled-until-enabled" && enabled) return ok;
        return refused;
      case "bootout": return options.loaded ? ok : { stdout: "", stderr: "Boot-out failed: 3: No such process", status: 3 };
      default: return ok;
    }
  }, () => {});
  return calls;
}

afterEach(() => {
  launchAgent.setLaunchctlRunnerForTests();
  fsSafe.setBackupToolRunnerForTests();
});

/** C3 ------------------------------------------------------------------ */

function fakeBackupTools(destinationinfo: string | Error): Call[] {
  const calls: Call[] = [];
  fsSafe.setBackupToolRunnerForTests((file, args, timeoutMs) => {
    calls.push({ file, args: [...args], timeoutMs });
    if (args[0] === "destinationinfo") {
      if (destinationinfo instanceof Error) throw destinationinfo;
      return destinationinfo;
    }
    return "";
  });
  return calls;
}

test("C3: without a Time Machine destination install and uninstall never call tmutil add/removeexclusion", mac, () => withState(() => {
  const calls = fakeBackupTools("tmutil: No destinations configured.\n");
  const result = fsSafe.excludeVolatileStateFromBackups();
  assert.equal(result.timeMachine, false);
  assert.equal(result.spotlight, true);
  fsSafe.includeVolatileStateInBackups();
  assert.equal(calls.filter(call => call.args[0] === "destinationinfo").length, 1, "the answer is cached for the process");
  assert.deepEqual(calls.filter(call => call.file === "/usr/bin/tmutil" && call.args[0] !== "destinationinfo"), []);
  // An exclusion left from when a destination existed is cleared without tmutil.
  assert.ok(calls.some(call => call.file === "/usr/bin/xattr" && call.args[0] === "-d"));
}));

test("C3: a failing or hanging destinationinfo counts as no destination", mac, () => withState(() => {
  const calls = fakeBackupTools(Object.assign(new Error("spawnSync /usr/bin/tmutil ETIMEDOUT"), { code: "ETIMEDOUT" }));
  assert.equal(fsSafe.excludeVolatileStateFromBackups().timeMachine, false);
  assert.deepEqual(calls.filter(call => call.file === "/usr/bin/tmutil").map(call => call.args[0]), ["destinationinfo"]);
}));

test("C3: with a destination the exclusion runs, and every backup tool call is time-bounded", mac, () => withState(() => {
  const calls = fakeBackupTools("====================================================\nName          : Backup\nKind          : Local\nID            : 0F2C\n");
  assert.equal(fsSafe.excludeVolatileStateFromBackups().timeMachine, true);
  fsSafe.includeVolatileStateInBackups();
  const tm = calls.filter(call => call.file === "/usr/bin/tmutil").map(call => call.args[0]);
  assert.deepEqual(tm, ["destinationinfo", "removeexclusion", "addexclusion", "removeexclusion", "removeexclusion"]);
  for (const call of calls) assert.ok(call.timeoutMs! > 0 && call.timeoutMs! <= fsSafe.BACKUP_TOOL_TIMEOUT_MS);
  assert.ok(fsSafe.BACKUP_TOOL_TIMEOUT_MS <= 5000);
}));

test("C3: the docs keep saying the Time Machine step is skipped without Time Machine", () => {
  const docs = fs.readFileSync(path.join(import.meta.dirname, "../../docs/INSTALL.md"), "utf8").replace(/\s+/g, " ");
  assert.match(docs, /Time Machine step is skipped when Time Machine has no backup destination/);
});

/** C4 ------------------------------------------------------------------ */

test("C4: enable runs before bootstrap, so a label the user once disabled loads", mac, () => withState(() => {
  const calls = fakeLaunchctl({ bootstrap: "disabled-until-enabled" });
  const result = launchAgent.installLaunchAgent("/bin/true", [], stateRoot());
  assert.equal(result.warning, undefined);
  const verbs = calls.map(call => call.args[0]);
  assert.ok(verbs.indexOf("enable") >= 0 && verbs.indexOf("enable") < verbs.indexOf("bootstrap"), verbs.join(","));
  assert.ok(calls.some(call => call.args[0] === "enable" && call.args[1] === `gui/${process.getuid!()}/${launchAgentLabel()}`));
}));

test("C4: when launchd refuses the plist, install keeps it, finishes, and says how to load it", mac, () => withState(() => {
  fakeLaunchctl({ bootstrap: "disabled" });
  const { task, warning } = install.installLogonTask();
  assert.equal(task, launchAgentPlistPath());
  assert.ok(fs.existsSync(task), "the plist stays so the load command works");
  assert.match(warning!, /would not load it/);
  assert.match(warning!, /Bootstrap failed: 5/);
  assert.ok(warning!.includes(`launchctl enable gui/${process.getuid!()}/${launchAgentLabel()} && launchctl bootstrap gui/${process.getuid!()} '${launchAgentPlistPath()}'`), warning);
  assert.doesNotMatch(warning!, /\n/, "one line");
}));

test("C4: uninstall after an install whose LaunchAgent never loaded removes the plist and state", mac, () => withState((_user, state) => {
  fakeLaunchctl({ bootstrap: "disabled" });
  fakeBackupTools("tmutil: No destinations configured.\n");
  fsSafe.ensureStateDirs();
  const warning = installFiles([launchAgentPlistPath()], state, () => install.installLogonTask().warning);
  assert.ok(warning, "install completed with a warning, not a rollback");
  assert.ok(fs.existsSync(launchAgentPlistPath()));
  const result = install.runUninstall({ purge: true });
  assert.equal(result.purged, true);
  assert.equal(fs.existsSync(launchAgentPlistPath()), false);
  assert.equal(fs.existsSync(state), false);
}));

test("L-d: a loaded job without its plist names the exact bootout command", mac, () => withState(() => {
  fakeLaunchctl({ bootstrap: "ok", loaded: true });
  fs.rmSync(launchAgentPlistPath(), { force: true });
  const service = `gui/${process.getuid!()}/${launchAgentLabel()}`;
  assert.throws(() => launchAgent.launchAgentRollback(), (error: Error) => error.message.includes(`\`launchctl bootout ${service}\``) && /run install again/.test(error.message));
}));

/** L-c ----------------------------------------------------------------- */

test("L-c: a launcher whose release folder moved prints one line saying how to reinstall", { skip: process.platform === "win32" }, () => {
  const root = path.join(sandbox, "unpacked it's here");
  const entry = path.join(root, "dist", "apps", "cli", "main.js");
  fs.mkdirSync(path.dirname(entry), { recursive: true });
  fs.writeFileSync(entry, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const launcher = path.join(sandbox, "launcher dir", "termbridge");
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.writeFileSync(launcher, install.nodeLauncherScript(entry, path.join(sandbox, "state 'x'"), process.execPath), { mode: 0o755 });

  const ran = spawnSync(launcher, ["a b", "c"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(JSON.parse(ran.stdout), ["a b", "c"]);

  fs.renameSync(root, `${root}-moved`);
  const moved = spawnSync(launcher, ["inspect"], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(moved.status, 1);
  assert.equal(moved.stdout, "");
  assert.equal(moved.stderr.trimEnd().split("\n").length, 1, moved.stderr);
  assert.ok(moved.stderr.includes(entry));
  assert.match(moved.stderr, /moved or deleted.*node <new location>\/dist\/apps\/cli\/main\.js install/);
  assert.doesNotMatch(moved.stderr, /Cannot find module/);
});

/** L-d ----------------------------------------------------------------- */

test("L-d: a TOML syntax error in config.toml names the file", () => withState((user) => {
  const file = path.join(user, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "model = \"gpt\"\n[broken\n");
  assert.throws(() => install.writeCodexConfig(), (error: Error) => error.message.startsWith(`Cannot update ${file}: `));
  assert.equal(fs.readFileSync(file, "utf8"), "model = \"gpt\"\n[broken\n", "the file is left alone");
}));

test("L-d: purge after an edited TermBridge block names the change and how to continue; removing the block unblocks it", mac, () => withState((user, state) => {
  fakeLaunchctl({ bootstrap: "ok" });
  fakeBackupTools("tmutil: No destinations configured.\n");
  fsSafe.ensureStateDirs();
  const file = path.join(user, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "model = \"gpt\"\n");
  installFiles(install.clientIntegrationFiles(user, false), state, () => { install.writeCodexConfig(); install.writeUserSkill(); });
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(
    /(\[mcp_servers\.termbridge\.tools\.terminal_stop\]\napproval_mode = )"prompt"/, "$1\"approve\""));

  assert.throws(() => install.runUninstall({ purge: true }), (error: Error) => {
    assert.match(error.message, /^Purge deferred: nothing was purged/);
    assert.ok(error.message.includes(`${file}: mcp_servers.termbridge.tools.terminal_stop.approval_mode is "approve" (TermBridge wrote "prompt")`), error.message);
    assert.match(error.message, /change \[mcp_servers\.termbridge\] back .* or delete the \[mcp_servers\.termbridge\] table .* Then run `termbridge uninstall --purge` again\./s);
    assert.doesNotMatch(error.message, /Reconcile the files listed/);
    return true;
  });
  assert.ok(fs.existsSync(state), "nothing purged");

  // The user takes the block out by hand, as the message suggests.
  fs.writeFileSync(file, install.stripTomlPrefix(fs.readFileSync(file, "utf8"), "mcp_servers.termbridge").trim() + "\n# mine\n");
  const result = install.runUninstall({ purge: true });
  assert.equal(result.purged, true);
  assert.equal(fs.existsSync(state), false);
  assert.equal(fs.readFileSync(file, "utf8"), "model = \"gpt\"\n# mine\n", "the user's file is left as they made it");
}, { dotfiles: true }));

test("L-d: editing the block back to what TermBridge wrote also unblocks purge", mac, () => withState((user, state) => {
  fakeLaunchctl({ bootstrap: "ok" });
  fakeBackupTools("tmutil: No destinations configured.\n");
  fsSafe.ensureStateDirs();
  const file = path.join(user, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "model = \"gpt\"\n");
  installFiles(install.clientIntegrationFiles(user, false), state, () => { install.writeCodexConfig(); install.writeUserSkill(); });
  const installed = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, installed.replace("tool_timeout_sec = 130", "tool_timeout_sec = 999"));
  assert.throws(() => install.runUninstall({ purge: true }), /tool_timeout_sec is 999 \(TermBridge wrote 130\)/);
  fs.writeFileSync(file, installed);
  assert.equal(install.runUninstall({ purge: true }).purged, true);
  assert.equal(fs.readFileSync(file, "utf8"), "model = \"gpt\"\n");
}, { dotfiles: true }));

/** L3 ------------------------------------------------------------------ */

test("L3: Codex always asks before terminal_prune, which is marked destructive", () => {
  assert.match(install.mcpConfigBlock("node", ""), /\[mcp_servers\.termbridge\.tools\.terminal_prune\]\napproval_mode = "prompt"/);
  const docs = fs.readFileSync(path.join(import.meta.dirname, "../../docs/INSTALL.md"), "utf8");
  assert.match(docs, /`terminal_tasks` and `terminal_prune` are set to `"prompt"`/);
});
