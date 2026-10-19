//! terminal.read results (formerly apps/daemon/read-format.ts, removed in S2) and tb1 cursors.

use serde_json::Value;
use termbridge_common::ansi::{AnsiStripper, ParserState};

use crate::obj;
use crate::results::{code, fail_with, ok};
use crate::util::{json_text_prefix};

pub struct SliceEvent {
    pub seq: u64,
    pub ts: u64,
    pub bytes: Vec<u8>,
}

pub struct Slice {
    pub events: Vec<SliceEvent>,
    pub next_seq: u64,
    pub next_offset: Option<u64>,
    pub required_bytes: Option<u64>,
    pub truncated: bool,
    pub gap: bool,
    pub oldest_seq: u64,
    pub latest_seq: u64,
}

pub struct Limits {
    pub max_bytes: u64,
    pub max_lines: u64,
    pub from_seq: u64,
    pub from_offset: u64,
    pub ansi_state: ParserState,
    /// Terminal width for plain folding; None models no wrap.
    pub cols: Option<usize>,
    /// Plain text of the line this page starts in, from before the page.
    pub prefix: String,
    /// The journal's echo nonce (termbridge_common::store::read_echo_nonce).
    pub echo_nonce: Option<String>,
}

pub struct Cursor {
    pub terminal_id: String,
    pub generation: u64,
    pub next_seq: u64,
    pub byte_offset: u64,
    pub ansi_state: ParserState,
}

pub fn encode_cursor(terminal_id: &str, generation: u64, next_seq: u64, byte_offset: u64) -> String {
    if byte_offset > 0 {
        format!("tb1:{terminal_id}:{generation}:{next_seq}:{byte_offset}")
    } else {
        format!("tb1:{terminal_id}:{generation}:{next_seq}")
    }
}

pub fn encode_cursor_with_state(terminal_id: &str, generation: u64, next_seq: u64, byte_offset: u64, state: ParserState) -> String {
    if state == 0 {
        encode_cursor(terminal_id, generation, next_seq, byte_offset)
    } else {
        format!("tb1:{terminal_id}:{generation}:{next_seq}:{byte_offset}:{state}")
    }
}

fn js_integer(text: &str) -> Option<f64> {
    // Number(text) for the digit strings a cursor carries; "" is 0 in JS.
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Some(0.0);
    }
    trimmed.parse::<f64>().ok()
}

pub fn decode_cursor(cursor: &str) -> Option<Cursor> {
    let parts: Vec<&str> = cursor.split(':').collect();
    if !(4..=6).contains(&parts.len()) || parts[0] != "tb1" || parts[1].is_empty() {
        return None;
    }
    let generation = js_integer(parts[2])?;
    let next_seq = js_integer(parts[3])?;
    if generation.fract() != 0.0 || generation < 1.0 || next_seq.fract() != 0.0 || next_seq < 1.0 {
        return None;
    }
    let byte_offset = if parts.len() >= 5 { js_integer(parts[4])? } else { 0.0 };
    if byte_offset.fract() != 0.0 || !(0.0..=(32.0 * 1024.0 * 1024.0)).contains(&byte_offset) {
        return None;
    }
    let ansi_state = if parts.len() == 6 { parts[5].parse::<ParserState>().ok()? } else { 0 };
    AnsiStripper::from_state(ansi_state)?;
    Some(Cursor { terminal_id: parts[1].to_string(), generation: generation as u64, next_seq: next_seq as u64, byte_offset: byte_offset as u64, ansi_state })
}

