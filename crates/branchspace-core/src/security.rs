use std::cmp::Ordering;
use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use unicode_normalization::UnicodeNormalization;

use crate::error::CoreError;

pub fn validate_entity_id(id: &str) -> Result<(), CoreError> {
    let regex = entity_id_regex()?;
    if regex.is_match(id) {
        Ok(())
    } else {
        Err(CoreError::InvalidId)
    }
}

pub fn validate_path_component(name: &str) -> Result<String, CoreError> {
    let nfc: String = name.nfc().collect();
    if nfc.is_empty() || nfc == "." || nfc == ".." || nfc.len() > 255 {
        return Err(CoreError::PathViolation);
    }
    if nfc
        .chars()
        .any(|ch| ch == '/' || ch == ':' || ch == '\0' || ch.is_control())
    {
        return Err(CoreError::PathViolation);
    }
    Ok(nfc)
}

pub fn jcs_sha256(value: &Value) -> Result<String, CoreError> {
    let canonical = jcs_canonicalize(value)?;
    let digest = Sha256::digest(canonical.as_bytes());
    Ok(hex::encode(digest))
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn validate_slug(slug: &str) -> Result<(), CoreError> {
    let regex = slug_regex()?;
    if regex.is_match(slug) {
        Ok(())
    } else {
        Err(CoreError::InvalidId)
    }
}

pub fn validate_sha256_hex(hash: &str) -> Result<(), CoreError> {
    let regex = sha256_regex()?;
    if regex.is_match(hash) {
        Ok(())
    } else {
        Err(CoreError::InvalidId)
    }
}

pub fn redact_secret(text: &str, secrets: &[&str]) -> String {
    let mut redacted = text.to_owned();
    let mut exact: Vec<&str> = secrets
        .iter()
        .copied()
        .filter(|secret| !secret.is_empty())
        .collect();
    exact.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    exact.dedup();
    for secret in exact {
        redacted = redacted.replace(secret, "[REDACTED]");
    }
    for pattern in [SK_PATTERN, BEARER_PATTERN, API_KEY_PATTERN] {
        if let Some(regex) = compiled_regex(pattern) {
            redacted = regex.replace_all(&redacted, "[REDACTED]").into_owned();
        }
    }
    redacted
}

fn entity_id_regex() -> Result<&'static Regex, CoreError> {
    cached_regex(&ENTITY_RE, r"^[A-Za-z0-9_-]{1,64}$")
}

fn slug_regex() -> Result<&'static Regex, CoreError> {
    cached_regex(&SLUG_RE, r"^[A-Za-z0-9_-]{8,64}$")
}

fn sha256_regex() -> Result<&'static Regex, CoreError> {
    cached_regex(&SHA256_RE, r"^[0-9a-f]{64}$")
}

fn cached_regex(
    slot: &'static OnceLock<Regex>,
    pattern: &str,
) -> Result<&'static Regex, CoreError> {
    if let Some(regex) = slot.get() {
        return Ok(regex);
    }
    let regex = Regex::new(pattern).map_err(|_| CoreError::InvalidId)?;
    let _ = slot.set(regex);
    slot.get().ok_or(CoreError::InvalidId)
}

static ENTITY_RE: OnceLock<Regex> = OnceLock::new();
static SLUG_RE: OnceLock<Regex> = OnceLock::new();
static SHA256_RE: OnceLock<Regex> = OnceLock::new();

const SK_PATTERN: &str = r"sk-[A-Za-z0-9_-]{8,}";
const BEARER_PATTERN: &str = r"(?i)bearer\s+[A-Za-z0-9\-._~+/=]+";
const API_KEY_PATTERN: &str = r#"(?i)x-api-key["']?\s*[:=]\s*["']?[A-Za-z0-9\-._~+/=]+"#;

fn compiled_regex(pattern: &'static str) -> Option<&'static Regex> {
    static SK: OnceLock<Option<Regex>> = OnceLock::new();
    static BEARER: OnceLock<Option<Regex>> = OnceLock::new();
    static API_KEY: OnceLock<Option<Regex>> = OnceLock::new();
    let slot = if pattern == SK_PATTERN {
        &SK
    } else if pattern == BEARER_PATTERN {
        &BEARER
    } else {
        &API_KEY
    };
    slot.get_or_init(|| Regex::new(pattern).ok()).as_ref()
}

fn jcs_canonicalize(value: &Value) -> Result<String, CoreError> {
    let mut out = String::new();
    write_value(&mut out, value)?;
    Ok(out)
}

fn write_value(out: &mut String, value: &Value) -> Result<(), CoreError> {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(true) => out.push_str("true"),
        Value::Bool(false) => out.push_str("false"),
        Value::Number(number) => out.push_str(&format_number(number)?),
        Value::String(text) => write_string(out, text),
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_value(out, item)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|left, right| cmp_utf16(left, right));
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_string(out, key);
                out.push(':');
                if let Some(child) = map.get(*key) {
                    write_value(out, child)?;
                }
            }
            out.push('}');
        }
    }
    Ok(())
}

