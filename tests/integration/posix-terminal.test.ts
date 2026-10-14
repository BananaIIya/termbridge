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
const { spawnWorkerProcess, waitForWorker } = await import("../helpers/worker-process.js");
const { WorkerClient } = await import("../helpers/worker-client.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { quotePosixArg } = await import("../../packages/platform/index.js");
const { terminalProcessGroups } = await import("../../packages/process-control/index.js");
const { diagnosticsPath } = await import("../../packages/diagnostics/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");
const { readTerminalExit } = await import("../helpers/reference/disk.js");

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

// The managed shell keeps a private HISTFILE and ignores leading spaces, so the
// wrapper line and the initial command stay out of the user's history. The
// command text still travels in the environment and is unset before it runs.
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
      let shown = "";
      let raw = "";
      await until(async () => {
        const result = await client.request<{ recent_output: string; recent_output_plain: string }>("inspect");
        shown = result.recent_output_plain;
        raw = result.recent_output;
        return shown.includes(`carried-${secret}`);
      }, "initial command never took effect in the shell session");
      assert.match(raw, /\$ export TB_SECRET=/, "the initial command was not echoed on screen");
      assert.doesNotMatch(shown, /\$ export TB_SECRET=/, "plain output leaves the echoed command out");
      assert.doesNotMatch(shown, /tb_init=|TERMBRIDGE_INTEGRATION=/);
      // The environment is cleared before eval runs, so nothing the initial
      // command starts inherits the command text -- readable through
      // /proc/<pid>/environ on Linux, and by the process itself anywhere.
      const childEnvFile = path.join(dot, "child-env.txt");
      await client.request("send", { text: `env > ${quotePosixArg(childEnvFile)}`, submit: true });
      await until(async () => fs.existsSync(childEnvFile), "child environment was never captured");
      const childEnv = fs.readFileSync(childEnvFile, "utf8");
      assert.ok(!childEnv.includes("TERMBRIDGE_INITIAL_COMMAND"), "the initial command survived in a child's environment");
      assert.ok(!childEnv.includes("tb_init"), "the initial command's shell copy was exported");
      assert.ok(!childEnv.includes("TERMBRIDGE_INTEGRATION="), "the integration script path leaked into a child's environment");

      // ...and a clean exit is what makes the shell flush its private history file.
      await client.request("send", { text: "exit", submit: true });
      const { runDirectory } = await import("../../packages/command-runs/index.js");
      const privateHist = path.join(runDirectory(id, 1), "shell_history");
      await until(
        async () => fs.existsSync(privateHist) && fs.readFileSync(privateHist, "utf8").includes("exit"),
        "shell never flushed its private history file"
      );
      const history = fs.readFileSync(privateHist, "utf8");
      assert.ok(!history.includes(secret), `initial command leaked its value into ${privateHist}`);
      assert.ok(!history.includes("TERMBRIDGE_INITIAL_COMMAND"), history);
      assert.ok(!history.includes("tb_init"), history);
      assert.ok(!history.includes("TERMBRIDGE_INTEGRATION"), `the bootstrap line reached ${privateHist}: ${history}`);
      if (fs.existsSync(histFile)) {
        const leaked = fs.readFileSync(histFile, "utf8");
        assert.ok(!leaked.includes(secret) && !leaked.includes("tb_init"), leaked);
      }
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
  const id = randomUUID();
  spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 80, rows: 24, command: `printf 'zdot-%s\\n' "$ZDOTDIR"; ${joinedOutput("zdot-", "done")}` });
  const meta = await waitForWorker(id, 10000, 1);
  const client = new WorkerClient(meta.pipe);
  let output = "";
  try {
    await client.connect();
    await until(
      async () => {
        output = (await client.request<{ recent_output_plain: string }>("inspect")).recent_output_plain;
        return output.includes("zdot-done");
      },
      () => `managed shell never ran its initial command; tail=${JSON.stringify(output.slice(-200))}`
    );
    assert.ok(output.includes(`zdot-${isolated}`), `managed shell did not use TERMBRIDGE_ZDOTDIR; tail=${JSON.stringify(output.slice(-200))}`);
    assert.equal(output.includes("HOST_ZSHRC_LEAK"), false, "host ZDOTDIR leaked into the managed shell");
  } finally {
    try { await client.request("shutdown"); } catch { /* already exited */ }
    client.close();
    killHomeWorkers();
    if (previousZdotdir === undefined) delete process.env.ZDOTDIR;
    else process.env.ZDOTDIR = previousZdotdir;
    if (previousTbZdotdir === undefined) delete process.env.TERMBRIDGE_ZDOTDIR;
    else process.env.TERMBRIDGE_ZDOTDIR = previousTbZdotdir;
    fs.rmSync(host, { recursive: true, force: true });
  }
});

