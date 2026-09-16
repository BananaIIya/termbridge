import fs from "node:fs";
import path from "node:path";

/**
 * Which worker implementation the daemon under test spawns: the native worker
 * when TERMBRIDGE_WORKER_BIN names one, the TypeScript worker otherwise. Tests
 * that depend on a documented implementation difference (native/worker/README.md,
 * "Known differences") gate on this instead of on ad hoc environment checks.
 */
export type WorkerImpl = "node" | "rust";

export function workerImpl(): WorkerImpl {
  return process.env.TERMBRIDGE_WORKER_BIN?.trim() ? "rust" : "node";
}

/** The native worker binary this run would use, or null when it is not built. */
export function nativeWorkerBin(): string | null {
  const bin = path.resolve(process.env.TERMBRIDGE_WORKER_BIN?.trim() || "native/target/release/termbridge-worker");
  return fs.existsSync(bin) ? bin : null;
}

/**
 * A `skip` option for node:test: false when the current worker is `impl`,
 * otherwise the reason the test does not apply.
 */
export function onlyWorker(impl: WorkerImpl, reason: string): string | false {
  return workerImpl() === impl ? false : `${impl} worker only: ${reason}`;
}
