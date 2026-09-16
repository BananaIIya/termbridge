//! Wire framing and the small protocol helpers from packages/protocol/index.ts.
//! The typed messages that travel in these frames live in wire.rs.

use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;
use serde_json::Value;

pub use crate::contract::{MAX_FRAME_BYTES, MAX_INPUT_BYTES, MAX_READ_BYTES, MAX_READ_LINES, MAX_REGEX_SOURCE, MAX_SEARCH_HITS, SNAPSHOT_SCROLLBACK_LINES};

/// A 4-byte big-endian length, then the JSON body.
pub fn encode_frame<T: Serialize + ?Sized>(value: &T) -> Vec<u8> {
    let mut frame = vec![0u8; 4];
    if serde_json::to_writer(&mut frame, value).is_err() {
        frame.truncate(4);
        frame.extend_from_slice(b"null");
    }
    let len = (frame.len() - 4) as u32;
    frame[..4].copy_from_slice(&len.to_be_bytes());
    frame
}

#[derive(Default)]
pub struct FrameParser {
    buf: Vec<u8>,
}

impl FrameParser {
    /// Err means the stream is unusable (oversized frame or malformed JSON) and
    /// the connection must be dropped, as the TypeScript parser does.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Value>, String> {
        self.buf.extend_from_slice(chunk);
        let mut messages = Vec::new();
        let mut offset = 0usize;
        while self.buf.len() - offset >= 4 {
            let size = u32::from_be_bytes([self.buf[offset], self.buf[offset + 1], self.buf[offset + 2], self.buf[offset + 3]]) as usize;
            if size > MAX_FRAME_BYTES {
                return Err("IPC frame too large".into());
            }
            if self.buf.len() - offset < 4 + size {
                break;
            }
            let body = &self.buf[offset + 4..offset + 4 + size];
            let text = String::from_utf8_lossy(body);
            let value: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
            messages.push(value);
            offset += 4 + size;
        }
        if offset > 0 {
            self.buf.drain(..offset);
        }
        if self.buf.is_empty() && self.buf.capacity() > 64 * 1024 {
            self.buf = Vec::new();
        }
        Ok(messages)
    }
}

pub fn strip_ansi(input: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]").expect("static regex"));
    re.replace_all(input, "").into_owned()
}

/// Returns an error message when `text` is not legal PTY input.
pub fn invalid_input_text(text: &str, allow_empty: bool) -> Option<String> {
    if text.contains('\0') {
        return Some("NUL bytes are not allowed".into());
    }
    if text.len() > MAX_INPUT_BYTES {
        return Some(format!("text exceeds {MAX_INPUT_BYTES} bytes"));
    }
    if !allow_empty && text.is_empty() {
        return Some("text is empty".into());
    }
    None
}

/// Same accept/reject rule as isUnsafeRegex(). The Rust engine is linear-time,
/// so this is kept for parity of what queries are refused, not for ReDoS.
pub fn is_unsafe_regex(source: &str) -> bool {
    static NESTED: OnceLock<Regex> = OnceLock::new();
    static STACKED: OnceLock<Regex> = OnceLock::new();
    if source.chars().map(char::len_utf16).sum::<usize>() > MAX_REGEX_SOURCE {
        return true;
    }
    let nested = NESTED.get_or_init(|| Regex::new(r"\((?:\?:)?[^)]*[+*][^)]*\)[+*?]").expect("static regex"));
    if nested.is_match(source) {
        return true;
    }
    let stacked = STACKED.get_or_init(|| Regex::new(r"(?:[+*]|\{\d*,\d*\})[+*?]").expect("static regex"));
    if stacked.is_match(source) {
        return true;
    }
    // (?<!\\)(?:[+*]|\{\d+,) counted non-overlapping, without lookbehind support.
    let chars: Vec<char> = source.chars().collect();
    let mut count = 0usize;
    let mut i = 0usize;
    while i < chars.len() {
        let escaped = i > 0 && chars[i - 1] == '\\';
        if !escaped && (chars[i] == '+' || chars[i] == '*') {
            count += 1;
            i += 1;
            continue;
        }
        if !escaped && chars[i] == '{' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 1 && j < chars.len() && chars[j] == ',' {
                count += 1;
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    count > 10
}

pub fn compile_user_regex(source: &str) -> Result<Regex, String> {
    if source.chars().map(char::len_utf16).sum::<usize>() > MAX_REGEX_SOURCE {
        return Err(format!("Regular expression is longer than {MAX_REGEX_SOURCE} characters"));
    }
    if is_unsafe_regex(source) {
        return Err("Regular expression is too complex".into());
    }
    regex::RegexBuilder::new(source)
        .multi_line(true)
        .size_limit(8 * 1024 * 1024)
        .build()
        .map_err(|error| format!("Invalid regular expression: /{source}/m: {}", first_line(&error.to_string())))
}

fn first_line(text: &str) -> String {
    text.lines().last().unwrap_or(text).trim().to_string()
}
