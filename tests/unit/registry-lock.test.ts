import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-reglock-"));
process.env.TERMBRIDGE_HOME = home;
after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Registry waits for a locked sqlite instead of throwing immediately", async () => {
  const { Registry } = await import("../../apps/daemon/registry.js");
  const file = path.join(home, "busy.sqlite");
  const holder = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1]);
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS t(x INTEGER)");
    setTimeout(() => { db.exec("COMMIT"); db.close(); }, 400);
  `, file], { stdio: "ignore" });
  try {
    await sleep(150);
    const started = Date.now();
    const registry = new Registry(file);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 200, `opened in ${elapsed}ms; expected to wait for the holder`);
    registry.close();
  } finally {
    try { holder.kill(); } catch { /* ignore */ }
  }
});
