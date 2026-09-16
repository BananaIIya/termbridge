import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { installFiles, uninstallFiles } from "../../apps/cli/install-files.js";
import { writeCodexConfig, reconcileMcpConfig } from "../../apps/cli/install.js";
import { jsonTextPrefix } from "../../packages/protocol/text-budget.js";
import { CodexAppServerClient, listCodexThreads, readCodexThread, type CodexChild } from "../../packages/codex-app-server/index.js";
import { applySnapshotRaw, nativeSnapshotStatus, resetNativeHistory, NATIVE_HELPER_SCRIPT } from "../../packages/native-console/index.js";
import { processStartTime, processMatchesStartStrict } from "../../packages/process-control/index.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tb-report-unit-"));
process.env.TERMBRIDGE_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { Registry } = await import("../../apps/daemon/registry.js");
const { TerminalStateMachine } = await import("../../apps/daemon/terminal-state.js");
const { DEFAULT_CONFIG, loadConfig, saveConfig, configLoadError } = await import("../../packages/config/index.js");
const { configPath } = await import("../../packages/state-paths/index.js");

class Child extends EventEmitter implements CodexChild {
  stdin = new PassThrough(); stdout = new PassThrough(); stderr = new PassThrough();
  killed = false;
  constructor() { super(); this.stdin.resume(); }
  kill() { this.killed = true; this.emit("exit", 0, null); return true; }
}
const turn = (id: string, text = id) => ({ id, items: [{ id, type: "agentMessage", text }] });
const thread = (turns: unknown[] = []) => ({ id: "thread", cwd: home, turns, preview: "safe preview" });
const deps = (request: (method: string, params: any) => unknown) => ({ connect: async () => ({ request: async (method: string, params: any) => request(method, params), close: async () => {} }) as any });

test("F09 PowerShell production serializer returns arrays for zero, one and two rows", { skip: process.platform !== "win32" }, () => {
  const serializer = NATIVE_HELPER_SCRIPT.split("\n").find(line => line.startsWith("ConvertTo-Json -InputObject"));
  assert.ok(serializer);
  for (const count of [0, 1, 2]) {
    const output = execFileSync("powershell.exe", ["-NoProfile", "-Command",
      `$result = @(); for ($i = 0; $i -lt ${count}; $i++) { $result += [pscustomobject]@{ pid = 100 + $i } }; ${serializer}`], { encoding: "utf8", timeout: 10000, windowsHide: true });
    const rows = JSON.parse(output); assert.ok(Array.isArray(rows)); assert.equal(rows.length, count);
  }
});

test("F14 failed initialization disposes its child and stdin", async () => {
  const child = new Child();
  await assert.rejects(CodexAppServerClient.connectTo(child, { connectTimeoutMs: 10 }), /timed out/);
  assert.equal(child.killed, true);
  assert.equal(child.stdin.writableEnded, true);
});

test("F14 oversized UTF-8 frame and invalid JSON permanently close the transport", async () => {
  for (const input of ["你".repeat(6 * 1024 * 1024), "not json\n"]) {
    const child = new Child(), client = new CodexAppServerClient(child);
    client.start();
    const pending = client.request("example");
    child.stdout.write(input);
    await assert.rejects(pending, (error: any) => error.code === "CODEX_PROTOCOL_ERROR");
    child.stdout.write("after failure".repeat(1000));
    assert.equal((client as any).buf, "");
    await assert.rejects(client.request("again"), /closed/);
    await client.close();
    assert.equal(child.killed, true);
  }
});

test("F14 coalesced valid frames do not trigger an aggregate frame limit", async () => {
  const child = new Child(), client = new CodexAppServerClient(child);
  client.start();
  const pending = client.request("example");
  child.stdout.write((JSON.stringify({ method: "ignored", value: "x".repeat(1024 * 1024) }) + "\n").repeat(17) + '{"id":1,"result":"ok"}\n');
  assert.equal(await pending, "ok");
  child.kill(); await client.close();
});

