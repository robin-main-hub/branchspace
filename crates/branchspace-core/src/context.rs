use std::collections::{HashMap, HashSet};

use crate::models::{BoardDocument, MessagePart, NodeData, NodeType};

pub const DOC_BYTE_CAP: usize = 64 * 1024;
pub const TOTAL_BYTE_CAP: usize = 96 * 1024;

pub fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let removed = text.len() - end;
    let mut out = String::with_capacity(end + 32);
    out.push_str(&text[..end]);
    out.push_str(&format!("\n[truncated {removed} bytes]"));
    out
}

/// Tail truncation for chat histories: preserve the LATEST messages at the end.
pub fn truncate_tail_utf8_bytes(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    let removed = start;
    let mut out = String::with_capacity(text.len() - start + 48);
    out.push_str(&format!("[truncated {removed} earlier bytes]\n"));
    out.push_str(&text[start..]);
    out
}

pub fn render_board_context_md(
    board: &BoardDocument,
    files_map: &HashMap<String, String>,
) -> String {
    render_board_context_md_prioritized(board, files_map, &HashMap::new())
}

/// Budget-aware render: per-doc cap first, then allocate the TOTAL_BYTE_CAP
/// budget starting from the CLOSEST hop so near parents survive over distant
/// ancestors. Nodes are emitted in original board order.
pub fn render_board_context_md_prioritized(
    board: &BoardDocument,
    files_map: &HashMap<String, String>,
    hop_by_id: &HashMap<String, usize>,
) -> String {
    struct Prepared {
        index: usize,
        hop: usize,
        is_chat: bool,
        header: String,
        body: String,
        rendered: String,
    }
    let mut prepared: Vec<Prepared> = Vec::with_capacity(board.nodes.len());
    for (index, node) in board.nodes.iter().enumerate() {
        let is_chat = matches!(node.data, NodeData::Chat(_));
        let body = node_body(node.id.as_str(), &node.data, files_map);
        let capped = if is_chat {
            truncate_tail_utf8_bytes(&body, DOC_BYTE_CAP)
        } else {
            truncate_utf8_bytes(&body, DOC_BYTE_CAP)
        };
        let type_name = node_type_name(node.node_type);
        let mut header = String::new();
        header.push_str("<node");
        push_attr(&mut header, "id", &node.id);
        push_attr(&mut header, "type", type_name);
        if let Some(name) = node_display_name(&node.data) {
            if !name.trim().is_empty() {
                push_attr(&mut header, "name", &name);
            }
        }
        if let Some(hop) = hop_by_id.get(node.id.as_str()) {
            push_attr(&mut header, "hop", &hop.to_string());
        }
        header.push_str(">\n");
        let rendered = format!("{header}{}\n</node>\n", cdata(&capped));
        let hop = hop_by_id.get(node.id.as_str()).copied().unwrap_or(0);
        prepared.push(Prepared {
            index,
            hop,
            is_chat,
            header,
            body: capped,
            rendered,
        });
    }
    // Closest hop first for budget allocation; stable by original index.
    let mut priority: Vec<usize> = (0..prepared.len()).collect();
    priority.sort_by_key(|pos| (prepared[*pos].hop, prepared[*pos].index));
    let mut kept: HashSet<usize> = HashSet::new();
    let mut omitted_ids: Vec<&str> = Vec::new();
    // Reserve room for the <board> wrapper.
    let header_len = 64usize;
    let footer_len = "</board>\n".len();
    let mut used = header_len + footer_len;
    let total_nodes = priority.len();
    for (idx, pos) in priority.into_iter().enumerate() {
        let need = prepared[pos].rendered.len();
        if used + need <= TOTAL_BYTE_CAP || kept.is_empty() {
            // Always keep at least the single closest node even if oversized.
            kept.insert(pos);
            used += need;
        } else {
            let has_more_nodes = idx + 1 < total_nodes;
            let omitted_reserve = if has_more_nodes { 128usize } else { 0usize };
            let remaining = TOTAL_BYTE_CAP.saturating_sub(used + omitted_reserve);
            if remaining >= 320 {
                if let Some(fitted) = fit_prepared_node(
                    &prepared[pos].header,
                    &prepared[pos].body,
                    prepared[pos].is_chat,
                    remaining,
                ) {
                    prepared[pos].rendered = fitted;
                    used += prepared[pos].rendered.len();
                    kept.insert(pos);
                    continue;
                }
            }
            omitted_ids.push(board.nodes[prepared[pos].index].id.as_str());
        }
    }
    let mut out = String::new();
    out.push_str("<board");
    push_attr(&mut out, "id", &board.id);
    push_attr(&mut out, "name", &board.name);
    out.push_str(&format!(" revision=\"{}\">\n", board.revision));
    let mut order: Vec<usize> = kept.into_iter().collect();
    order.sort_unstable();
    for pos in order {
        out.push_str(&prepared[pos].rendered);
    }
    if !omitted_ids.is_empty() {
        let listed = if omitted_ids.len() > 20 {
            format!("{}, ...", omitted_ids[..20].join(","))
        } else {
            omitted_ids.join(",")
        };
        let mut omitted_tag = String::from("<omitted");
        push_attr(&mut omitted_tag, "count", &omitted_ids.len().to_string());
        push_attr(&mut omitted_tag, "ids", &listed);
        omitted_tag.push_str(" />\n");
        if out.len() + omitted_tag.len() + footer_len <= TOTAL_BYTE_CAP {
            out.push_str(&omitted_tag);
        }
    }
    out.push_str("</board>\n");
    out
}