fn cmp_utf16(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn write_string(out: &mut String, text: &str) {
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000c}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            control if (control as u32) < 0x20 => {
                let code = u32::from(control);
                out.push_str(&format!("\\u{code:04x}"));
            }
            other => out.push(other),
        }
    }
    out.push('"');
}

fn format_number(number: &serde_json::Number) -> Result<String, CoreError> {
    if let Some(value) = number.as_u64() {
        return Ok(value.to_string());
    }
    if let Some(value) = number.as_i64() {
        return Ok(value.to_string());
    }
    match number.as_f64() {
        Some(value) => format_f64(value),
        None => Err(CoreError::SerializationError),
    }
}

fn format_f64(value: f64) -> Result<String, CoreError> {
    if !value.is_finite() {
        return Err(CoreError::SerializationError);
    }
    if value == 0.0 {
        return Ok("0".to_owned());
    }
    let negative = value.is_sign_negative();
    let debug = format!("{:?}", value.abs());
    let magnitude = json_number_from_rust_debug(&debug)?;
    if negative {
        Ok(format!("-{magnitude}"))
    } else {
        Ok(magnitude)
    }
}

fn json_number_from_rust_debug(debug: &str) -> Result<String, CoreError> {
    let (mantissa, exponent) = split_debug(debug)?;
    let (significand, power) = significand_power(mantissa, exponent)?;
    if significand == "0" {
        return Ok("0".to_owned());
    }
    let k = i32::try_from(significand.len()).map_err(|_| CoreError::SerializationError)?;
    let n = power.checked_add(k).ok_or(CoreError::SerializationError)?;
    Ok(render_es6(&significand, n, k))
}

fn split_debug(debug: &str) -> Result<(&str, i32), CoreError> {
    match debug.split_once('e').or_else(|| debug.split_once('E')) {
        Some((mantissa, exponent)) => {
            let exponent = exponent
                .parse::<i32>()
                .map_err(|_| CoreError::SerializationError)?;
            Ok((mantissa, exponent))
        }
        None => Ok((debug, 0)),
    }
}

fn significand_power(mantissa: &str, exponent: i32) -> Result<(String, i32), CoreError> {
    let (int_part, frac_part) = match mantissa.split_once('.') {
        Some((int_part, frac_part)) => (int_part, frac_part),
        None => (mantissa, ""),
    };
    if int_part.is_empty()
        || !int_part.bytes().all(|byte| byte.is_ascii_digit())
        || !frac_part.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(CoreError::SerializationError);
    }
    let mut digits = String::with_capacity(int_part.len() + frac_part.len());
    digits.push_str(int_part);
    digits.push_str(frac_part);
    let frac_len = i32::try_from(frac_part.len()).map_err(|_| CoreError::SerializationError)?;
    let leading = digits.bytes().take_while(|byte| *byte == b'0').count();
    let rest = &digits[leading..];
    if rest.is_empty() {
        return Ok(("0".to_owned(), 0));
    }
    let trailing = rest.bytes().rev().take_while(|byte| *byte == b'0').count();
    let end = rest.len() - trailing;
    let significand = rest[..end].to_owned();
    let trailing = i32::try_from(trailing).map_err(|_| CoreError::SerializationError)?;
    let power = trailing
        .checked_add(exponent)
        .and_then(|value| value.checked_sub(frac_len))
        .ok_or(CoreError::SerializationError)?;
    Ok((significand, power))
}