test("F15 list continuation and scan cap report incomplete pagination", async () => {
  const page = await listCodexThreads({ projectRoot: home, limit: 1 }, deps(() => ({ data: [thread()], nextCursor: "more" })));
  assert.equal(page.truncated, true); assert.equal(page.pagination_exhausted, false); assert.equal(page.next_cursor, "more");
  let calls = 0;
  const capped = await listCodexThreads({ projectRoot: home }, deps(() => ({ data: [], nextCursor: `page-${++calls}` })));
  assert.equal(calls, 8); assert.equal(capped.truncated, true); assert.equal(capped.pagination_exhausted, false);
});

test("F15 second-page errors preserve partial turns and never claim an empty success", async () => {
  let pages = 0;
  const result = await readCodexThread({ projectRoot: home, threadId: "thread" }, deps(method => {
    if (method === "thread/read") return { thread: thread() };
    if (++pages === 1) return { data: [turn("newest")], nextCursor: "older" };
    throw new Error("second page failed");
  }));
  assert.equal(result.partial, true); assert.equal(result.pagination_exhausted, false);
  assert.equal(result.truncated, true); assert.equal(result.messages[0]?.text, "newest");
  assert.match(result.pagination_error!, /second page/);
});

test("F15 recent reads use descending pages and return chronological messages", async () => {
  const result = await readCodexThread({ projectRoot: home, threadId: "thread", limit: 2 }, deps((method, params) => {
    if (method === "thread/read") return { thread: thread() };
    assert.equal(params.sortDirection, "desc");
    return { data: [turn("newest"), turn("previous")], nextCursor: "older" };
  }));
  assert.deepEqual(result.messages.map(message => message.text), ["previous", "newest"]);
  assert.equal(result.next_turn_cursor, "older");
});

for (const response of [null, { data: "bad" }, { data: [], nextCursor: 4 }]) test(`F15 malformed pagination ${JSON.stringify(response)} is an error`, async () => {
  const result = await readCodexThread({ projectRoot: home, threadId: "thread" }, deps(method => method === "thread/read" ? { thread: thread() } : response));
  assert.equal(result.ok, false); assert.equal(result.code, "CODEX_PROTOCOL_ERROR");
});

test("F15 unsupported turn pagination is not reported as a complete empty thread", async () => {
  const result = await readCodexThread({ projectRoot: home, threadId: "thread" }, deps(method => {
    if (method === "thread/read") return { thread: thread() };
    throw new Error("method not supported");
  }));
  assert.equal(result.ok, false); assert.match(result.message, /not supported/);
});

test("F18 large Unicode and escaped messages have bounded, lossless continuation pages", async () => {
  const original = "你好🙂\n\"\\".repeat(40000);
  const source = deps(() => ({ thread: thread([turn("large", original)]) }));
  let cursor: string | undefined, reconstructed = "", pages = 0;
  do {
    const result = await readCodexThread({ projectRoot: home, threadId: "thread", messageCursor: cursor }, source);
    assert.equal(result.ok, true, result.message);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 256 * 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(result.messages)) <= 128 * 1024);
    const text = result.messages.map(message => message.text).join("");
    assert.ok(text.length > 0); assert.doesNotMatch(text, /\uFFFD/);
    reconstructed += text; cursor = result.next_message_cursor ?? undefined;
    assert.ok(++pages < 30);
  } while (cursor);
  assert.equal(reconstructed, original);
});

