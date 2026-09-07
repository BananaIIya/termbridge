import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { normalizePath, cwdInProject } from "../security/index.js";

export const TRANSCRIPT_MAX_TURNS = 40;
export const TRANSCRIPT_MAX_CHARS = 32 * 1024;
export const TRANSCRIPT_TURN_CHARS = 4 * 1024;

export type TranscriptRole = "user" | "assistant";

export type TranscriptTurn = {
  role: TranscriptRole;
  text: string;
  ts?: number;
};

export type SessionTranscript = {
  source: "kimi" | "grok";
  session_id: string;
  title?: string;
  cwd?: string;
  updated_at?: number;
  path: string;
  turns: TranscriptTurn[];
  turn_count: number;
  truncated: boolean;
};

export type TranscriptLookup = {
  projectRoot?: string;
  name?: string;
  childName?: string | null;
  cwd?: string | null;
  screenText?: string;
};

type SessionCandidate = {
  source: "kimi" | "grok";
  session_id: string;
  title?: string;
  cwd?: string;
  updated_at: number;
  path: string;
  lastPrompt?: string;
};

const MAX_JSONL_LINE = 1024 * 1024;

export function agentKindFromNative(input: TranscriptLookup): "kimi" | "grok" | null {
  const hay = `${input.name ?? ""} ${input.childName ?? ""}`.toLowerCase();
  if (/\bkimi\b/.test(hay)) return "kimi";
  if (/\bgrok\b/.test(hay)) return "grok";
  return null;
}

export function findTranscriptForNative(input: TranscriptLookup): SessionTranscript | null {
  if (!input.projectRoot || !cwdInProject(input.cwd, input.projectRoot)) return null;
  const kind = agentKindFromNative(input);
  if (!kind) return null;
  const cwdKey = input.cwd ? normalizePath(input.cwd).key : "";
  const candidates = kind === "kimi" ? listKimiSessions() : listGrokSessions();
  // When the native cwd is known, only sessions from that exact cwd may be
  // attached. Falling back to every local session would hand the agent another
  // project's conversation history just because it is "most recent".
  const pool = cwdKey
    ? candidates.filter((item) => item.cwd && normalizePath(item.cwd).key === cwdKey)
    : [];
  if (!pool.length) return null;
  const ranked = [...pool].sort((a, b) => {
    const scoreDiff = scoreCandidate(b, input.screenText) - scoreCandidate(a, input.screenText);
    if (scoreDiff) return scoreDiff;
    return b.updated_at - a.updated_at;
  });
  const best = ranked[0]!;
  const parsed = kind === "kimi" ? readKimiTranscript(best.path) : readGrokTranscript(best.path);
  if (!parsed || (parsed.cwd && normalizePath(parsed.cwd).key !== cwdKey)) return null;
  return {
    ...parsed,
    source: kind,
    session_id: best.session_id,
    title: parsed.title || best.title,
    cwd: best.cwd,
    updated_at: best.updated_at,
    path: best.path
  };
}

export function formatTranscript(transcript: SessionTranscript, maxChars = TRANSCRIPT_MAX_CHARS): string {
  const lines: string[] = [];
  for (const turn of transcript.turns) {
    const body = turn.text.trim();
    if (!body) continue;
    lines.push(`[${turn.role}] ${body}`);
  }
  const text = lines.join("\n\n");
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}

export function looksLikeTuiFrame(lines: string[]): boolean {
  if (lines.length < 12) return false;
  const tail = lines.slice(-10).join("\n");
  return (
    /[╭╮╰╯┌┐└┘]/.test(tail) ||
    /Shift\+Tab|Ctrl\+\\:dashboard|Ctrl\+x:shortcuts|context:\s*\d+%/.test(tail)
  );
}

export function listKimiSessions(home = kimiHome()): SessionCandidate[] {
  if (!fs.existsSync(home)) return [];
  const found = new Map<string, SessionCandidate>();
  const indexFile = path.join(home, "session_index.jsonl");
  if (fs.existsSync(indexFile)) {
    for (const rec of readJsonl(indexFile)) {
      const sessionDir = String(rec.sessionDir ?? rec.session_dir ?? "");
      const sessionId = String(rec.sessionId ?? rec.session_id ?? path.basename(sessionDir));
      if (!sessionDir || !fs.existsSync(sessionDir)) continue;
      found.set(sessionId, candidateFromKimiDir(sessionDir, sessionId, String(rec.workDir ?? rec.work_dir ?? "")));
    }
  }
  const root = path.join(home, "sessions");
  if (fs.existsSync(root)) {
    for (const wd of safeReadDir(root)) {
      const wdDir = path.join(root, wd);
      if (!isDir(wdDir)) continue;
      for (const name of safeReadDir(wdDir)) {
        const sessionDir = path.join(wdDir, name);
        if (!isDir(sessionDir) || !name.startsWith("session_")) continue;
        if (!found.has(name)) found.set(name, candidateFromKimiDir(sessionDir, name, ""));
      }
    }
  }
  return [...found.values()].filter(Boolean);
}

