import fs from "node:fs";

/** Opt-in NDJSON trace for transfer reviews. Never throws into product paths. */
export function rpcTrace(event: Record<string, unknown>): void {
  const file = process.env.TERMBRIDGE_RPC_TRACE;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ t: Date.now(), pid: process.pid, ...event })}\n`);
  } catch {
    // tracing must not affect the product path
  }
}
