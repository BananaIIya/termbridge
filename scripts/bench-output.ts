/**
 * Output throughput, interleaved: every iteration runs one command in a fresh
 * terminal under each configuration in turn, so machine noise lands on all of
 * them alike. Reports the program's own time (measured inside the shell), the
 * tracked run's duration, end-to-end wall time and daemon+worker CPU.
 *
 *   TS_ROOT=<checkout with dist/> ITER=8 tsx scripts/bench-output.ts
 *   CMD="seq 1 2000000" CONFIGS='[{"name":"rust","impl":"rust","attach":false}]' tsx scripts/bench-output.ts
 *
 * CONFIGS: [{ name, impl: "ts" | "rust", attach, env? }] (env reaches the daemon
 * and its workers, e.g. TERMBRIDGE_WORKER_BIN). OTHERS: idle terminals kept open
 * per daemon. IDLE_MS: pause between a terminal's prompt and the command.
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const tsRoot = process.env.TS_ROOT;
function requireTsRoot(): string {
  if (!tsRoot) throw new Error("TS_ROOT must name a checkout with a compiled dist/ for impl \"ts\"");
  return path.resolve(tsRoot);
}
const iterations = Number(process.env.ITER ?? 8);
type Config = { name: string; impl: "ts" | "rust"; attach: boolean; env?: Record<string, string> };
const configs: Config[] = JSON.parse(process.env.CONFIGS ?? JSON.stringify([
  { name: "ts", impl: "ts", attach: false },
  { name: "rust", impl: "rust", attach: false },
  { name: "ts+attach", impl: "ts", attach: true },
  { name: "rust+attach", impl: "rust", attach: true },
]));
const MIB = Number(process.env.MIB ?? 20);
const bulkCommand = process.env.CMD ?? `head -c ${MIB * 1048576} /dev/zero | tr '\\0' 'x' | fold -w 100`;

function frame(v: unknown) { const b = Buffer.from(JSON.stringify(v)); const h = Buffer.alloc(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); }
class Conn {
  sock!: net.Socket; buf = Buffer.alloc(0); next = 1; pend = new Map<number, (v: any) => void>(); notes: any[] = []; outBytes = 0;
  constructor(readonly pipe: string, readonly token: string, readonly project: string) {}
  async open() {
    this.sock = net.connect(this.pipe); await new Promise((r) => this.sock.once("connect", r));
    this.sock.on("data", (c) => { this.buf = Buffer.concat([this.buf, c]); while (this.buf.length >= 4) { const n = this.buf.readUInt32BE(0); if (this.buf.length < 4 + n) break; const m = JSON.parse(this.buf.subarray(4, 4 + n).toString()); this.buf = this.buf.subarray(4 + n); if (m.id && this.pend.has(m.id)) { this.pend.get(m.id)!(m.result ?? m.error); this.pend.delete(m.id); } else if (m.method === "terminal.output") this.outBytes += m.params.data.length; } });
  }
  req(method: string, params: any = {}, ms = 60000): Promise<any> { const id = this.next++; return new Promise((res, rej) => { const t = setTimeout(() => rej(new Error(method + " timeout")), ms); this.pend.set(id, (v) => { clearTimeout(t); res(v); }); this.sock.write(frame({ jsonrpc: "2.0", id, method, params: { project_root: this.project, ...params }, auth: this.token })); }); }
  close() { this.sock.destroy(); }
}

const cpu = (pid: number) => { try { return execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim().split(":").map(Number).reduce((a, p) => a * 60 + p, 0); } catch { return NaN; } };

async function startDaemon(cfg: Config) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-bulk-")));
  const zdot = fs.mkdtempSync(path.join(os.tmpdir(), "tb-bulk-zsh-"));
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ terminal: { max_total: 64 } }));
  const env: any = { ...process.env, TERMBRIDGE_HOME: home, ZDOTDIR: zdot, TERMBRIDGE_ZDOTDIR: zdot, TERMBRIDGE_DIAGNOSTICS: "off", ...(cfg.env ?? {}) };
  delete env.TERMBRIDGE_DAEMON_BIN; if (!cfg.env?.TERMBRIDGE_WORKER_BIN) delete env.TERMBRIDGE_WORKER_BIN;
  const [exe, args, cwd] = cfg.impl === "rust" ? [path.resolve(cfg.env?.DAEMON ?? "native/target/release/termbridged"), [], process.cwd()] : [process.execPath, [path.join(requireTsRoot(), "dist/apps/daemon/main.js")], requireTsRoot()];
  const child = spawn(exe, args, { cwd, env, stdio: ["ignore", "pipe", "inherit"] });
  const line: any = await new Promise((r) => child.stdout!.once("data", (d) => r(JSON.parse(String(d).split("\n")[0]!))));
  const token = fs.readFileSync(path.join(home, "auth.token"), "utf8").trim();
  const conn = new Conn(line.pipe, token, home); await conn.open();
  return { cfg, home, zdot, child, pipe: line.pipe, token, conn, pid: line.pid };
}

const daemons = [];
for (const cfg of configs) daemons.push(await startDaemon(cfg));
const others = Number(process.env.OTHERS ?? 0);
for (const d of daemons) {
  for (let k = 0; k < others; k++) {
    const t = await d.conn.req("terminal.create", { name: `other${k}` });
    const insp = await d.conn.req("terminal.inspect", { id: t.terminal.id });
    await d.conn.req("terminal.send", { id: t.terminal.id, generation: 1, text: "printf '%s%s\\n' OT HER", submit: true });
    await d.conn.req("terminal.wait", { cursor: insp.next_cursor, pattern: "OTHER", timeout_ms: 15000 });
  }
}
const results: Record<string, { run: number[]; wall: number[]; cpu: number[]; stream: number[] }> = {};
for (const d of daemons) results[d.cfg.name] = { run: [], wall: [], cpu: [], stream: [] };
for (let i = 0; i < iterations; i++) {
  const order = i % 2 ? [...daemons].reverse() : daemons;
  for (const d of order) {
    const c = d.conn;
    const t = await c.req("terminal.create", { name: `b${i}` });
    const id: string = t.terminal.id, workerPid: number = t.terminal.worker_pid;
    const insp = await c.req("terminal.inspect", { id });
    await c.req("terminal.send", { id, generation: 1, text: "printf '%s%s\\n' RE ADY", submit: true });
    await c.req("terminal.wait", { cursor: insp.next_cursor, pattern: "READY", timeout_ms: 15000 });
    let watcher: Conn | null = null;
    if (d.cfg.attach) { watcher = new Conn(d.pipe, d.token, d.home); await watcher.open(); await watcher.req("terminal.attach", { id, generation: 1 }); }
    await new Promise((r) => setTimeout(r, Number(process.env.IDLE_MS ?? 300)));
    const listed = await c.req("terminal.list");
    const otherPids: number[] = listed.terminals.filter((row: any) => row.id !== id).map((row: any) => row.worker_pid);
    const sumCpu = (pids: number[]) => pids.reduce((a, p) => a + cpu(p), 0);
    const split0 = [cpu(workerPid), cpu(d.pid), sumCpu(otherPids)];
    const cpu0 = split0[0]! + split0[1]!;
    const t0 = performance.now();
    const timing = path.join(d.home, `producer-${i}.txt`);
    const command = `zmodload zsh/datetime; tb_s=$EPOCHREALTIME; ${bulkCommand}; tb_e=$EPOCHREALTIME; print -r -- $(( (tb_e - tb_s) * 1000 )) > ${timing}`;
    const run = await c.req("terminal.run", { id, generation: 1, command, operation_id: `bulk-${i}` });
    let done = await c.req("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    while (!done.finished) done = await c.req("terminal.wait_run", { run_id: run.run.run_id, timeout_ms: 30000 });
    const wall = performance.now() - t0;
    const split1 = [cpu(workerPid), cpu(d.pid), sumCpu(otherPids)];
    const cpu1 = split1[0]! + split1[1]!;
    if (process.env.VERBOSE) console.log(`  ${d.cfg.name} #${i}: run ${done.run.ended_at - done.run.started_at} ms, cpu worker ${(split1[0]! - split0[0]!).toFixed(2)} daemon ${(split1[1]! - split0[1]!).toFixed(2)} others ${(split1[2]! - split0[2]!).toFixed(2)} s`);
    const r = results[d.cfg.name]!;
    r.run.push(done.run.ended_at - done.run.started_at); r.wall.push(wall); r.cpu.push(cpu1 - cpu0);
    try { (r as any).producer = [...((r as any).producer ?? []), Number(fs.readFileSync(timing, "utf8"))]; } catch { /* missing */ }
    if (watcher) { await new Promise((res) => setTimeout(res, 300)); r.stream.push(watcher.outBytes / 1048576); watcher.close(); }
    await c.req("terminal.delete", { id, generation: 1 });
  }
}
const q = (xs: number[], p: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))]!; };
for (const [name, r] of Object.entries(results)) {
  const prod = (r as any).producer as number[] | undefined;
  console.log(`${name.padEnd(22)} producer p50 ${prod?.length ? q(prod, 0.5).toFixed(0) : "?"} ms [${prod?.length ? `${q(prod, 0).toFixed(0)}–${q(prod, 1).toFixed(0)}` : ""}]  run p50 ${q(r.run, 0.5).toFixed(0)} ms [${q(r.run, 0).toFixed(0)}–${q(r.run, 1).toFixed(0)}]  wall p50 ${q(r.wall, 0.5).toFixed(0)}  cpu p50 ${q(r.cpu, 0.5).toFixed(2)} s${r.stream.length ? `  stream ${q(r.stream, 0).toFixed(1)} MiB` : ""}`);
}
for (const d of daemons) { await d.conn.req("daemon.shutdown", { kill_workers: true }).catch(() => {}); d.conn.close(); await new Promise((r) => d.child.once("exit", r)); fs.rmSync(d.home, { recursive: true, force: true }); fs.rmSync(d.zdot, { recursive: true, force: true }); }
