/**
 * End-to-end daemon benchmark over the client socket. Self-contained (its own
 * frame client), so it measures any TermBridge build that speaks IPC protocol 1:
 *
 *   tsx scripts/bench-daemon.ts --label rust --bin native/target/release/termbridged
 *   tsx scripts/bench-daemon.ts --label baseline --root <checkout with dist/apps/daemon/main.js>
 *   tsx scripts/bench-daemon.ts --report baseline.json rust.json
 *
 * --root runs a Node daemon from another checkout; only builds that still had
 * the TypeScript daemon have one.
 *
 * Every run uses a fresh TERMBRIDGE_HOME and an empty ZDOTDIR. BENCH_SKIP takes
 * a comma-separated list of measurement names to leave out.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

type Stats = { n: number; p50: number; p95: number; mean: number; min: number; max: number };
type Result = Record<string, number | string | Stats | null>;

const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const now = () => Number(process.hrtime.bigint()) / 1e6;

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))]!;
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return { n: sorted.length, p50: round(at(0.5)), p95: round(at(0.95)), mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length), min: round(sorted[0]!), max: round(sorted[sorted.length - 1]!) };
}

function encode(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

class Client {
  private socket!: net.Socket;
  private buffer = Buffer.alloc(0);
  private next = 1;
  private readonly pending = new Map<number, (value: any) => void>();
  onNote: ((note: any) => void) | null = null;
  constructor(private readonly pipe: string, private readonly token: string, private readonly project: string) {}

  async connect(): Promise<void> {
    this.socket = net.connect(this.pipe);
    await new Promise<void>((resolve, reject) => { this.socket.once("connect", () => resolve()); this.socket.once("error", reject); });
    this.socket.on("data", (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      let offset = 0;
      while (this.buffer.length - offset >= 4) {
        const size = this.buffer.readUInt32BE(offset);
        if (this.buffer.length - offset < 4 + size) break;
        const message = JSON.parse(this.buffer.subarray(offset + 4, offset + 4 + size).toString("utf8"));
        offset += 4 + size;
        if (message.id !== undefined && this.pending.has(message.id)) {
          this.pending.get(message.id)!(message.result ?? { ok: false, error: message.error });
          this.pending.delete(message.id);
        } else if (message.method) this.onNote?.(message);
      }
      this.buffer = offset ? this.buffer.subarray(offset) : this.buffer;
    });
  }

  request(method: string, params: Record<string, unknown> = {}, timeout = 60000): Promise<any> {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} timed out`)); }, timeout);
      this.pending.set(id, (value) => { clearTimeout(timer); resolve(value); });
      this.socket.write(encode({ jsonrpc: "2.0", id, method, params: { project_root: this.project, ...params }, auth: this.token }));
    });
  }

  close(): void { this.socket?.destroy(); }
}

type Launched = { child: ChildProcess; pid: number; pipe: string; startMs: number; exited: Promise<void> };

function launch(home: string, env: NodeJS.ProcessEnv): Promise<Launched> {
  const bin = flag("--bin");
  const root = flag("--root");
  const [executable, args, cwd] = bin ? [path.resolve(bin), [], process.cwd()] : [process.execPath, [path.join(path.resolve(root!), "dist/apps/daemon/main.js")], path.resolve(root!)];
  const started = now();
  const child = spawn(executable, args, { cwd, env: { ...env, TERMBRIDGE_HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  return new Promise((resolve, reject) => {
    let out = "", err = "";
    child.stderr!.on("data", (c) => { err += c; });
    child.stdout!.on("data", (c) => {
      out += c;
      const nl = out.indexOf("\n");
      if (nl < 0) return;
      const line = JSON.parse(out.slice(0, nl));
      if (!line.ok || !line.pid) reject(new Error(`start failed: ${out} ${err}`));
      else resolve({ child, pid: line.pid, pipe: line.pipe, startMs: now() - started, exited });
    });
    child.once("exit", (code) => reject(new Error(`daemon exited ${code}: ${out} ${err}`)));
  });
}

function rssKb(pids: number[]): number {
  let total = 0;
  for (const pid of pids) {
    try { total += Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) || 0; } catch { /* gone */ }
  }
  return total;
}

function cpuSeconds(pids: number[]): number {
  let total = 0;
  for (const pid of pids) {
    try {
      const text = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
      const parts = text.split(":").map(Number);
      total += parts.reduce((acc, part) => acc * 60 + part, 0);
    } catch { /* gone */ }
  }
  return total;
}

