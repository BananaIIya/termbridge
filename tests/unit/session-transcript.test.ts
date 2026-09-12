import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const temps: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
after(() => {
  for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

import { mergeNativeHistory } from "../../packages/native-console/index.js";
import {
  cleanUserText,
  findTranscriptForNative,
  formatTranscript,
  grokUserText,
  looksLikeTuiFrame,
  readGrokTranscript,
  readKimiTranscript,
  scoreCandidate,
  textFromContent
} from "../../packages/session-transcript/index.js";

test("content helpers extract user text and skip reminders", () => {
  assert.equal(textFromContent([{ type: "text", text: "hello" }, { type: "text", text: " world" }]), "hello world");
  assert.equal(
    grokUserText([{ type: "text", text: "<user_info>os</user_info>\n<user_query>fix the bug</user_query>" }]),
    "fix the bug"
  );
  assert.equal(grokUserText("<rules><user_rules>x</user_rules></rules>"), "");
  assert.equal(cleanUserText("<system-reminder>ignore me</system-reminder>"), "");
});

test("kimi wire.jsonl becomes user and assistant turns", () => {
  const dir = tmp("tb-kimi-");
  fs.mkdirSync(path.join(dir, "agents", "main"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "state.json"),
    JSON.stringify({ id: "session_test", title: "perf review", cwd: path.resolve("fixture-project"), updatedAt: 10, lastPrompt: "请继续" })
  );
  fs.writeFileSync(
    path.join(dir, "agents", "main", "wire.jsonl"),
    [
      JSON.stringify({ type: "metadata", protocol_version: "1.5" }),
      JSON.stringify({
        type: "turn.prompt",
        time: 1,
        origin: { kind: "user" },
        input: [{ type: "text", text: "帮我看一下性能" }]
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "think", think: "secret" } }
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "先看结构。" } }
      }),
      JSON.stringify({
        type: "context.append_message",
        message: { role: "user", origin: { kind: "injection" }, content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }] }
      }),
      JSON.stringify({
        type: "turn.prompt",
        time: 2,
        origin: { kind: "user" },
        input: [{ type: "text", text: "请继续" }]
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        event: { type: "content.part", part: { type: "text", text: "同步调用会卡住心跳。" } }
      })
    ].join("\n")
  );
  const transcript = readKimiTranscript(dir);
  assert.ok(transcript);
  assert.equal(transcript!.source, "kimi");
  assert.deepEqual(
    transcript!.turns.map((turn) => `${turn.role}:${turn.text}`),
    ["user:帮我看一下性能", "assistant:先看结构。", "user:请继续", "assistant:同步调用会卡住心跳。"]
  );
  assert.doesNotMatch(formatTranscript(transcript!), /secret/);
});

test("grok chat_history.jsonl keeps user queries and assistant replies", () => {
  const dir = tmp("tb-grok-");
  fs.writeFileSync(
    path.join(dir, "summary.json"),
    JSON.stringify({
      info: { id: "sess-1", cwd: "D:\\\\codex_terminal_plugin" },
      generated_title: "Restore history",
      last_active_at: "2026-08-16T00:00:00.000Z"
    })
  );
  fs.writeFileSync(
    path.join(dir, "chat_history.jsonl"),
    [
      JSON.stringify({ type: "system", content: "You are Grok" }),
      JSON.stringify({
        type: "user",
        content: [{ type: "text", text: "<user_info>os</user_info>\n<user_query>能不能读滚动区</user_query>" }]
      }),
      JSON.stringify({ type: "assistant", content: "可以读会话文件。" }),
      JSON.stringify({ type: "tool_result", content: "noise" })
    ].join("\n")
  );
  const transcript = readGrokTranscript(dir);
  assert.ok(transcript);
  assert.equal(transcript!.title, "Restore history");
  assert.equal(transcript!.turns.length, 2);
  assert.equal(transcript!.turns[0]!.text, "能不能读滚动区");
  assert.equal(transcript!.turns[1]!.text, "可以读会话文件。");
});

