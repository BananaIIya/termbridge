import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  daemonTaskLaunch,
  grokMcpConfigBlock,
  grokSkillMarkdown,
  localMarketplace,
  pluginManifest,
  portableMcpConfig,
  repairUnusableAllowedShells,
  stripTomlPrefix,
  upsertTomlBlock,
  validatePluginLayout,
  windowsCmdWrapper
} from "../../apps/cli/install.js";
import { DEFAULT_CONFIG } from "../../packages/security/index.js";

test("stripTomlPrefix removes spaced tables and inline TermBridge blocks", () => {
  const source = `
[general]
model = "x"

[ mcp_servers.termbridge ]
command = "old"

mcp_servers.termbridge.extra = { command = "inline" }

[mcp_servers.other]
command = "keep"
`;
  const stripped = stripTomlPrefix(source, "mcp_servers.termbridge");
  assert.match(stripped, /mcp_servers\.other/);
  assert.doesNotMatch(stripped, /mcp_servers\.termbridge/);
});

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
  assert.match(grokSkillMarkdown(), /termbridge__codex_thread_list/);
  assert.match(grokSkillMarkdown(), /untrusted/);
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

test("committed .mcp.json is a portable shim, not a machine-absolute launch", () => {
  const portable = portableMcpConfig();
  assert.equal(portable.termbridge.command, "node");
  assert.deepEqual(portable.termbridge.args, ["./bin/termbridge-mcp.mjs"]);
  // Claude Code reads mcpServers; the Codex plugin manifest reads the bare key.
  assert.deepEqual(portable.mcpServers.termbridge, portable.termbridge);
  const onDisk = JSON.parse(fs.readFileSync(path.join(repoRootFromTest(), ".mcp.json"), "utf8")) as {
    mcpServers: { termbridge: { command: string; args: string[] } };
    termbridge: { command: string; args: string[] };
  };
  assert.equal(onDisk.termbridge.command, "node");
  assert.equal(onDisk.mcpServers.termbridge.command, "node");
  assert.deepEqual(onDisk.mcpServers.termbridge, onDisk.termbridge);
  assert.ok(onDisk.termbridge.args.every((part) => part.startsWith("./")));
  assert.ok(fs.existsSync(path.join(repoRootFromTest(), "bin", "termbridge-mcp.mjs")));
});

test("logon task launches compiled daemon from the repo working directory", () => {
  const launch = daemonTaskLaunch();
  const root = repoRootFromTest();
  assert.equal(launch.workingDirectory, root);
  assert.equal(launch.execute, process.execPath);
  assert.match(launch.argument.replaceAll("\\", "/"), /dist\/apps\/daemon\/main\.js/);
  assert.doesNotMatch(launch.argument, /--import/);
  assert.match(launch.argument, /TERMBRIDGE_HOME/);
});

test("Windows cmd wrappers pin TERMBRIDGE_HOME without eating spaces", () => {
  const home = "C:\\Users\\me\\App Data\\TermBridge";
  const node = "C:\\Program Files\\nodejs\\node.exe";
  const body = windowsCmdWrapper(node, `"cli.js"`, home);
  assert.equal(
    body,
    `@echo off\r\nset "TERMBRIDGE_HOME=${home}"\r\n"${node}" "cli.js" %*\r\n`
  );
});

test("allowed_shells repair resets only an unusable allowlist", () => {
  const platform = DEFAULT_CONFIG.security.allowed_shells;
  const foreign = platform.includes("zsh") ? ["powershell"] : ["zsh"];

  const broken = structuredClone(DEFAULT_CONFIG);
  broken.security.allowed_shells = foreign;
  assert.equal(repairUnusableAllowedShells(broken), true);
  assert.deepEqual(broken.security.allowed_shells, platform);

  const empty = structuredClone(DEFAULT_CONFIG);
  empty.security.allowed_shells = [];
  assert.equal(repairUnusableAllowedShells(empty), true);
  assert.deepEqual(empty.security.allowed_shells, platform);

  const subset = structuredClone(DEFAULT_CONFIG);
  subset.security.allowed_shells = [platform[0]!];
  assert.equal(repairUnusableAllowedShells(subset), false);
  assert.deepEqual(subset.security.allowed_shells, [platform[0]!]);

  const already = structuredClone(DEFAULT_CONFIG);
  assert.equal(repairUnusableAllowedShells(already), false);
  assert.deepEqual(already.security.allowed_shells, platform);
});

function repoRootFromTest(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}
