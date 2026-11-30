//! Derived backlink index.
//!
//! Forward links and reverse backlinks are computed from source text. Nothing is written next
//! to the page or table that mentioned the link, so there is no dual-write index to drift.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::markdown_scan::{code_mask, region_masked};

const SCHEMES: &[&str] = &["page://", "node://", "table://"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkSource {
    pub kind: String,
    pub id: String,
    pub title: String,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ForwardLink {
    pub source_kind: String,
    pub source_id: String,
    pub source_title: String,
    pub target_uri: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct BacklinkRef {
    pub source_kind: String,
    pub source_id: String,
    pub source_title: String,
    pub target_uri: String,
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkIndex {
    pub forward: Vec<ForwardLink>,
    pub backlinks: BTreeMap<String, Vec<BacklinkRef>>,
}

pub fn derive_links(sources: &[LinkSource]) -> LinkIndex {
    let mut seen = BTreeSet::new();
    let mut forward = Vec::new();
    for source in sources {
        for (target_uri, label) in extract_typed_links(&source.text) {
            let link = ForwardLink {
                source_kind: source.kind.clone(),
                source_id: source.id.clone(),
                source_title: source.title.clone(),
                target_uri,
                label,
            };
            if seen.insert(link.clone()) {
                forward.push(link);
            }
        }
    }
    forward.sort();
    let mut backlinks: BTreeMap<String, Vec<BacklinkRef>> = BTreeMap::new();
    for link in &forward {
        backlinks
            .entry(link.target_uri.clone())
            .or_default()
            .push(BacklinkRef {
                source_kind: link.source_kind.clone(),
                source_id: link.source_id.clone(),
                source_title: link.source_title.clone(),
                target_uri: link.target_uri.clone(),
                label: link.label.clone(),
            });
    }
    for refs in backlinks.values_mut() {
        refs.sort();
    }
    LinkIndex { forward, backlinks }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WikiLink {
    pub raw: String,
    pub target: String,
    pub label: Option<String>,
    pub embed: bool,
}

pub fn extract_wikilinks(text: &str) -> Vec<WikiLink> {
    let mask = code_mask(text);
    let bytes = text.as_bytes();
    let mut found = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        if mask[index] {
            index += 1;
            continue;
        }
        let embed = bytes[index] == b'!'
            && index + 2 < bytes.len()
            && bytes[index + 1] == b'['
            && bytes[index + 2] == b'['
            && !mask[index + 1];
        let bracket = if embed {
            index + 1
        } else if bytes[index] == b'[' && index + 1 < bytes.len() && bytes[index + 1] == b'[' {
            index
        } else {
            index += 1;
            continue;
        };
        let Some(end_rel) = text[bracket + 2..].find("]]") else {
            index = bracket + 1;
            continue;
        };
        let inner_end = bracket + 2 + end_rel;
        let raw_end = inner_end + 2;
        let raw_start = if embed { index } else { bracket };
        let inner = &text[bracket + 2..inner_end];
        if region_masked(&mask, raw_start, raw_end) || inner.contains(['\n', '\r']) {
            index = bracket + 1;
            continue;
        }
        let (target, label) = split_wikilink(inner);
        if target.is_empty() {
            index = raw_end;
            continue;
        }
        found.push(WikiLink {
            raw: text[raw_start..raw_end].to_owned(),
            target,
            label,
            embed,
        });
        index = raw_end;
    }
    found
}

fn split_wikilink(inner: &str) -> (String, Option<String>) {
    if let Some((target, label)) = inner.split_once('|') {
        let target = target.trim().to_owned();
        let label = label.trim();
        let label = if label.is_empty() {
            None
        } else {
            Some(label.to_owned())
        };
        (target, label)
    } else {
        (inner.trim().to_owned(), None)
    }
}

fn extract_typed_links(text: &str) -> Vec<(String, Option<String>)> {
    let mask = code_mask(text);
    let mut found = Vec::new();
    let mut index = 0;
    while index < text.len() {
        if mask[index] {
            index += text[index..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        if text[index..].starts_with('[') {
            if let Some((label, target, next)) = parse_markdown_link(text, index) {
                if !region_masked(&mask, index, next) {
                    if let Some(uri) = typed_uri(target.trim()) {
                        if uri.len() == target.trim().len() {
                            found.push((uri, Some(label)));
                        }
                    }
                }
                index = next;
                continue;
            }
        }
        if let Some((uri, next)) = parse_bare_uri(text, index) {
            if !region_masked(&mask, index, next) {
                found.push((uri, None));
            }
            index = next;
            continue;
        }
        index += text[index..].chars().next().map_or(1, char::len_utf8);
    }
    found
}

fn parse_markdown_link(text: &str, start: usize) -> Option<(String, String, usize)> {
    if !text[start..].starts_with('[') {
        return None;
    }
    let label_start = start + 1;
    let label_end = text[label_start..].find(']')? + label_start;
    let after_label = label_end + 1;
    if !text[after_label..].starts_with('(') {
        return None;
    }
    let target_start = after_label + 1;
    let target_end = text[target_start..].find(')')? + target_start;
    let label = text[label_start..label_end].to_owned();
    let target = text[target_start..target_end].to_owned();
    Some((label, target, target_end + 1))
}

fn parse_bare_uri(text: &str, start: usize) -> Option<(String, usize)> {
    let uri = typed_uri(&text[start..])?;
    if !text[start..].starts_with(uri.as_str()) {
        return None;
    }
    Some((uri.clone(), start + uri.len()))
}

fn typed_uri(text: &str) -> Option<String> {
    let scheme = SCHEMES.iter().find(|scheme| text.starts_with(*scheme))?;
    let mut end = scheme.len();
    let bytes = text.as_bytes();
    let allow_hash = *scheme == "table://";
    let mut saw_hash = false;
    while end < bytes.len() {
        let byte = bytes[end];
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            end += 1;
            continue;
        }
        if allow_hash && byte == b'#' && !saw_hash {
            saw_hash = true;
            end += 1;
            continue;
        }
        break;
    }
    while end > scheme.len() && bytes[end - 1] == b'.' {
        end -= 1;
    }
    if end == scheme.len() || bytes.get(end - 1) == Some(&b'#') {
        return None;
    }
    let uri = &text[..end];
    if allow_hash {
        let (table_id, row_id) = uri.strip_prefix("table://")?.split_once('#')?;
        if table_id.is_empty() || row_id.is_empty() {
            return None;
        }
    }
    Some(uri.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(kind: &str, id: &str, title: &str, text: &str) -> LinkSource {
        LinkSource {
            kind: kind.to_owned(),
            id: id.to_owned(),
            title: title.to_owned(),
            text: text.to_owned(),
        }
    }

    #[test]
    fn derives_markdown_and_bare_links_without_double_count() {
        let text = "See [Spec](page://abc) and node://xyz plus table://tbl1#row9. Also [Node A](node://n1).";
        let index = derive_links(&[source("canvas", "c1", "Board", text)]);
        let targets: Vec<&str> = index
            .forward
            .iter()
            .map(|link| link.target_uri.as_str())
            .collect();
        assert_eq!(
            targets,
            vec!["node://n1", "node://xyz", "page://abc", "table://tbl1#row9"]
        );
        assert_eq!(
            index
                .forward
                .iter()
                .filter(|link| link.target_uri == "page://abc")
                .count(),
            1
        );
        let page = index.backlinks.get("page://abc").expect("page backlink");
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].label.as_deref(), Some("Spec"));
        assert_eq!(page[0].source_id, "c1");
        assert!(index.backlinks.contains_key("table://tbl1#row9"));
    }

    #[test]
    fn backlinks_are_deterministic_and_grouped_by_target() {
        let first = source("page", "p2", "Later", "node://n9 and [T](table://t1#r1)");
        let second = source("node", "n0", "Earlier", "[Later](page://p2) node://n9");
        let forward = derive_links(&[first.clone(), second.clone()]);
        let reversed = derive_links(&[second, first]);
        assert_eq!(forward, reversed);
        let shared = forward.backlinks.get("node://n9").expect("shared");
        assert_eq!(shared.len(), 2);
        assert_eq!(shared[0].source_id, "n0");
        assert_eq!(shared[1].source_id, "p2");
    }

    #[test]
    fn ignores_plain_urls_and_table_links_without_a_row() {
        let index = derive_links(&[source(
            "page",
            "p",
            "P",
            "https://example.com table://only-id page://ok",
        )]);
        assert_eq!(index.forward.len(), 1);
        assert_eq!(index.forward[0].target_uri, "page://ok");
    }

    #[test]
    fn ignores_links_inside_fences_and_inline_code() {
        let text =
            "```\npage://hidden [In](node://nope)\n```\nSee `page://also` and [Ok](page://yes).";
        let index = derive_links(&[source("page", "p", "P", text)]);
        assert_eq!(index.forward.len(), 1);
        assert_eq!(index.forward[0].target_uri, "page://yes");
    }

    #[test]
    fn extracts_wikilinks_including_embed_heading_and_label() {
        let text = "[[Target]] ![[Embed|Shot]] [[Target#heading|Label]] `[[Hidden]]`\n```\n[[Fenced]]\n```\n";
        let links = extract_wikilinks(text);
        assert_eq!(links.len(), 3);
        assert_eq!(links[0].raw, "[[Target]]");
        assert_eq!(links[0].target, "Target");
        assert_eq!(links[0].label, None);
        assert!(!links[0].embed);
        assert!(links[1].embed);
        assert_eq!(links[1].target, "Embed");
        assert_eq!(links[1].label.as_deref(), Some("Shot"));
        assert_eq!(links[2].target, "Target#heading");
        assert_eq!(links[2].label.as_deref(), Some("Label"));
    }
}