export function listGrokSessions(home = grokHome()): SessionCandidate[] {
  const root = path.join(home, "sessions");
  if (!fs.existsSync(root)) return [];
  const found: SessionCandidate[] = [];
  for (const group of safeReadDir(root)) {
    const groupDir = path.join(root, group);
    if (!isDir(groupDir)) continue;
    for (const id of safeReadDir(groupDir)) {
      const sessionDir = path.join(groupDir, id);
      if (!isDir(sessionDir)) continue;
      const summaryPath = path.join(sessionDir, "summary.json");
      if (!fs.existsSync(summaryPath)) continue;
      try {
        const summary = JSON.parse(fs.readFileSync(summaryPath, "utf8")) as {
          info?: { id?: string; cwd?: string };
          session_summary?: string;
          generated_title?: string;
          updated_at?: string;
          last_active_at?: string;
        };
        const updated = Date.parse(summary.last_active_at || summary.updated_at || "") || mtime(sessionDir);
        found.push({
          source: "grok",
          session_id: summary.info?.id || id,
          title: summary.generated_title || summary.session_summary,
          cwd: summary.info?.cwd,
          updated_at: updated,
          path: sessionDir
        });
      } catch {
        // skip corrupt summary
      }
    }
  }
  return found;
}

export function readKimiTranscript(sessionDir: string): SessionTranscript | null {
  const state = readJson(path.join(sessionDir, "state.json")) as {
    id?: string;
    title?: string;
    cwd?: string;
    lastPrompt?: string;
    updatedAt?: number;
  } | null;
  const wire = path.join(sessionDir, "agents", "main", "wire.jsonl");
  if (!fs.existsSync(wire)) return null;
  const turns: TranscriptTurn[] = [];
  let assistant = "";
  const flushAssistant = (ts?: number) => {
    const text = assistant.trim();
    assistant = "";
    if (text) turns.push({ role: "assistant", text: clip(text, TRANSCRIPT_TURN_CHARS), ts });
  };
  for (const rec of readJsonl(wire)) {
    const type = String(rec.type ?? "");
    if (type === "turn.prompt") {
      flushAssistant(num(rec.time));
      const text = cleanUserText(textFromContent(rec.input));
      if (text) turns.push({ role: "user", text: clip(text, TRANSCRIPT_TURN_CHARS), ts: num(rec.time) });
      continue;
    }
    if (type === "context.append_message") {
      const message = asRecord(rec.message);
      const origin = asRecord(message.origin);
      if (String(origin.kind ?? "") === "injection") continue;
      if (String(message.role ?? "") !== "user") continue;
      const text = cleanUserText(textFromContent(message.content));
      const last = turns[turns.length - 1];
      if (text && last?.role === "user" && last.text === text) continue;
      if (text) {
        flushAssistant(num(rec.time));
        turns.push({ role: "user", text: clip(text, TRANSCRIPT_TURN_CHARS), ts: num(rec.time) });
      }
      continue;
    }
    if (type === "context.append_loop_event") {
      const event = asRecord(rec.event);
      if (String(event.type ?? "") !== "content.part") continue;
      const part = asRecord(event.part);
      if (String(part.type ?? "") !== "text") continue;
      const chunk = String(part.text ?? "");
      if (chunk) assistant += chunk;
    }
  }
  flushAssistant();
  const kept = turns.slice(-TRANSCRIPT_MAX_TURNS);
  return {
    source: "kimi",
    session_id: String(state?.id || path.basename(sessionDir)),
    title: state?.title,
    cwd: state?.cwd,
    updated_at: state?.updatedAt,
    path: sessionDir,
    turns: kept,
    turn_count: kept.length,
    truncated: turns.length > kept.length
  };
}

