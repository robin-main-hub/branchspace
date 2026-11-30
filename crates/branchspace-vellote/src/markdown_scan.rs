//! Mask fenced and inline code so scanners do not treat examples as content.
//!
//! Four-space indented code is intentionally left visible. Nested task lines live in that
//! indent, and a fence only starts with at most three leading spaces.

pub(crate) fn code_mask(text: &str) -> Vec<bool> {
    let mut mask = vec![false; text.len()];
    let fences = fence_ranges(text);
    for (start, end) in &fences {
        mask[*start..*end].fill(true);
    }
    mask_inline(&mut mask, text);
    mask
}

pub(crate) fn region_masked(mask: &[bool], start: usize, end: usize) -> bool {
    mask.get(start..end)
        .is_some_and(|slice| slice.iter().any(|bit| *bit))
}

fn fence_ranges(text: &str) -> Vec<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut ranges = Vec::new();
    let mut offset = 0;
    let mut open: Option<(u8, usize, usize)> = None;
    while offset < bytes.len() {
        let line_start = offset;
        while offset < bytes.len() && bytes[offset] != b'\n' {
            offset += 1;
        }
        let mut line_end = offset;
        if line_end > line_start && bytes[line_end - 1] == b'\r' {
            line_end -= 1;
        }
        let line = &text[line_start..line_end];
        let terminated = if offset < bytes.len() {
            offset + 1
        } else {
            offset
        };
        if let Some((marker, count, fence_start)) = open {
            if closing_fence(line, marker, count) {
                ranges.push((fence_start, terminated));
                open = None;
            }
        } else if let Some((marker, count)) = opening_fence(line) {
            open = Some((marker, count, line_start));
        }
        offset = terminated;
    }
    if let Some((_, _, fence_start)) = open {
        ranges.push((fence_start, text.len()));
    }
    ranges
}

fn opening_fence(line: &str) -> Option<(u8, usize)> {
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < bytes.len() && bytes[index] == b' ' {
        if index == 3 {
            return None;
        }
        index += 1;
    }
    if index >= bytes.len() {
        return None;
    }
    let marker = bytes[index];
    if marker != b'`' && marker != b'~' {
        return None;
    }
    let start = index;
    while index < bytes.len() && bytes[index] == marker {
        index += 1;
    }
    let count = index - start;
    if count < 3 {
        return None;
    }
    if marker == b'`' && bytes[index..].contains(&b'`') {
        return None;
    }
    Some((marker, count))
}

fn closing_fence(line: &str, marker: u8, min_count: usize) -> bool {
    let bytes = line.as_bytes();
    let mut index = 0;
    while index < bytes.len() && bytes[index] == b' ' {
        if index == 3 {
            return false;
        }
        index += 1;
    }
    let start = index;
    while index < bytes.len() && bytes[index] == marker {
        index += 1;
    }
    let count = index - start;
    count >= min_count && bytes[index..].iter().all(u8::is_ascii_whitespace)
}

fn mask_inline(mask: &mut [bool], text: &str) {
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if mask[index] || bytes[index] != b'`' {
            index += 1;
            continue;
        }
        let mut width = 0;
        while index + width < bytes.len() && !mask[index + width] && bytes[index + width] == b'`' {
            width += 1;
        }
        let mut cursor = index + width;
        let mut closer = None;
        while cursor < bytes.len() {
            if mask[cursor] {
                break;
            }
            if bytes[cursor] == b'\n' || bytes[cursor] == b'\r' {
                break;
            }
            if bytes[cursor] == b'`' {
                let mut closer_width = 0;
                while cursor + closer_width < bytes.len()
                    && !mask[cursor + closer_width]
                    && bytes[cursor + closer_width] == b'`'
                {
                    closer_width += 1;
                }
                if closer_width == width {
                    closer = Some(cursor + closer_width);
                    break;
                }
                cursor += closer_width;
                continue;
            }
            cursor += 1;
        }
        if let Some(end) = closer {
            mask[index..end].fill(true);
            index = end;
        } else {
            index += width;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn four_space_indent_is_not_a_fence() {
        let text = "    ```\n    - [ ] nested\n    ```\n";
        let mask = code_mask(text);
        assert!(mask.iter().all(|bit| !bit));
    }

    #[test]
    fn fence_and_inline_code_are_masked() {
        let text = "keep `page://hidden`\n```\npage://fenced\n```\n~~~\npage://tilde\n~~~\npage://visible\n";
        let mask = code_mask(text);
        let hidden = text.find("page://hidden").expect("inline");
        let fenced = text.find("page://fenced").expect("fence");
        let tilde = text.find("page://tilde").expect("tilde");
        let visible = text.find("page://visible").expect("visible");
        assert!(region_masked(&mask, hidden, hidden + 4));
        assert!(region_masked(&mask, fenced, fenced + 4));
        assert!(region_masked(&mask, tilde, tilde + 4));
        assert!(!region_masked(&mask, visible, visible + 4));
    }
}
