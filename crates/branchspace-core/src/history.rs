use std::collections::HashMap;

use crate::models::{
    BoardDocument, BoardEdge, BoardNode, ChatMessage, HistoryEntry, HistoryEvent, NodeData,
};

pub fn compute_history_diff(
    prev: Option<&BoardDocument>,
    next: &BoardDocument,
    now_ms: i64,
) -> Vec<HistoryEntry> {
    let next_view = strip_streaming(next);
    let events = match prev {
        None => vec![HistoryEvent::Baseline {
            document: next_view,
        }],
        Some(prev) => {
            let prev_view = strip_streaming(prev);
            diff_documents(&prev_view, &next_view)
        }
    };
    events
        .into_iter()
        .map(|event| HistoryEntry {
            v: 1,
            t: now_ms,
            event,
        })
        .collect()
}

pub fn parse_history_jsonl_resilient(raw: &str) -> Vec<HistoryEntry> {
    let complete = if raw.ends_with('\n') {
        raw
    } else if let Some(index) = raw.rfind('\n') {
        &raw[..=index]
    } else {
        return Vec::new();
    };
    complete
        .lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() {
                None
            } else {
                serde_json::from_str::<HistoryEntry>(line).ok()
            }
        })
        .collect()
}

pub fn build_replay_snapshots(entries: &[HistoryEntry]) -> Vec<BoardDocument> {
    let mut snapshots = Vec::new();
    let mut current: Option<BoardDocument> = None;
    for entry in entries {
        match &entry.event {
            HistoryEvent::Baseline { document } => {
                current = Some(strip_streaming(document));
            }
            other => {
                if let Some(document) = current.as_mut() {
                    apply_history_event(document, other);
                    document.updated_at = entry.t;
                }
            }
        }
        if let Some(document) = &current {
            snapshots.push(document.clone());
        }
    }
    snapshots
}

pub fn apply_history_event(document: &mut BoardDocument, event: &HistoryEvent) {
    match event {
        HistoryEvent::Baseline { document: next } => {
            *document = strip_streaming(next);
        }
        HistoryEvent::NodeAdd { node } => {
            let mut node = node.clone();
            sanitize_node(&mut node);
            if let Some(existing) = document.nodes.iter_mut().find(|item| item.id == node.id) {
                *existing = node;
            } else {
                document.nodes.push(node);
            }
        }
        HistoryEvent::NodeRemove { node_id } => {
            document.nodes.retain(|node| node.id != *node_id);
        }
        HistoryEvent::NodeMove { node_id, position } => {
            if let Some(node) = document.nodes.iter_mut().find(|node| node.id == *node_id) {
                node.position = position.clone();
            }
        }
        HistoryEvent::NodeResize {
            node_id,
            width,
            height,
        } => {
            if let Some(node) = document.nodes.iter_mut().find(|node| node.id == *node_id) {
                node.width = Some(*width);
                node.height = Some(*height);
            }
        }
        HistoryEvent::NodeUpdate { node_id, data } => {
            if let Some(node) = document.nodes.iter_mut().find(|node| node.id == *node_id) {
                node.data = data.clone();
                sanitize_node(node);
            }
        }
        HistoryEvent::MessageAdd { node_id, message }
        | HistoryEvent::MessageUpdate { node_id, message } => {
            if message.is_streaming {
                return;
            }
            let Some(node) = document.nodes.iter_mut().find(|node| node.id == *node_id) else {
                return;
            };
            let NodeData::Chat(chat) = &mut node.data else {
                return;
            };
            if let Some(existing) = chat.messages.iter_mut().find(|item| item.id == message.id) {
                *existing = message.clone();
            } else {
                chat.messages.push(message.clone());
            }
        }
        HistoryEvent::MessageRemove {
            node_id,
            message_id,
        } => {
            let Some(node) = document.nodes.iter_mut().find(|node| node.id == *node_id) else {
                return;
            };
            let NodeData::Chat(chat) = &mut node.data else {
                return;
            };
            chat.messages.retain(|message| message.id != *message_id);
        }
        HistoryEvent::EdgeAdd { edge } => {
            if let Some(existing) = document.edges.iter_mut().find(|item| item.id == edge.id) {
                *existing = edge.clone();
            } else {
                document.edges.push(edge.clone());
            }
        }
        HistoryEvent::EdgeRemove { edge_id } => {
            document.edges.retain(|edge| edge.id != *edge_id);
        }
    }
}

fn diff_documents(prev: &BoardDocument, next: &BoardDocument) -> Vec<HistoryEvent> {
    let mut events = Vec::new();
    diff_nodes(&prev.nodes, &next.nodes, &mut events);
    diff_edges(&prev.edges, &next.edges, &mut events);
    events
}