/** Stops the daemon under test and its workers, also when a measurement throws. */
let cleanup: (() => Promise<void>) | null = null;

async function bench(): Promise<Result> {
  const label = flag("--label") ?? "run";
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `tb-bench-${label}-`)));
  const zdot = fs.mkdtempSync(path.join(os.tmpdir(), "tb-bench-zsh-"));
  const project = home;
  const env: NodeJS.ProcessEnv = { ...process.env, ZDOTDIR: zdot, TERMBRIDGE_ZDOTDIR: zdot, TERMBRIDGE_DIAGNOSTICS: "off" };
  delete env.TERMBRIDGE_WORKER_BIN;
  delete env.TERMBRIDGE_DAEMON_BIN;
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ terminal: { max_total: 64 } }));
  const result: Result = { label, impl: flag("--bin") ? "rust" : "typescript" };
  const skip = new Set((process.env.BENCH_SKIP ?? "").split(",").filter(Boolean));
  const measure = async (name: string, run: () => Promise<number | string | Stats>) => {
    if (skip.has(name)) return;
    try { result[name] = await run(); } catch (error) { result[name] = `error: ${error instanceof Error ? error.message : String(error)}`; }
    process.stderr.write(`${label} ${name}: ${JSON.stringify(result[name])}\n`);
  };

  let daemon = await launch(home, env);
  result.cold_start_ms = Math.round(daemon.startMs * 10) / 10;
  const token = fs.readFileSync(path.join(home, "auth.token"), "utf8").trim();
  let client = new Client(daemon.pipe, token, project);
  await client.connect();
  const shutdown = async (kill: boolean) => { await client.request("daemon.shutdown", { kill_workers: kill }).catch(() => undefined); client.close(); await daemon.exited; };
  cleanup = async () => {
    await shutdown(true).catch(() => undefined);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(zdot, { recursive: true, force: true });
  };

  await measure("warm_start_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await shutdown(false);
      const started = now();
      daemon = await launch(home, env);
      client = new Client(daemon.pipe, token, project);
      await client.connect();
      await client.request("ping");
      samples.push(now() - started);
    }
    return stats(samples);
  });
  await sleep(1000);
  await measure("idle_daemon_rss_mb", async () => Math.round(rssKb([daemon.pid]) / 102.4) / 10);

  await measure("ping_ms", async () => {
    for (let i = 0; i < 200; i += 1) await client.request("ping");
    const samples: number[] = [];
    for (let i = 0; i < 2000; i += 1) { const t = now(); await client.request("ping"); samples.push(now() - t); }
    return stats(samples);
  });
  await measure("ping_throughput_rps", async () => {
    const clients = await Promise.all(Array.from({ length: 4 }, async () => { const c = new Client(daemon.pipe, token, project); await c.connect(); return c; }));
    let count = 0;
    const deadline = now() + 3000;
    await Promise.all(clients.flatMap((c) => Array.from({ length: 16 }, async () => { while (now() < deadline) { await c.request("ping"); count += 1; } })));
    clients.forEach((c) => c.close());
    return Math.round(count / 3);
  });

  // wait matches only output after its cursor: take the cursor before sending.
  const cursorOf = async (id: string) => {
    const inspected = await client.request("terminal.inspect", { id });
    return inspected.next_cursor as string;
  };
  const ready = async (id: string) => {
    const marker = `READY_${Math.random().toString(36).slice(2, 8)}`;
    const cursor = await cursorOf(id);
    await client.request("terminal.send", { id, generation: 1, text: `printf '%s%s\\n' ${marker.slice(0, 3)} ${marker.slice(3)}`, submit: true });
    const waited = await client.request("terminal.wait", { cursor, pattern: marker, timeout_ms: 20000 });
    if (!waited.ok) throw new Error(`terminal not ready: ${waited.message}`);
  };

  const ids: string[] = [];
  await measure("create_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      const t = now();
      const created = await client.request("terminal.create", { name: `seq${i}` });
      samples.push(now() - t);
      if (!created.ok) throw new Error(created.message);
      ids.push(created.terminal.id);
    }
    return stats(samples);
  });
  for (const id of ids) await ready(id);
  const main = ids[0]!;

  await measure("send_wait_roundtrip_ms", async () => {
    const samples: number[] = [];
    let cursor = await cursorOf(main);
    for (let i = 0; i < 40; i += 1) {
      const t = now();
      const sent = await client.request("terminal.send", { id: main, generation: 1, text: `printf '%s%s\\n' RT${i}_ X${i}`, submit: true });
      const waited = await client.request("terminal.wait", { cursor, pattern: `RT${i}_X${i}`, timeout_ms: 10000 });
      if (!sent.ok || !waited.ok) throw new Error(waited.message);
      samples.push(now() - t);
      cursor = waited.next_cursor;
    }
    return stats(samples);
  });
  await measure("run_wait_run_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t = now();
      const run = await client.request("terminal.run", { id: main, generation: 1, command: `printf '%s\\n' run${i}`, operation_id: `bench-${i}` });
      if (!run.ok) throw new Error(run.message);
      const done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 20000 });
      if (!done.finished) throw new Error("run did not finish");
      samples.push(now() - t);
    }
    return stats(samples);
  });
  await measure("inspect_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 100; i += 1) { const t = now(); const r = await client.request("terminal.inspect", { id: main }); if (!r.ok) throw new Error(r.message); samples.push(now() - t); }
    return stats(samples);
  });
  await measure("list_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 100; i += 1) { const t = now(); await client.request("terminal.list"); samples.push(now() - t); }
    return stats(samples);
  });

  await sleep(3000);
  const workerPids = async () => (await client.request("terminal.list")).terminals.filter((row: any) => row.status === "RUNNING" || row.status === "DETACHED").map((row: any) => row.worker_pid as number);
  await measure("daemon_rss_10_terminals_mb", async () => Math.round(rssKb([daemon.pid]) / 102.4) / 10);
  await measure("worker_rss_avg_mb", async () => { const pids = await workerPids(); return Math.round(rssKb(pids) / pids.length / 102.4) / 10; });
  await measure("idle_cpu_10s_daemon_ms", async () => { const a = cpuSeconds([daemon.pid]); await sleep(10000); return Math.round((cpuSeconds([daemon.pid]) - a) * 1000); });
  await measure("idle_cpu_10s_workers_ms", async () => { const pids = await workerPids(); const a = cpuSeconds(pids); await sleep(10000); return Math.round((cpuSeconds(pids) - a) * 1000); });

  // Bulk output: 20 MiB in 100-column lines through PTY, journal and daemon.
  const bulk = ids[1]!;
  const bulkCommand = "head -c 20971520 /dev/zero | tr '\\0' 'x' | fold -w 100; printf '%s%s\\n' BULK_ DONE";
  await measure("output_20mib_unattached_s", async () => {
    const bulkWorker = (await client.request("terminal.inspect", { id: bulk })).terminal.worker_pid as number;
    const cpuBefore = cpuSeconds([daemon.pid, bulkWorker]);
    const t = now();
    const run = await client.request("terminal.run", { id: bulk, generation: 1, command: bulkCommand, operation_id: "bulk-1" });
    if (!run.ok) throw new Error(run.message);
    let done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    while (!done.finished) done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    const elapsed = now() - t;
    result.output_20mib_cpu_daemon_plus_worker_s = Math.round((cpuSeconds([daemon.pid, bulkWorker]) - cpuBefore) * 100) / 100;
    return Math.round(elapsed / 10) / 100;
  });
  await measure("output_20mib_attached_s", async () => {
    const watcher = new Client(daemon.pipe, token, project);
    await watcher.connect();
    let bytes = 0, gaps = 0;
    watcher.onNote = (note) => { if (note.method === "terminal.output") bytes += note.params.data.length; if (note.method === "terminal.gap") gaps += 1; };
    const attached = await watcher.request("terminal.attach", { id: ids[2], generation: 1 });
    if (!attached.ok) throw new Error(attached.message);
    const t = now();
    const run = await client.request("terminal.run", { id: ids[2], generation: 1, command: bulkCommand, operation_id: "bulk-2" });
    let done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    while (!done.finished) done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    const elapsed = now() - t;
    await sleep(500);
    watcher.close();
    result.output_20mib_attached_stream_mb = Math.round(bytes / 1024 / 1024 * 10) / 10;
    result.output_20mib_attached_gaps = gaps;
    return Math.round(elapsed / 10) / 100;
  });
  await measure("read_64kib_page_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 50; i += 1) { const t = now(); const r = await client.request("terminal.read", { cursor: `tb1:${bulk}:1:${1 + i}`, max_bytes: 65536, max_lines: 5000, format: "plain" }); if (!r.ok && r.code !== "OUTPUT_GAP") throw new Error(r.message); samples.push(now() - t); }
    return stats(samples);
  });
  await measure("search_live_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 10; i += 1) { const t = now(); const r = await client.request("terminal.search", { id: bulk, query: "BULK_DONE" }); if (!r.ok) throw new Error(r.message); samples.push(now() - t); }
    return stats(samples);
  });
  await measure("history_search_20mib_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 10; i += 1) { const t = now(); const r = await client.request("terminal.history_search", { id: bulk, generation: 1, query: "BULK_DONE" }); if (!r.ok) throw new Error(r.message); samples.push(now() - t); }
    return stats(samples);
  });
  await measure("diagnostics_ms", async () => {
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) { const t = now(); await client.request("terminal.diagnostics", { bundle: true }); samples.push(now() - t); }
    return stats(samples);
  });

  await measure("parallel_create_20_s", async () => {
    const t = now();
    const created = await Promise.all(Array.from({ length: 20 }, (_, i) => client.request("terminal.create", { name: `par${i}` })));
    if (created.some((c) => !c.ok)) throw new Error(created.find((c) => !c.ok).message);
    ids.push(...created.map((c) => c.terminal.id));
    return Math.round(now() - t) / 1000;
  });
  const parallel = ids.slice(-20);
  await Promise.all(parallel.map(ready));
  await measure("parallel_run_20_s", async () => {
    const t = now();
    await Promise.all(parallel.map(async (id, i) => {
      const run = await client.request("terminal.run", { id, generation: 1, command: `printf '%s\\n' par${i}`, operation_id: `par-${i}` });
      let done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
      while (!done.finished) done = await client.request("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    }));
    return Math.round(now() - t) / 1000;
  });
  await measure("daemon_rss_30_terminals_mb", async () => Math.round(rssKb([daemon.pid]) / 102.4) / 10);

  await measure("restart_readopt_30_s", async () => {
    const expected = (await workerPids()).length;
    await shutdown(false);
    const t = now();
    daemon = await launch(home, env);
    client = new Client(daemon.pipe, token, project);
    await client.connect();
    const deadline = now() + 60000;
    for (;;) {
      const health = await client.request("health");
      if ((health.live_terminals?.length ?? 0) >= expected) break;
      if (now() > deadline) throw new Error(`only ${health.live_terminals?.length} of ${expected} re-adopted`);
      await sleep(20);
    }
    return Math.round(now() - t) / 1000;
  });

  await cleanup();
  cleanup = null;
  return result;
}

function report(files: string[]): void {
  const runs = files.map((file) => JSON.parse(fs.readFileSync(file, "utf8")) as Result);
  const keys = [...new Set(runs.flatMap((run) => Object.keys(run)))].filter((key) => key !== "label" && key !== "impl");
  const cell = (value: unknown) => typeof value === "object" && value !== null ? `${(value as Stats).p50} (p95 ${(value as Stats).p95})` : String(value ?? "—");
  const scalar = (value: unknown) => typeof value === "object" && value !== null ? (value as Stats).p50 : typeof value === "number" ? value : NaN;
  const higherIsBetter = (key: string) => key.endsWith("_rps") || key.endsWith("_stream_mb");
  console.log(`| metric | ${runs.map((run) => run.label).join(" | ")} | ${runs.slice(1).map((run) => `${run.label} vs ${runs[0]!.label}`).join(" | ")} |`);
  console.log(`|---|${runs.map(() => "---").join("|")}|${runs.slice(1).map(() => "---").join("|")}|`);
  for (const key of keys) {
    const base = scalar(runs[0]![key]);
    const ratios = runs.slice(1).map((run) => {
      const value = scalar(run[key]);
      if (!Number.isFinite(base) || !Number.isFinite(value) || value === 0 || base === 0) return "—";
      const factor = higherIsBetter(key) ? value / base : base / value;
      return factor >= 1 ? `${factor.toFixed(1)}× better` : `${(1 / factor).toFixed(1)}× worse`;
    });
    console.log(`| ${key} | ${runs.map((run) => cell(run[key])).join(" | ")} | ${ratios.join(" | ")} |`);
  }
}

if (argv[0] === "--report") report(argv.slice(1));
else {
  try {
    const result = await bench();
    process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
    process.exit(0);
  } catch (error) {
    // Assigned inside bench(); flow analysis cannot see that.
    const stop = cleanup as (() => Promise<void>) | null;
    await stop?.();
    throw error;
  }
}