test("F13 visible synthetic credentials remain visible while tool bodies are omitted", async () => {
  const fake = "TEST_ONLY_INVALID_CREDENTIAL";
  const result = await readCodexThread({ projectRoot: home, threadId: "thread" }, deps(() => ({ thread: {
    ...thread([{ id: "t", items: [{ type: "userMessage", id: "u", content: [{ type: "text", text: fake }] }, { type: "agentMessage", id: "a", text: fake }, { type: "commandExecution", aggregatedOutput: "TOOL_ONLY_INVALID_CREDENTIAL" }] }]), preview: fake
  } })));
  assert.deepEqual(result.messages.map(message => message.text), [fake, fake]);
  assert.equal(result.thread?.preview, fake);
  assert.doesNotMatch(JSON.stringify(result), /TOOL_ONLY/);
});

test("F09 and F27 successful 2-to-1-to-0 snapshots clear state; failure stays visibly stale", () => {
  resetNativeHistory();
  const row = (pid: number) => ({ pid, buffer: ["line"], rows: 1 });
  assert.equal(applySnapshotRaw(JSON.stringify([row(1), row(2)])).length, 2);
  assert.equal(applySnapshotRaw(JSON.stringify([row(1)])).length, 1);
  applySnapshotRaw("{}");
  assert.equal(nativeSnapshotStatus().stale, true);
  assert.equal(nativeSnapshotStatus().consecutive_failures, 1);
  assert.deepEqual(applySnapshotRaw("[]"), []);
  assert.equal(nativeSnapshotStatus().consecutive_failures, 0);
  resetNativeHistory();
});

test("F23 destructive identity requires the exact recorded creation time", () => {
  const start = processStartTime(process.pid, { fresh: true });
  assert.notEqual(start, null);
  assert.equal(processMatchesStartStrict(process.pid, start), true);
  assert.equal(processMatchesStartStrict(process.pid, start! + 1), false);
});

test("F24 malformed hot configuration retains the last valid restrictions", () => {
  saveConfig({ ...structuredClone(DEFAULT_CONFIG), security: { ...DEFAULT_CONFIG.security, allowed_roots: [home] } });
  assert.deepEqual(loadConfig().security.allowed_roots, [home]);
  fs.writeFileSync(configPath(), '{"security":');
  assert.deepEqual(loadConfig().security.allowed_roots, [home]); assert.match(configLoadError()!, /Invalid/);
  fs.writeFileSync(configPath(), '{"security":{"allowed_roots":"wrong type"}}');
  assert.deepEqual(loadConfig().security.allowed_roots, [home]);
});

test("F24 invalid first-load configuration fails closed", () => {
  const other = path.join(home, "invalid-start"); fs.mkdirSync(other);
  process.env.TERMBRIDGE_HOME = other;
  try {
    fs.writeFileSync(configPath(), '{"security":{"allowed_roots":null}}');
    assert.throws(() => loadConfig(), /Invalid/);
  } finally { process.env.TERMBRIDGE_HOME = home; }
});

function terminal(id: string): any { return { id, project_root: home, project_root_key: home, worktree_root: null, git_common_dir: null, name: id, shell: "zsh", cwd: home, status: "RUNNING", generation: 1, pid: null, pid_started_at: null, worker_pid: null, created_at: 1, last_output_at: null, exit_code: null, latest_seq: 0, oldest_seq: 1 }; }

test("F26 second-table insert and exit failures roll back terminal state", () => {
  const file = path.join(home, "transactions.sqlite"), registry = new Registry(file), db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON terminal_generations BEGIN SELECT RAISE(FAIL, 'injected'); END");
  assert.throws(() => registry.insert(terminal("a"), null), /injected/);
  assert.equal(registry.get("a"), undefined);
  db.exec("DROP TRIGGER fail_insert"); registry.insert(terminal("a"), null);
  db.exec("CREATE TRIGGER fail_exit BEFORE UPDATE ON terminal_generations BEGIN SELECT RAISE(FAIL, 'injected'); END");
  assert.throws(() => new TerminalStateMachine(registry).markExited("a", 1, 0, "worker_exit"), /injected/);
  assert.equal(registry.get("a")!.status, "RUNNING");
  assert.equal(registry.generations("a")[0]!.ended_at, null);
  db.close(); registry.close();
});

