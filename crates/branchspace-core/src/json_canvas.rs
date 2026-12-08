//! Interoperable export and import for the open JSON Canvas Spec 1.0 (`.canvas`).
//!
//! Specification reference: <https://jsoncanvas.org/spec/1.0/>

use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::error::CoreError;
use crate::models::{
    BoardDocument, BoardEdge, BoardNode, GroupNodeData, MessagePart, MessageRole, NodeData,
    NodePosition, NodeType, NoteNodeData, NoteSize, ViewMode, Viewport, WebpageNodeData,
};
use crate::share::redact_export_secrets;

const MAX_JSON_CANVAS_BYTES: usize = 16 * 1024 * 1024;
const DEFAULT_NODE_WIDTH: i64 = 360;
const DEFAULT_NODE_HEIGHT: i64 = 240;
const DEFAULT_GROUP_WIDTH: i64 = 640;
const DEFAULT_GROUP_HEIGHT: i64 = 420;
const MIN_NODE_DIM: f64 = 80.0;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JsonCanvas {
    #[serde(default)]
    pub nodes: Vec<JsonCanvasNode>,
    #[serde(default)]
    pub edges: Vec<JsonCanvasEdge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum JsonCanvasNode {
    Text {
        id: String,
        x: i64,
        y: i64,
        width: i64,
        height: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        text: String,
    },
    Link {
        id: String,
        x: i64,
        y: i64,
        width: i64,
        height: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        url: String,
    },
    File {
        id: String,
        x: i64,
        y: i64,
        width: i64,
        height: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        file: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subpath: Option<String>,
    },
    Group {
        id: String,
        x: i64,
        y: i64,
        width: i64,
        height: i64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        color: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonCanvasEdge {
    pub id: String,
    pub from_node: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_side: Option<String>,
    pub to_node: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_side: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_end: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

fn is_safe_http_url(url: &str) -> bool {
    let trimmed = url.trim();
    trimmed.starts_with("https://") || trimmed.starts_with("http://")
}

fn coord_to_i64(value: f64) -> i64 {
    if value.is_finite() {
        value.round() as i64
    } else {
        0
    }
}

fn dim_to_i64(value: Option<f64>, fallback: i64) -> i64 {
    match value {
        Some(v) if v.is_finite() && v >= MIN_NODE_DIM => v.round() as i64,
        _ => fallback,
    }
}

fn normalize_side(handle: Option<&str>) -> Option<String> {
    let raw = handle?.trim().to_ascii_lowercase();
    for side in ["top", "right", "bottom", "left"] {
        if raw == side || raw.contains(side) {
            return Some(side.to_owned());
        }
    }
    None
}

fn redact_field(input: &str, counter: &mut u32) -> String {
    let (redacted, count) = redact_export_secrets(input);
    *counter = counter.saturating_add(count);
    redacted
}

fn render_chat_markdown(data: &crate::models::ChatNodeData) -> String {
    let mut sections = Vec::new();
    if let Some(title) = data
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        sections.push(format!("# {title}"));
    }
    for message in &data.messages {
        let role_label = match message.role {
            MessageRole::User => "**User**",
            MessageRole::Assistant => "**Assistant**",
            MessageRole::System | MessageRole::Tool => continue,
        };
        let text: String = message
            .parts
            .iter()
            .filter_map(|part| match part {
                MessagePart::Text { text } => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        None
                    } else {
                        Some(trimmed)
                    }
                }
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n");
        if !text.is_empty() {
            sections.push(format!("{role_label}\n\n{text}"));
        }
    }
    sections.join("\n\n")
}

/// Export a `BoardDocument` into the open JSON Canvas Spec 1.0 representation.
///
/// All exported text/label fields are passed through `share::redact_export_secrets`.
/// Returns `(JsonCanvas, redacted_secret_count)`.
pub fn export_json_canvas(board: &BoardDocument) -> (JsonCanvas, u32) {
    let mut redacted_count = 0u32;
    let mut group_nodes = Vec::new();
    let mut regular_nodes = Vec::new();
    let mut valid_ids = HashSet::with_capacity(board.nodes.len());

    for node in &board.nodes {
        valid_ids.insert(node.id.as_str());
        let x = coord_to_i64(node.position.x);
        let y = coord_to_i64(node.position.y);
        let is_group = matches!(node.data, NodeData::Group(_));
        let width = dim_to_i64(
            node.width,
            if is_group {
                DEFAULT_GROUP_WIDTH
            } else {
                DEFAULT_NODE_WIDTH
            },
        );
        let height = dim_to_i64(
            node.height,
            if is_group {
                DEFAULT_GROUP_HEIGHT
            } else {
                DEFAULT_NODE_HEIGHT
            },
        );
        let color = node.style.as_ref().and_then(|s| s.tint.clone());

        let converted = match &node.data {
            NodeData::Group(group) => {
                let label = redact_field(group.title.trim(), &mut redacted_count);
                JsonCanvasNode::Group {
                    id: node.id.clone(),
                    x,
                    y,
                    width,
                    height,
                    color,
                    label: if label.is_empty() { None } else { Some(label) },
                }
            }
            NodeData::Note(note) => JsonCanvasNode::Text {
                id: node.id.clone(),
                x,
                y,
                width,
                height,
                color,
                text: redact_field(&note.markdown, &mut redacted_count),
            },
            NodeData::Chat(chat) => JsonCanvasNode::Text {
                id: node.id.clone(),
                x,
                y,
                width,
                height,
                color,
                text: redact_field(&render_chat_markdown(chat), &mut redacted_count),
            },
            NodeData::Webpage(web) => {
                if is_safe_http_url(&web.url) {
                    JsonCanvasNode::Link {
                        id: node.id.clone(),
                        x,
                        y,
                        width,
                        height,
                        color,
                        url: web.url.trim().to_owned(),
                    }
                } else {
                    let body = web
                        .markdown
                        .as_deref()
                        .or(web.excerpt.as_deref())
                        .unwrap_or(&web.url);
                    JsonCanvasNode::Text {
                        id: node.id.clone(),
                        x,
                        y,
                        width,
                        height,
                        color,
                        text: redact_field(body, &mut redacted_count),
                    }
                }
            }
            NodeData::Document(doc) => {
                let title = doc.meta.display_name.trim();
                let body = doc.text.as_deref().unwrap_or("").trim();
                let combined = if body.is_empty() {
                    format!("# {title}")
                } else {
                    format!("# {title}\n\n{body}")
                };
                JsonCanvasNode::Text {
                    id: node.id.clone(),
                    x,
                    y,
                    width,
                    height,
                    color,
                    text: redact_field(&combined, &mut redacted_count),
                }
            }
            NodeData::MediaPost(media) => {
                let title = media.title.as_deref().unwrap_or(&media.url).trim();
                let body = media.transcript.as_deref().unwrap_or("").trim();
                let combined = if body.is_empty() {
                    format!("# {title}\n\n{}", media.url.trim())
                } else {
                    format!("# {title}\n\n{}\n\n{body}", media.url.trim())
                };
                JsonCanvasNode::Text {
                    id: node.id.clone(),
                    x,
                    y,
                    width,
                    height,
                    color,
                    text: redact_field(&combined, &mut redacted_count),
                }
            }
            NodeData::Page(page) => {
                let title = page
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Page");
                JsonCanvasNode::Text {
                    id: node.id.clone(),
                    x,
                    y,
                    width,
                    height,
                    color,
                    text: redact_field(&format!("# {title}"), &mut redacted_count),
                }
            }
            NodeData::Deck(deck) => JsonCanvasNode::Text {
                id: node.id.clone(),
                x,
                y,
                width,
                height,
                color,
                text: redact_field(&format!("# {}", deck.title.trim()), &mut redacted_count),
            },
            NodeData::Image(img) => {
                let label = img
                    .alt
                    .as_deref()
                    .or(img.storage_name.as_deref())
                    .unwrap_or("Image");
                JsonCanvasNode::Text {
                    id: node.id.clone(),
                    x,
                    y,
                    width,
                    height,
                    color,
                    text: redact_field(&format!("[image: {label}]"), &mut redacted_count),
                }
            }
            NodeData::Sketch(sketch) => JsonCanvasNode::Text {
                id: node.id.clone(),
                x,
                y,
                width,
                height,
                color,
                text: format!("[sketch: {} strokes]", sketch.strokes.len()),
            },
        };

        if is_group {
            group_nodes.push(converted);
        } else {
            regular_nodes.push(converted);
        }
    }

    // Per JSON Canvas Spec 1.0, array order defines Z-index (earlier = behind).
    // Emit groups first so container boxes sit beneath regular cards.
    let mut nodes = Vec::with_capacity(group_nodes.len() + regular_nodes.len());
    nodes.extend(group_nodes);
    nodes.extend(regular_nodes);

    let mut edges = Vec::new();
    for edge in &board.edges {
        if !valid_ids.contains(edge.source.as_str()) || !valid_ids.contains(edge.target.as_str()) {
            continue;
        }
        let label = edge
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|text| redact_field(text, &mut redacted_count));
        edges.push(JsonCanvasEdge {
            id: edge.id.clone(),
            from_node: edge.source.clone(),
            from_side: normalize_side(edge.source_handle.as_deref()),
            to_node: edge.target.clone(),
            to_side: normalize_side(edge.target_handle.as_deref()),
            to_end: Some("arrow".to_owned()),
            label,
        });
    }

    (JsonCanvas { nodes, edges }, redacted_count)
}

/// Serialize a `BoardDocument` to pretty-printed JSON Canvas Spec 1.0 (`.canvas`) JSON.
pub fn export_json_canvas_json(board: &BoardDocument) -> Result<(String, u32), CoreError> {
    let (canvas, redacted) = export_json_canvas(board);
    let json = serde_json::to_string_pretty(&canvas).map_err(|_| CoreError::SerializationError)?;
    Ok((json, redacted))
}

/// Import a JSON Canvas Spec 1.0 (`.canvas`) document into a `BoardDocument`.
///
/// Unsafe link schemes (anything other than `http://` or `https://`) are downgraded
/// to plain text notes, file nodes become non-executing reference notes, and dangling
/// edges are dropped.
pub fn import_json_canvas(raw_json: &str, board_name: &str) -> Result<BoardDocument, CoreError> {
    if raw_json.len() > MAX_JSON_CANVAS_BYTES {
        return Err(CoreError::InvalidInput);
    }
    let canvas: JsonCanvas = serde_json::from_str(raw_json).map_err(|_| CoreError::InvalidInput)?;

    let mut id_map: HashMap<String, String> = HashMap::with_capacity(canvas.nodes.len());
    let mut used_ids: HashSet<String> = HashSet::with_capacity(canvas.nodes.len());
    let mut nodes: Vec<BoardNode> = Vec::with_capacity(canvas.nodes.len());

    for (idx, item) in canvas.nodes.into_iter().enumerate() {
        let (raw_id, x, y, width, height, node_type, data) = match item {
            JsonCanvasNode::Text {
                id,
                x,
                y,
                width,
                height,
                text,
                ..
            } => (
                id,
                x,
                y,
                width,
                height,
                NodeType::Note,
                NodeData::Note(NoteNodeData {
                    markdown: text,
                    size: NoteSize::Portrait,
                    version: 1,
                    font_size: None,
                    extra: serde_json::Map::new(),
                }),
            ),
            JsonCanvasNode::Link {
                id,
                x,
                y,
                width,
                height,
                url,
                ..
            } => {
                if is_safe_http_url(&url) {
                    (
                        id,
                        x,
                        y,
                        width,
                        height,
                        NodeType::Webpage,
                        NodeData::Webpage(WebpageNodeData {
                            url: url.trim().to_owned(),
                            title: None,
                            excerpt: None,
                            markdown: None,
                            font_size: None,
                            extra: serde_json::Map::new(),
                        }),
                    )
                } else {
                    (
                        id,
                        x,
                        y,
                        width,
                        height,
                        NodeType::Note,
                        NodeData::Note(NoteNodeData {
                            markdown: format!("[blocked link] {}", url.trim()),
                            size: NoteSize::Portrait,
                            version: 1,
                            font_size: None,
                            extra: serde_json::Map::new(),
                        }),
                    )
                }
            }
            JsonCanvasNode::File {
                id,
                x,
                y,
                width,
                height,
                file,
                subpath,
                ..
            } => {
                let reference = match subpath.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(sub) => format!("# {file}\n\nSubpath: `{sub}`"),
                    None => format!("# {file}"),
                };
                (
                    id,
                    x,
                    y,
                    width,
                    height,
                    NodeType::Note,
                    NodeData::Note(NoteNodeData {
                        markdown: reference,
                        size: NoteSize::Portrait,
                        version: 1,
                        font_size: None,
                        extra: serde_json::Map::new(),
                    }),
                )
            }
            JsonCanvasNode::Group {
                id,
                x,
                y,
                width,
                height,
                label,
                ..
            } => (
                id,
                x,
                y,
                width,
                height,
                NodeType::Group,
                NodeData::Group(GroupNodeData {
                    title: label.unwrap_or_else(|| "Group".to_owned()),
                    extra: serde_json::Map::new(),
                }),
            ),
        };

        let trimmed = raw_id.trim();
        let unique_id = if !trimmed.is_empty() && !used_ids.contains(trimmed) {
            trimmed.to_owned()
        } else {
            format!("n_jc_{idx}")
        };
        used_ids.insert(unique_id.clone());
        if !trimmed.is_empty() {
            id_map
                .entry(trimmed.to_owned())
                .or_insert_with(|| unique_id.clone());
        }

        nodes.push(BoardNode {
            id: unique_id,
            node_type,
            position: NodePosition {
                x: x as f64,
                y: y as f64,
            },
            width: Some((width as f64).max(MIN_NODE_DIM)),
            height: Some((height as f64).max(MIN_NODE_DIM)),
            parent_id: None,
            style: None,
            data,
        });
    }

    let mut edges: Vec<BoardEdge> = Vec::with_capacity(canvas.edges.len());
    for (idx, edge) in canvas.edges.into_iter().enumerate() {
        let Some(source) = id_map.get(edge.from_node.trim()) else {
            continue;
        };
        let Some(target) = id_map.get(edge.to_node.trim()) else {
            continue;
        };
        let edge_id = if edge.id.trim().is_empty() {
            format!("e_jc_{idx}")
        } else {
            edge.id.trim().to_owned()
        };
        edges.push(BoardEdge {
            id: edge_id,
            source: source.clone(),
            target: target.clone(),
            source_handle: normalize_side(edge.from_side.as_deref()),
            target_handle: normalize_side(edge.to_side.as_deref()),
            label: edge
                .label
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty()),
        });
    }

    let now_ms = chrono::Utc::now().timestamp_millis();
    let name = if board_name.trim().is_empty() {
        "Imported Canvas".to_owned()
    } else {
        board_name.trim().to_owned()
    };

    Ok(BoardDocument {
        id: format!("b_{}", Uuid::new_v4().simple()),
        name,
        folder: None,
        revision: 1,
        view_mode: ViewMode::Canvas,
        last_viewport: Viewport {
            x: 0.0,
            y: 0.0,
            zoom: 1.0,
        },
        last_active_node_id: None,
        created_at: now_ms,
        updated_at: now_ms,
        nodes,
        edges,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use crate::models::{ChatMessage, ChatMode, ChatNodeData, ContextMode};

    fn sample_board() -> BoardDocument {
        BoardDocument {
            id: "b_sample".to_owned(),
            name: "Research".to_owned(),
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
                BoardNode {
                    id: "n_note".to_owned(),
                    node_type: NodeType::Note,
                    position: NodePosition { x: 100.0, y: 50.0 },
                    width: Some(320.0),
                    height: Some(200.0),
                    parent_id: None,
                    style: None,
                    data: NodeData::Note(NoteNodeData {
                        markdown: "# Idea\n\nSpatial branching.".to_owned(),
                        size: NoteSize::Portrait,
                        version: 1,
                        font_size: None,
                        extra: serde_json::Map::new(),
                    }),
                },
                BoardNode {
                    id: "n_chat".to_owned(),
                    node_type: NodeType::Chat,
                    position: NodePosition { x: 500.0, y: 50.0 },
                    width: Some(420.0),
                    height: Some(300.0),
                    parent_id: None,
                    style: None,
                    data: NodeData::Chat(ChatNodeData {
                        title: Some("Grok Analysis".to_owned()),
                        chat_mode: ChatMode::Chat,
                        context_mode: ContextMode::Smart,
                        is_streaming: false,
                        provider_id: Some("xai".to_owned()),
                        model_id: Some("grok-4.7".to_owned()),
                        reasoning_effort: None,
                        branch_from_message_id: None,
                        prior_mode: None,
                        mode_switched: None,
                        workspace_grant: None,
                        font_size: None,
                        messages: vec![
                            ChatMessage {
                                id: "m1".to_owned(),
                                role: MessageRole::User,
                                parts: vec![MessagePart::Text {
                                    text: "Summarize".to_owned(),
                                }],
                                created_at: 1,
                                is_streaming: false,
                                parent_message_id: None,
                            },
                            ChatMessage {
                                id: "m2".to_owned(),
                                role: MessageRole::Assistant,
                                parts: vec![
                                    MessagePart::Reasoning {
                                        text: "Hidden chain".to_owned(),
                                    },
                                    MessagePart::Text {
                                        text: "Clean answer".to_owned(),
                                    },
                                ],
                                created_at: 2,
                                is_streaming: false,
                                parent_message_id: Some("m1".to_owned()),
                            },
                        ],
                        extra: serde_json::Map::new(),
                    }),
                },
                BoardNode {
                    id: "n_web".to_owned(),
                    node_type: NodeType::Webpage,
                    position: NodePosition { x: 100.0, y: 320.0 },
                    width: Some(300.0),
                    height: Some(180.0),
                    parent_id: None,
                    style: None,
                    data: NodeData::Webpage(WebpageNodeData {
                        url: "https://jsoncanvas.org/spec/1.0/".to_owned(),
                        title: Some("JSON Canvas".to_owned()),
                        excerpt: None,
                        markdown: None,
                        font_size: None,
                        extra: serde_json::Map::new(),
                    }),
                },
                BoardNode {
                    id: "n_group".to_owned(),
                    node_type: NodeType::Group,
                    position: NodePosition { x: 0.0, y: 0.0 },
                    width: Some(900.0),
                    height: Some(600.0),
                    parent_id: None,
                    style: None,
                    data: NodeData::Group(GroupNodeData {
                        title: "Cluster A".to_owned(),
                        extra: serde_json::Map::new(),
                    }),
                },
            ],
            edges: vec![BoardEdge {
                id: "e1".to_owned(),
                source: "n_note".to_owned(),
                target: "n_chat".to_owned(),
                source_handle: Some("right".to_owned()),
                target_handle: Some("left".to_owned()),
                label: Some("feeds".to_owned()),
            }],
        }
    }

    #[test]
    fn export_and_import_roundtrip_preserves_structure_and_z_order() {
        let board = sample_board();
        let (json, redacted) = export_json_canvas_json(&board).expect("export");
        assert_eq!(redacted, 0);
        assert!(!json.contains("Hidden chain"));
        assert!(json.contains("Clean answer"));
        assert!(json.contains("https://jsoncanvas.org/spec/1.0/"));

        let parsed: JsonCanvas = serde_json::from_str(&json).expect("valid json canvas");
        assert!(matches!(parsed.nodes[0], JsonCanvasNode::Group { .. }));
        assert_eq!(parsed.nodes.len(), 4);
        assert_eq!(parsed.edges.len(), 1);
        assert_eq!(parsed.edges[0].from_side.as_deref(), Some("right"));
        assert_eq!(parsed.edges[0].to_side.as_deref(), Some("left"));
        assert_eq!(parsed.edges[0].label.as_deref(), Some("feeds"));

        let imported = import_json_canvas(&json, "Roundtrip").expect("import");
        assert_eq!(imported.name, "Roundtrip");
        assert_eq!(imported.nodes.len(), 4);
        assert_eq!(imported.edges.len(), 1);
        assert_eq!(imported.edges[0].source, "n_note");
        assert_eq!(imported.edges[0].target, "n_chat");
    }

    #[test]
    fn export_redacts_provider_secrets_in_canvas_nodes() {
        let xai = format!("xai-{}", "a1B2".repeat(7));
        let anthropic = format!("sk-ant-api03-{}", "c3D4".repeat(7));
        let mut board = sample_board();
        board.nodes[0].data = NodeData::Note(NoteNodeData {
            markdown: format!("Keys: {xai} and {anthropic}"),
            size: NoteSize::Portrait,
            version: 1,
            font_size: None,
            extra: serde_json::Map::new(),
        });

        let (json, count) = export_json_canvas_json(&board).expect("export");
        assert_eq!(count, 2);
        assert!(!json.contains(&xai));
        assert!(!json.contains(&anthropic));
        assert!(json.contains("[redacted]"));
    }

    #[test]
    fn import_sanitizes_unsafe_link_schemes_and_dangling_edges() {
        let raw = r#"{
            "nodes": [
                {"id": "ok", "type": "text", "x": 0, "y": 0, "width": 300, "height": 200, "text": "Hello"},
                {"id": "bad", "type": "link", "x": 10, "y": 10, "width": 200, "height": 100, "url": "javascript:alert(1)"}
            ],
            "edges": [
                {"id": "e_good", "fromNode": "ok", "toNode": "bad"},
                {"id": "e_dangling", "fromNode": "ok", "toNode": "missing"}
            ]
        }"#;
        let board = import_json_canvas(raw, "").expect("import");
        assert_eq!(board.name, "Imported Canvas");
        assert_eq!(board.nodes.len(), 2);
        assert_eq!(board.edges.len(), 1);
        assert_eq!(board.edges[0].id, "e_good");
        match &board.nodes[1].data {
            NodeData::Note(note) => assert!(note.markdown.contains("[blocked link]")),
            other => panic!("expected unsafe link to downgrade to Note, got {other:?}"),
        }
    }
}
