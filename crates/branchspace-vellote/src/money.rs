//! Generic strict integer KRW parsing for typed table cells.

use serde::{Deserialize, Serialize};
use thiserror::Error;

const MAN_WON: i64 = 10_000;
const EOK_WON: i64 = 100_000_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
pub enum KrwParseError {
    #[error("decimal KRW is not allowed")]
    DecimalNotAllowed,
    #[error("KRW shorthand is not allowed (suggested_krw={suggested_krw})")]
    ShorthandNotAllowed { suggested_krw: i64 },
    #[error("amount is missing")]
    MissingAmount,
    #[error("amount is not a strict KRW integer")]
    InvalidAmount,
    #[error("amount overflowed i64 won")]
    Overflow,
}

pub fn parse_krw_strict(raw: &str) -> Result<i64, KrwParseError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || is_missing_token(trimmed) {
        return Err(KrwParseError::MissingAmount);
    }
    if has_comment_marker(trimmed) {
        return Err(KrwParseError::InvalidAmount);
    }
    if contains_shorthand_unit(trimmed) {
        if shorthand_body_is_blank(trimmed) {
            return Err(KrwParseError::MissingAmount);
        }
        let suggested_krw = suggest_shorthand(trimmed).unwrap_or(0);
        return Err(KrwParseError::ShorthandNotAllowed { suggested_krw });
    }
    if trimmed.contains('.') || trimmed.contains('e') || trimmed.contains('E') {
        return Err(KrwParseError::DecimalNotAllowed);
    }
    parse_grouped_integer(trimmed)
}

fn is_missing_token(raw: &str) -> bool {
    matches!(
        raw.trim(),
        "미정"
            | "미상"
            | "(미상)"
            | "없음"
            | "미확인"
            | "-"
            | "—"
            | "–"
            | "?"
            | "N/A"
            | "n/a"
            | "NA"
            | "null"
            | "NULL"
            | "None"
            | "none"
    )
}

fn has_comment_marker(raw: &str) -> bool {
    raw.contains("//") || raw.contains("/*") || raw.contains('#') || raw.contains("--")
}

fn contains_shorthand_unit(raw: &str) -> bool {
    raw.contains('만') || raw.contains('억')
}

fn shorthand_body_is_blank(raw: &str) -> bool {
    let body = strip_currency(strip_sign(raw.trim()).1);
    let body = body
        .trim()
        .trim_end_matches('만')
        .trim_end_matches('억')
        .trim();
    body.is_empty() || is_missing_token(body)
}

fn suggest_shorthand(raw: &str) -> Option<i64> {
    let (negative, unsigned) = strip_sign(raw.trim());
    let body = strip_currency(unsigned).trim().to_owned();
    let (number, unit) = if let Some(prefix) = body.strip_suffix('만') {
        (prefix.trim(), MAN_WON)
    } else {
        let prefix = body.strip_suffix('억')?;
        (prefix.trim(), EOK_WON)
    };
    if number.is_empty() || number.contains('만') || number.contains('억') {
        return None;
    }
    let magnitude = scale_decimal(number, unit)?;
    if negative {
        magnitude.checked_neg()
    } else {
        Some(magnitude)
    }
}

fn scale_decimal(number: &str, unit: i64) -> Option<i64> {
    let cleaned = number.replace(',', "");
    if cleaned.is_empty() {
        return None;
    }
    let (whole, frac) = match cleaned.split_once('.') {
        Some((whole, frac)) => (whole, frac),
        None => (cleaned.as_str(), ""),
    };
    if whole.chars().any(|ch| !ch.is_ascii_digit()) || frac.chars().any(|ch| !ch.is_ascii_digit()) {
        return None;
    }
    if whole.is_empty() && frac.is_empty() {
        return None;
    }
    let whole_value: i64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let mut total = whole_value.checked_mul(unit)?;
    if !frac.is_empty() {
        let scale = 10i64.checked_pow(u32::try_from(frac.len()).ok()?)?;
        if unit.checked_rem(scale)? != 0 {
            return None;
        }
        let frac_value: i64 = frac.parse().ok()?;
        let frac_won = unit.checked_mul(frac_value)?.checked_div(scale)?;
        total = total.checked_add(frac_won)?;
    }
    Some(total)
}

fn parse_grouped_integer(raw: &str) -> Result<i64, KrwParseError> {
    let (negative, unsigned) = strip_sign(raw.trim());
    let body = strip_currency(unsigned).trim();
    let body = body.strip_suffix('원').unwrap_or(body).trim();
    if body.is_empty() || body.contains('원') || body.contains('₩') {
        return Err(KrwParseError::InvalidAmount);
    }
    let digits = grouped_digits(body).ok_or(KrwParseError::InvalidAmount)?;
    let value = digits.parse::<i64>().map_err(|_| KrwParseError::Overflow)?;
    if negative {
        value.checked_neg().ok_or(KrwParseError::Overflow)
    } else {
        Ok(value)
    }
}

fn grouped_digits(body: &str) -> Option<String> {
    if body.is_empty() {
        return None;
    }
    let parts: Vec<&str> = body.split(',').collect();
    if parts
        .iter()
        .any(|part| part.is_empty() || !part.chars().all(|ch| ch.is_ascii_digit()))
    {
        return None;
    }
    if parts.len() == 1 {
        return Some(parts[0].to_owned());
    }
    if parts[0].len() > 3 {
        return None;
    }
    if parts[1..].iter().any(|part| part.len() != 3) {
        return None;
    }
    Some(parts.concat())
}

fn strip_sign(raw: &str) -> (bool, &str) {
    if let Some(rest) = raw.strip_prefix('+') {
        (false, rest.trim())
    } else if let Some(rest) = raw.strip_prefix('-') {
        (true, rest.trim())
    } else {
        (false, raw)
    }
}

fn strip_currency(raw: &str) -> &str {
    raw.trim()
        .strip_prefix('₩')
        .or_else(|| raw.trim().strip_prefix("KRW"))
        .unwrap_or(raw)
        .trim()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integer_currency_and_signs() {
        assert_eq!(parse_krw_strict("₩1,234,567"), Ok(1_234_567));
        assert_eq!(parse_krw_strict("-5000원"), Ok(-5000));
        assert_eq!(parse_krw_strict("KRW 0"), Ok(0));
    }

    #[test]
    fn rejects_missing_decimal_bad_grouping_and_overflow() {
        assert_eq!(parse_krw_strict("미정"), Err(KrwParseError::MissingAmount));
        assert_eq!(
            parse_krw_strict("1.25"),
            Err(KrwParseError::DecimalNotAllowed)
        );
        assert_eq!(parse_krw_strict("1,25"), Err(KrwParseError::InvalidAmount));
        assert_eq!(
            parse_krw_strict("9223372036854775808"),
            Err(KrwParseError::Overflow)
        );
        assert_eq!(
            parse_krw_strict("10 // comment"),
            Err(KrwParseError::InvalidAmount)
        );
    }

    #[test]
    fn shorthand_remains_a_suggestion_never_an_accepted_value() {
        assert_eq!(
            parse_krw_strict("2만"),
            Err(KrwParseError::ShorthandNotAllowed {
                suggested_krw: 20_000
            })
        );
    }
}