fn diff_nodes(prev: &[BoardNode], next: &[BoardNode], events: &mut Vec<HistoryEvent>) {
    let prev_map: HashMap<&str, &BoardNode> =
        prev.iter().map(|node| (node.id.as_str(), node)).collect();
    let next_map: HashMap<&str, &BoardNode> =
        next.iter().map(|node| (node.id.as_str(), node)).collect();
    for node in prev {
        if !next_map.contains_key(node.id.as_str()) {
            events.push(HistoryEvent::NodeRemove {
                node_id: node.id.clone(),
            });
        }
    }
    for node in next {
        match prev_map.get(node.id.as_str()) {
            None => events.push(HistoryEvent::NodeAdd { node: node.clone() }),
            Some(old) => {
                if old.node_type != node.node_type || old.parent_id != node.parent_id {
                    events.push(HistoryEvent::NodeRemove {
                        node_id: old.id.clone(),
                    });
                    events.push(HistoryEvent::NodeAdd { node: node.clone() });
                    continue;
                }
                if old.position != node.position {
                    events.push(HistoryEvent::NodeMove {
                        node_id: node.id.clone(),
                        position: node.position.clone(),
                    });
                }
                if old.width != node.width || old.height != node.height {
                    if let (Some(width), Some(height)) = (node.width, node.height) {
                        events.push(HistoryEvent::NodeResize {
                            node_id: node.id.clone(),
                            width,
                            height,
                        });
                    }
                }
                if std::mem::discriminant(&old.data) != std::mem::discriminant(&node.data) {
                    events.push(HistoryEvent::NodeUpdate {
                        node_id: node.id.clone(),
                        data: node.data.clone(),
                    });
                    continue;
                }
                if let (NodeData::Chat(prev_chat), NodeData::Chat(next_chat)) =
                    (&old.data, &node.data)
                {
                    if data_signature(&old.data) != data_signature(&node.data) {
                        events.push(HistoryEvent::NodeUpdate {
                            node_id: node.id.clone(),
                            data: node_update_preserving_messages(&node.data, &prev_chat.messages),
                        });
                    }
                    diff_messages(&node.id, &prev_chat.messages, &next_chat.messages, events);
                } else if old.data != node.data {
                    events.push(HistoryEvent::NodeUpdate {
                        node_id: node.id.clone(),
                        data: node.data.clone(),
                    });
                }
            }
        }
    }
}

fn diff_edges(prev: &[BoardEdge], next: &[BoardEdge], events: &mut Vec<HistoryEvent>) {
    let prev_map: HashMap<&str, &BoardEdge> =
        prev.iter().map(|edge| (edge.id.as_str(), edge)).collect();
    let next_ids: HashMap<&str, ()> = next.iter().map(|edge| (edge.id.as_str(), ())).collect();
    for edge in prev {
        if !next_ids.contains_key(edge.id.as_str()) {
            events.push(HistoryEvent::EdgeRemove {
                edge_id: edge.id.clone(),
            });
        }
    }
    for edge in next {
        match prev_map.get(edge.id.as_str()) {
            None => events.push(HistoryEvent::EdgeAdd { edge: edge.clone() }),
            Some(old) if *old != edge => {
                events.push(HistoryEvent::EdgeRemove {
                    edge_id: edge.id.clone(),
                });
                events.push(HistoryEvent::EdgeAdd { edge: edge.clone() });
            }
            Some(_) => {}
        }
    }
}

fn diff_messages(
    node_id: &str,
    prev: &[ChatMessage],
    next: &[ChatMessage],
    events: &mut Vec<HistoryEvent>,
) {
    let prev_map: HashMap<&str, &ChatMessage> = prev
        .iter()
        .map(|message| (message.id.as_str(), message))
        .collect();
    let next_ids: HashMap<&str, ()> = next
        .iter()
        .map(|message| (message.id.as_str(), ()))
        .collect();
    for message in prev {
        if !next_ids.contains_key(message.id.as_str()) {
            events.push(HistoryEvent::MessageRemove {
                node_id: node_id.to_owned(),
                message_id: message.id.clone(),
            });
        }
    }
    for message in next {
        match prev_map.get(message.id.as_str()) {
            None => events.push(HistoryEvent::MessageAdd {
                node_id: node_id.to_owned(),
                message: message.clone(),
            }),
            Some(old) if *old != message => events.push(HistoryEvent::MessageUpdate {
                node_id: node_id.to_owned(),
                message: message.clone(),
            }),
            Some(_) => {}
        }
    }
}

fn data_signature(data: &NodeData) -> NodeData {
    match data {
        NodeData::Chat(chat) => {
            let mut chat = chat.clone();
            chat.messages.clear();
            chat.is_streaming = false;
            NodeData::Chat(chat)
        }
        other => other.clone(),
    }
}

