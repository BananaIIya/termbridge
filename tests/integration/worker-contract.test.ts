// Holds every worker implementation to packages/worker-protocol, directly on the
// worker socket: each method's params and result, each notification, error codes,
// and the files a worker leaves for the daemon, read back with the daemon's own
// readers. Results are checked against the strict schemas, so a field one worker
// adds or drops fails here instead of surfacing as a daemon bug later.
//
// The native worker runs when it is built (npm run build:worker) or named by
// TERMBRIDGE_WORKER_BIN; otherwise its half is skipped with a reason.
import { joinedOutput } from "../helpers/shell.js";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-contract-"));
process.env.TERMBRIDGE_HOME = home;
process.env.TERMBRIDGE_DISABLE_NATIVE = "1";

const { spawnWorkerProcess, waitForWorker, workerBoot } = await import("../../apps/daemon/worker-spawn.js");
const { launchArgs, workerEntry } = await import("../../packages/entrypoints/index.js");
const { StrictWorkerSchemas, WORKER_PROTOCOL_VERSION, WorkerCapability, describeIssues, resolveWorkerConfig } = await import("../../packages/worker-protocol/index.js");
const { encodeFrame, FrameParser, RpcErrorCode } = await import("../../packages/protocol/index.js");
const { IPC_PROTOCOL_VERSION, PRODUCT_VERSION } = await import("../../packages/protocol/constants.js");
const { OutputStore, logDirFor } = await import("../../packages/output-store/index.js");
const { exitFilePath, readTerminalExit } = await import("../../packages/output-store/exit.js");
const { checkpointPath, readScreenCheckpoint } = await import("../../packages/screen-model/checkpoint.js");
const { readSavedRun, runDirectory } = await import("../../packages/command-runs/index.js");
const { atomicWriteFileSync, ensureStateDirs } = await import("../../packages/fs-safe/index.js");
const { currentAuthToken } = await import("../../packages/auth/index.js");
const { loadConfig } = await import("../../packages/config/index.js");
const { processExists } = await import("../../packages/process-control/index.js");
const { workerBootDir, workerBootPath, workerMetaPath } = await import("../../packages/state-paths/index.js");
const { killHomeWorkers } = await import("../helpers/cleanup.js");