fn take_head_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn take_tail_bytes(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut start = text.len().saturating_sub(max_bytes);
    while start < text.len() && !text.is_char_boundary(start) {
        start += 1;
    }
    &text[start..]
}

fn fit_prepared_node(header: &str, body: &str, is_chat: bool, max_bytes: usize) -> Option<String> {
    let suffix = "\n</node>\n";
    let marker = "\n... [truncated to fit context budget]";
    let reserved = header.len() + suffix.len() + marker.len() + "<![CDATA[]]>".len();
    if max_bytes <= reserved {
        return None;
    }
    let available = max_bytes - reserved;
    let snippet = if is_chat {
        take_tail_bytes(body, available)
    } else {
        take_head_bytes(body, available)
    };
    // Truncate the RAW body BEFORE wrapping it in CDATA so we never split
    // `<![CDATA[` or `]]>` boundaries. The marker stays inside the CDATA.
    let mut truncated = String::with_capacity(snippet.len() + marker.len());
    truncated.push_str(snippet);
    truncated.push_str(marker);
    let out = format!("{header}{}{suffix}", cdata(&truncated));
    (out.len() <= max_bytes).then_some(out)
}

fn node_display_name(data: &NodeData) -> Option<String> {
    match data {
        NodeData::Document(document) => Some(document.meta.display_name.clone()),
        NodeData::Image(image) => image
            .alt
            .clone()
            .filter(|alt| !alt.trim().is_empty() && !is_data_url(alt))
            .or_else(|| {
                image
                    .storage_name
                    .clone()
                    .filter(|name| !name.trim().is_empty() && !is_data_url(name))
            }),
        NodeData::Chat(chat) => chat.title.clone(),
        _ => None,
    }
}

fn is_data_url(value: &str) -> bool {
    let trimmed = value.trim_start();
    trimmed.starts_with("data:") || trimmed.starts_with("data:image")
}

