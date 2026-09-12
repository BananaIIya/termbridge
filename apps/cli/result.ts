/** A readable inspect status succeeds; mutation and protocol failures do not. */
export function resultExitCode(result: unknown, inspect = false): number {
  if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== false) return 0;
  if (inspect && "terminal" in result && result.terminal && "code" in result &&
      (result.code === "TERMINAL_EXITED" || result.code === "NO_OUTPUT_YET" || result.code === "WORKER_UNREACHABLE")) return 0;
  return 1;
}