pub fn format_read(id: &str, generation: u64, format: &str, mut slice: Slice, limits: &Limits, checkpoint: impl FnOnce() -> Option<Value>) -> Value {
    if slice.gap {
        return fail_with(
            code::OUTPUT_GAP,
            "Requested cursor is older than retained output",
            obj! {
                "oldest_available_cursor" => encode_cursor(id, generation, slice.oldest_seq, 0),
                "next_cursor" => encode_cursor(id, generation, slice.oldest_seq, 0),
                "generation" => generation,
                "oldest_seq" => slice.oldest_seq,
                "latest_seq" => slice.latest_seq
            },
        );
    }
    if let Some(required) = slice.required_bytes.filter(|r| *r > 0) {
        return fail_with(
            code::READ_LIMIT_TOO_SMALL,
            "max_bytes cannot hold the next UTF-8 character",
            obj! { "required_bytes" => required, "next_cursor" => encode_cursor_with_state(id, generation, slice.next_seq, slice.next_offset.unwrap_or(0), limits.ansi_state) },
        );
    }
    let raw_bytes: Vec<u8> = slice.events.iter().flat_map(|e| e.bytes.iter().copied()).collect();
    let raw = String::from_utf8_lossy(&raw_bytes).into_owned();
    let mut content = raw.clone();
    let mut parser = AnsiStripper::from_state(limits.ansi_state).unwrap_or_default().with_echo_nonce(limits.echo_nonce.as_deref());
    if format == "plain" {
        parser.keep_backspace();
    }
    let plain = parser.push(&raw);
    if format == "plain" {
        content = termbridge_common::ansi::fold_editing_after(&limits.prefix, &plain, limits.cols);
    }
    if format == "screen" {
        content = match checkpoint() {
            Some(snap) => snap["visible"].as_array().map(|rows| rows.iter().map(|r| r.as_str().unwrap_or("")).collect::<Vec<_>>().join("\n")).unwrap_or_default(),
            None => plain,
        };
        let lines = content.split('\n').count() as u64;
        if content.len() as u64 > limits.max_bytes || lines > limits.max_lines {
            return fail_with(
                code::READ_LIMIT_TOO_SMALL,
                "Screen snapshot exceeds the requested budget; increase the limits or read plain output with pagination",
                obj! { "required_bytes" => content.len(), "required_lines" => lines, "next_cursor" => encode_cursor_with_state(id, generation, limits.from_seq, limits.from_offset, limits.ansi_state) },
            );
        }
    }
    if format == "events" {
        let mut events: Vec<Value> = Vec::new();
        let mut cut: Option<(u64, u64)> = None;
        for event in &slice.events {
            let raw_text = String::from_utf8_lossy(&event.bytes).into_owned();
            let mut probe = events.clone();
            probe.push(Value::Object(obj! { "seq" => event.seq, "ts" => event.ts, "text" => "" }));
            let envelope = serde_json::to_string(&probe).map(|s| s.len()).unwrap_or(0) as u64;
            let prefix = json_text_prefix(&raw_text, limits.max_bytes.saturating_sub(envelope) as usize).to_string();
            if envelope > limits.max_bytes || prefix.len() < raw_text.len() {
                if prefix.is_empty() && events.is_empty() {
                    let first: String = raw_text.chars().next().map(String::from).unwrap_or_default();
                    let required = serde_json::to_string(&vec![Value::Object(obj! { "seq" => event.seq, "ts" => event.ts, "text" => first })]).map(|s| s.len()).unwrap_or(0);
                    return fail_with(
                        code::READ_LIMIT_TOO_SMALL,
                        "max_bytes cannot hold the next event and its metadata",
                        obj! { "required_bytes" => required, "next_cursor" => encode_cursor_with_state(id, generation, limits.from_seq, limits.from_offset, limits.ansi_state) },
                    );
                }
                if !prefix.is_empty() {
                    events.push(Value::Object(obj! { "seq" => event.seq, "ts" => event.ts, "text" => prefix.clone() }));
                }
                let base = if event.seq == limits.from_seq { limits.from_offset } else { 0 };
                cut = Some((event.seq, base + prefix.len() as u64));
                break;
            }
            events.push(Value::Object(obj! { "seq" => event.seq, "ts" => event.ts, "text" => raw_text }));
        }
        if let Some((seq, offset)) = cut {
            slice.truncated = true;
            slice.next_seq = seq;
            slice.next_offset = Some(offset);
            parser = AnsiStripper::from_state(limits.ansi_state).unwrap_or_default().with_echo_nonce(limits.echo_nonce.as_deref());
            for event in &slice.events {
                if event.seq > seq { break; }
                let base = if event.seq == limits.from_seq { limits.from_offset } else { 0 };
                let count = if event.seq == seq { offset.saturating_sub(base) as usize } else { event.bytes.len() };
                parser.push(&String::from_utf8_lossy(&event.bytes[..count.min(event.bytes.len())]));
            }
        }
        content = serde_json::to_string(&events).unwrap_or_else(|_| "[]".into());
        if content.len() as u64 > limits.max_bytes {
            return fail_with(code::READ_LIMIT_TOO_SMALL, "max_bytes cannot hold an empty events array", obj! { "required_bytes" => 2 });
        }
    }
    ok(obj! {
        "content" => content,
        "format" => format,
        "truncated" => slice.truncated,
        "next_cursor" => encode_cursor_with_state(id, generation, slice.next_seq, slice.next_offset.unwrap_or(0), parser.state()),
        "generation" => generation,
        "latest_seq" => slice.latest_seq,
        "oldest_seq" => slice.oldest_seq
    })
}

