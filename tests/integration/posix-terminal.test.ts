import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-posix-"));
process.env.TERMBRIDGE_HOME = home;
const { spawnWorkerProcess, waitForWorker } = await import("../../apps/daemon/worker-spawn.js");
const { WorkerClient } = await import("../../apps/daemon/worker-client.js");
const { processExists } = await import("../../packages/security/index.js");
const { quotePosixArg } = await import("../../packages/platform/index.js");
const { sendCtrlC, spawnManagedPty } = await import("../../packages/terminal-core/index.js");
const { stripAnsi } = await import("../../packages/protocol/index.js");
const { interruptForegroundGroup, processStartTime, terminalProcessGroups } =
  await import("../../packages/process-control/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

// recent_output only reflects output that already reached the disk segment, so
// every wait here is bounded by the worker's write chain, not by the shell. Under
// a loaded suite (the rest of the integration run competing for I/O) that chain
// can lag by seconds, so the bound is generous: these waits assert that a thing
// happens, and the test timeout is what catches a thing that never happens.
async function until(check: () => Promise<boolean>, message: string | (() => string), timeout = 15000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 75));
  }
  assert.fail(typeof message === "function" ? message() : message);
}

after(() => { killHomeWorkers(); fs.rmSync(home, { recursive: true, force: true }); });

for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: UTF-8, initial command state, resize, Ctrl+C, and background cleanup`, {
    skip: process.platform !== "darwin", timeout: 60000
  }, async () => {
    process.env.TERMBRIDGE_SHELL = shell;
    process.env.LC_ALL = "C"; // Even a minimal launch environment must accept Unicode.
    const dir = path.join(home, `工作 space '${path.basename(shell)}`);
    fs.mkdirSync(dir, { recursive: true });
    const childFile = path.join(dir, "child.pid");
    const id = randomUUID();
    spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 100, rows: 24,
      command: `export PS1='tb-test> '; export TB_TEST_VALUE='中文'; cd ${quotePosixArg(dir)}; ${joinedOutput("init-", "complete")}` });
    const meta = await waitForWorker(id, 10000, 1);
    assert.equal(meta.shellKind, path.basename(shell));
    assert.ok(meta.startedAt && meta.ptyStartedAt);
    const client = new WorkerClient(meta.pipe);
    const hasOutput = async (marker: string) => {
      const result = await client.request<{ recent_output: string }>("inspect");
      return result.recent_output.includes(marker);
    };
    try {
      await client.connect();
      await until(() => hasOutput("init-complete"), "initial command never executed");
      const cwdFile = path.join(home, `cwd-${path.basename(shell)}`);
      await client.request("send", { text: `printf '%s' "$PWD" > ${quotePosixArg(cwdFile)}; printf '%s%s\\n' 'state-' "$TB_TEST_VALUE"`, submit: true });
      await until(() => hasOutput("state-中文"), "initial export state was lost");
      assert.equal(fs.realpathSync(fs.readFileSync(cwdFile, "utf8")), fs.realpathSync(dir));
      await client.request("resize", { cols: 93, rows: 31 });
      const view = await client.request<{ screen: { cols: number; rows: number } }>("inspect");
      assert.equal(view.screen.cols, 93);
      assert.equal(view.screen.rows, 31);

      await client.request("send", { text: `${joinedOutput("busy-", "started")}; sleep 60`, submit: true });
      await until(() => hasOutput("busy-started"), "foreground job never started");
      await client.request("stop", { force: false });
      // Soft stop acknowledges Ctrl+C delivery, not completion of the shell's
      // signal handler. Wait for its prompt before sending another command.
      let lastPlain = "";
      let lastStore: unknown = null;
      await until(
        async () => {
          const result = await client.request<{
            recent_output_plain: string;
            durable_seq?: number;
            latest_seq?: number;
            pending_bytes?: number;
            persistence_state?: string;
          }>("inspect");
          lastPlain = result.recent_output_plain;
          lastStore = {
            durable: result.durable_seq,
            latest: result.latest_seq,
            pending: result.pending_bytes,
            persistence: result.persistence_state
          };
          return lastPlain.endsWith("tb-test> ");
        },
        // This one has been intermittent and hard to catch. Report the state that
        // tells the two candidate causes apart: a job still alive means the
        // interrupt never reached it, an empty child list means it did and the
        // prompt simply had not been persisted yet.
        () => {
          let children = "(unreadable)";
          try {
            children = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid=,tpgid=,stat=,command="], { encoding: "utf8" })
              .split("\n")
              .filter((line) => line.trim().split(/\s+/)[1] === String(meta.ptyPid))
              .map((line) => line.trim())
              .join(" | ") || "(no children)";
          } catch {
            // leave the placeholder
          }
          const groups = terminalProcessGroups(meta.ptyPid!);
          return [
            "Ctrl+C failed to restore the shell prompt",
            `  tail=${JSON.stringify(lastPlain.slice(-160))}`,
            `  shellChildren=${children}`,
            `  groups=${JSON.stringify(groups)}`,
            `  store=${JSON.stringify(lastStore)}`
          ].join("\n");
        }
      );
      await client.request("send", { text: joinedOutput("interrupt-", "recovered"), submit: true });
      await until(() => hasOutput("interrupt-recovered"), "Ctrl+C failed to restore the shell");
      assert.ok(processExists(meta.ptyPid!));

      await client.request("send", { text: `sleep 90 & printf '%s' $! > ${quotePosixArg(childFile)}; wait`, submit: true });
      await until(async () => fs.existsSync(childFile) && Number(fs.readFileSync(childFile, "utf8")) > 0, "background job pid missing");
      const childPid = Number(fs.readFileSync(childFile, "utf8"));
      assert.ok(processExists(childPid));
      await client.request("stop", { force: true });
      await until(async () => !processExists(childPid) && !processExists(meta.ptyPid!), "force-stop left a background job or shell alive");
    } catch (error) {
      console.error(await client.request("inspect"));
      throw error;
    } finally {
      try { await client.request("shutdown"); } catch { /* already exited */ }
      client.close();
      killHomeWorkers();
    }
  });
}