test("F26 audit failures retain the batch for one successful retry without duplicates", () => {
  const file = path.join(home, "audit-retry.sqlite"), registry = new Registry(file), db = new DatabaseSync(file);
  registry.audit({ action: "first" }); registry.audit({ action: "second" });
  db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'second' BEGIN SELECT RAISE(FAIL, 'injected'); END");
  assert.throws(() => registry.flushAudit(), /injected/);
  assert.deepEqual(registry.auditStatus(), { pending: 2, failures: 1, dropped: 0 });
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_events").get()!.n, 0);
  db.exec("DROP TRIGGER fail_audit");
  assert.equal(registry.listAudit().length, 2); assert.equal(registry.auditStatus().pending, 0);
  db.close(); registry.close();
});

test("F25 interrupted installation restores file bytes and modes", () => {
  const root = path.join(home, "install-rollback"); fs.mkdirSync(root);
  const existing = path.join(root, "中文 config.toml"), added = path.join(root, "new-skill.md");
  fs.writeFileSync(existing, 'custom = "保留"\n', { mode: 0o640 });
  assert.throws(() => installFiles([existing, added], root, () => {
    fs.writeFileSync(existing, "modified"); fs.writeFileSync(added, "new"); throw new Error("step failed");
  }, () => {
    assert.equal(fs.readFileSync(existing, "utf8"), 'custom = "保留"\n');
    assert.equal(fs.existsSync(added), false);
  }), /step failed/);
  assert.equal(fs.readFileSync(existing, "utf8"), 'custom = "保留"\n');
  assert.equal(fs.existsSync(added), false); assert.equal(fs.statSync(existing).mode & 0o777, 0o640);
});

test("F25 reinstall preserves the original backup and uninstall retains later user edits", () => {
  const root = path.join(home, "install-owned"); fs.mkdirSync(root);
  const file = path.join(root, "SKILL.md"), untouched = path.join(root, "wrapper");
  fs.writeFileSync(file, "original");
  installFiles([file, untouched], root, () => { fs.writeFileSync(file, "installed-1"); fs.writeFileSync(untouched, "wrapper-1"); });
  installFiles([file, untouched], root, () => { fs.writeFileSync(file, "installed-2"); fs.writeFileSync(untouched, "wrapper-2"); });
  fs.writeFileSync(file, "user edited");
  assert.deepEqual(uninstallFiles(root), [file]);
  assert.equal(fs.readFileSync(file, "utf8"), "user edited"); assert.equal(fs.existsSync(untouched), false);
  assert.deepEqual(uninstallFiles(root), [file]);
  assert.equal(fs.existsSync(untouched), false);
});

