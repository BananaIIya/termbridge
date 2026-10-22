import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

// Findings from the 2026-10-16 pre-release review.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-release-unit-"));
process.env.TERMBRIDGE_HOME = path.join(home, "state-root");
after(() => fs.rmSync(home, { recursive: true, force: true }));
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

const { installFiles, uninstallFiles } = await import("../../apps/cli/install-files.js");
const install = await import("../../apps/cli/install.js");
const { atomicWriteFileSync } = await import("../../packages/fs-safe/index.js");
const { mapRpcError } = await import("../../packages/ipc-client/index.js");
const { RpcErrorCode } = await import("../../packages/protocol/index.js");
const { TASKS_STOP_TIMEOUT_MS } = await import("../../apps/mcp-server/extensions.js");

function withHome<T>(dir: string, run: () => T): T {
  const original = os.homedir;
  os.homedir = () => dir;
  try { return run(); } finally { os.homedir = original; }
}

test("native binaries are never inlined into the install manifest and old backups are pruned", () => {
  const root = path.join(home, "regenerable"); fs.mkdirSync(root);
  const binary = path.join(root, "libexec", "termbridged"), config = path.join(root, "config.json");
  const big = Buffer.alloc(256 * 1024, 7);
  for (let round = 1; round <= 4; round += 1) {
    installFiles([config, binary], root, () => {
      fs.mkdirSync(path.dirname(binary), { recursive: true });
      fs.writeFileSync(binary, Buffer.concat([big, Buffer.from(String(round))]), { mode: 0o755 });
      fs.writeFileSync(config, `{"round":${round}}`);
    }, undefined, { regenerable: [binary] });
  }
  const manifestSize = fs.statSync(path.join(root, "install-manifest.json")).size;
  assert.ok(manifestSize < 4096, `manifest is ${manifestSize} bytes`);
  const backups = fs.readdirSync(path.join(root, "install-backups"));
  assert.equal(backups.length, 2, "only the newest two backups are kept");
  for (const dir of backups) assert.ok(fs.statSync(path.join(root, "install-backups", dir, "before.json")).size < 4096);

  // A failed install puts the previous binary back, by copy, with its mode.
  const previous = fs.readFileSync(binary);
  assert.throws(() => installFiles([config, binary], root, () => {
    fs.writeFileSync(binary, "half-written"); throw new Error("step failed");
  }, undefined, { regenerable: [binary] }), /step failed/);
  assert.deepEqual(fs.readFileSync(binary), previous);
  assert.equal(fs.statSync(binary).mode & 0o777, 0o755);
  assert.equal(fs.readdirSync(path.join(root, "install-backups")).length, 3, "a failed install keeps its backup");

  // Uninstall removes an unchanged build output instead of restoring bytes.
  assert.deepEqual(uninstallFiles(root), []);
  assert.equal(fs.existsSync(binary), false);
  assert.equal(fs.existsSync(config), false);
});

test("uninstall still understands a manifest that inlined the binaries", () => {
  const root = path.join(home, "legacy-manifest"); fs.mkdirSync(root);
  const binary = path.join(root, "termbridged");
  installFiles([binary], root, () => { fs.writeFileSync(binary, "old style"); });
  assert.match(fs.readFileSync(path.join(root, "install-manifest.json"), "utf8"), /installedData/);
  installFiles([binary], root, () => { fs.writeFileSync(binary, "new style"); }, undefined, { regenerable: [binary] });
  assert.doesNotMatch(fs.readFileSync(path.join(root, "install-manifest.json"), "utf8"), /installedData/);
  assert.deepEqual(uninstallFiles(root), []);
  assert.equal(fs.existsSync(binary), false);
});

test("--purge refuses a state root that is /, a home, the cwd or not laid out", () => {
  const fakeHome = path.join(home, "users", "me");
  const laidOut = path.join(fakeHome, "Library", "TermBridge");
  for (const dir of ["state", "run"]) fs.mkdirSync(path.join(laidOut, dir), { recursive: true });
  const plain = path.join(home, "plain"); fs.mkdirSync(plain);
  withHome(fakeHome, () => {
    assert.throws(() => install.assertPurgeableStateRoot("/"), /filesystem root/);
    assert.throws(() => install.assertPurgeableStateRoot(fakeHome), /home directory/);
    assert.throws(() => install.assertPurgeableStateRoot(path.join(home, "users")), /home directory/);
    assert.throws(() => install.assertPurgeableStateRoot(process.cwd()), /current directory|home directory|look like/);
    assert.throws(() => install.assertPurgeableStateRoot(plain), /does not look like/);
    install.assertPurgeableStateRoot(laidOut);
  });
});

test("Grok's output default is removed on uninstall and nothing else is", () => {
  const user = path.join(home, "grok-user"), file = path.join(user, ".grok", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withHome(user, () => {
    const custom = 'model = "grok"\n';
    fs.writeFileSync(file, custom, { mode: 0o644 });
    install.writeGrokConfig();
    assert.match(fs.readFileSync(file, "utf8"), /max_output_bytes = 200000/);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644, "the user's file keeps its permissions");
    install.removeGrokConfig();
    assert.equal(fs.readFileSync(file, "utf8"), custom);

    const tuned = 'model = "grok"\n\n[mcp]\nmax_output_bytes = 500000\n';
    fs.writeFileSync(file, tuned);
    install.writeGrokConfig();
    install.removeGrokConfig();
    assert.equal(fs.readFileSync(file, "utf8"), tuned, "a limit the user chose stays");
  });
  assert.equal(install.stripGrokOutputDefault('[mcp]\nmax_output_bytes = 200000\nother = 1\n'), '[mcp]\nmax_output_bytes = 200000\nother = 1\n');
});

