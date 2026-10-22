import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// Installer findings from the 2026-10-18 pre-release review: Codex approval
// modes, uninstall after reinstall, TOML comments and backups, Grok opt-in.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tb-install-clients-"));
process.env.TERMBRIDGE_HOME = path.join(sandbox, "state-root");
after(() => fs.rmSync(sandbox, { recursive: true, force: true }));

const install = await import("../../apps/cli/install.js");
const { installFiles, uninstallFiles } = await import("../../apps/cli/install-files.js");

let counter = 0;
function withUser<T>(run: (user: string, state: string) => T): T {
  const root = path.join(sandbox, `case-${counter += 1}`);
  const user = path.join(root, "home"), state = path.join(root, "state");
  fs.mkdirSync(user, { recursive: true }); fs.mkdirSync(state, { recursive: true });
  const original = os.homedir, previous = process.env.TERMBRIDGE_HOME;
  os.homedir = () => user;
  process.env.TERMBRIDGE_HOME = state;
  try { return run(user, state); } finally {
    os.homedir = original;
    process.env.TERMBRIDGE_HOME = previous;
  }
}

/** The client part of runInstall, without wrappers, LaunchAgent or daemon. */
function installClients(user: string, state: string, options: { grok?: boolean } = {}): void {
  const grok = install.shouldConfigureGrok(options, user);
  installFiles(install.clientIntegrationFiles(user, grok), state, () => {
    install.writeCodexConfig(); install.writeUserSkill();
    if (grok) { install.writeGrokConfig(); install.writeGrokSkill(); }
  });
}

function uninstallClients(state: string): void {
  install.removeClientIntegrations(uninstallFiles(state, install.reconcileMcpConfig));
}

test("Codex always asks before terminal_stop, terminal_delete, terminal_tasks and terminal_prune", () => {
  const block = install.mcpConfigBlock("node", "");
  for (const tool of ["terminal_stop", "terminal_delete", "terminal_tasks", "terminal_prune"]) {
    assert.match(block, new RegExp(`\\[mcp_servers\\.termbridge\\.tools\\.${tool}\\]\\napproval_mode = "prompt"`));
  }
  assert.doesNotMatch(block, /"approve"/, "approve means pre-approved in Codex");
});