pub fn node_body(node_id: &str, data: &NodeData, files_map: &HashMap<String, String>) -> String {
    if let Some(text) = files_map.get(node_id) {
        return text.clone();
    }
    match data {
        NodeData::Chat(chat) => {
            let mut text = String::new();
            if let Some(title) = &chat.title {
                text.push_str(title);
                text.push('\n');
            }
            for message in &chat.messages {
                if message.is_streaming {
                    continue;
                }
                text.push_str(match message.role {
                    crate::models::MessageRole::User => "user: ",
                    crate::models::MessageRole::Assistant => "assistant: ",
                    crate::models::MessageRole::System => "system: ",
                    crate::models::MessageRole::Tool => "tool: ",
                });
                for part in &message.parts {
                    match part {
                        MessagePart::Text { text: part_text } => {
                            text.push_str(part_text);
                        }
                        MessagePart::Reasoning { .. } => {
                            // Skip reasoning in ancestor context to save budget;
                            // self-history already replays visible text only.
                        }
                        MessagePart::Image { storage_name, alt } => {
                            if is_data_url(storage_name) {
                                continue;
                            }
                            if let Some(alt) = alt {
                                if !is_data_url(alt) {
                                    text.push_str(alt);
                                }
                            }
                        }
                        MessagePart::Tool { invocation } => {
                            text.push_str(&invocation.tool_name);
                        }
                    }
                }
                text.push('\n');
            }
            text
        }
        NodeData::Note(note) => note.markdown.clone(),
        NodeData::Document(document) => document
            .text
            .clone()
            .unwrap_or_else(|| document.meta.display_name.clone()),
        NodeData::Webpage(page) => page
            .markdown
            .clone()
            .or_else(|| page.excerpt.clone())
            .or_else(|| page.title.clone())
            .unwrap_or_else(|| page.url.clone()),
        NodeData::MediaPost(post) => post
            .transcript
            .clone()
            .or_else(|| post.title.clone())
            .unwrap_or_else(|| post.url.clone()),
        NodeData::Image(image) => {
            let storage = image.storage_name.clone().unwrap_or_default();
            let storage = if is_data_url(&storage) {
                String::new()
            } else {
                storage
            };
            let fallback = if storage.is_empty() {
                "unnamed image".to_owned()
            } else {
                format!("image {storage}")
            };
            image
                .alt
                .clone()
                .filter(|alt| !alt.trim().is_empty() && !is_data_url(alt))
                .unwrap_or(fallback)
        }
        NodeData::Sketch(sketch) => {
            if sketch.strokes.is_empty() && sketch.storage_name.is_none() {
                String::new()
            } else {
                format!("[sketch: {} strokes]", sketch.strokes.len())
            }
        }
        NodeData::Group(group) => group.title.clone(),
        NodeData::Deck(deck) => deck.title.clone(),
        NodeData::Page(page) => page.title.clone().unwrap_or_else(|| page.page_id.clone()),
    }
}

fn node_type_name(node_type: NodeType) -> &'static str {
    match node_type {
        NodeType::Chat => "chat",
        NodeType::Image => "image",
        NodeType::Document => "document",
        NodeType::Note => "note",
        NodeType::Webpage => "webpage",
        NodeType::MediaPost => "mediapost",
        NodeType::Sketch => "sketch",
        NodeType::Group => "group",
        NodeType::Deck => "deck",
        NodeType::Page => "page",
    }
}

fn push_attr(out: &mut String, name: &str, value: &str) {
    out.push(' ');
    out.push_str(name);
    out.push_str("=\"");
    out.push_str(&escape_xml(value));
    out.push('"');
}

fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
    out
}

