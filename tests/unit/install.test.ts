import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import {
  grokMcpConfigBlock,
  grokSkillMarkdown,
  localMarketplace,
  pluginManifest,
  stripTomlPrefix,
  upsertTomlBlock,
  validatePluginLayout
} from "../../apps/cli/install.js";

test("stripTomlPrefix removes only the TermBridge MCP block", () => {
  const source = `
[general]
model = "x"

[mcp_servers.termbridge]
command = "old"

[mcp_servers.termbridge.tools.terminal_stop]
approval_mode = "approve"

[mcp_servers.other]
command = "keep"
`;
  const stripped = stripTomlPrefix(source, "mcp_servers.termbridge");
  assert.match(stripped, /mcp_servers\.other/);
  assert.doesNotMatch(stripped, /mcp_servers\.termbridge/);
});

test("upsertTomlBlock replaces an existing TermBridge block", () => {
  const next = upsertTomlBlock("[mcp_servers.termbridge]\ncommand = \"old\"\n", "mcp_servers.termbridge", "[mcp_servers.termbridge]\ncommand = \"new\"\n");
  assert.match(next, /command = "new"/);
  assert.doesNotMatch(next, /old/);
});

test("grok MCP block is a stdio server without Codex approval keys", () => {
  const block = grokMcpConfigBlock("C:\\\\Program Files\\\\nodejs\\\\node.exe", '"D:\\\\codex_terminal_plugin\\\\dist\\\\apps\\\\mcp-server\\\\main.js"');
  assert.match(block, /\[mcp_servers\.termbridge\]/);
  assert.match(block, /command = /);
  assert.doesNotMatch(block, /default_tools_approval_mode/);
  assert.match(grokSkillMarkdown(), /termbridge__terminal_inspect/);
});

test("plugin layout and marketplace paths are valid", () => {
  assert.deepEqual(validatePluginLayout(), []);
  const marketplace = localMarketplace("./");
  const plugins = marketplace.plugins as Array<{ source: { path: string } }>;
  assert.ok(plugins[0]!.source.path.startsWith("./"));
  const manifest = pluginManifest();
  assert.equal(manifest.skills, "./skills/");
  assert.equal(path.posix.normalize(String(manifest.mcpServers)).startsWith("."), true);
});