// macOS enables neither zsh's HIST_IGNORE_SPACE nor bash's
// HISTCONTROL=ignorespace, so an interactive shell records every line it reads
// into the user's history file. The initial command therefore travels in the
// environment and only a fixed literal is ever typed.
for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: the initial command never reaches the shell history file`, {
    skip: process.platform !== "darwin", timeout: 60000
  }, async () => {
    const dot = fs.mkdtempSync(path.join(home, "dot-"));
    // zsh takes HISTFILE from /etc/zshrc as ${ZDOTDIR:-$HOME}/.zsh_history; bash
    // honours HISTFILE directly. Both keep this test off the real history file.
    const histFile = path.join(dot, shell.endsWith("zsh") ? ".zsh_history" : ".bash_history");
    // tests/helpers/shell.ts owns ZDOTDIR / TERMBRIDGE_ZDOTDIR for the whole file
    // and removes them on exit, so put the originals back rather than deleting them.
    const previousZdotdir = process.env.ZDOTDIR;
    const previousTbZdotdir = process.env.TERMBRIDGE_ZDOTDIR;
    const previousHistfile = process.env.HISTFILE;
    process.env.TERMBRIDGE_SHELL = shell;
    process.env.ZDOTDIR = dot;
    process.env.TERMBRIDGE_ZDOTDIR = dot;
    process.env.HISTFILE = histFile;
    const secret = `s3cret-${randomUUID()}`;
    const id = randomUUID();
    spawnWorkerProcess({
      id, generation: 1, cwd: home, cols: 100, rows: 24,
      command: `export TB_SECRET=${quotePosixArg(secret)}`
    });
    const meta = await waitForWorker(id, 10000, 1);
    const client = new WorkerClient(meta.pipe);
    try {
      await client.connect();
      // The command still takes effect in the interactive session...
      await client.request("send", { text: `printf '%s%s\\n' 'carried-' "$TB_SECRET"`, submit: true });
      await until(async () => {
        const result = await client.request<{ recent_output: string }>("inspect");
        return result.recent_output.includes(`carried-${secret}`);
      }, "initial command never took effect in the shell session");
      // The environment is cleared before eval runs, so nothing the initial
      // command starts inherits the command text -- readable through
      // /proc/<pid>/environ on Linux, and by the process itself anywhere.
      const childEnvFile = path.join(dot, "child-env.txt");
      await client.request("send", { text: `env > ${quotePosixArg(childEnvFile)}`, submit: true });
      await until(async () => fs.existsSync(childEnvFile), "child environment was never captured");
      const childEnv = fs.readFileSync(childEnvFile, "utf8");
      assert.ok(!childEnv.includes("TERMBRIDGE_INITIAL_COMMAND"), "the initial command survived in a child's environment");
      assert.ok(!childEnv.includes("tb_init"), "the initial command's shell copy was exported");

      // ...and a clean exit is what makes the shell flush its history file.
      await client.request("send", { text: "exit", submit: true });
      await until(
        async () => fs.existsSync(histFile) && fs.readFileSync(histFile, "utf8").includes("exit"),
        "shell never flushed its history file"
      );
      const history = fs.readFileSync(histFile, "utf8");
      assert.ok(!history.includes(secret), `initial command leaked its value into ${histFile}`);
      // What the shell recorded names the variable; it never contains its value.
      assert.match(history, /\$TERMBRIDGE_INITIAL_COMMAND/);
    } finally {
      try { await client.request("shutdown"); } catch { /* already exited */ }
      client.close();
      killHomeWorkers();
      if (previousZdotdir === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = previousZdotdir;
      if (previousTbZdotdir === undefined) delete process.env.TERMBRIDGE_ZDOTDIR;
      else process.env.TERMBRIDGE_ZDOTDIR = previousTbZdotdir;
      if (previousHistfile === undefined) delete process.env.HISTFILE;
      else process.env.HISTFILE = previousHistfile;
    }
  });
}

test("a managed zsh uses TERMBRIDGE_ZDOTDIR instead of the host ZDOTDIR", {
  skip: process.platform !== "darwin", timeout: 30000
}, async () => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), "tb-host-zdot-"));
  const isolated = fs.mkdtempSync(path.join(home, "isolated-zdot-"));
  fs.writeFileSync(path.join(host, ".zshrc"), "printf '%s\\n' HOST_ZSHRC_LEAK\n");
  const previousZdotdir = process.env.ZDOTDIR;
  const previousTbZdotdir = process.env.TERMBRIDGE_ZDOTDIR;
  process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  process.env.ZDOTDIR = host;
  process.env.TERMBRIDGE_ZDOTDIR = isolated;
  let output = "";
  const { pty } = spawnManagedPty({
    cwd: home, cols: 80, rows: 24,
    initialCommand: `printf 'zdot-%s\\n' "$ZDOTDIR"`
  });
  pty.onData((data: string) => { output += data; });
  try {
    await until(
      async () => output.includes(`zdot-${isolated}`),
      () => `managed shell did not use TERMBRIDGE_ZDOTDIR; tail=${JSON.stringify(output.slice(-200))}`
    );
    assert.equal(output.includes("HOST_ZSHRC_LEAK"), false, "host ZDOTDIR leaked into the managed shell");
  } finally {
    try { pty.kill(); } catch { /* already gone */ }
    if (previousZdotdir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = previousZdotdir;
    if (previousTbZdotdir === undefined) delete process.env.TERMBRIDGE_ZDOTDIR;
    else process.env.TERMBRIDGE_ZDOTDIR = previousTbZdotdir;
    fs.rmSync(host, { recursive: true, force: true });
  }
});

// A soft stop signals the terminal's foreground process group -- but only when
// a job actually holds it, because signalling an idle zsh at its prompt leaves
// it unable to read the next command. The shell also owns the terminal while it
// is forking; that window is the deferred-handoff case below.
test("a soft stop signals the foreground job's group and leaves an idle shell alone", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  let output = "";
  const { pty } = spawnManagedPty({ cwd: home, cols: 100, rows: 24, initialCommand: "export PS1='tb-test> '" });
  const startedAt = processStartTime(pty.pid);
  pty.onData((data: string) => { output += data; });
  try {
    await until(async () => output.includes("tb-test> "), "shell never reached its prompt");
    const idle = terminalProcessGroups(pty.pid);
    assert.ok(idle, "the shell's process groups are readable");
    assert.equal(idle.foreground, idle.own, "an idle shell owns its own terminal");
    assert.equal(interruptForegroundGroup(pty.pid, startedAt), false, "an idle shell must not be signalled");

    pty.write("sleep 60\r");
    await until(async () => {
      const groups = terminalProcessGroups(pty.pid);
      return Boolean(groups && groups.foreground !== groups.own);
    }, "the job never took the terminal foreground");
    const jobGroup = terminalProcessGroups(pty.pid)!.foreground;
    sendCtrlC(pty, startedAt);
    await until(async () => !processExists(jobGroup), "the soft stop left the foreground job running");
    await until(
      async () => terminalProcessGroups(pty.pid)?.foreground === idle.own,
      "the shell never took its terminal back"
    );
  } finally {
    try { pty.kill(); } catch { /* already gone */ }
  }
});

// keep_awake holds a macOS idle-sleep assertion for the life of the worker, so a
// long build or watch is not paused by idle sleep. caffeinate -w releases it on
// its own, which is what makes a crashed or force-stopped worker safe.
test("keep_awake holds an idle-sleep assertion for the worker's lifetime", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  const assertionsFor = (workerPid: number) =>
    execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("caffeinate") && line.includes(`-w ${workerPid}`));

  for (const keepAwake of [true, false]) {
    const id = randomUUID();
    spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 100, rows: 24, keepAwake });
    const meta = await waitForWorker(id, 10000, 1);
    const client = new WorkerClient(meta.pipe);
    try {
      await client.connect();
      await until(
        async () => assertionsFor(meta.pid).length === (keepAwake ? 1 : 0),
        `keep_awake=${keepAwake} did not produce ${keepAwake ? "one" : "no"} power assertion`
      );
      const view = await client.request<{ keep_awake?: boolean }>("inspect");
      assert.equal(view.keep_awake, keepAwake);
    } finally {
      try { await client.request("shutdown"); } catch { /* already exited */ }
      client.close();
      killHomeWorkers();
    }
    await until(async () => assertionsFor(meta.pid).length === 0, "the assertion outlived its worker");
  }
});

test("set_keep_awake toggles the idle-sleep assertion on a live worker", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  const assertionsFor = (workerPid: number) =>
    execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" })
      .split("\n")
      .filter((line) => line.includes("caffeinate") && line.includes(`-w ${workerPid}`));
  const id = randomUUID();
  spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 100, rows: 24, keepAwake: false });
  const meta = await waitForWorker(id, 10000, 1);
  const client = new WorkerClient(meta.pipe);
  try {
    await client.connect();
    assert.equal((await client.request<{ keep_awake?: boolean }>("inspect")).keep_awake, false);
    const enabled = await client.request<{ keep_awake?: boolean }>("set_keep_awake", { keep_awake: true });
    assert.equal(enabled.keep_awake, true);
    await until(async () => assertionsFor(meta.pid).length === 1, "set_keep_awake true did not start caffeinate");
    assert.equal((await client.request<{ keep_awake?: boolean }>("inspect")).keep_awake, true);
    const disabled = await client.request<{ keep_awake?: boolean }>("set_keep_awake", { keep_awake: false });
    assert.equal(disabled.keep_awake, false);
    await until(async () => assertionsFor(meta.pid).length === 0, "set_keep_awake false left caffeinate running");
    assert.equal((await client.request<{ keep_awake?: boolean }>("inspect")).keep_awake, false);
    assert.equal(processExists(meta.pid), true, "release killed the worker");
  } finally {
    try { await client.request("shutdown"); } catch { /* already exited */ }
    client.close();
    killHomeWorkers();
  }
});

// `printf x; sleep 60` reaches the terminal from the shell itself, so a stop can
// arrive while the shell still owns the foreground and the job has not forked.
// The interrupt byte then hits the shell, and zsh goes on to wait for the child
// it starts next: the job runs to completion and no prompt comes back. Freezing
// the process group the instant the builtin's output lands makes that window
// deterministic instead of a few-percent flake.
test("a soft stop still interrupts a job that takes the terminal after the byte is written", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  let output = "";
  const { pty } = spawnManagedPty({ cwd: home, cols: 100, rows: 24, initialCommand: "export PS1='tb-test> '" });
  const startedAt = processStartTime(pty.pid);
  pty.onData((data: string) => { output += data; });
  try {
    await until(async () => output.includes("tb-test> "), "shell never reached its prompt");
    output = "";
    let frozen = false;
    pty.onData((data: string) => {
      if (frozen || !(output + data).includes("busy-started")) return;
      frozen = true;
      try { process.kill(-pty.pid, "SIGSTOP"); } catch { /* already gone */ }
    });
    pty.write("printf '%s%s\\n' 'busy-' 'started'; sleep 45\r");
    await until(async () => frozen, "the builtin's output never arrived");

    const groups = terminalProcessGroups(pty.pid);
    assert.ok(groups, "the shell's process groups are readable");
    assert.equal(groups.foreground, groups.own, "the job must not have taken the terminal yet");

    const pending = sendCtrlC(pty, startedAt);
    assert.ok(pending, "a declined foreground gate must leave a deferred interrupt");
    try { process.kill(-pty.pid, "SIGCONT"); } catch { /* already gone */ }

    await until(async () => stripAnsi(output).trimEnd().endsWith("tb-test>"), "the deferred interrupt never restored the prompt");
    const alive = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
      .split("\n").filter((line) => line.trim().split(/\s+/)[1] === String(pty.pid) && line.includes("sleep 45"));
    assert.equal(alive.length, 0, "the job outlived the soft stop");
  } finally {
    try { process.kill(-pty.pid, "SIGKILL"); } catch { /* already gone */ }
  }
});