export function readGrokTranscript(sessionDir: string): SessionTranscript | null {
  const history = path.join(sessionDir, "chat_history.jsonl");
  if (!fs.existsSync(history)) return null;
  const summary = readJson(path.join(sessionDir, "summary.json")) as {
    info?: { id?: string; cwd?: string };
    generated_title?: string;
    session_summary?: string;
    last_active_at?: string;
    updated_at?: string;
  } | null;
  const turns: TranscriptTurn[] = [];
  for (const rec of readJsonl(history)) {
    const type = String(rec.type ?? "");
    if (type === "user") {
      const text = cleanUserText(grokUserText(rec.content));
      if (text) turns.push({ role: "user", text: clip(text, TRANSCRIPT_TURN_CHARS) });
      continue;
    }
    if (type === "assistant") {
      const text = textFromContent(rec.content).trim();
      if (text) turns.push({ role: "assistant", text: clip(text, TRANSCRIPT_TURN_CHARS) });
    }
  }
  const kept = turns.slice(-TRANSCRIPT_MAX_TURNS);
  return {
    source: "grok",
    session_id: String(summary?.info?.id || path.basename(sessionDir)),
    title: summary?.generated_title || summary?.session_summary,
    cwd: summary?.info?.cwd,
    updated_at: Date.parse(summary?.last_active_at || summary?.updated_at || "") || mtime(sessionDir),
    path: sessionDir,
    turns: kept,
    turn_count: kept.length,
    truncated: turns.length > kept.length
  };
}

export function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    const rec = asRecord(item);
    if (typeof rec.text === "string") parts.push(rec.text);
  }
  return parts.join("");
}

export function grokUserText(content: unknown): string {
  const raw = textFromContent(content);
  const query = raw.match(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/i);
  if (query?.[1]) return query[1].trim();
  return raw
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, "")
    .replace(/<git_status>[\s\S]*?<\/git_status>/gi, "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .replace(/<rules>[\s\S]*?<\/rules>/gi, "")
    .trim();
}

export function cleanUserText(text: string): string {
  const trimmed = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<system-reminder>")) return "";
  return trimmed;
}

export function scoreCandidate(candidate: SessionCandidate, screenText?: string): number {
  if (!screenText) return 0;
  const hay = screenText.toLowerCase();
  let score = 0;
  if (candidate.title && hay.includes(candidate.title.toLowerCase().slice(0, 40))) score += 5;
  if (candidate.lastPrompt) {
    const probe = candidate.lastPrompt.toLowerCase().slice(0, 40);
    if (probe.length >= 8 && hay.includes(probe)) score += 4;
  }
  if (candidate.session_id && hay.includes(candidate.session_id.toLowerCase())) score += 2;
  return score;
}

function candidateFromKimiDir(sessionDir: string, sessionId: string, workDir: string): SessionCandidate {
  const state = readJson(path.join(sessionDir, "state.json")) as {
    title?: string;
    cwd?: string;
    lastPrompt?: string;
    updatedAt?: number;
  } | null;
  return {
    source: "kimi",
    session_id: sessionId,
    title: state?.title,
    cwd: state?.cwd || workDir,
    updated_at: state?.updatedAt || mtime(sessionDir),
    path: sessionDir,
    lastPrompt: state?.lastPrompt
  };
}

function kimiHome(): string {
  return process.env.KIMI_CODE_HOME || path.join(os.homedir(), ".kimi-code");
}

function grokHome(): string {
  return process.env.GROK_HOME || path.join(os.homedir(), ".grok");
}

function readJson(file: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const MAX_JSONL_TAIL = 8 * 1024 * 1024;

function readJsonl(file: string): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  const records: Record<string, unknown>[] = [];
  let raw = "";
  try {
    const size = fs.statSync(file).size;
    if (size > MAX_JSONL_TAIL) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(MAX_JSONL_TAIL);
        fs.readSync(fd, buf, 0, MAX_JSONL_TAIL, size - MAX_JSONL_TAIL);
        raw = buf.toString("utf8");
        const nl = raw.indexOf("\n");
        if (nl >= 0) raw = raw.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      raw = fs.readFileSync(file, "utf8");
    }
  } catch {
    return [];
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.length > MAX_JSONL_LINE) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === "object") records.push(parsed as Record<string, unknown>);
    } catch {
      // skip
    }
  }
  return records;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function isDir(file: string): boolean {
  try {
    return fs.statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function mtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