test("lookup prefers the session whose title is on screen", () => {
  const home = tmp("tb-kimi-home-");
  const prevHome = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
  try {
    const a = path.join(home, "sessions", "wd_proj", "session_aaa");
    const b = path.join(home, "sessions", "wd_proj", "session_bbb");
    for (const [dir, title, prompt] of [
      [a, "old title", "旧问题"],
      [b, "perf review", "帮我看一下性能"]
    ] as const) {
      fs.mkdirSync(path.join(dir, "agents", "main"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "state.json"),
        JSON.stringify({ id: path.basename(dir), title, cwd: path.resolve("fixture-project"), updatedAt: title === "perf review" ? 2 : 1, lastPrompt: prompt })
      );
      fs.writeFileSync(
        path.join(dir, "agents", "main", "wire.jsonl"),
        `${JSON.stringify({ type: "turn.prompt", origin: { kind: "user" }, input: [{ type: "text", text: prompt }] })}\n`
      );
    }
    const found = findTranscriptForNative({
      projectRoot: path.resolve("fixture-project"),
      name: "kimi",
      childName: "kimi.exe",
      cwd: path.resolve("fixture-project"),
      screenText: "yolo  K3\nperf review\n> "
    });
    // Two sessions share the cwd; screen title is not enough to pick one safely.
    assert.equal(found, null);
    fs.rmSync(a, { recursive: true, force: true });
    const unique = findTranscriptForNative({
      projectRoot: path.resolve("fixture-project"),
      name: "kimi",
      childName: "kimi.exe",
      cwd: path.resolve("fixture-project"),
      screenText: "yolo  K3\nperf review\n> "
    });
    assert.ok(unique);
    assert.equal(unique!.session_id, "session_bbb");
    assert.equal(unique!.turns[0]!.text, "帮我看一下性能");
    for (const cwd of [null, undefined, "", path.resolve("other-project")]) {
      assert.equal(findTranscriptForNative({ name: "kimi", projectRoot: path.resolve("fixture-project"), cwd, screenText: "perf review session_bbb" }), null);
    }
    assert.equal(findTranscriptForNative({ name: "kimi", cwd: path.resolve("fixture-project"), screenText: "perf review" }), null);
    assert.equal(findTranscriptForNative({ name: "kimi", projectRoot: path.resolve("other-project"), cwd: path.resolve("fixture-project"), screenText: "perf review" }), null);

  } finally {
    if (prevHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = prevHome;
  }
});

test("no transcript is returned when the only sessions belong to another cwd", () => {
  const home = tmp("tb-kimi-home-");
  const prevHome = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
  try {
    const dir = path.join(home, "sessions", "wd_other", "session_other");
    fs.mkdirSync(path.join(dir, "agents", "main"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "state.json"),
      JSON.stringify({ id: "session_other", title: "unrelated", cwd: "D:/other-project", updatedAt: 5 })
    );
    fs.writeFileSync(
      path.join(dir, "agents", "main", "wire.jsonl"),
      `${JSON.stringify({ type: "turn.prompt", origin: { kind: "user" }, input: [{ type: "text", text: "别项目的对话" }] })}\n`
    );
    // The native tab runs in D:\proj; only a D:/other-project session exists.
    // The lookup must return nothing instead of leaking that other project's chat.
    const found = findTranscriptForNative({
      projectRoot: path.resolve("fixture-project"),
      name: "kimi",
      childName: "kimi.exe",
      cwd: "D:\\proj",
      screenText: "unrelated"
    });
    assert.equal(found, null);
  } finally {
    if (prevHome === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = prevHome;
  }
});

test("TUI frames are not concatenated into fake scrollback", () => {
  const frame1 = [
    "  ≡ main D:\\proj",
    "     > first question",
    "     some answer",
    "  ╭──────────────╮",
    "  │ >            │",
    "  ╰──────────────╯",
    "  Shift+Tab:mode  │  Ctrl+x:shortcuts"
  ];
  const frame2 = [
    "  ≡ main D:\\proj",
    "     > second question",
    "     newer answer",
    "  ╭──────────────╮",
    "  │ >            │",
    "  ╰──────────────╯",
    "  Shift+Tab:mode  │  Ctrl+x:shortcuts"
  ];
  while (frame1.length < 14) frame1.splice(2, 0, "");
  while (frame2.length < 14) frame2.splice(2, 0, "");
  assert.equal(looksLikeTuiFrame(frame1), true);
  const merged = mergeNativeHistory(frame1, frame2);
  assert.deepEqual(merged, frame2);
  assert.equal(scoreCandidate({ source: "grok", session_id: "x", title: "Restore history", updated_at: 1, path: "." }, "Restore history\n>"), 5);
});
