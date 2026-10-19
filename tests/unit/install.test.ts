import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  grokMcpConfigBlock,
  grokSkillMarkdown,
  installLibexec,
  installLogonTask,
  localMarketplace,
  persistInstallConfig,
  pluginManifest,
  portableMcpConfig,
  repairUnusableAllowedShells,
  stripTomlPrefix,
  upsertTomlBlock,
  validatePluginLayout
} from "../../apps/cli/install.js";
import { DEFAULT_CONFIG } from "../../packages/config/index.js";
import { launchAgentPlistPath } from "../../packages/state-paths/index.js";

test("installation respects disabled autostart and non-LaunchAgent modes", { skip: process.platform !== "darwin" }, () => {
  const previous = process.env.TERMBRIDGE_HOME;
  for (const daemon of [{ autostart: false, start_mode: "launch_agent" }, { autostart: true, start_mode: "manual" }, { autostart: true, start_mode: "detached" }]) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-install-policy-"));
    process.env.TERMBRIDGE_HOME = home;
    try {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ daemon }));
      assert.match(installLogonTask(), /disabled by configuration/);
      assert.equal(fs.existsSync(launchAgentPlistPath()), false);
    } finally {
      if (previous === undefined) delete process.env.TERMBRIDGE_HOME; else process.env.TERMBRIDGE_HOME = previous;
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("native reinstall preserves open executable images and launches the new version", { skip: process.platform === "win32" }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tb-reinstall-"));
  const previous = process.env.TERMBRIDGE_HOME;
  process.env.TERMBRIDGE_HOME = path.join(root, "state");
  const descriptors: number[] = [];
  const names = ["termbridged", "termbridge-worker"];
  const script = (version: string) => `#!/bin/sh\nprintf '%s\\n' '${version}'\n`;
  try {
    const source = path.join(root, "source");
    fs.mkdirSync(source);
    for (const name of names) fs.writeFileSync(path.join(source, name), script("old"));
    const installed = path.dirname(installLibexec(path.join(source, names[0]!)));
    for (const name of names) {
      assert.equal(execFileSync(path.join(installed, name), { encoding: "utf8" }).trim(), "old");
      descriptors.push(fs.openSync(path.join(installed, name), "r"));
      fs.writeFileSync(path.join(source, name), script("new"));
    }
    installLibexec(path.join(source, names[0]!));
    for (const [index, name] of names.entries()) {
      assert.equal(fs.readFileSync(descriptors[index]!, "utf8"), script("old"), "existing executable images must not be overwritten");
      assert.equal(execFileSync(path.join(installed, name), { encoding: "utf8" }).trim(), "new");
      assert.equal(fs.statSync(path.join(installed, name)).mode & 0o777, 0o755);
    }
    assert.deepEqual(fs.readdirSync(installed).sort(), names.slice().sort());
  } finally {
    for (const fd of descriptors) fs.closeSync(fd);
    if (previous === undefined) delete process.env.TERMBRIDGE_HOME; else process.env.TERMBRIDGE_HOME = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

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

test("allowed_shells repair resets only an unusable allowlist", () => {
  const platform = DEFAULT_CONFIG.security.allowed_shells;
  const foreign = platform.includes("zsh") ? ["powershell"] : ["zsh"];

  const broken = structuredClone(DEFAULT_CONFIG);
  broken.security.allowed_shells = foreign;
  assert.equal(repairUnusableAllowedShells(broken), true);
  assert.deepEqual(broken.security.allowed_shells, platform);

  // An explicit empty list is the deny-all policy the daemon enforces; a
  // reinstall must not quietly turn shells back on.
  const empty = structuredClone(DEFAULT_CONFIG);
  empty.security.allowed_shells = [];
  assert.equal(repairUnusableAllowedShells(empty), false);
  assert.deepEqual(empty.security.allowed_shells, []);

  const subset = structuredClone(DEFAULT_CONFIG);
  subset.security.allowed_shells = [platform[0]!];
  assert.equal(repairUnusableAllowedShells(subset), false);
  assert.deepEqual(subset.security.allowed_shells, [platform[0]!]);

  const already = structuredClone(DEFAULT_CONFIG);
  assert.equal(repairUnusableAllowedShells(already), false);
  assert.deepEqual(already.security.allowed_shells, platform);
});

test("reinstalling keeps an explicit deny-all shell policy and fills a missing one", () => {
  const previous = process.env.TERMBRIDGE_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-install-shells-"));
  process.env.TERMBRIDGE_HOME = home;
  const file = path.join(home, "config.json");
  const persisted = () => JSON.parse(fs.readFileSync(file, "utf8")).security.allowed_shells;
  try {
    fs.writeFileSync(file, JSON.stringify({ security: { allowed_shells: [] } }));
    assert.equal(persistInstallConfig().allowedShellsRepaired, false);
    assert.deepEqual(persisted(), []);

    fs.writeFileSync(file, JSON.stringify({ retention: { max_disk_mb_total: 100 } }));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    persistInstallConfig();
    assert.deepEqual(persisted(), DEFAULT_CONFIG.security.allowed_shells);
  } finally {
    if (previous === undefined) delete process.env.TERMBRIDGE_HOME; else process.env.TERMBRIDGE_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function repoRootFromTest(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}
