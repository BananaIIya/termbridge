import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeToolResult, MCP_INSPECT_SCROLLBACK_LINES, slimInspectResult } from "../../apps/mcp-server/result.js";

test("encodeToolResult is compact JSON with no structuredContent twin", () => {
  const encoded = encodeToolResult({ ok: true, message: "hello" });
  assert.equal(encoded.content[0].type, "text");
  assert.equal(encoded.content[0].text, JSON.stringify({ ok: true, message: "hello" }));
  assert.doesNotMatch(encoded.content[0].text, /\n\s+/);
  assert.equal("structuredContent" in encoded, false);
});

test("slimInspectResult keeps a short scrollback tail and drops duplicate ANSI recent_output", () => {
  const scrollback = Array.from({ length: 500 }, (_, i) => `old-${i}`);
  const slimmed = slimInspectResult({
    ok: true,
    screen: { cols: 80, rows: 24, visible: ["prompt"], scrollback, version: 1 },
    recent_output: "\u001b[32mhi\u001b[0m",
    recent_output_plain: "hi"
  });
  const screen = slimmed.screen as { visible: string[]; scrollback: string[] };
  assert.deepEqual(screen.visible, ["prompt"]);
  assert.equal(screen.scrollback.length, MCP_INSPECT_SCROLLBACK_LINES);
  assert.equal(screen.scrollback[0], "old-450");
  assert.equal(screen.scrollback.at(-1), "old-499");
  assert.equal("recent_output" in slimmed, false);
  assert.equal(slimmed.recent_output_plain, "hi");
});

test("slimInspectResult leaves short scrollback and error payloads alone", () => {
  const short = slimInspectResult({
    ok: true,
    screen: { scrollback: ["a", "b"] },
    recent_output_plain: "plain"
  });
  assert.deepEqual((short.screen as { scrollback: string[] }).scrollback, ["a", "b"]);
  const empty = slimInspectResult({ ok: false, code: "NO_MANAGED_TERMINAL", message: "none" });
  assert.equal(empty.code, "NO_MANAGED_TERMINAL");
  assert.equal("screen" in empty, false);
});

test("encodeToolResult slims inspect payloads before stringify", () => {
  const encoded = encodeToolResult(
    {
      ok: true,
      screen: { scrollback: Array.from({ length: 80 }, (_, i) => `l${i}`) },
      recent_output: "ansi",
      recent_output_plain: "plain"
    },
    { slimInspect: true }
  );
  const parsed = JSON.parse(encoded.content[0].text) as {
    screen: { scrollback: string[] };
    recent_output?: string;
    recent_output_plain: string;
  };
  assert.equal(parsed.screen.scrollback.length, MCP_INSPECT_SCROLLBACK_LINES);
  assert.equal(parsed.recent_output, undefined);
  assert.equal(parsed.recent_output_plain, "plain");
});