fn render_es6(significand: &str, n: i32, k: i32) -> String {
    if k <= n && n <= 21 {
        let mut out =
            String::with_capacity(significand.len() + usize::try_from(n - k).unwrap_or(0));
        out.push_str(significand);
        for _ in 0..(n - k) {
            out.push('0');
        }
        out
    } else if n > 0 && n <= 21 {
        let idx = usize::try_from(n).unwrap_or(0);
        let mut out = String::with_capacity(significand.len() + 1);
        out.push_str(&significand[..idx]);
        out.push('.');
        out.push_str(&significand[idx..]);
        out
    } else if (-6 < n) && n <= 0 {
        let mut out = String::from("0.");
        for _ in 0..(-n) {
            out.push('0');
        }
        out.push_str(significand);
        out
    } else {
        let mut out = String::new();
        out.push_str(&significand[..1]);
        if significand.len() > 1 {
            out.push('.');
            out.push_str(&significand[1..]);
        }
        out.push('e');
        let exponent = n - 1;
        if exponent >= 0 {
            out.push('+');
        }
        out.push_str(&exponent.to_string());
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};

    #[test]
    fn entity_ids_match_the_contract_pattern() {
        assert!(validate_entity_id("a").is_ok());
        assert!(validate_entity_id("Az09_-").is_ok());
        assert!(validate_entity_id(&"a".repeat(64)).is_ok());
        assert!(validate_entity_id("").is_err());
        assert!(validate_entity_id(&"a".repeat(65)).is_err());
        assert!(validate_entity_id("a/b").is_err());
        assert!(validate_entity_id("café").is_err());
        assert!(validate_entity_id(".hidden").is_err());
    }

    #[test]
    fn path_components_are_nfc_and_reject_traversal() {
        let composed = validate_path_component("e\u{0301}").expect("nfc");
        assert_eq!(composed, "\u{00e9}");
        assert!(validate_path_component("board").is_ok());
        assert!(validate_path_component("").is_err());
        assert!(validate_path_component(".").is_err());
        assert!(validate_path_component("..").is_err());
        assert!(validate_path_component("a/b").is_err());
        assert!(validate_path_component("a:b").is_err());
        assert!(validate_path_component("a\0b").is_err());
        assert!(validate_path_component("a\nb").is_err());
        assert!(validate_path_component(&"a".repeat(255)).is_ok());
        assert!(validate_path_component(&"a".repeat(256)).is_err());
    }

    #[test]
    fn jcs_sorts_utf16_and_hashes_canonical_bytes() {
        let object = serde_json::json!({"b": 1, "a": {"d": true, "c": null}, "€": "Euro"});
        let canonical = jcs_canonicalize(&object).expect("jcs");
        assert_eq!(canonical, r#"{"a":{"c":null,"d":true},"b":1,"€":"Euro"}"#);
        let digest = hex::encode(Sha256::digest(canonical.as_bytes()));
        assert_eq!(jcs_sha256(&object).expect("hash"), digest);

        let swapped = serde_json::json!({"€": "Euro", "a": {"c": null, "d": true}, "b": 1});
        assert_eq!(jcs_sha256(&swapped).expect("hash"), digest);

        let supplementary = "\u{10000}";
        let bmp = "\u{F000}";
        let ordered = serde_json::json!({ bmp: 1, supplementary: 2 });
        let text = jcs_canonicalize(&ordered).expect("jcs");
        let supplementary_at = text.find(supplementary).expect("supplementary");
        let bmp_at = text.find(bmp).expect("bmp");
        assert!(supplementary_at < bmp_at);

        let numbers = serde_json::json!([
            333_333_333.333_333_3,
            1e30,
            4.50,
            2e-3,
            1e-27,
            0.0,
            1.0,
            1e20,
            1e21,
            1e-6,
            1e-7,
            9.99e20
        ]);
        assert_eq!(
            jcs_canonicalize(&numbers).expect("numbers"),
            "[333333333.3333333,1e+30,4.5,0.002,1e-27,0,1,100000000000000000000,1e+21,0.000001,1e-7,999000000000000000000]"
        );

        let escaped = serde_json::json!("a\nb\"\\\u{0001}");
        assert_eq!(
            jcs_canonicalize(&escaped).expect("string"),
            "\"a\\nb\\\"\\\\\\u0001\""
        );
    }

    #[test]
    fn redact_secret_replaces_exact_values_then_patterns() {
        let input = "sk-abcDEF1234 Bearer tok.en_1 x-api-key=abcDEF123456 super-secret-value keep";
        let output = redact_secret(input, &["super-secret-value", ""]);
        assert_eq!(output, "[REDACTED] [REDACTED] [REDACTED] [REDACTED] keep");
        assert_eq!(redact_secret("plain", &[""]), "plain");
        assert!(!output.contains("super-secret-value"));
        assert!(!output.contains("sk-abc"));
    }
}