// A soft stop signals the terminal's foreground process group -- but only when
// a job actually holds it, because signalling an idle zsh at its prompt leaves
// it unable to read the next command.
test("a soft stop signals the foreground job's group and leaves an idle shell alone", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  const { meta, client } = await startManagedShell("/bin/zsh");
  const prompt = async () => (await client.request<{ recent_output_plain: string }>("inspect")).recent_output_plain;
  try {
    const idle = terminalProcessGroups(meta.ptyPid!);
    assert.ok(idle, "the shell's process groups are readable");
    assert.equal(idle.foreground, idle.own, "an idle shell owns its own terminal");
    // An idle shell at its prompt: the stop is a no-op and the next command still runs.
    await client.request("stop", { force: false });
    await client.request("send", { text: joinedOutput("idle-", "survived"), submit: true });
    await until(async () => (await prompt()).includes("idle-survived"), "the soft stop on an idle shell broke its prompt");

    await client.request("send", { text: "sleep 60", submit: true });
    await until(async () => {
      const groups = terminalProcessGroups(meta.ptyPid!);
      return Boolean(groups && groups.foreground !== groups.own);
    }, "the job never took the terminal foreground");
    const jobGroup = terminalProcessGroups(meta.ptyPid!)!.foreground;
    await client.request("stop", { force: false });
    await until(async () => !processExists(jobGroup), "the soft stop left the foreground job running");
    await until(
      async () => terminalProcessGroups(meta.ptyPid!)?.foreground === idle.own,
      "the shell never took its terminal back"
    );
  } finally {
    try { await client.request("shutdown"); } catch { /* already exited */ }
    client.close();
    killHomeWorkers();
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
// it starts next: the job runs to completion and no prompt comes back. The
// shell holds that window open itself: it ignores INT while a builtin idles
// for 400 ms, then restores the trap and forks the job, so the byte lands on
// the shell and the job takes the terminal afterwards, deterministically.
test("a soft stop still interrupts a job that takes the terminal after the byte is written", {
  skip: process.platform !== "darwin", timeout: 60000
}, async () => {
  const { meta, client } = await startManagedShell("/bin/zsh");
  const shellPid = meta.ptyPid!;
  const diagnosticsSink = diagnosticsPath();
  let output = "";
  try {
    client.onNotification = (note) => {
      if (note.method === "terminal.output") output += note.params.data;
    };
    await client.request("subscribe", {});
    await client.request("send", {
      text: "printf '%s%s\\n' 'busy-' 'started'; trap '' INT; read -t 0.4 -k 1; trap - INT; sleep 45",
      submit: true
    });
    await until(async () => output.includes("busy-started"), "the builtin's output never arrived");

    const groups = terminalProcessGroups(shellPid);
    assert.ok(groups, "the shell's process groups are readable");
    assert.equal(groups.foreground, groups.own, "the job must not have taken the terminal yet");

    await client.request("stop", { force: false });

    await until(async () => (await client.request<{ recent_output_plain: string }>("inspect")).recent_output_plain.trimEnd().endsWith("tb-test>"), "the deferred interrupt never restored the prompt");
    const alive = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" })
      .split("\n").filter((line) => line.trim().split(/\s+/)[1] === String(shellPid) && line.includes("sleep 45"));
    assert.equal(alive.length, 0, "the job outlived the soft stop");
    // The sink rotates at 1 MB, so match on the shell pid across both files
    // rather than slicing from a byte offset. The watch records its outcome
    // when it fires or when its window expires, so give it the window.
    const softStopRows = () => [diagnosticsSink, `${diagnosticsSink}.1`]
      .filter((file) => fs.existsSync(file))
      .flatMap((file) => fs.readFileSync(file, "utf8").split("\n"))
      .filter((line) => line.includes('"kind":"soft_stop"') && line.includes(`"shell_pid":${shellPid},`))
      .map((line) => JSON.parse(line) as { outcome?: string });
    await until(async () => softStopRows().length > 0, "the soft stop never recorded an outcome", 3000);
    const diagRows = softStopRows();
    assert.ok(
      diagRows.some((row) => row.outcome === "deferred_fired"),
      `deferred interrupt must record deferred_fired, rows=${JSON.stringify(diagRows.slice(-5))}`
    );
  } finally {
    try { await client.request("shutdown"); } catch { /* already exited */ }
    client.close();
    killHomeWorkers();
  }
});

async function startManagedShell(shell: string) {
  process.env.TERMBRIDGE_SHELL = shell;
  const dir = fs.mkdtempSync(path.join(home, "jobs-"));
  const id = randomUUID();
  spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 100, rows: 24, command: "export PS1='tb-test> '" });
  const meta = await waitForWorker(id, 10000, 1);
  const client = new WorkerClient(meta.pipe);
  await client.connect();
  await until(async () => (await client.request<{ recent_output: string }>("inspect")).recent_output.includes("tb-test> "), "shell never reached its prompt");
  const file = (name: string) => path.join(dir, name);
  const pidOf = (name: string) => (fs.existsSync(file(name)) ? Number(fs.readFileSync(file(name), "utf8")) : 0);
  const quoted = (name: string) => quotePosixArg(file(name));
  return { id, meta, client, pidOf, quoted };
}

const parentOf = (pid: number) => {
  try {
    return Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
  } catch {
    return 0;
  }
};

