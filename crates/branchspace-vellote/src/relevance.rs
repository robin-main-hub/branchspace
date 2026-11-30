//! Derived page relevance from typed links, wikilinks, and shared tags.
//!
//! Resolution never guesses: an exact page id wins, otherwise a unique normalized title.
//! Anything else stays unresolved.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::links::{derive_links, extract_wikilinks, LinkSource};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelevanceSource {
    pub page_id: String,
    pub title: String,
    pub tags: Vec<String>,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelevanceEdge {
    pub a: String,
    pub b: String,
    pub a_links_b: bool,
    pub b_links_a: bool,
    pub shared_tags: Vec<String>,
    pub score: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnresolvedLink {
    pub source_page_id: String,
    pub raw: String,
    pub reason: String,
    pub candidates: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelevanceIndex {
    pub edges: Vec<RelevanceEdge>,
    pub unresolved: Vec<UnresolvedLink>,
}

pub fn compute_relevance(sources: &[RelevanceSource]) -> RelevanceIndex {
    let mut pages: BTreeMap<String, &RelevanceSource> = BTreeMap::new();
    for source in sources {
        if !source.page_id.is_empty() {
            pages.insert(source.page_id.clone(), source);
        }
    }
    let titles = title_index(&pages);
    let hubs = hub_tags(&pages);
    let mut directions: BTreeSet<(String, String)> = BTreeSet::new();
    let mut unresolved = Vec::new();
    let mut seen_unresolved = BTreeSet::new();
    for source in pages.values() {
        for (raw, target) in outgoing_targets(source) {
            match resolve_target(&target, &pages, &titles) {
                Resolve::Skip => {}
                Resolve::Page(page_id) => {
                    if page_id != source.page_id {
                        directions.insert((source.page_id.clone(), page_id));
                    }
                }
                Resolve::Unresolved { reason, candidates } => {
                    let item = UnresolvedLink {
                        source_page_id: source.page_id.clone(),
                        raw,
                        reason,
                        candidates,
                    };
                    let key = (
                        item.source_page_id.clone(),
                        item.raw.clone(),
                        item.reason.clone(),
                        item.candidates.clone(),
                    );
                    if seen_unresolved.insert(key) {
                        unresolved.push(item);
                    }
                }
            }
        }
    }
    unresolved.sort_by(|left, right| {
        left.source_page_id
            .cmp(&right.source_page_id)
            .then(left.raw.cmp(&right.raw))
            .then(left.reason.cmp(&right.reason))
    });

    let mut scores: BTreeMap<(String, String), u32> = BTreeMap::new();
    let mut shared_labels: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    for (from, to) in &directions {
        let key = pair_key(from, to);
        let score = scores.entry(key).or_default();
        *score = score.saturating_add(100);
    }
    let ids: Vec<&str> = pages.keys().map(String::as_str).collect();
    for left in 0..ids.len() {
        for right in (left + 1)..ids.len() {
            let shared = shared_tag_labels(pages[ids[left]], pages[ids[right]], &hubs);
            if shared.is_empty() {
                continue;
            }
            let added = 10u32.saturating_mul(u32::try_from(shared.len()).unwrap_or(u32::MAX));
            let key = pair_key(ids[left], ids[right]);
            shared_labels.insert(key.clone(), shared);
            let score = scores.entry(key).or_default();
            *score = score.saturating_add(added);
        }
    }
    let mut edges: Vec<RelevanceEdge> = scores
        .into_iter()
        .filter(|(_, score)| *score > 0)
        .map(|((a, b), score)| {
            let a_links_b = directions.contains(&(a.clone(), b.clone()));
            let b_links_a = directions.contains(&(b.clone(), a.clone()));
            let shared_tags = shared_labels
                .remove(&(a.clone(), b.clone()))
                .unwrap_or_default();
            RelevanceEdge {
                a,
                b,
                a_links_b,
                b_links_a,
                shared_tags,
                score,
            }
        })
        .collect();
    edges.sort_by(|left, right| {
        right
            .score
            .cmp(&left.score)
            .then(left.a.cmp(&right.a))
            .then(left.b.cmp(&right.b))
    });
    RelevanceIndex { edges, unresolved }
}

enum Resolve {
    Skip,
    Page(String),
    Unresolved {
        reason: String,
        candidates: Vec<String>,
    },
}

fn outgoing_targets(source: &RelevanceSource) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let index = derive_links(&[LinkSource {
        kind: "page".to_owned(),
        id: source.page_id.clone(),
        title: source.title.clone(),
        text: source.text.clone(),
    }]);
    for link in index.forward {
        if let Some(id) = link.target_uri.strip_prefix("page://") {
            let id = id.to_owned();
            found.push((link.target_uri, id));
        }
    }
    for link in extract_wikilinks(&source.text) {
        found.push((link.raw, link.target));
    }
    found
}

fn resolve_target(
    target: &str,
    pages: &BTreeMap<String, &RelevanceSource>,
    titles: &BTreeMap<String, Vec<String>>,
) -> Resolve {
    let page_part = target.split('#').next().unwrap_or(target).trim();
    if page_part.is_empty() {
        return Resolve::Skip;
    }
    if pages.contains_key(page_part) {
        return Resolve::Page(page_part.to_owned());
    }
    let key = normalize_key(page_part);
    if key.is_empty() {
        return Resolve::Unresolved {
            reason: "missing".to_owned(),
            candidates: Vec::new(),
        };
    }
    match titles.get(&key).map(Vec::as_slice).unwrap_or(&[]) {
        [] => Resolve::Unresolved {
            reason: "missing".to_owned(),
            candidates: Vec::new(),
        },
        [only] => Resolve::Page(only.clone()),
        many => Resolve::Unresolved {
            reason: "ambiguous".to_owned(),
            candidates: many.to_vec(),
        },
    }
}

fn title_index(pages: &BTreeMap<String, &RelevanceSource>) -> BTreeMap<String, Vec<String>> {
    let mut titles: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for source in pages.values() {
        let key = normalize_key(&source.title);
        if key.is_empty() {
            continue;
        }
        let bucket = titles.entry(key).or_default();
        if !bucket.contains(&source.page_id) {
            bucket.push(source.page_id.clone());
        }
    }
    for bucket in titles.values_mut() {
        bucket.sort();
    }
    titles
}

fn hub_tags(pages: &BTreeMap<String, &RelevanceSource>) -> BTreeSet<String> {
    let mut owners: BTreeMap<String, BTreeSet<&str>> = BTreeMap::new();
    for source in pages.values() {
        for tag in normalized_tags(source) {
            owners
                .entry(tag)
                .or_default()
                .insert(source.page_id.as_str());
        }
    }
    owners
        .into_iter()
        .filter(|(_, page_ids)| page_ids.len() > 12)
        .map(|(tag, _)| tag)
        .collect()
}

fn shared_tag_labels(
    left: &RelevanceSource,
    right: &RelevanceSource,
    hubs: &BTreeSet<String>,
) -> Vec<String> {
    let left_tags = tag_displays(left);
    let right_tags = tag_displays(right);
    let mut labels = Vec::new();
    for (key, display) in &left_tags {
        if hubs.contains(key) || !right_tags.contains_key(key) {
            continue;
        }
        labels.push(display.clone());
    }
    labels.sort_by(|left_label, right_label| {
        normalize_key(left_label)
            .cmp(&normalize_key(right_label))
            .then(left_label.cmp(right_label))
    });
    labels.dedup();
    labels
}

fn tag_displays(source: &RelevanceSource) -> BTreeMap<String, String> {
    let mut tags = BTreeMap::new();
    for raw in &source.tags {
        let key = normalize_tag(raw);
        if key.is_empty() {
            continue;
        }
        let display = display_tag(raw);
        if display.is_empty() {
            continue;
        }
        tags.entry(key).or_insert(display);
    }
    tags
}

fn display_tag(raw: &str) -> String {
    raw.trim()
        .trim_start_matches('#')
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn normalized_tags(source: &RelevanceSource) -> BTreeSet<String> {
    source
        .tags
        .iter()
        .map(|tag| normalize_tag(tag))
        .filter(|tag| !tag.is_empty())
        .collect()
}

fn normalize_tag(tag: &str) -> String {
    normalize_key(tag.trim().trim_start_matches('#'))
}

fn normalize_key(value: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in value.trim().chars() {
        if ch.is_whitespace() {
            pending_space = true;
            continue;
        }
        if pending_space && !out.is_empty() {
            out.push(' ');
        }
        pending_space = false;
        for lower in ch.to_lowercase() {
            out.push(lower);
        }
    }
    out
}

fn pair_key(left: &str, right: &str) -> (String, String) {
    if left <= right {
        (left.to_owned(), right.to_owned())
    } else {
        (right.to_owned(), left.to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(id: &str, title: &str, tags: &[&str], text: &str) -> RelevanceSource {
        RelevanceSource {
            page_id: id.to_owned(),
            title: title.to_owned(),
            tags: tags.iter().map(|tag| (*tag).to_owned()).collect(),
            text: text.to_owned(),
        }
    }

    #[test]
    fn resolves_exact_id_before_title_and_reports_ambiguity() {
        let index = compute_relevance(&[
            source(
                "exact",
                "Spec",
                &["rare"],
                "See [[Other Title]] and [[Spec]].",
            ),
            source("a", "Spec", &["rare"], "page://missing-page"),
            source("b", "Other Title", &[], "[[exact#notes]] ![[exact|embed]]"),
        ]);
        let linked = index
            .edges
            .iter()
            .find(|edge| edge.a == "b" && edge.b == "exact" && edge.score == 200)
            .expect("bidirectional");
        assert!(linked.a_links_b);
        assert!(linked.b_links_a);
        assert!(linked.shared_tags.is_empty());
        let ambiguous = index
            .unresolved
            .iter()
            .find(|item| item.raw == "[[Spec]]")
            .expect("ambiguous");
        assert_eq!(ambiguous.reason, "ambiguous");
        assert_eq!(
            ambiguous.candidates,
            vec!["a".to_owned(), "exact".to_owned()]
        );
        let missing = index
            .unresolved
            .iter()
            .find(|item| item.raw == "page://missing-page")
            .expect("missing");
        assert_eq!(missing.reason, "missing");
        assert!(missing.candidates.is_empty());
        let tagged = index
            .edges
            .iter()
            .find(|edge| edge.a == "a" && edge.b == "exact" && edge.score == 10)
            .expect("shared tag");
        assert!(!tagged.a_links_b);
        assert!(!tagged.b_links_a);
        assert_eq!(tagged.shared_tags, vec!["rare".to_owned()]);
    }

    #[test]
    fn hub_tags_above_twelve_pages_do_not_score() {
        let mut sources = Vec::new();
        for index in 0..13 {
            let tags = if index < 2 {
                vec!["hub", "kept"]
            } else {
                vec!["hub"]
            };
            sources.push(RelevanceSource {
                page_id: format!("p{index:02}"),
                title: format!("Page {index}"),
                tags: tags.into_iter().map(str::to_owned).collect(),
                text: String::new(),
            });
        }
        sources.push(source("solo", "Solo", &["kept"], ""));
        let index = compute_relevance(&sources);
        let kept = index
            .edges
            .iter()
            .find(|edge| edge.a == "p00" && edge.b == "p01" && edge.score == 10)
            .expect("kept tag");
        assert!(!kept.a_links_b);
        assert!(!kept.b_links_a);
        assert_eq!(kept.shared_tags, vec!["kept".to_owned()]);
        assert!(index.edges.iter().all(|edge| !edge
            .shared_tags
            .iter()
            .any(|tag| tag.eq_ignore_ascii_case("hub"))));
        assert!(index.edges.iter().any(|edge| {
            (edge.a == "p00" && edge.b == "solo") || (edge.a == "solo" && edge.b == "p00")
        }));
        assert!(index
            .edges
            .iter()
            .all(|edge| edge.score == 10 || edge.score == 20));
        let hub_only = index.edges.iter().any(|edge| {
            edge.a.starts_with('p')
                && edge.b.starts_with('p')
                && edge.a != "p00"
                && edge.score > 0
                && edge.b != "p01"
                && !(edge.a == "p00" || edge.b == "p00" || edge.a == "p01" || edge.b == "p01")
        });
        assert!(!hub_only);
    }

    #[test]
    fn link_direction_plus_tag_and_input_order_are_stable() {
        let first = source("a", "Alpha", &["#Team"], "[[Beta]]");
        let second = source("b", "Beta", &["team"], "page://a");
        let forward = compute_relevance(&[first.clone(), second.clone()]);
        let reverse = compute_relevance(&[second, first]);
        assert_eq!(forward, reverse);
        assert_eq!(forward.edges.len(), 1);
        assert_eq!(forward.edges[0].score, 210);
        assert!(forward.edges[0].a_links_b);
        assert!(forward.edges[0].b_links_a);
        assert_eq!(forward.edges[0].shared_tags, vec!["Team".to_owned()]);
        assert!(forward.unresolved.is_empty());
    }
}