test("an edited Grok config is reconciled without leaving the output default behind", () => {
  const user = path.join(home, "grok-edited"), file = path.join(user, ".grok", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  withHome(user, () => {
    const before = 'model = "grok"\n';
    fs.writeFileSync(file, before);
    install.writeGrokConfig();
    const installed = fs.readFileSync(file);
    fs.writeFileSync(file, `${installed.toString("utf8")}\n[extra]\nadded = true\n`);
    const merged = install.reconcileMcpConfig(file, Buffer.from(before), installed, fs.readFileSync(file));
    assert.ok(merged, "reconciled");
    const text = merged!.toString("utf8");
    assert.doesNotMatch(text, /termbridge|max_output_bytes/);
    assert.match(text, /added = true/);
  });
});

test("atomic writes keep a user file's mode only when asked", () => {
  const file = path.join(home, "mode.txt");
  fs.writeFileSync(file, "x", { mode: 0o644 }); fs.chmodSync(file, 0o644);
  atomicWriteFileSync(file, "kept", { keepMode: true });
  assert.equal(fs.statSync(file).mode & 0o777, 0o644);
  atomicWriteFileSync(file, "state");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const fresh = path.join(home, "fresh.txt");
  atomicWriteFileSync(fresh, "new", { keepMode: true });
  assert.equal(fs.statSync(fresh).mode & 0o777, 0o600);
});

test("daemon faults and unknown methods are not reported as bad arguments", () => {
  const fail = (code: number, data?: unknown) => mapRpcError({ jsonrpc: "2.0", id: 1, error: { code, message: "boom", ...(data ? { data } : {}) } } as never);
  assert.equal(fail(RpcErrorCode.INTERNAL).code, "DAEMON_INTERNAL_ERROR");
  assert.equal(fail(RpcErrorCode.METHOD_NOT_FOUND).code, "FEATURE_UNAVAILABLE");
  assert.equal(fail(RpcErrorCode.INTERNAL, { code: "RESOURCE_EXHAUSTED" }).code, "RESOURCE_EXHAUSTED");
  // What the daemon now sends with an internal failure, and with an unknown method.
  assert.equal(fail(RpcErrorCode.INTERNAL, { code: "DAEMON_INTERNAL_ERROR" }).code, "DAEMON_INTERNAL_ERROR");
  assert.equal(fail(RpcErrorCode.METHOD_NOT_FOUND, { code: "FEATURE_UNAVAILABLE" }).code, "FEATURE_UNAVAILABLE");
  assert.equal(fail(RpcErrorCode.INTERNAL, { code: "CONFIG_INVALID" }).code, "CONFIG_INVALID");
  assert.equal(fail(RpcErrorCode.INVALID_PARAMS).code, "INVALID_ARGUMENT");
});

test("the installed MCP tool timeout outlasts the slowest tool", () => {
  assert.ok(install.MCP_TOOL_TIMEOUT_SEC * 1000 > TASKS_STOP_TIMEOUT_MS);
  for (const block of [install.mcpConfigBlock("node", ""), install.grokMcpConfigBlock("node", "")]) {
    assert.match(block, new RegExp(`tool_timeout_sec = ${install.MCP_TOOL_TIMEOUT_SEC}\\b`));
  }
});

test("every stated version agrees and the committed plugin manifest is current", () => {
  const out = execFileSync(process.execPath, [path.join(repo, "scripts", "check-version.mjs")], { encoding: "utf8" });
  assert.equal(out.trim(), JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, ".codex-plugin", "plugin.json"), "utf8")), install.pluginManifest());
});

test("a tag build refuses a changelog section still marked Unreleased", () => {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "tb-check-version-"));
  try {
    for (const file of ["scripts/check-version.mjs", "package.json", "package-lock.json", "packages/protocol/constants.ts", "native/Cargo.toml", "native/Cargo.lock", ".codex-plugin/plugin.json", "docs/packaging/homebrew/termbridge.rb", "CHANGELOG.md"]) {
      fs.mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
      fs.copyFileSync(path.join(repo, file), path.join(copy, file));
    }
    const version = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version as string;
    const check = (...args: string[]) => spawnSync(process.execPath, [path.join(copy, "scripts", "check-version.mjs"), ...args], { encoding: "utf8" });
    const changelog = (heading: string) => fs.writeFileSync(path.join(copy, "CHANGELOG.md"), `# Changelog\n\n## ${heading}\n\n- Something.\n`);
    changelog(`${version} - Unreleased`);
    assert.equal(check().status, 0, "an untagged check accepts a section in progress");
    const tagged = check(`v${version}`);
    assert.equal(tagged.status, 1);
    assert.match(tagged.stderr, /Unreleased/);
    changelog(`${version} - 2026-10-22`);
    assert.equal(check(`v${version}`).status, 0, check(`v${version}`).stderr);
  } finally {
    fs.rmSync(copy, { recursive: true, force: true });
  }
});
