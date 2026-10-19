//! Small helpers that keep JavaScript's observable semantics where clients can
//! see them: number formatting, UTF-16 lengths and slices, byte budgets.

use std::time::Duration;

pub use termbridge_common::util::{now_ms, utf16_len};

/// `String(n)` for a finite number: integers without a fractional part.
pub fn js_number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 1e21 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

/// A JSON number that prints like JavaScript's.
pub fn json_number(value: f64) -> serde_json::Value {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        serde_json::Value::from(value as i64)
    } else {
        serde_json::Value::from(value)
    }
}

pub async fn sleep_ms(ms: u64) {
    tokio::time::sleep(Duration::from_millis(ms)).await;
}

/// Byte index of the last char boundary at or before UTF-16 offset `units`.
pub fn floor_utf16(text: &str, units: usize) -> usize {
    let mut count = 0usize;
    for (index, ch) in text.char_indices() {
        let next = count + ch.len_utf16();
        if next > units {
            return index;
        }
        count = next;
    }
    text.len()
}

/// `text.slice(0, units)`, never splitting a character.
pub fn utf16_prefix(text: &str, units: usize) -> &str {
    &text[..floor_utf16(text, units)]
}

/// `text.slice(-units)`, never splitting a character.
pub fn utf16_suffix(text: &str, units: usize) -> &str {
    let total = utf16_len(text);
    if total <= units {
        return text;
    }
    let skip = total - units;
    let mut count = 0usize;
    for (index, ch) in text.char_indices() {
        if count >= skip {
            return &text[index..];
        }
        count += ch.len_utf16();
    }
    ""
}

/// Bytes of a string's JSON encoding without the surrounding quotes.
pub fn json_string_body_bytes(text: &str) -> usize {
    serde_json::to_string(text).map(|s| s.len() - 2).unwrap_or(text.len())
}

/// jsonTextPrefix: the longest prefix whose JSON string body fits `budget` bytes.
pub fn json_text_prefix(text: &str, budget: usize) -> &str {
    if json_string_body_bytes(text) <= budget {
        return text;
    }
    let boundaries: Vec<usize> = text.char_indices().map(|(i, _)| i).chain(std::iter::once(text.len())).collect();
    let (mut low, mut high) = (0usize, boundaries.len() - 1);
    while low < high {
        let mid = (low + high).div_ceil(2);
        if json_string_body_bytes(&text[..boundaries[mid]]) <= budget {
            low = mid;
        } else {
            high = mid - 1;
        }
    }
    &text[..boundaries[low]]
}

pub fn sha256_16(text: &str) -> String {
    crate::layout::sha256_hex(text)[..16].to_string()
}

/// HMAC-SHA256 (RFC 2104) over sha2: no extra dependency for one construction.
pub fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let pad = |byte: u8| block.map(|b| b ^ byte);
    let inner = Sha256::new().chain_update(pad(0x36)).chain_update(message).finalize();
    Sha256::new().chain_update(pad(0x5c)).chain_update(inner).finalize().into()
}

/// The first 16 hex digits of HMAC-SHA256(key, text).
pub fn hmac_16(key: &[u8], text: &str) -> String {
    hmac_sha256(key, text.as_bytes())[..8].iter().map(|byte| format!("{byte:02x}")).collect()
}

pub fn strip_ansi(text: &str) -> String {
    termbridge_common::protocol::strip_ansi(text)
}

/// Clamp an optional JSON number the way clampPositiveInt does.
pub fn clamp_positive_int(value: Option<&serde_json::Value>, fallback: u64, max: u64, min: u64) -> u64 {
    let n = match value {
        Some(serde_json::Value::Number(n)) => n.as_f64(),
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() { Some(0.0) } else { trimmed.parse::<f64>().ok() }
        }
        Some(serde_json::Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(serde_json::Value::Null) => Some(0.0),
        _ => None,
    };
    match n.filter(|n| n.is_finite()) {
        Some(n) => (n.floor().max(min as f64).min(max as f64)) as u64,
        None => fallback,
    }
}

pub fn clamp_number(value: Option<f64>, fallback: u64, max: u64, min: u64) -> u64 {
    match value.filter(|n| n.is_finite()) {
        Some(n) => (n.floor().max(min as f64).min(max as f64)) as u64,
        None => fallback,
    }
}