fn node_update_preserving_messages(data: &NodeData, messages: &[ChatMessage]) -> NodeData {
    match data {
        NodeData::Chat(chat) => {
            let mut chat = chat.clone();
            chat.messages = messages.to_vec();
            chat.is_streaming = false;
            NodeData::Chat(chat)
        }
        other => other.clone(),
    }
}

fn strip_streaming(document: &BoardDocument) -> BoardDocument {
    let mut document = document.clone();
    for node in &mut document.nodes {
        sanitize_node(node);
    }
    document
}

fn sanitize_node(node: &mut BoardNode) {
    if let NodeData::Chat(chat) = &mut node.data {
        chat.messages.retain(|message| !message.is_streaming);
        chat.is_streaming = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        ChatMode, ChatNodeData, ContextMode, MessagePart, MessageRole, NodePosition, NodeType,
        ViewMode, Viewport,
    };

    fn document(nodes: Vec<BoardNode>) -> BoardDocument {
        BoardDocument {
            id: "board".to_owned(),
            name: "Board".to_owned(),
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
            updated_at: 1,
            nodes,
            edges: Vec::new(),
        }
    }

    fn chat_node(messages: Vec<ChatMessage>) -> BoardNode {
        let is_streaming = messages.iter().any(|message| message.is_streaming);
        BoardNode {
            id: "chat1".to_owned(),
            node_type: NodeType::Chat,
            position: NodePosition { x: 1.0, y: 2.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: ContextMode::Smart,
                messages,
                is_streaming,
                title: Some("Chat".to_owned()),
                provider_id: None,
                model_id: None,
                reasoning_effort: None,
                branch_from_message_id: None,
                prior_mode: None,
                mode_switched: None,
                workspace_grant: None,
                extra: serde_json::Map::new(),
            }),
        }
    }

    fn message(id: &str, text: &str, streaming: bool) -> ChatMessage {
        ChatMessage {
            id: id.to_owned(),
            role: MessageRole::Assistant,
            parts: vec![MessagePart::Text {
                text: text.to_owned(),
            }],
            created_at: 10,
            is_streaming: streaming,
            parent_message_id: None,
        }
    }

    #[test]
    fn streaming_messages_are_held_out_of_history() {
        let prev = document(vec![chat_node(vec![message("m1", "kept", false)])]);
        let next = document(vec![chat_node(vec![
            message("m1", "kept", false),
            message("m2", "partial token", true),
            message("m3", "done", false),
        ])]);
        let diff = compute_history_diff(Some(&prev), &next, 50);
        assert!(diff.iter().all(|entry| entry.v == 1 && entry.t == 50));
        assert_eq!(diff.len(), 1);
        match &diff[0].event {
            HistoryEvent::MessageAdd { message, .. } => {
                assert_eq!(message.id, "m3");
                assert!(!message.is_streaming);
            }
            other => panic!("unexpected {other:?}"),
        }
        let streaming_only = document(vec![chat_node(vec![
            message("m1", "kept", false),
            message("m2", "partial token", true),
        ])]);
        assert!(compute_history_diff(Some(&prev), &streaming_only, 50).is_empty());
    }

    #[test]
    fn torn_final_line_is_dropped_and_replay_rebuilds() {
        let base = document(vec![]);
        let with_node = document(vec![chat_node(vec![message("m1", "hello", false)])]);
        let entries = compute_history_diff(None, &base, 1);
        let mut more = compute_history_diff(Some(&base), &with_node, 2);
        let mut all = entries;
        all.append(&mut more);
        let mut raw = String::new();
        for entry in &all {
            raw.push_str(&serde_json::to_string(entry).unwrap());
            raw.push('\n');
        }
        raw.push_str("{\"v\":1,\"t\":3,\"event\":{\"op\":\"nodeAdd\"");
        let parsed = parse_history_jsonl_resilient(&raw);
        assert_eq!(parsed.len(), all.len());
        let garbage = format!(
            "{}\nnot-json\n{}\n",
            serde_json::to_string(&all[0]).unwrap(),
            serde_json::to_string(&all[0]).unwrap()
        );
        assert_eq!(parse_history_jsonl_resilient(&garbage).len(), 2);
        assert!(parse_history_jsonl_resilient("{\"v\":1").is_empty());
        let snapshots = build_replay_snapshots(&parsed);
        assert_eq!(snapshots.len(), parsed.len());
        assert!(snapshots[0].nodes.is_empty());
        assert_eq!(snapshots.last().unwrap().nodes.len(), 1);
        let replay_messages = match &snapshots.last().unwrap().nodes[0].data {
            NodeData::Chat(chat) => &chat.messages,
            _ => panic!("chat"),
        };
        assert_eq!(replay_messages.len(), 1);
        assert_eq!(replay_messages[0].id, "m1");
    }
}
