import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { after, afterEach, test } from "node:test";
import { startDaemon, stopDaemon, type DaemonProcess } from "../helpers/daemon-process.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-command-runs-"));
process.env.TERMBRIDGE_HOME = home;
const { DaemonClient } = await import("../../packages/ipc-client/index.js");
const { readSavedRun } = await import("../../packages/command-runs/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

let daemon: DaemonProcess | undefined;
afterEach(async () => {
  if (daemon) {
    await stopDaemon(daemon);
    daemon = undefined;
  }
  killHomeWorkers();
});
after(() => fs.rmSync(home, { recursive: true, force: true }));

async function setup() {
  daemon = await startDaemon(home);
  const client = new DaemonClient();
  const created = await client.request<{ terminal?: { id: string; generation: number } }>("terminal.create", {
    name: randomUUID(),
    project_root: home
  });
  assert.equal(created.ok, true, created.message);
  const id = created.terminal!.id;
  async function start(command: string) {
    const operation_id = randomUUID();
    const accepted = await client.request<{ run?: { run_id: string; status?: string } }>("terminal.run", {
      id, generation: 1, command, operation_id, project_root: home
    });
    return { run: accepted.run, accepted, operation_id };
  }
  async function finish(run: { run_id: string }) {
    const waited = await client.request<{ run?: { status?: string; exit_code?: number | null; cwd_start?: string | null; cwd_end?: string | null; started_at?: number | null; ended_at?: number | null; start_seq?: number; end_seq?: number } }>("terminal.wait_run", {
      run_id: run.run_id, timeout_ms: 10000, project_root: home
    });
    assert.equal(waited.ok, true, waited.message);
    assert.equal(waited.run?.status, "COMPLETED", JSON.stringify(waited.run));
    assert.match(String(waited.output_cursor || ""), new RegExp(`^tb1:${id}:1:`));
    assert.equal(typeof waited.output, "string");
    return waited.run!;
  }
  return { client, id, start, finish };
}

for (const shell of ["zsh", "bash"]) test(`${shell} completed run boundaries include the final output immediately`, { timeout: 40000 }, async () => {
  const previous = process.env.TERMBRIDGE_SHELL;
  process.env.TERMBRIDGE_SHELL = `/bin/${shell}`;
  const { decodeCursor } = await import("../../packages/protocol/index.js");
  try {
    const h = await setup();
    for (const lines of [1, 6000, 1]) {
      const marker = `TAIL_${randomUUID()}`;
      const started = await h.start(`i=0; while [ "$i" -lt ${lines} ]; do printf '012345678901234567890123456789012345678901234567890123456789\\n'; i=$((i + 1)); done; printf '%s\\n' '${marker}'`);
      assert.equal(started.accepted.ok, true, started.accepted.message);
      const run = await h.finish(started.run!);
      assert.ok(run.end_seq! >= run.start_seq!);
      let cursor = `tb1:${h.id}:1:${run.start_seq}`;
      let output = "";
      do {
        const page = await h.client.request<{ content: string; next_cursor: string }>("terminal.read", { cursor, format: "events", max_bytes: 1048576, max_lines: 5000, project_root: home });
        assert.equal(page.ok, true, page.message);
        for (const event of JSON.parse(page.content) as Array<{ seq: number; text: string }>) {
          if (event.seq <= run.end_seq!) output += event.text;
        }
        assert.notEqual(page.next_cursor, cursor, "reading a finished run must advance");
        cursor = page.next_cursor;
      } while (decodeCursor(cursor)!.nextSeq <= run.end_seq!);
      assert.ok(output.includes(marker), `end_seq ${run.end_seq} must cover the tail without waiting for later output`);
    }
    h.client.close();
  } finally {
    if (previous === undefined) delete process.env.TERMBRIDGE_SHELL; else process.env.TERMBRIDGE_SHELL = previous;
  }
});

for (const shell of process.platform === "win32" ? ["powershell"] : ["zsh", "bash"]) test(`${shell} tracked commands preserve exit status, Unicode and real cwd`, async () => {
  const previous = process.env.TERMBRIDGE_SHELL;
  if (process.platform !== "win32") process.env.TERMBRIDGE_SHELL = `/bin/${shell}`;
  try {
    const h = await setup();
    const first = await h.start(joinedOutput("命令", "完成") + (process.platform === "win32" ? "; Set-Location ..; Write-Error 'expected failure'" : "; cd ..; false"));
    assert.equal(first.accepted.ok, true, JSON.stringify(first.accepted));
    const result = await h.finish(first.run!);
    assert.equal(result.exit_code, 1);
    assert.equal(fs.realpathSync(result.cwd_start!), fs.realpathSync(home));
    assert.equal(fs.realpathSync(result.cwd_end!), fs.realpathSync(path.dirname(home)));
    assert.ok(result.started_at && result.ended_at! >= result.started_at);
    const second = await h.start(joinedOutput("第二", "次"));
    assert.equal(second.accepted.ok, true, JSON.stringify(second.accepted));
    assert.equal((await h.finish(second.run!)).exit_code, 0);
    assert.equal(readSavedRun(h.id, 1, second.run!.run_id)!.status, "COMPLETED");
    const repeated = await h.client.request<{ run?: { ended_at?: number | null } }>("terminal.run", {
      id: h.id, generation: 1, command: joinedOutput("第二", "次"), operation_id: second.operation_id, project_root: home
    });
    assert.equal(repeated.run!.ended_at, readSavedRun(h.id, 1, second.run!.run_id)!.ended_at);
  } finally { if (previous === undefined) delete process.env.TERMBRIDGE_SHELL; else process.env.TERMBRIDGE_SHELL = previous; }
});

test("a running command rejects another run and Ctrl+C records completion", { timeout: 20000 }, async () => {
  const h = await setup();
  const first = await h.start(process.platform === "win32" ? "Start-Sleep -Seconds 60" : "sleep 60");
  assert.equal(first.accepted.ok, true);
  const started = Date.now() + 5000;
  while (Date.now() < started) {
    const saved = readSavedRun(h.id, 1, first.run!.run_id);
    if (saved && saved.status !== "QUEUED") break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(readSavedRun(h.id, 1, first.run!.run_id)?.status, "RUNNING", "Ctrl+C is only meaningful once the tracked command has started");
  const next = await h.start("echo must-not-execute");
  assert.equal(next.accepted.code, "RUN_BUSY");
  await h.client.request("terminal.stop", { id: h.id, generation: 1, project_root: home });
  const result = await h.finish(first.run!);
  assert.notEqual(result.exit_code, 0);
  const inspected = await h.client.request<{ terminal?: { status?: string } }>("terminal.inspect", { id: h.id, project_root: home });
  assert.notEqual(inspected.terminal?.status, "EXITED");
});

test("soft stop on a queued run settles and does not leak RUN_BUSY", { timeout: 20000 }, async () => {
  const h = await setup();
  const first = await h.start("sleep 60");
  assert.equal(first.accepted.ok, true);
  await h.client.request("terminal.stop", { id: h.id, generation: 1, project_root: home });
  const deadline = Date.now() + 5000;
  let status = readSavedRun(h.id, 1, first.run!.run_id)?.status ?? "QUEUED";
  while (Date.now() < deadline && ["QUEUED", "RUNNING"].includes(status)) {
    status = readSavedRun(h.id, 1, first.run!.run_id)?.status ?? status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.notEqual(status, "QUEUED", `soft stop left the run ${status}; it must not stay QUEUED`);
  const next = await h.start("printf ok");
  assert.equal(next.accepted.ok, true, next.accepted.message);
  assert.notEqual(next.accepted.code, "RUN_BUSY");
  await h.finish(next.run!);
});

test("zsh prompt hooks still execute after a failed tracked command", { skip: process.platform === "win32" }, async () => {
  const old = process.env.TERMBRIDGE_SHELL; process.env.TERMBRIDGE_SHELL = "/bin/zsh";
  try {
    const h = await setup();
    const prepared = await h.start("__tb_test_hook() { printf '%s%s\\n' 'CUSTOM_' 'HOOK'; }; precmd_functions+=(__tb_test_hook)");
    await h.finish(prepared.run!);
    const failed = await h.start("false"); assert.equal((await h.finish(failed.run!)).exit_code, 1);
    const deadline = Date.now() + 3000;
    const { OutputStore } = await import("../helpers/reference/output-store.js");
    const store = OutputStore.open(h.id, 1)!;
    try {
      let hits = [];
      do { hits = await store.search({ query: "CUSTOM_HOOK", maxHits: 10 }); if (hits.length >= 2) break; await new Promise(r => setTimeout(r, 75)); } while (Date.now() < deadline);
      assert.ok(hits.length >= 2, "Custom hook should run after setup and after failure");
    } finally { store.close(); }
  } finally { if (old === undefined) delete process.env.TERMBRIDGE_SHELL; else process.env.TERMBRIDGE_SHELL = old; }
});

test("a command exiting its shell preserves the exit code without inventing a final cwd", async () => {
  const h = await setup();
  const first = await h.start(process.platform === "win32" ? "Set-Location ..; exit 13" : "cd ..; exit 13");
  assert.equal(first.accepted.ok, true, JSON.stringify(first.accepted));
  const result = await h.finish(first.run!);
  assert.equal(result.exit_code, 13); assert.equal(result.cwd_end, null);
});