fn cdata(value: &str) -> String {
    let mut out = String::from("<![CDATA[");
    let mut rest = value;
    while let Some(index) = rest.find("]]>") {
        out.push_str(&rest[..index]);
        out.push_str("]]]]><![CDATA[>");
        rest = &rest[index + 3..];
    }
    out.push_str(rest);
    out.push_str("]]>");
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        BoardNode, NodePosition, NoteNodeData, NoteSize, PageNodeData, ViewMode, Viewport,
    };

    fn note_board(text: &str) -> BoardDocument {
        BoardDocument {
            id: "b".to_owned(),
            name: "이름".to_owned(),
            folder: None,
            revision: 2,
            view_mode: ViewMode::Canvas,
            last_viewport: Viewport {
                x: 0.0,
                y: 0.0,
                zoom: 0.0,
            },
            last_active_node_id: None,
            created_at: 1,
            updated_at: 2,
            nodes: vec![BoardNode {
                id: "n1".to_owned(),
                node_type: NodeType::Note,
                position: NodePosition { x: 0.0, y: 0.0 },
                width: None,
                height: None,
                parent_id: None,
                style: None,
                data: NodeData::Note(NoteNodeData {
                    font_size: None,
                    markdown: text.to_owned(),
                    size: NoteSize::Portrait,
                    version: 1,
                    extra: serde_json::Map::new(),
                }),
            }],
            edges: Vec::new(),
        }
    }

    #[test]
    fn page_context_prefers_live_override_then_title_or_page_id() {
        let mut board = note_board("unused");
        board.nodes[0].node_type = NodeType::Page;
        board.nodes[0].data = NodeData::Page(PageNodeData {
            font_size: None,
            page_id: "pg-1".to_owned(),
            title: Some("Title".to_owned()),
        });
        let titled = render_board_context_md(&board, &HashMap::new());
        assert!(titled.contains("type=\"page\""));
        assert!(titled.contains("Title"));
        assert!(!titled.contains("pg-1"));
        let mut files = HashMap::new();
        files.insert("n1".to_owned(), "live body".to_owned());
        let live = render_board_context_md(&board, &files);
        assert!(live.contains("live body"));
        assert!(!live.contains("Title"));
        board.nodes[0].data = NodeData::Page(PageNodeData {
            font_size: None,
            page_id: "pg-1".to_owned(),
            title: None,
        });
        let fallback = render_board_context_md(&board, &HashMap::new());
        assert!(fallback.contains("pg-1"));
    }

    #[test]
    fn image_and_sketch_context_bodies_are_not_empty_when_present() {
        let image = NodeData::Image(crate::models::ImageNodeData {
            alt: None,
            storage_name: Some("reference.png".to_owned()),
            generation: None,
            extra: serde_json::Map::new(),
        });
        assert_eq!(
            node_body("n1", &image, &HashMap::new()),
            "image reference.png"
        );

        let sketch = NodeData::Sketch(crate::models::SketchNodeData {
            strokes: Vec::new(),
            storage_name: Some("sketch.png".to_owned()),
            extra: serde_json::Map::new(),
        });
        assert_eq!(
            node_body("n2", &sketch, &HashMap::new()),
            "[sketch: 0 strokes]"
        );
    }

    #[test]
    fn korean_truncation_stays_on_char_boundaries() {
        let text = "안녕하세요";
        assert_eq!(text.len(), 15);
        assert_eq!(truncate_utf8_bytes(text, 15), text);
        assert_eq!(truncate_utf8_bytes("안", 3), "안");
        let cut = truncate_utf8_bytes(text, 4);
        assert!(cut.starts_with('안'));
        assert!(!cut.contains('녕'));
        assert!(cut.ends_with("\n[truncated 12 bytes]"));
        assert!(std::str::from_utf8(cut.as_bytes()).is_ok());
        let zero = truncate_utf8_bytes("안", 0);
        assert_eq!(zero, "\n[truncated 3 bytes]");
    }

    #[test]
    fn context_escapes_cdata_and_caps_documents() {
        let board = note_board("before]]>after");
        let rendered = render_board_context_md(&board, &HashMap::new());
        assert!(rendered.contains("before]]]]><![CDATA[>after"));
        assert!(rendered.contains("name=\"이름\""));
        let huge = "가".repeat(40_000);
        let capped = render_board_context_md(&note_board(&huge), &HashMap::new());
        assert!(capped.contains("[truncated"));
        assert!(capped.len() < huge.len() * 3);
        let mut files = HashMap::new();
        files.insert("n1".to_owned(), "from-file".to_owned());
        let overridden = render_board_context_md(&note_board("ignored"), &files);
        assert!(overridden.contains("from-file"));
        assert!(!overridden.contains("ignored"));
    }

    #[test]
    fn total_cap_stops_a_second_large_document() {
        let mut board = note_board(&"a".repeat(DOC_BYTE_CAP));
        board.nodes.push(BoardNode {
            id: "n2".to_owned(),
            node_type: NodeType::Note,
            position: NodePosition { x: 1.0, y: 1.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Note(NoteNodeData {
                font_size: None,
                markdown: "b".repeat(DOC_BYTE_CAP),
                size: NoteSize::Letter,
                version: 1,
                extra: serde_json::Map::new(),
            }),
        });
        let rendered = render_board_context_md(&board, &HashMap::new());
        assert!(rendered.contains("[truncated") || rendered.len() <= TOTAL_BYTE_CAP + 64);
        assert!(rendered.len() < DOC_BYTE_CAP * 3);
    }

    #[test]
    fn tail_truncation_keeps_latest_chat_text() {
        let body = "first-line\nsecond-line\nthird-line latest conclusion";
        let cut = truncate_tail_utf8_bytes(body, 20);
        assert!(cut.starts_with("[truncated "));
        assert!(cut.contains("latest conclusion"));
        assert!(!cut.contains("first-line"));
    }

    #[test]
    fn reasoning_is_excluded_from_chat_body() {
        use crate::models::{ChatMessage, ChatMode, ChatNodeData, ContextMode, MessageRole};
        let chat = NodeData::Chat(ChatNodeData {
            chat_mode: ChatMode::Chat,
            context_mode: ContextMode::Smart,
            messages: vec![ChatMessage {
                id: "m1".to_owned(),
                role: MessageRole::Assistant,
                parts: vec![
                    MessagePart::Reasoning {
                        text: "secret-chain".to_owned(),
                    },
                    MessagePart::Text {
                        text: "visible-answer".to_owned(),
                    },
                ],
                created_at: 1,
                is_streaming: false,
                parent_message_id: None,
            }],
            is_streaming: false,
            title: None,
            provider_id: None,
            model_id: None,
            reasoning_effort: None,
            branch_from_message_id: None,
            prior_mode: None,
            mode_switched: None,
            workspace_grant: None,
            font_size: None,
            extra: serde_json::Map::new(),
        });
        let body = node_body("c1", &chat, &HashMap::new());
        assert!(body.contains("visible-answer"));
        assert!(!body.contains("secret-chain"));
    }

    #[test]
    fn data_url_alt_never_leaks_into_context() {
        let image = NodeData::Image(crate::models::ImageNodeData {
            alt: Some("data:image/png;base64,iVBORw0KGgo=".to_owned()),
            storage_name: Some("data:image/png;base64,iVBORw0KGgo=".to_owned()),
            generation: None,
            extra: serde_json::Map::new(),
        });
        let body = node_body("img", &image, &HashMap::new());
        assert!(!body.contains("base64"));
        assert_eq!(body, "unnamed image");
    }

    #[test]
    fn closest_hop_wins_total_budget() {
        use crate::models::{DocumentMeta, DocumentNodeData};
        let make_doc = |id: &str, name: &str, body: String| BoardNode {
            id: id.to_owned(),
            node_type: NodeType::Document,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Document(DocumentNodeData {
                meta: DocumentMeta {
                    display_name: name.to_owned(),
                    mime: Some("application/pdf".to_owned()),
                    extension: Some("pdf".to_owned()),
                    storage_name: None,
                    byte_len: None,
                },
                spreadsheet: None,
                text: Some(body),
                font_size: None,
                extra: serde_json::Map::new(),
            }),
        };
        let board = BoardDocument {
            id: "b".to_owned(),
            name: "b".to_owned(),
            folder: None,
            revision: 1,
            view_mode: ViewMode::Canvas,
            last_viewport: Viewport {
                x: 0.0,
                y: 0.0,
                zoom: 1.0,
            },
            last_active_node_id: None,
            created_at: 1,
            updated_at: 2,
            nodes: vec![
                make_doc(
                    "a",
                    "A.pdf",
                    format!("A-HEAD{}A-TAIL", "a".repeat(70 * 1024)),
                ),
                make_doc(
                    "b",
                    "B.pdf",
                    format!("B-HEAD{}B-END", "b".repeat(60 * 1024)),
                ),
                make_doc(
                    "c",
                    "C.pdf",
                    format!("C-HEAD{}C-TAIL", "c".repeat(70 * 1024)),
                ),
            ],
            edges: Vec::new(),
        };
        let mut hops = HashMap::new();
        hops.insert("a".to_owned(), 2usize);
        hops.insert("b".to_owned(), 1usize);
        hops.insert("c".to_owned(), 3usize);
        let rendered = render_board_context_md_prioritized(&board, &HashMap::new(), &hops);
        assert!(rendered.len() <= TOTAL_BYTE_CAP);
        assert!(rendered.contains("B-HEAD"));
        assert!(rendered.contains("B-END"));
        assert!(rendered.contains("A-HEAD"));
        assert!(!rendered.contains("A-TAIL"));
        assert_eq!(
            rendered
                .matches("... [truncated to fit context budget]")
                .count(),
            1
        );
        assert!(rendered.contains("B.pdf"));
        assert!(rendered.contains("hop=\"1\""));
        assert!(rendered.contains("name=\"A.pdf\""));
        assert!(!rendered.contains("name=\"C.pdf\""));
    }

    #[test]
    fn omitted_nodes_are_summarized_within_total_budget() {
        use crate::models::{DocumentMeta, DocumentNodeData};
        let make_doc = |id: &str, name: &str, body: String| BoardNode {
            id: id.to_owned(),
            node_type: NodeType::Document,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Document(DocumentNodeData {
                meta: DocumentMeta {
                    display_name: name.to_owned(),
                    mime: Some("text/plain".to_owned()),
                    extension: Some("txt".to_owned()),
                    storage_name: None,
                    byte_len: None,
                },
                spreadsheet: None,
                text: Some(body),
                font_size: None,
                extra: serde_json::Map::new(),
            }),
        };
        let small = note_board("fits easily");
        let small_rendered = render_board_context_md(&small, &HashMap::new());
        assert!(!small_rendered.contains("<omitted"));

        let board = BoardDocument {
            id: "b_omit".to_owned(),
            name: "Budget Test".to_owned(),
            folder: None,
            revision: 1,
            view_mode: ViewMode::Canvas,
            last_viewport: Viewport {
                x: 0.0,
                y: 0.0,
                zoom: 1.0,
            },
            last_active_node_id: None,
            created_at: 1,
            updated_at: 2,
            nodes: vec![
                make_doc("n_hop1", "One.txt", "1".repeat(60 * 1024)),
                make_doc("n_hop2", "Two.txt", "2".repeat(70 * 1024)),
                make_doc("n_hop3", "Three.txt", "3".repeat(70 * 1024)),
            ],
            edges: Vec::new(),
        };
        let mut hops = HashMap::new();
        hops.insert("n_hop1".to_owned(), 1usize);
        hops.insert("n_hop2".to_owned(), 2usize);
        hops.insert("n_hop3".to_owned(), 3usize);
        let rendered = render_board_context_md_prioritized(&board, &HashMap::new(), &hops);
        assert!(rendered.len() <= TOTAL_BYTE_CAP);
        assert!(rendered.contains("<omitted count=\"1\" ids=\"n_hop3\" />"));
    }
}
