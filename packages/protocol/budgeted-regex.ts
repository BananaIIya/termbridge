import { Worker } from "node:worker_threads";

type Job = {
  source: string; flags: string; texts: string[]; deadline: number;
  resolve: (matches: number[]) => void; reject: (error: Error) => void;
};
const jobs: Job[] = [];
let runner: Worker | null = null;
let active: Job | null = null;
let ready = false;
let timer: NodeJS.Timeout | null = null;
let idle: NodeJS.Timeout | null = null;
const BATCH_BUDGET_MS = 100;

/** One bounded batch per message; the caller's event loop never waits synchronously. */
export function matchRegexBatch(source: string, flags: string, texts: string[], timeoutMs = 5000): Promise<number[]> {
  if (jobs.length >= 64) return Promise.reject(new Error("Too many queued regex queries"));
  if (texts.length > 4096 || texts.reduce((n, text) => n + text.length, 0) > 1024 * 1024) {
    return Promise.reject(new Error("Regex batch exceeds its size budget"));
  }
  return new Promise((resolve, reject) => {
    jobs.push({ source, flags, texts, deadline: Date.now() + timeoutMs, resolve, reject });
    schedule();
  });
}

function schedule(): void {
  if (idle) { clearTimeout(idle); idle = null; }
  if (active) return;
  if (!jobs.length) {
    runner?.unref();
    idle = setTimeout(() => { const old = runner; runner = null; ready = false; void old?.terminate(); }, 5000);
    idle.unref();
    return;
  }
  if (!runner) {
    const worker = new Worker(`
      const { parentPort } = require('node:worker_threads');
      const cache = new Map();
      parentPort.on('message', ({ source, flags, texts }) => {
        try {
          const key = source + '\\0' + flags;
          let re = cache.get(key);
          if (!re) { re = new RegExp(source, flags); if (cache.size >= 32) cache.clear(); cache.set(key, re); }
          const matches = [];
          for (let i = 0; i < texts.length; i++) { re.lastIndex = 0; if (re.test(texts[i])) matches.push(i); }
          parentPort.postMessage({ matches });
        } catch (error) { parentPort.postMessage({ error: error.message }); }
      });
      parentPort.postMessage({ ready: true });
    `, { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64 } });
    runner = worker;
    timer = setTimeout(() => failWorker(worker, new Error("Regex worker startup exceeded its budget")), 2000);
    worker.on("message", (message: { ready?: boolean; matches?: number[]; error?: string }) => {
      if (runner !== worker) return;
      if (timer) clearTimeout(timer);
      timer = null;
      if (message.ready) ready = true;
      else {
        const job = active; active = null;
        if (message.error) job?.reject(new Error(message.error));
        else job?.resolve(message.matches ?? []);
      }
      schedule();
    });
    worker.on("error", (error) => failWorker(worker, error));
    worker.on("exit", () => { if (runner === worker) failWorker(worker, new Error("Regex worker exited")); });
  }
  runner.ref();
  if (!ready) return;
  const job = jobs.shift()!;
  const remaining = job.deadline - Date.now();
  if (remaining <= 0) { job.reject(new Error("Regex query exceeded its execution budget")); schedule(); return; }
  active = job;
  const worker = runner;
  timer = setTimeout(() => failWorker(worker, new Error("Regular expression exceeded its execution budget")), Math.min(BATCH_BUDGET_MS, remaining));
  worker.postMessage({ source: job.source, flags: job.flags, texts: job.texts });
}

function failWorker(worker: Worker, error: Error): void {
  if (runner !== worker) return;
  if (timer) clearTimeout(timer);
  timer = null;
  runner = null; ready = false;
  const job = active; active = null;
  job?.reject(error);
  // Startup failures reject the queue instead of repeatedly starting broken threads.
  if (!job) for (const queued of jobs.splice(0)) queued.reject(error);
  void worker.terminate();
  schedule();
}