test("F25 TOML edits preserve custom settings and reject ambiguous multiline edits", () => {
  const originalHome = os.homedir;
  const root = path.join(home, "user with 中文 & spaces"), file = path.join(root, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  os.homedir = () => root;
  try {
    const custom = '# custom comment\nmodel = "custom"\n[mcp_servers.other]\ncommand = "keep"\n';
    fs.writeFileSync(file, custom);
    writeCodexConfig();
    assert.ok(fs.readFileSync(file, "utf8").startsWith(custom.trim()));
    assert.equal(fs.readFileSync(`${file}.bak`, "utf8"), custom);
    const ambiguous = 'custom = """\n[mcp_servers.termbridge]\nexample = "value"\n[example]\n"""\n';
    fs.writeFileSync(file, ambiguous);
    assert.throws(() => writeCodexConfig(), /TOML|toml|unrelated/i);
    assert.equal(fs.readFileSync(file, "utf8"), ambiguous);
    fs.writeFileSync(file, "broken = [");
    assert.throws(() => writeCodexConfig());
    assert.equal(fs.readFileSync(file, "utf8"), "broken = [");
  } finally { os.homedir = originalHome; }
});

test("F18 JSON text budgets search complete Unicode code points", () => {
  for (const text of ["🙂🙂🙂", "a🙂你\n\"\\b", "\ud800x"]) {
    for (let budget = 0; budget <= 30; budget++) {
      const prefix = jsonTextPrefix(text, budget);
      const candidates = Array.from(text).map((_, index, chars) => chars.slice(0, index + 1).join(""));
      const expected = ["", ...candidates].filter(value => Buffer.byteLength(JSON.stringify(value)) - 2 <= budget).at(-1);
      assert.equal(prefix, expected, `budget=${budget}, text=${text}`);
    }
  }
});

test("F15 turn cursors preserve unread messages within every fetched page", async () => {
  const source = deps((method, params) => {
    if (method === "thread/read") return { thread: thread() };
    if (!params.cursor) return { data: Array.from({ length: 50 }, (_, i) => turn(String(50 - i))), nextCursor: "oldest" };
    return { data: [turn("0")], nextCursor: null };
  });
  let cursor: string | undefined, all: string[] = [];
  for (let page = 0; page < 30; page++) {
    const result = await readCodexThread({ projectRoot: home, threadId: "thread", limit: 2, turnCursor: cursor }, source);
    assert.equal(result.ok, true, result.message);
    all = [...result.messages.map(message => message.text), ...all];
    cursor = result.next_turn_cursor ?? undefined;
    if (!cursor) { assert.equal(result.pagination_exhausted, true); break; }
  }
  assert.deepEqual(all, Array.from({ length: 51 }, (_, i) => String(i)));
});

test("F15 message byte continuations preserve the older-turn boundary", async () => {
  const source = deps(() => ({ thread: thread([turn("old"), turn("large1", "🙂".repeat(40000)), turn("large2", "你".repeat(50000))]) }));
  let messageCursor: string | undefined, older: string | undefined, texts = "";
  for (let i = 0; i < 10; i++) {
    const result = await readCodexThread({ projectRoot: home, threadId: "thread", limit: 2, messageCursor }, source);
    assert.equal(result.ok, true, result.message);
    texts += result.messages.map(message => message.text).join("");
    older = result.next_turn_cursor ?? undefined; messageCursor = result.next_message_cursor ?? undefined;
    if (!messageCursor) break;
  }
  assert.equal(texts, "🙂".repeat(40000) + "你".repeat(50000));
  const previous = await readCodexThread({ projectRoot: home, threadId: "thread", limit: 2, turnCursor: older }, source);
  assert.deepEqual(previous.messages.map(message => message.text), ["old"]);
});

test("F25 uninstall merges unrelated TOML edits and keeps dependencies of edited registrations", () => {
  for (const editRegistration of [false, true]) {
    const root = path.join(home, `uninstall-merge-${editRegistration}`), file = path.join(root, "config.toml"), wrapper = path.join(root, "bin", "termbridge-mcp");
    fs.mkdirSync(path.dirname(wrapper), { recursive: true });
    fs.writeFileSync(file, 'model = "original"\n');
    installFiles([file, wrapper], root, () => {
      fs.writeFileSync(file, `model = "original"\n[mcp_servers.termbridge]\ncommand = ${JSON.stringify(wrapper)}\n`);
      fs.writeFileSync(wrapper, "launcher");
    });
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('model = "original"', 'model = "user-edit"') + (editRegistration ? "timeout = 123\n" : ""));
    const retained = uninstallFiles(root, reconcileMcpConfig)!;
    assert.match(fs.readFileSync(file, "utf8"), /model = "user-edit"/);
    if (editRegistration) { assert.ok(retained.includes(file)); assert.ok(retained.includes(wrapper)); assert.equal(fs.existsSync(wrapper), true); }
    else { assert.deepEqual(retained, []); assert.doesNotMatch(fs.readFileSync(file, "utf8"), /mcp_servers.termbridge/); assert.equal(fs.existsSync(wrapper), false); }
  }
});
