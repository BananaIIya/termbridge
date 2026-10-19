// Pre-release worker regressions, driven on the worker socket the way the
// daemon talks to it. The worker under test is native/target/release/
// termbridge-worker (npm run build:worker) or TERMBRIDGE_WORKER_BIN.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-prerelease-"));
process.env.TERMBRIDGE_HOME = home;

const { spawnWorkerProcess, waitForWorker, logDirFor } = await import("../helpers/worker-process.js");
const { encodeFrame, FrameParser } = await import("../../packages/protocol/index.js");
const { currentAuthToken } = await import("../../packages/auth/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

after(() => {
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

type Frame = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string; data?: { code?: string } } };

class Wire {
  private readonly parser = new FrameParser();
  private readonly waiting = new Map<number, (frame: Frame) => void>();
  private nextId = 1;
  readonly notifications: Frame[] = [];

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk) => {
      for (const frame of this.parser.push(chunk) as Frame[]) {
        if (typeof frame.id === "number" && this.waiting.has(frame.id)) {
          this.waiting.get(frame.id)!(frame);
          this.waiting.delete(frame.id);
        } else if (frame.method) {
          this.notifications.push(frame);
        }
      }
    });
    socket.on("error", () => {});
  }

  static connect(pipe: string): Promise<Wire> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(pipe);
      socket.once("connect", () => resolve(new Wire(socket)));
      socket.once("error", reject);
    });
  }

  call(method: string, params: unknown = {}, timeoutMs = 10000): Promise<Frame> {
    const id = this.nextId++;
    this.socket.write(encodeFrame({ jsonrpc: "2.0", id, method, params, auth: currentAuthToken() }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      this.waiting.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  async result(method: string, params: unknown = {}, timeoutMs?: number): Promise<any> {
    const frame = await this.call(method, params, timeoutMs);
    assert.equal(frame.error, undefined, `${method} failed: ${JSON.stringify(frame.error)}`);
    return frame.result;
  }

  notify(method: string, params: unknown): void {
    this.socket.write(encodeFrame({ jsonrpc: "2.0", method, params, auth: currentAuthToken() }));
  }

  close(): void {
    this.socket.destroy();
  }
}

async function until(check: () => Promise<boolean> | boolean, what: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** A worker whose shell has drawn `prompt` and loaded the integration. */
async function startWorker(shell: "/bin/zsh" | "/bin/bash", prompt: string, extra: { cols?: number; rows?: number; env?: Record<string, string> } = {}) {
  const id = randomUUID();
  const spawned = spawnWorkerProcess({
    id,
    generation: 1,
    cwd: home,
    cols: extra.cols ?? 100,
    rows: extra.rows ?? 30,
    command: `export PS1='${prompt}> '`,
    env: { TERMBRIDGE_SHELL: shell, ...extra.env }
  });
  const meta = await waitForWorker(id, 20000, 1, spawned.child);
  const wire = await Wire.connect(meta.pipe);
  await until(async () => (await wire.result("inspect", { scrollback_lines: 0 })).command_integration.ready, "the shell integration to report ready", 20000);
  return { id, meta, wire };
}

const skip = process.platform !== "darwin" ? "native worker is macOS only" : false;

test("an echo marker without the terminal's nonce hides no later output", { skip, timeout: 60000 }, async () => {
  const { id, wire } = await startWorker("/bin/zsh", "tb-spoof");
  try {
    // Program output carrying the old un-nonced marker, then real output.
    await wire.result("send", { text: "printf '\\033]133;TermBridge;echo\\007'; echo SPOOF_$((40 + 2))", submit: true });
    await until(async () => (await wire.result("search", { query: "SPOOF_42" })).hits.length > 0, "search to find output after the forged marker");
    const inspect = await wire.result("inspect", { scrollback_lines: 0 });
    assert.match(inspect.recent_output_plain, /SPOOF_42/);
    const nonce = fs.readFileSync(path.join(logDirFor(id, 1), "echo-nonce"), "utf8").trim();
    assert.match(nonce, /^[0-9a-f-]{36}$/, "the journal records the nonce its echo markers carry");
  } finally {
    await wire.call("stop", { force: true }).catch(() => undefined);
    wire.close();
  }
});

test("a flood of combining marks on one cell keeps inspect under the frame limit", { skip, timeout: 120000 }, async () => {
  const { wire } = await startWorker("/bin/zsh", "tb-marks");
  try {
    // 9M combining acute accents on one "e": the snapshot used to be 18.9 MB.
    await wire.result("send", { text: "/usr/bin/perl -CS -e 'print qq(e), qq(\\x{301}) x 9_000_000, qq(\\nMARKS_), qq(DONE\\n)'", submit: true });
    await until(async () => (await wire.result("search", { query: "MARKS_DONE" })).hits.length > 0, "the marks to be written", 90000);
    const inspect = await wire.result("inspect", { wait_for_screen: true }, 30000);
    const size = Buffer.byteLength(JSON.stringify(inspect.screen));
    assert.ok(size < 4 * 1024 * 1024, `snapshot is ${size} bytes`);
    const row = inspect.screen.visible.concat(inspect.screen.scrollback).find((line: string) => line.startsWith("é"));
    assert.ok(row, "the marked cell is still shown");
    assert.ok([...row].length <= 1 + 8 + 1, `row keeps ${[...row].length} characters`);
  } finally {
    await wire.call("stop", { force: true }).catch(() => undefined);
    wire.close();
  }
});

test("a cursor-position query gets its reply on the PTY", { skip, timeout: 60000 }, async () => {
  const { wire } = await startWorker("/bin/bash", "tb-dsr");
  try {
    const started = Date.now();
    await wire.result("send", { text: "printf '\\033[6n'; IFS= read -rs -t 5 -d R pos; echo \"POS_${pos#*[}_\"END", submit: true });
    let text = "";
    await until(async () => {
      text = (await wire.result("inspect", { scrollback_lines: 0 })).recent_output_plain;
      return /POS_[^\n]*_END/.test(text);
    }, "the query's result", 20000);
    assert.match(text, /POS_\d+;\d+_END/, "the shell read a cursor position report");
    assert.ok(Date.now() - started < 4000, "answered without waiting out the read timeout");
  } finally {
    await wire.call("stop", { force: true }).catch(() => undefined);
    wire.close();
  }
});

test("subscribe works only as a request", { skip, timeout: 60000 }, async () => {
  const { wire } = await startWorker("/bin/zsh", "tb-sub");
  try {
    const outputs = () => wire.notifications.filter((note) => note.method === "terminal.output").length;
    const printed = async (word: string) => {
      await wire.result("send", { text: `echo ${word}_$((1 + 1))`, submit: true });
      await until(async () => (await wire.result("search", { query: `${word}_2` })).hits.length > 0, `${word} output`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };
    wire.notify("subscribe", {});
    await printed("AS_NOTE");
    assert.equal(outputs(), 0, "a subscribe notification is dropped");
    await wire.result("subscribe", {});
    await printed("AS_REQUEST");
    assert.ok(outputs() > 0, "a subscribe request delivers terminal.output");
  } finally {
    await wire.call("stop", { force: true }).catch(() => undefined);
    wire.close();
  }
});