after(() => {
  killHomeWorkers();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

type Impl = { name: "node" | "rust"; bin?: string };

const nativeBin = path.resolve(process.env.TERMBRIDGE_WORKER_BIN || "native/target/release/termbridge-worker");
const impls: Impl[] = [{ name: "node" }, { name: "rust", bin: nativeBin }];
const originalWorkerBin = process.env.TERMBRIDGE_WORKER_BIN;

function useImpl(impl: Impl): void {
  if (impl.bin) process.env.TERMBRIDGE_WORKER_BIN = impl.bin;
  else delete process.env.TERMBRIDGE_WORKER_BIN;
}

after(() => {
  if (originalWorkerBin === undefined) delete process.env.TERMBRIDGE_WORKER_BIN;
  else process.env.TERMBRIDGE_WORKER_BIN = originalWorkerBin;
});

type Schema = { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: Parameters<typeof describeIssues>[0] } };

/** The value, if it matches the strict schema; otherwise a failure naming every offending field. */
function conforms<T = any>(schema: Schema, value: unknown, what: string): T {
  const checked = schema.safeParse(value);
  if (!checked.success) assert.fail(`${what} breaks the contract: ${describeIssues(checked.error, 12)}\n${JSON.stringify(value).slice(0, 1500)}`);
  return checked.data as T;
}

const methods = StrictWorkerSchemas.methods;
const notes = StrictWorkerSchemas.notifications;
const disk = StrictWorkerSchemas.disk;

type Frame = { id?: number; method?: string; params?: any; result?: any; error?: { code: number; message: string; data?: { code?: string } } };

/** A bare socket client: WorkerClient hides error codes, and this test is about the wire. */
class Wire {
  private readonly parser = new FrameParser();
  private readonly waiting = new Map<number, (frame: Frame) => void>();
  private nextId = 1;
  readonly notifications: Frame[] = [];
  private noteWaiters: Array<() => void> = [];

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk) => {
      for (const frame of this.parser.push(chunk) as Frame[]) {
        if (typeof frame.id === "number" && this.waiting.has(frame.id)) {
          this.waiting.get(frame.id)!(frame);
          this.waiting.delete(frame.id);
        } else if (frame.method) {
          this.notifications.push(frame);
          for (const wake of this.noteWaiters.splice(0)) wake();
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

  call(method: string, params?: unknown, options: { auth?: string; timeoutMs?: number } = {}): Promise<Frame> {
    const id = this.nextId++;
    this.socket.write(encodeFrame({ jsonrpc: "2.0", id, method, params, auth: options.auth ?? currentAuthToken() }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), options.timeoutMs ?? 10000);
      this.waiting.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
  }

  /** The result of a call that must succeed. */
  async result(method: string, params?: unknown, timeoutMs?: number): Promise<any> {
    const frame = await this.call(method, params, { timeoutMs });
    assert.equal(frame.error, undefined, `${method} failed: ${JSON.stringify(frame.error)}`);
    return frame.result;
  }

  notify(method: string, params: unknown): void {
    this.socket.write(encodeFrame({ jsonrpc: "2.0", method, params, auth: currentAuthToken() }));
  }

  async waitForNote(match: (frame: Frame) => boolean, what: string, timeoutMs = 15000): Promise<Frame> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.notifications.find(match);
      if (found) return found;
      const remaining = deadline - Date.now();
      if (remaining <= 0) assert.fail(`no ${what} notification within ${timeoutMs}ms`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.noteWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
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

test("the daemon writes boot files that match the contract", () => {
  const boot = workerBoot({ id: randomUUID(), generation: 3, cwd: home, cols: 100, rows: 30, command: "true", keepAwake: true, env: { A: "b" } });
  conforms(StrictWorkerSchemas.boot, boot, "boot file");
  assert.equal(boot.paths.log_dir, logDirFor(boot.id, 3));
  assert.equal(boot.paths.exit_file, exitFilePath(boot.id, 3));
  assert.equal(boot.paths.checkpoint_file, checkpointPath(boot.id, 3));
  assert.equal(boot.paths.run_dir, runDirectory(boot.id, 3));
  assert.equal(boot.paths.meta_file, workerMetaPath(boot.id));
  assert.equal(boot.paths.watch_state_root, true, "an explicit TERMBRIDGE_HOME is watched");
});

for (const impl of impls) {
  const skip = impl.bin && !fs.existsSync(impl.bin) ? `native worker not built (npm run build:worker): ${impl.bin}` : process.platform !== "darwin" && impl.name === "rust" ? "native worker is macOS only" : false;

  test(`${impl.name} worker: every method, notification and file matches the contract`, { skip, timeout: 90000 }, async () => {
    useImpl(impl);
    const id = randomUUID();
    const spawned = spawnWorkerProcess({
      id,
      generation: 1,
      cwd: home,
      cols: 100,
      rows: 30,
      command: `export PS1='tb-contract> '; ${joinedOutput("contract-", "ready")}`
    });
    const meta = await waitForWorker(id, 20000, 1, spawned.child);
    conforms(disk.meta, JSON.parse(fs.readFileSync(workerMetaPath(id), "utf8")), "worker meta file");
    const wire = await Wire.connect(meta.pipe);
    try {
      // ---- identity and version ----
      const ping = conforms(methods.ping.result, await wire.result("ping", {}), "ping");
      assert.equal(ping.protocol_version, WORKER_PROTOCOL_VERSION);
      assert.equal(ping.worker_impl, impl.name);
      assert.ok(ping.capabilities.includes(WorkerCapability.CONFIG_UPDATE));
      assert.ok(ping.worker_build_id, "worker_build_id is reported");
      assert.equal(ping.generation, 1);
      assert.equal(ping.pid, meta.pid);
      if (impl.bin) assert.equal(ping.worker_build_id, execFileSync(impl.bin, ["--build-id"], { encoding: "utf8" }).trim());

      const inspect = async (params: unknown = {}) => conforms(methods.inspect.result, await wire.result("inspect", params), "inspect");
      await until(async () => (await inspect()).recent_output_plain.includes("contract-ready"), "the initial command's output");
      const trimmed = await inspect({ scrollback_lines: 0, include_recent_ansi: false, wait_for_screen: true });
      assert.equal("recent_output" in trimmed, false, "include_recent_ansi:false omits recent_output");
      // wait_for_screen: once output is durable, the screen has parsed it. The
      // native worker's screen model is updated as output lands, so it always holds.
      assert.ok(trimmed.screen_seq >= trimmed.durable_seq, "wait_for_screen returns a screen caught up with durable output");
      assert.match(trimmed.screen.visible.join("\n"), /contract-ready/);
      assert.deepEqual(trimmed.screen.scrollback, []);

      // ---- output ----
      const read = conforms(methods.read.result, await wire.result("read", { from_seq: 1, max_bytes: 65536, max_lines: 500 }), "read");
      assert.match(read.events.map((event: { b64: string }) => Buffer.from(event.b64, "base64").toString("utf8")).join(""), /contract-ready/);

      const plain = conforms(methods.search.result, await wire.result("search", { query: "contract-ready", max_hits: 5 }), "search");
      assert.equal(plain.ok, true);
      assert.ok(plain.hits.length > 0);
      const regex = conforms(methods.search.result, await wire.result("search", { query: "contract-r[e]ady", regex: true }), "regex search");
      assert.equal(regex.ok, true);
      const broken = conforms(methods.search.result, await wire.result("search", { query: "(", regex: true }), "invalid regex search");
      assert.deepEqual([broken.ok, broken.code], [false, "SEARCH_FAILED"]);
      // Known difference (native/worker/README.md): the native worker's linear-time
      // engine has no look-around. Pinned here so neither side changes silently.
      const lookahead = conforms(methods.search.result, await wire.result("search", { query: "contract-(?=ready)", regex: true }), "look-ahead search");
      if (impl.name === "node") assert.equal(lookahead.ok, true, "JavaScript regex supports look-ahead");
      else assert.deepEqual([lookahead.ok, lookahead.code], [false, "SEARCH_FAILED"], "the native worker refuses look-around");

      // ---- input and notifications ----
      conforms(methods.subscribe.result, await wire.result("subscribe", {}), "subscribe");
      const sent = conforms(methods.send.result, await wire.result("send", { text: joinedOutput("contract-", "echo"), submit: true }), "send");
      assert.deepEqual([sent.ok, sent.code], [true, "OK"]);
      await until(() => wire.notifications.filter((note) => note.method === "terminal.output").map((note) => note.params.data).join("").includes("contract-echo"), "terminal.output with the echoed marker");
      for (const note of wire.notifications.filter((frame) => frame.method === "terminal.output")) conforms(notes["terminal.output"], note.params, "terminal.output");
      const seq = await wire.waitForNote((note) => note.method === "terminal.seq", "terminal.seq");
      conforms(notes["terminal.seq"], seq.params, "terminal.seq");
      conforms(methods.unsubscribe.result, await wire.result("unsubscribe", {}), "unsubscribe");

      wire.notify("send", { text: joinedOutput("contract-", "notified"), submit: true });
      await until(async () => (await inspect()).recent_output_plain.includes("contract-notified"), "input sent as a notification");

      const resized = conforms(methods.resize.result, await wire.result("resize", { cols: 90, rows: 25 }), "resize");
      assert.deepEqual([resized.cols, resized.rows], [90, 25]);
      assert.equal((await inspect()).screen.cols, 90);

      const awake = conforms(methods.set_keep_awake.result, await wire.result("set_keep_awake", { keep_awake: false }), "set_keep_awake");
      assert.equal(awake.keep_awake, false);
      conforms(methods["config.update"].result, await wire.result("config.update", { config: resolveWorkerConfig(loadConfig()) }), "config.update");

      const diagnostics = conforms(methods.diagnostics.result, await wire.result("diagnostics", {}), "diagnostics");
      assert.equal(diagnostics.runtime.worker_impl, impl.name);
      assert.equal(diagnostics.runtime.worker_protocol_version, WORKER_PROTOCOL_VERSION);
      assert.equal(diagnostics.runtime.worker_build_id, ping.worker_build_id);
      // Generated into the native worker from packages/protocol/constants.ts.
      assert.equal(diagnostics.runtime.product_version, PRODUCT_VERSION);
      assert.equal(diagnostics.runtime.protocol_version, IPC_PROTOCOL_VERSION);

      // ---- tracked run ----
      const durable = (await inspect()).durable_seq;
      const run = {
        run_id: randomUUID(),
        operation_id: "contract",
        terminal_id: id,
        generation: 1,
        command: "printf 'contract-run\\n'; (exit 4)",
        status: "QUEUED",
        created_at: Date.now(),
        started_at: null,
        ended_at: null,
        cwd_start: null,
        cwd_end: null,
        exit_code: null,
        reason: null,
        start_seq: durable + 1,
        end_seq: null
      };
      conforms(methods.run.params, { run }, "run params built by this test");
      const accepted = conforms(methods.run.result, await wire.result("run", { run }, 15000), "run");
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      const completed = await wire.waitForNote((note) => note.method === "terminal.run" && note.params.run.status === "COMPLETED", "terminal.run COMPLETED");
      for (const note of wire.notifications.filter((frame) => frame.method === "terminal.run")) conforms(notes["terminal.run"], note.params, "terminal.run");
      assert.equal(completed.params.run.exit_code, 4);
      const saved = conforms(methods["run.get"].result, await wire.result("run.get", { run_id: run.run_id }), "run.get");
      assert.equal(saved.run.status, "COMPLETED");
      assert.ok(readSavedRun(id, 1, run.run_id), "the daemon's reader accepts the saved run");
      conforms(disk.run, JSON.parse(fs.readFileSync(path.join(runDirectory(id, 1), `${run.run_id}.json`), "utf8")), "saved run file");

      // ---- errors ----
      const wrongType = await wire.call("read", { from_seq: "1" });
      assert.equal(wrongType.error?.code, RpcErrorCode.INVALID_PARAMS, "a string where a number belongs is not coerced");
      const zero = await wire.call("resize", { cols: 0, rows: 5 });
      assert.equal(zero.error?.code, RpcErrorCode.INVALID_PARAMS);
      const notAnObject = await wire.call("inspect", [1, 2]);
      assert.equal(notAnObject.error?.code, RpcErrorCode.INVALID_PARAMS);
      const unknown = await wire.call("no.such.method", {});
      assert.equal(unknown.error?.code, RpcErrorCode.METHOD_NOT_FOUND);
      assert.match(unknown.error!.message, /unknown method/);
      const stranger = await wire.call("ping", {}, { auth: "not-the-token" });
      assert.equal(stranger.error?.code, RpcErrorCode.AUTH);

      // ---- exit ----
      conforms(methods.stop.result, await wire.result("stop", { force: false }), "soft stop");
      await new Promise((resolve) => setTimeout(resolve, 300));
      await wire.result("send", { text: "exit 7", submit: true });
      const exit = await wire.waitForNote((note) => note.method === "terminal.exit", "terminal.exit", 20000);
      conforms(notes["terminal.exit"], exit.params, "terminal.exit");
      assert.deepEqual([exit.params.exit_code, exit.params.termination_reason, exit.params.output_complete], [7, "exit", true]);
      await until(() => !processExists(meta.pid), "the worker process to exit", 10000);

      conforms(disk.exit, JSON.parse(fs.readFileSync(exitFilePath(id, 1), "utf8")), "exit file");
      assert.equal(readTerminalExit(id, 1)?.exit_code, 7);
      conforms(disk.checkpoint, JSON.parse(fs.readFileSync(checkpointPath(id, 1), "utf8")), "screen checkpoint");
      assert.ok(readScreenCheckpoint(id, 1));
      const index = conforms<{ latestSeq: number; segments: Array<{ file: string }> }>(disk.index, JSON.parse(fs.readFileSync(path.join(logDirFor(id, 1), "index.json"), "utf8")), "journal index");
      assert.ok(index.segments.length > 0);
      for (const segment of index.segments) {
        const head = Buffer.alloc(4);
        const fd = fs.openSync(path.join(logDirFor(id, 1), segment.file), "r");
        try { fs.readSync(fd, head, 0, 4, 0); } finally { fs.closeSync(fd); }
        assert.equal(head.toString("latin1"), "TBL1", `${segment.file} is a binary segment`);
      }
      const store = OutputStore.open(id, 1);
      assert.ok(store, "the daemon's journal reader opens the worker's log");
      const replay = store!.read({ fromSeq: 1, maxBytes: 1024 * 1024, maxLines: 5000 });
      const text = replay.events.map((event) => event.bytes.toString("utf8")).join("");
      for (const marker of ["contract-ready", "contract-echo", "contract-notified", "contract-run"]) assert.match(text, new RegExp(marker));
      assert.equal(replay.latestSeq, index.latestSeq);
      assert.equal(fs.existsSync(workerMetaPath(id)), false, "the meta file is removed on exit");
      assert.equal(fs.existsSync(meta.pipe), false, "the socket is unlinked on exit");
    } finally {
      wire.close();
    }
  });

  test(`${impl.name} worker: a boot file from another build is refused and never left behind`, { skip, timeout: 20000 }, async () => {
    ensureStateDirs();
    fs.mkdirSync(workerBootDir(), { recursive: true, mode: 0o700 });
    const [command, args] = impl.bin ? [impl.bin, []] : [process.execPath, launchArgs(workerEntry())];
    const cases = {
      "an older boot_version": (id: string) => JSON.stringify({ ...workerBoot({ id, generation: 1, cwd: home, cols: 80, rows: 24, command: "echo secret" }), boot_version: 1 }),
      "unparsable JSON": () => "{\"command\": \"echo secret\""
    };
    for (const [label, content] of Object.entries(cases)) {
      const id = randomUUID();
      const file = workerBootPath(id);
      atomicWriteFileSync(file, content(id));
      const child = spawn(command, args, { env: { ...process.env, TERMBRIDGE_WORKER_BOOT: file }, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr!.on("data", (chunk) => { stderr += chunk; });
      const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
      assert.equal(code, 2, `${label}: ${stderr}`);
      assert.match(stderr, /boot/, label);
      assert.equal(fs.existsSync(file), false, `${label}: the boot file (initial command, extra env) is removed even when refused`);
    }
  });

  test(`${impl.name} worker: long-line search matches the daemon's disk search hit for hit`, { skip, timeout: 60000 }, async () => {
    useImpl(impl);
    const id = randomUUID();
    // One 180k-unit line with astral characters, and needles right at the first
    // 64k-unit window cut and inside the overlap, where byte and UTF-16 windowing
    // would disagree.
    const script = [
      "const clef = String.fromCodePoint(0x1d11e);",
      "const line = clef.repeat(31990) + 'EDGE-NEEDLE' + 'x'.repeat(4000) + 'MID-NEEDLE' + clef.repeat(60000) + 'TAIL-NEEDLE';",
      "process.stdout.write(line + '\\n' + 'long-' + 'done\\n');"
    ].join(" ");
    const spawned = spawnWorkerProcess({ id, generation: 1, cwd: home, cols: 100, rows: 30, command: `export PS1='tb-long> '; ${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}` });
    const meta = await waitForWorker(id, 20000, 1, spawned.child);
    const wire = await Wire.connect(meta.pipe);
    try {
      await until(async () => {
        const hits = conforms(methods.search.result, await wire.result("search", { query: "long-done", max_hits: 1 }), "search");
        return hits.ok && hits.hits.length > 0;
      }, "the long line to be written");
      const durable = (await wire.result("inspect", { include_recent_ansi: false })).durable_seq;
      await until(() => (OutputStore.open(id, 1)?.latestSeq ?? 0) >= durable, "the journal to reach the durable seq on disk");
      const reference = OutputStore.open(id, 1)!;
      for (const query of ["EDGE-NEEDLE", "MID-NEEDLE", "TAIL-NEEDLE", "x".repeat(300)]) {
        const live = conforms(methods.search.result, await wire.result("search", { query, max_hits: 20 }), `search ${query.slice(0, 12)}`);
        assert.equal(live.ok, true);
        const expected = await reference.search({ query, maxHits: 20 });
        assert.ok(expected.length > 0, `the reference finds ${query.slice(0, 12)}`);
        assert.deepEqual(live.hits, expected, `${impl.name} hits for ${query.slice(0, 12)} equal the JavaScript reference`);
      }
    } finally {
      try { await wire.result("shutdown", {}); } catch { /* already gone */ }
      wire.close();
      await until(() => !processExists(meta.pid), "the worker to exit", 10000).catch(() => {});
    }
  });
}
