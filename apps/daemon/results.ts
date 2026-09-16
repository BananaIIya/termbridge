import { failResult, ReasonCode, type ToolResult } from "../../packages/protocol/index.js";

/** Recovery hints attached to failures, shared by managed and native terminals. */

export function recreateRecovery(command?: string | null, name?: string) {
  return {
    action: "create",
    tool: "terminal_create",
    history_recoverable: false as const,
    suggested_command: command || undefined,
    suggested_name: name
  };
}

export function claimRecovery(name?: string) {
  return {
    action: "claim",
    tool: "terminal_claim_prepare",
    history_recoverable: false as const,
    suggested_name: name
  };
}

export function unmanagedRecoveries(command?: string | null, name?: string) {
  return [
    recreateRecovery(command, name),
    claimRecovery(name),
    { action: "use_builtin", tool: "exec", history_recoverable: false as const }
  ];
}

export function nativeReadOnlyResult(): ToolResult {
  return failResult(
    ReasonCode.NATIVE_TERMINAL_READ_ONLY,
    "Codex native tabs are read-only because their ConPTY input pipe is owned by Codex. Use terminal_create to start a writable TermBridge-managed terminal.",
    { source: "codex_native", native_read_only: true },
    [recreateRecovery()]
  );
}