test("reinstall migrates the approve mode an older TermBridge wrote", () => withUser((user) => {
  const file = path.join(user, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Older blocks had no terminal_prune entry and pre-approved the rest.
  const old = install.mcpConfigBlock("/old/termbridge-mcp", "")
    .replace(/\n*\[mcp_servers\.termbridge\.tools\.terminal_prune\]\napproval_mode = "prompt"/, "")
    .replaceAll('"prompt"', '"approve"');
  assert.doesNotMatch(old, /terminal_prune/);
  fs.writeFileSync(file, `model = "gpt"\n\n${old}\n`);
  install.writeCodexConfig();
  const text = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(text, /"approve"/);
  assert.equal(text.match(/approval_mode = "prompt"/g)?.length, 4);
  assert.match(text, /\[mcp_servers\.termbridge\.tools\.terminal_prune\]\napproval_mode = "prompt"/, "an older block gains the prune prompt");
  assert.match(text, /model = "gpt"/);
}));

test("uninstall after a reinstall removes TermBridge's blocks and keeps later user edits", () => withUser((user, state) => {
  const codex = path.join(user, ".codex", "config.toml"), grok = path.join(user, ".grok", "config.toml");
  for (const [file, body] of [[codex, 'model = "gpt"\n'], [grok, 'model = "grok"\n']] as const) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  installClients(user, state);
  for (const file of [codex, grok]) fs.appendFileSync(file, '\n[projects."x"]\ntrust_level = "trusted"\n');
  installClients(user, state);
  uninstallClients(state);
  for (const file of [codex, grok]) {
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(text, /mcp_servers|termbridge|max_output_bytes/, `${file} still registers TermBridge:\n${text}`);
    assert.match(text, /\[projects\."x"\]\ntrust_level = "trusted"/);
    assert.match(text, /^model = /);
    assert.equal(fs.existsSync(`${file}.bak`), false, "no backup outlives the uninstall");
  }
  assert.equal(fs.existsSync(path.join(user, ".codex", "skills", "termbridge")), false);
  assert.equal(fs.existsSync(path.join(user, ".grok", "skills")), false);
  assert.equal(fs.existsSync(path.join(state, "install-manifest.json")), false);
}));

test("uninstall leaves a TermBridge block the user edited, with its launchers", () => withUser((user, state) => {
  const codex = path.join(user, ".codex", "config.toml");
  installClients(user, state);
  fs.writeFileSync(codex, fs.readFileSync(codex, "utf8").replace("tool_timeout_sec = 130", "tool_timeout_sec = 999"));
  uninstallClients(state);
  assert.match(fs.readFileSync(codex, "utf8"), /tool_timeout_sec = 999/);
}));

test("the TOML edit keeps comments that belong to the next table", () => {
  const source = `model = "x"

[mcp_servers.termbridge]
command = "old"

[mcp_servers.termbridge.tools.terminal_stop]
approval_mode = "approve"

# Projects I trust. Keep this comment.
[projects."x"]
trust_level = "trusted"
# trailing note
`;
  const stripped = install.stripTomlPrefix(source, "mcp_servers.termbridge");
  assert.equal(stripped, `model = "x"

# Projects I trust. Keep this comment.
[projects."x"]
trust_level = "trusted"
# trailing note
`);
  const upserted = install.upsertTomlBlock(source, "mcp_servers.termbridge", "[mcp_servers.termbridge]\ncommand = \"new\"");
  assert.match(upserted, /# Projects I trust\. Keep this comment\.\n\[projects\."x"\]/);
  assert.match(upserted, /# trailing note/);
  assert.equal(install.stripTomlPrefix(upserted, "mcp_servers.termbridge").trim(), stripped.trim(), "strip is stable after an upsert");
});

test("reinstall keeps the first config.toml.bak", () => withUser((user) => {
  const file = path.join(user, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = 'model = "original"\n';
  fs.writeFileSync(file, original);
  install.writeCodexConfig();
  assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), original);
  fs.appendFileSync(file, '\n[projects."y"]\ntrust_level = "trusted"\n');
  install.writeCodexConfig();
  install.writeCodexConfig();
  assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), original, "a reinstall must not replace the pre-TermBridge backup");
}));

test("Grok is configured only when ~/.grok exists or --grok is passed", () => {
  withUser((user, state) => {
    assert.equal(install.shouldConfigureGrok({}, user), false);
    assert.ok(install.clientIntegrationFiles(user, false).every(file => !file.includes(`${path.sep}.grok${path.sep}`)));
    installClients(user, state);
    assert.equal(fs.existsSync(path.join(user, ".grok")), false, "install must not create ~/.grok");
    assert.equal(fs.existsSync(path.join(user, ".codex", "config.toml")), true);
    uninstallClients(state);
  });
  withUser((user, state) => {
    assert.equal(install.shouldConfigureGrok({ grok: true }, user), true);
    installClients(user, state, { grok: true });
    assert.match(fs.readFileSync(path.join(user, ".grok", "config.toml"), "utf8"), /mcp_servers\.termbridge/);
    uninstallClients(state);
    assert.equal(fs.existsSync(path.join(user, ".grok")), false, "uninstall removes the Grok files it added");
  });
  withUser((user) => {
    fs.mkdirSync(path.join(user, ".grok"));
    assert.equal(install.shouldConfigureGrok({}, user), true);
  });
});

test("the TOML edit ends a table only at a real header", () => {
  const source = `[mcp_servers.termbridge]
command = "x"
args = [
  [1, 2],
  "y",
]

[ projects."z" ]
trust_level = "trusted"
`;
  assert.equal(install.stripTomlPrefix(source, "mcp_servers.termbridge"), `[ projects."z" ]\ntrust_level = "trusted"\n`);
});
