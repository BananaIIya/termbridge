import { INSPECT_SCROLLBACK_LINES } from "../../packages/protocol/index.js";

/** Visible rows stay intact; inspect only needs a short off-screen tail. Use terminal_read for history. */
export const MCP_INSPECT_SCROLLBACK_LINES = INSPECT_SCROLLBACK_LINES;

export function slimInspectResult(result: Record<string, unknown>): Record<string, unknown> {
  const slimmed: Record<string, unknown> = { ...result };
  const screen = slimmed.screen;
  if (screen && typeof screen === "object" && !Array.isArray(screen)) {
    const snap = screen as { scrollback?: unknown };
    if (Array.isArray(snap.scrollback) && snap.scrollback.length > MCP_INSPECT_SCROLLBACK_LINES) {
      slimmed.screen = { ...snap, scrollback: snap.scrollback.slice(-MCP_INSPECT_SCROLLBACK_LINES) };
    }
  }
  if ("recent_output_plain" in slimmed) delete slimmed.recent_output;
  return slimmed;
}

export function encodeToolResult(
  result: unknown,
  options?: { slimInspect?: boolean }
): { content: [{ type: "text"; text: string }] } {
  const payload =
    options?.slimInspect && result && typeof result === "object"
      ? slimInspectResult(result as Record<string, unknown>)
      : result;
  return { content: [{ type: "text" as const, text: JSON.stringify(payload) }] };
}
