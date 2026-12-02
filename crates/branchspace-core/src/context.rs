use std::collections::HashMap;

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

pub fn render_board_context_md(
    board: &BoardDocument,
    files_map: &HashMap<String, String>,
) -> String {
    let mut out = String::new();
    out.push_str("<board");
    push_attr(&mut out, "id", &board.id);
    push_attr(&mut out, "name", &board.name);
    out.push_str(&format!(" revision=\"{}\">\n", board.revision));
    for node in &board.nodes {
        let body = node_body(node.id.as_str(), &node.data, files_map);
        let body = truncate_utf8_bytes(&body, DOC_BYTE_CAP);
        let type_name = node_type_name(node.node_type);
        out.push_str("<node");
        push_attr(&mut out, "id", &node.id);
        push_attr(&mut out, "type", type_name);
        out.push_str(">\n");
        out.push_str(&cdata(&body));
        out.push_str("\n</node>\n");
        if out.len() > TOTAL_BYTE_CAP {
            break;
        }
    }
    out.push_str("</board>\n");
    if out.len() > TOTAL_BYTE_CAP {
        truncate_utf8_bytes(&out, TOTAL_BYTE_CAP)
    } else {
        out
    }
}

fn node_body(node_id: &str, data: &NodeData, files_map: &HashMap<String, String>) -> String {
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
                        MessagePart::Text { text: part_text }
                        | MessagePart::Reasoning { text: part_text } => {
                            text.push_str(part_text);
                        }
                        MessagePart::Image { alt, .. } => {
                            if let Some(alt) = alt {
                                text.push_str(alt);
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
            let filename = image.storage_name.clone().unwrap_or_default();
            let fallback = if filename.is_empty() {
                "unnamed image".to_owned()
            } else {
                format!("image {filename}")
            };
            image
                .alt
                .clone()
                .filter(|alt| !alt.trim().is_empty())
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
        NodeType::MediaPost => "mediaPost",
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
                zoom: 1.0,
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
}