/// Keep the newest `lines` rows of a snapshot's scrollback.
pub fn cap_screen(screen: Value, lines: usize) -> Value {
    let Value::Object(mut map) = screen else { return screen };
    if let Some(Value::Array(rows)) = map.get("scrollback") {
        if rows.len() > lines {
            let kept: Vec<Value> = if lines == 0 { Vec::new() } else { rows[rows.len() - lines..].to_vec() };
            map.insert("scrollback".into(), Value::Array(kept));
        }
    }
    Value::Object(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_pages_keep_parser_state_across_every_control_boundary() {
        let raw = "A\x1b]0;hidden\x07B\x1b]8;;https://example.test\x1b\\link\x1b]8;;\x1b\\\x1b[31mC\x1b[0m";
        for split in 1..raw.len() {
            let first = Slice { events: vec![SliceEvent { seq: 1, ts: 1, bytes: raw.as_bytes()[..split].to_vec() }], next_seq: 1, next_offset: Some(split as u64), truncated: true, ..empty_slice() };
            let limits = Limits { max_bytes: 1024, max_lines: 200, from_seq: 1, from_offset: 0, ansi_state: 0, cols: None, prefix: String::new(), echo_nonce: None };
            let a = format_read("t", 1, "plain", first, &limits, || None);
            let next = decode_cursor(a["next_cursor"].as_str().unwrap()).unwrap();
            let second = Slice { events: vec![SliceEvent { seq: 1, ts: 1, bytes: raw.as_bytes()[split..].to_vec() }], ..empty_slice() };
            let limits = Limits { from_offset: next.byte_offset, ansi_state: next.ansi_state, ..limits };
            let b = format_read("t", 1, "plain", second, &limits, || None);
            assert_eq!(format!("{}{}", a["content"].as_str().unwrap(), b["content"].as_str().unwrap()), "ABlinkC", "split {split}");
        }
    }

    /// The echo nonce reaches the parser on every page, and a marker without
    /// it hides nothing.
    #[test]
    fn plain_pages_hide_only_echoes_with_the_journal_nonce() {
        let nonce = "5f0c6c1e-9d7a-4b8e-8f55-2c1d0e9b7a31";
        let start = termbridge_common::ansi::echo_start_marker(nonce);
        let end = termbridge_common::ansi::echo_end_marker(nonce);
        let raw = format!("A\x1b]{start}\x07$ cmd\n\x1b]{end}\x07B\x1b]133;TermBridge;echo\x07C");
        for split in 1..raw.len() {
            let first = Slice { events: vec![SliceEvent { seq: 1, ts: 1, bytes: raw.as_bytes()[..split].to_vec() }], next_seq: 1, next_offset: Some(split as u64), truncated: true, ..empty_slice() };
            let limits = Limits { max_bytes: 1024, max_lines: 200, from_seq: 1, from_offset: 0, ansi_state: 0, cols: None, prefix: String::new(), echo_nonce: Some(nonce.into()) };
            let a = format_read("t", 1, "plain", first, &limits, || None);
            let next = decode_cursor(a["next_cursor"].as_str().unwrap()).unwrap();
            let second = Slice { events: vec![SliceEvent { seq: 1, ts: 1, bytes: raw.as_bytes()[split..].to_vec() }], ..empty_slice() };
            let limits = Limits { from_offset: next.byte_offset, ansi_state: next.ansi_state, ..limits };
            let b = format_read("t", 1, "plain", second, &limits, || None);
            assert_eq!(format!("{}{}", a["content"].as_str().unwrap(), b["content"].as_str().unwrap()), "ABC", "split {split}");
        }
    }

    #[test]
    fn cursor_round_trips_and_rejects_invalid_forms() {
        assert_eq!(encode_cursor("abc-123", 2, 40, 0), "tb1:abc-123:2:40");
        assert_eq!(encode_cursor("abc-123", 2, 40, 8), "tb1:abc-123:2:40:8");
        let decoded = decode_cursor("tb1:abc-123:2:40").unwrap();
        assert_eq!(decoded.terminal_id, "abc-123");
        assert_eq!(decoded.generation, 2);
        assert_eq!(decoded.next_seq, 40);
        assert_eq!(decoded.byte_offset, 0);
        assert!(decode_cursor("nope").is_none());
        assert!(decode_cursor("tb1:id:0:1").is_none());
        assert!(decode_cursor("tb1:id:1:no").is_none());
        assert!(decode_cursor("tb1:x:1:1:-1").is_none());
        assert!(decode_cursor("tb1::1:1").is_none());
    }

    fn empty_slice() -> Slice {
        Slice { events: Vec::new(), next_seq: 2, next_offset: None, required_bytes: None, truncated: false, gap: false, oldest_seq: 1, latest_seq: 1 }
    }

    #[test]
    fn format_read_reports_a_gap_with_the_oldest_available_cursor() {
        let mut slice = empty_slice();
        slice.gap = true;
        slice.oldest_seq = 12;
        slice.latest_seq = 40;
        let result = format_read("t", 1, "plain", slice, &Limits { max_bytes: 1024, max_lines: 200, from_seq: 1, from_offset: 0, ansi_state: 0, cols: None, prefix: String::new(), echo_nonce: None }, || None);
        assert_eq!(result["ok"], false);
        assert_eq!(result["code"], "OUTPUT_GAP");
        assert_eq!(result["oldest_available_cursor"], "tb1:t:1:12");
    }

    #[test]
    fn format_read_plain_strips_ansi() {
        let slice = Slice {
            events: vec![SliceEvent { seq: 1, ts: 1, bytes: b"\x1b[31mhi\x1b[0m\n".to_vec() }],
            next_seq: 2,
            next_offset: None,
            required_bytes: None,
            truncated: false,
            gap: false,
            oldest_seq: 1,
            latest_seq: 1,
        };
        let result = format_read("t", 1, "plain", slice, &Limits { max_bytes: 1024, max_lines: 200, from_seq: 1, from_offset: 0, ansi_state: 0, cols: None, prefix: String::new(), echo_nonce: None }, || None);
        assert_eq!(result["ok"], true);
        assert_eq!(result["content"], "hi\n");
        assert_eq!(result["next_cursor"], "tb1:t:1:2");
    }
}