// Ending a terminal takes everything it started with it: a job still under the
// shell, a nohup'd one, and one that already left the shell's process tree. The
// shell is hung up (it ignores SIGTERM) rather than waited out and SIGKILLed.
for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: force stop ends every job the terminal started and hangs the shell up instead of SIGKILLing it`, {
    skip: process.platform !== "darwin", timeout: 60000
  }, async () => {
    const { id, meta, client, pidOf, quoted } = await startManagedShell(shell);
    let jobs: number[] = [];
    try {
      await client.request("send", {
        text: `sleep 91 & echo $! > ${quoted("bg")}; nohup sleep 92 >/dev/null 2>&1 & echo $! > ${quoted("nohup")}; (sleep 93 & echo $! > ${quoted("detached")})`,
        submit: true
      });
      await until(async () => ["bg", "nohup", "detached"].every((name) => pidOf(name) > 0), "jobs never started");
      jobs = ["bg", "nohup", "detached"].map(pidOf);
      // Precondition: the subshell's job has been reparented away from the shell.
      await until(async () => parentOf(jobs[2]!) === 1, "the detached job never left the shell's process tree");
      assert.ok(jobs.every((pid) => processExists(pid)));
      await client.request("stop", { force: true }, 10000);
      await until(
        async () => jobs.every((pid) => !processExists(pid)) && !processExists(meta.ptyPid!),
        () => `left running after force stop: ${jobs.filter((pid) => processExists(pid)).join(",") || "shell"}`
      );
      await until(async () => readTerminalExit(id, 1) !== null, "force stop never wrote its exit record");
      const exit = readTerminalExit(id, 1)!;
      assert.equal(exit.termination_reason, "force_stop");
      assert.notEqual(exit.exit_signal, 9, `the shell was SIGKILLed after the grace period instead of hanging up: ${JSON.stringify(exit)}`);
    } finally {
      jobs.forEach((pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
      try { await client.request("shutdown"); } catch { /* already exited */ }
      client.close();
      killHomeWorkers();
    }
  });
}

// A job that ignores SIGHUP and SIGTERM only ends with the SIGKILL that follows
// the grace period. The hung-up shell exits within milliseconds, well inside
// that period, and the worker used to exit along with it: the SIGKILL never went
// out and the job kept running under launchd, where the daemon cannot find it.
for (const request of ["stop", "shutdown"] as const) {
  test(`${request} still SIGKILLs a job that ignores SIGHUP and SIGTERM after the shell has exited`, {
    skip: process.platform !== "darwin", timeout: 60000
  }, async () => {
    const { meta, client, pidOf, quoted } = await startManagedShell("/bin/bash");
    let job = 0;
    try {
      await client.request("send", {
        text: `bash -c 'trap "" HUP TERM; echo $$ > "$1"; while :; do sleep 0.2; done' job ${quoted("job")}`,
        submit: true
      });
      await until(async () => pidOf("job") > 0, "the job never started");
      job = pidOf("job");
      assert.ok(processExists(job));
      await client.request(request, request === "stop" ? { force: true } : {}, 10000);
      await until(async () => !processExists(meta.pid), "the worker did not exit");
      await until(async () => !processExists(job), () => `job ${job} outlived its terminal (parent now ${parentOf(job)})`, 5000);
    } finally {
      if (job) { try { process.kill(job, "SIGKILL"); } catch { /* gone */ } }
      client.close();
      killHomeWorkers();
    }
  });
}

// A shell that exits on its own is a closed terminal: what it left in its
// session is hung up, and a job started with nohup keeps running. Once the
// shell exits the kernel detaches those jobs from the tty, and only their
// session id still ties them to it.
for (const shell of ["/bin/zsh", "/bin/bash"]) {
  test(`${shell}: a shell that exits on its own hangs up the jobs it leaves behind, but not nohup'd ones`, {
    skip: process.platform !== "darwin",
    timeout: 60000
  }, async () => {
    const { meta, client, pidOf, quoted } = await startManagedShell(shell);
    // zsh refuses to exit while it still owns running jobs, so disown them there.
    const background = shell.endsWith("zsh") ? "&!" : "&";
    let jobs: number[] = [];
    try {
      await client.request("send", {
        // The pause stands in for a person: nohup needs a moment to ignore SIGHUP
        // before anything can hang it up, in a real terminal as much as here.
        text: `sleep 94 ${background} echo $! > ${quoted("bg")}; nohup sleep 95 >/dev/null 2>&1 ${background} echo $! > ${quoted("nohup")}; sleep 0.2; exit`,
        submit: true
      });
      await until(async () => !processExists(meta.pid), "worker did not exit after the shell did");
      jobs = ["bg", "nohup"].map(pidOf);
      assert.ok(jobs.every((pid) => pid > 0), "jobs never started");
      await until(async () => !processExists(jobs[0]!), "the background job survived its terminal closing");
      assert.equal(processExists(jobs[1]!), true, "a nohup'd job must survive its terminal closing");
    } finally {
      jobs.forEach((pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } });
      client.close();
      killHomeWorkers();
    }
  });
}
