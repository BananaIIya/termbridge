//! Client request parameters (formerly packages/client-protocol, removed in S2): the JavaScript
//! conversions clients rely on — String(), Number(), Boolean() — and the
//! methods, their write flag and generation checks.

use serde_json::Value;

use crate::results::Obj;
use crate::util::js_number;

/// Boolean(value).
pub fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// String(value) for a present value.
pub fn js_string(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map(js_number).unwrap_or_else(|| n.to_string()),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(|item| if item.is_null() { String::new() } else { js_string(item) }).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// String(value ?? "").
pub fn text(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js_string(value),
    }
}

/// A non-empty value as a string; anything falsy is absent.
pub fn optional_text(value: Option<&Value>) -> Option<String> {
    value.filter(|v| truthy(v)).map(js_string)
}

/// Number(text) for a string.
pub fn js_string_to_number(text: &str) -> f64 {
    let trimmed = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if trimmed.is_empty() {
        return 0.0;
    }
    match trimmed {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(digits) = trimmed.strip_prefix(prefix) {
            return if !digits.is_empty() && digits.chars().all(|c| c.is_digit(radix)) {
                digits.chars().fold(0f64, |acc, c| acc * radix as f64 + c.to_digit(radix).unwrap_or(0) as f64)
            } else {
                f64::NAN
            };
        }
    }
    let bytes = trimmed.as_bytes();
    let mut i = usize::from(bytes[0] == b'+' || bytes[0] == b'-');
    let start = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    let int_digits = i - start;
    let mut frac_digits = 0;
    if i < bytes.len() && bytes[i] == b'.' {
        i += 1;
        let frac_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        frac_digits = i - frac_start;
    }
    if int_digits + frac_digits == 0 {
        return f64::NAN;
    }
    if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
        i += 1;
        if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
            i += 1;
        }
        let exp_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == exp_start {
            return f64::NAN;
        }
    }
    if i != bytes.len() {
        return f64::NAN;
    }
    trimmed.parse::<f64>().unwrap_or(f64::NAN)
}

/// Number(value) for a present value.
pub fn js_number_of(value: &Value) -> f64 {
    match value {
        Value::Null => 0.0,
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_string_to_number(s),
        Value::Array(items) if items.is_empty() => 0.0,
        Value::Array(items) if items.len() == 1 => match &items[0] {
            Value::Array(_) | Value::String(_) | Value::Number(_) => js_string_to_number(&js_string(&items[0])),
            Value::Null => 0.0,
            _ => f64::NAN,
        },
        _ => f64::NAN,
    }
}

/// Number(value) when present.
pub fn optional_number(value: Option<&Value>) -> Option<f64> {
    value.map(js_number_of)
}

/// Only a literal true.
pub fn strict_flag(value: Option<&Value>) -> bool {
    value == Some(&Value::Bool(true))
}

pub fn flag(value: Option<&Value>) -> bool {
    value.is_some_and(truthy)
}

/// toGeneration: a positive safe integer, as a number or a non-blank numeric string.
pub fn to_generation(value: Option<&Value>) -> Option<u64> {
    let parsed = match value {
        Some(Value::String(s)) if !s.trim().is_empty() => js_string_to_number(s),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        _ => return None,
    };
    (parsed.is_finite() && parsed.fract() == 0.0 && (1.0..=9_007_199_254_740_991.0).contains(&parsed)).then_some(parsed as u64)
}

pub const GENERATION_MESSAGE: &str = "generation must be a positive integer (from inspect or create)";

pub struct MethodSpec {
    pub write: bool,
    /// Parameter names that must hold a generation.
    pub generation: Generation,
}

#[derive(PartialEq, Eq)]
pub enum Generation {
    None,
    Required,
    Optional,
    Lease,
}

pub fn method_spec(method: &str) -> Option<MethodSpec> {
    let spec = |write: bool, generation: Generation| Some(MethodSpec { write, generation });
    match method {
        "ping" | "health" | "terminal.list" | "terminal.inspect" | "terminal.read" | "terminal.detach" | "terminal.wait" | "terminal.search" | "terminal.claim_complete" | "terminal.wait_run" | "terminal.runs" | "terminal.events" | "terminal.history" | "terminal.history_read" | "terminal.history_search" | "terminal.diagnostics" | "terminal.doctor" | "tasks.plan" | "tasks.status" | "ui.status" | "audit.list" | "daemon.shutdown" => spec(false, Generation::None),
        "terminal.create" | "terminal.claim_prepare" | "terminal.run" | "terminal.prune" | "tasks.start" | "tasks.stop" => spec(true, Generation::None),
        "terminal.send" | "terminal.stop" | "terminal.delete" | "terminal.resize" => spec(true, Generation::Required),
        "terminal.attach" => spec(true, Generation::Optional),
        "terminal.lease" => spec(true, Generation::Lease),
        _ => None,
    }
}

/// Validate what the schemas can reject; Err is the INVALID_ARGUMENT detail.
pub fn check(method: &str, spec: &MethodSpec, params: &Value) -> Result<(), String> {
    let map: &Obj = match params {
        Value::Object(map) => map,
        other => {
            let received = match other {
                Value::Array(_) => "array",
                Value::String(_) => "string",
                Value::Number(_) => "number",
                Value::Bool(_) => "boolean",
                _ => "null",
            };
            return Err(format!("(params): Invalid input: expected object, received {received}"));
        }
    };
    let _ = method;
    let generation = map.get("generation");
    let invalid = || Err(format!("generation: {GENERATION_MESSAGE}"));
    match spec.generation {
        Generation::Required if to_generation(generation).is_none() => invalid(),
        Generation::Optional if generation.is_some() && to_generation(generation).is_none() => invalid(),
        Generation::Lease if !flag(map.get("release")) && to_generation(generation).is_none() => invalid(),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn conversions_follow_javascript() {
        assert_eq!(js_string_to_number(" 12 "), 12.0);
        assert_eq!(js_string_to_number(""), 0.0);
        assert_eq!(js_string_to_number("0x10"), 16.0);
        assert_eq!(js_string_to_number("1e3"), 1000.0);
        assert!(js_string_to_number("inf").is_nan());
        assert!(js_string_to_number("12px").is_nan());
        assert_eq!(js_number_of(&json!(null)), 0.0);
        assert_eq!(js_number_of(&json!([7])), 7.0);
        assert_eq!(js_string(&json!(3.0)), "3");
        assert_eq!(js_string(&json!([1, null, "a"])), "1,,a");
        assert_eq!(to_generation(Some(&json!("2"))), Some(2));
        assert_eq!(to_generation(Some(&json!(" "))), None);
        assert_eq!(to_generation(Some(&json!(1.5))), None);
        assert!(!truthy(&json!(0)));
        assert!(truthy(&json!({})));
    }
}
