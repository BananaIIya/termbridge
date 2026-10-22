import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const previousHome = process.env.TERMBRIDGE_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-config-"));
process.env.TERMBRIDGE_HOME = home;
after(() => {
  if (previousHome === undefined) delete process.env.TERMBRIDGE_HOME;
  else process.env.TERMBRIDGE_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const { DEFAULT_CONFIG, configClampWarnings, loadConfig, saveConfig } = await import("../../packages/config/index.js");
const { configPath, tokenPath } = await import("../../packages/state-paths/index.js");
const { currentAuthToken, generateToken } = await import("../../packages/auth/index.js");
const { ensurePrivateDir } = await import("../../packages/fs-safe/index.js");

test("loadConfig clamps non-positive max_age_days so retention cannot wipe logs", () => {
  saveConfig({
    ...structuredClone(DEFAULT_CONFIG),
    retention: { ...DEFAULT_CONFIG.retention, max_age_days: 0 }
  });
  assert.equal(loadConfig().retention.max_age_days, DEFAULT_CONFIG.retention.max_age_days);
  assert.match(configClampWarnings().join("\n"), /max_age_days=0/);
  saveConfig({
    ...structuredClone(DEFAULT_CONFIG),
    retention: { ...DEFAULT_CONFIG.retention, max_age_days: -9 }
  });
  assert.equal(loadConfig().retention.max_age_days, DEFAULT_CONFIG.retention.max_age_days);
  assert.match(configClampWarnings().join("\n"), /max_age_days=-9/);
});

test("loadConfig warns when max_total is non-positive instead of failing closed", () => {
  saveConfig({
    ...structuredClone(DEFAULT_CONFIG),
    terminal: { ...DEFAULT_CONFIG.terminal, max_total: 0 }
  });
  assert.equal(loadConfig().terminal.max_total, DEFAULT_CONFIG.terminal.max_total);
  assert.match(configClampWarnings().join("\n"), /max_total=0/);
});

test("loadConfig reloads when config.json mtime changes", () => {
  saveConfig({
    ...structuredClone(DEFAULT_CONFIG),
    terminal: { ...DEFAULT_CONFIG.terminal, max_total: 3 }
  });
  assert.equal(loadConfig().terminal.max_total, 3);
  const file = configPath();
  fs.writeFileSync(
    file,
    `${JSON.stringify({ ...structuredClone(DEFAULT_CONFIG), terminal: { ...DEFAULT_CONFIG.terminal, max_total: 7 } }, null, 2)}\n`
  );
  const stamped = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(stamped + 20), new Date(stamped + 20));
  assert.equal(loadConfig().terminal.max_total, 7, "mtime change must bypass the 2s in-process cache");
});

test("currentAuthToken re-reads auth.token after the file is replaced", () => {
  const first = currentAuthToken();
  assert.match(first, /^[0-9a-f]{64}$/);
  const rotated = generateToken();
  fs.writeFileSync(tokenPath(), rotated, { encoding: "utf8", mode: 0o600 });
  assert.equal(currentAuthToken(), rotated);
  fs.writeFileSync(tokenPath(), first, { encoding: "utf8", mode: 0o600 });
  assert.equal(currentAuthToken(), first);
});

test("ensurePrivateDir refuses a logs symlink that escapes the state tree", () => {
  const logs = path.join(home, "state", "logs");
  fs.mkdirSync(path.dirname(logs), { recursive: true });
  fs.rmSync(logs, { recursive: true, force: true });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tb-escape-"));
  fs.symlinkSync(outside, logs);
  try {
    assert.throws(
      () => ensurePrivateDir(path.join(logs, "x", "1")),
      /symlink that escapes|outside the TermBridge state tree/
    );
  } finally {
    try { fs.unlinkSync(logs); } catch { /* ignore */ }
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("unknown config keys are warnings, but wrong types still fail the load", () => {
  const file = configPath();
  fs.writeFileSync(file, JSON.stringify({ security: { allowed_roots: [home], future_flag: true }, future_section: { x: 1 } }));
  const stamped = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(stamped + 40), new Date(stamped + 40));
  assert.deepEqual(loadConfig().security.allowed_roots, [home], "an unknown key must not discard the known ones");
  assert.match(configClampWarnings().join("\n"), /security\.future_flag/);
  assert.match(configClampWarnings().join("\n"), /future_section/);
  // saveConfig validates the same way: a forward-compatible file still saves.
  saveConfig({ ...structuredClone(DEFAULT_CONFIG), extra: { y: 2 } } as never);
  assert.equal(loadConfig().terminal.max_total, DEFAULT_CONFIG.terminal.max_total);
  assert.throws(() => saveConfig({ ...structuredClone(DEFAULT_CONFIG), security: { allowed_roots: "nope" } } as never), /Invalid config array/);
});

test("a config.json broken after a good read fails closed instead of serving the old policy", () => {
  saveConfig({ ...structuredClone(DEFAULT_CONFIG), daemon: { ...DEFAULT_CONFIG.daemon, autostart: false } });
  assert.equal(loadConfig().daemon.autostart, false);
  const file = configPath();
  fs.writeFileSync(file, "{ not json");
  const stamped = fs.statSync(file).mtimeMs;
  fs.utimesSync(file, new Date(stamped + 40), new Date(stamped + 40));
  assert.throws(() => loadConfig(), /Invalid TermBridge configuration/);
  saveConfig(structuredClone(DEFAULT_CONFIG));
  assert.equal(loadConfig().daemon.autostart, DEFAULT_CONFIG.daemon.autostart);
});
