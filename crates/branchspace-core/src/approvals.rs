use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tokio::sync::{broadcast, oneshot};

use crate::error::CoreError;
use crate::models::{ApprovalDecision, ToolApprovalRequest};
use crate::security::jcs_sha256;

const SESSION_ALLOW_SERVERS: &[&str] = &["branchspace_board", "claude-code", "codex"];

const SESSION_ALLOW_TOOLS: &[&str] = &[
    "board_list_notes",
    "board_read_note",
    "board_read_node_context",
    "read",
    "glob",
    "grep",
    "ls",
    "todoread",
    "list_dir",
    "search_files",
];

#[derive(Debug, Clone, PartialEq)]
pub struct PendingApprovalEntry {
    pub request: ToolApprovalRequest,
    pub board_id: Option<String>,
    pub node_id: Option<String>,
}

struct PendingSlot {
    request: ToolApprovalRequest,
    board_id: Option<String>,
    node_id: Option<String>,
    sender: oneshot::Sender<ApprovalDecision>,
}

struct RegistryState {
    pending: HashMap<String, PendingSlot>,
    order: Vec<String>,
    session_allows: HashSet<(String, String, String)>,
}

#[derive(Clone)]
pub struct ApprovalRegistry {
    inner: Arc<Mutex<RegistryState>>,
    events: broadcast::Sender<()>,
}

impl Default for ApprovalRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl ApprovalRegistry {
    pub fn new() -> Self {
        let (events, _) = broadcast::channel(64);
        Self {
            inner: Arc::new(Mutex::new(RegistryState {
                pending: HashMap::new(),
                order: Vec::new(),
                session_allows: HashSet::new(),
            })),
            events,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<()> {
        self.events.subscribe()
    }

    pub fn request_approval(
        &self,
        turn_id: &str,
        server_id: &str,
        tool_name: &str,
        input: Value,
        node_id: Option<String>,
        board_id: Option<String>,
    ) -> (ToolApprovalRequest, oneshot::Receiver<ApprovalDecision>) {
        let approval_id = uuid::Uuid::new_v4().to_string();
        let payload = json!({
            "approval_id": approval_id,
            "turn_id": turn_id,
            "server_id": server_id,
            "tool_name": tool_name,
            "input": input,
        });
        let input_sha256 = jcs_sha256(&payload).unwrap_or_default();
        let byte_len = serde_json::to_vec(&input)
            .map(|bytes| bytes.len())
            .unwrap_or(0);
        let request = ToolApprovalRequest {
            approval_id: approval_id.clone(),
            turn_id: turn_id.to_owned(),
            server_id: server_id.to_owned(),
            tool_name: tool_name.to_owned(),
            input,
            input_sha256,
            byte_len,
        };
        let (sender, receiver) = oneshot::channel();
        let session_key = (
            turn_id.to_owned(),
            server_id.to_owned(),
            tool_name.to_owned(),
        );
        let granted = self.with_state(|state| {
            state.session_allows.contains(&session_key)
                && !is_session_allow_forbidden(server_id, tool_name)
        });
        if granted {
            let _ = sender.send(ApprovalDecision::Accept);
            return (request, receiver);
        }
        self.with_state(|state| {
            state.order.push(approval_id);
            state.pending.insert(
                request.approval_id.clone(),
                PendingSlot {
                    request: request.clone(),
                    board_id,
                    node_id,
                    sender,
                },
            );
        });
        let _ = self.events.send(());
        (request, receiver)
    }

    pub fn list_pending(&self) -> Vec<PendingApprovalEntry> {
        self.with_state(|state| {
            state
                .order
                .iter()
                .filter_map(|id| state.pending.get(id))
                .map(|slot| PendingApprovalEntry {
                    request: slot.request.clone(),
                    board_id: slot.board_id.clone(),
                    node_id: slot.node_id.clone(),
                })
                .collect()
        })
    }

    pub fn resolve(
        &self,
        approval_id: &str,
        decision: ApprovalDecision,
        input_sha256: &str,
    ) -> Result<(), CoreError> {
        let slot = self.with_state(|state| {
            state.order.retain(|id| id != approval_id);
            state.pending.remove(approval_id)
        });
        let Some(slot) = slot else {
            let _ = dummy_hash().as_bytes().ct_eq(input_sha256.as_bytes());
            return Err(CoreError::ApprovalMismatch);
        };
        let matches = slot
            .request
            .input_sha256
            .as_bytes()
            .ct_eq(input_sha256.as_bytes());
        if !bool::from(matches) {
            return Err(CoreError::ApprovalMismatch);
        }
        if decision == ApprovalDecision::AcceptForSession
            && is_session_allow_forbidden(&slot.request.server_id, &slot.request.tool_name)
        {
            return Err(CoreError::ApprovalMismatch);
        }
        if decision == ApprovalDecision::AcceptForSession {
            let key = (
                slot.request.turn_id.clone(),
                slot.request.server_id.clone(),
                slot.request.tool_name.clone(),
            );
            self.with_state(|state| {
                state.session_allows.insert(key);
            });
        }
        let _ = slot.sender.send(decision);
        let _ = self.events.send(());
        Ok(())
    }

    pub fn cancel_turn(&self, turn_id: &str) {
        let slots = self.with_state(|state| {
            let ids: Vec<String> = state
                .pending
                .iter()
                .filter(|(_, slot)| slot.request.turn_id == turn_id)
                .map(|(id, _)| id.clone())
                .collect();
            state.order.retain(|id| !ids.iter().any(|gone| gone == id));
            state.session_allows.retain(|(turn, _, _)| turn != turn_id);
            ids.into_iter()
                .filter_map(|id| state.pending.remove(&id))
                .collect::<Vec<_>>()
        });
        for slot in slots {
            let _ = slot.sender.send(ApprovalDecision::Cancel);
        }
        let _ = self.events.send(());
    }

    fn with_state<T>(&self, f: impl FnOnce(&mut RegistryState) -> T) -> T {
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        f(&mut guard)
    }
}

pub fn is_session_allow_permitted(server_id: &str, tool_name: &str) -> bool {
    let server = server_id.to_ascii_lowercase();
    let tool = tool_name.to_ascii_lowercase();
    SESSION_ALLOW_SERVERS.contains(&server.as_str()) && SESSION_ALLOW_TOOLS.contains(&tool.as_str())
}

pub fn is_session_allow_forbidden(server_id: &str, tool_name: &str) -> bool {
    !is_session_allow_permitted(server_id, tool_name)
}

fn dummy_hash() -> String {
    "0".repeat(64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn hash_for(
        approval_id: &str,
        turn_id: &str,
        server_id: &str,
        tool_name: &str,
        input: &Value,
    ) -> String {
        jcs_sha256(&json!({
            "approval_id": approval_id,
            "turn_id": turn_id,
            "server_id": server_id,
            "tool_name": tool_name,
            "input": input,
        }))
        .expect("jcs")
    }

    #[test]
    fn jcs_approval_is_single_use_and_rejects_toctou() {
        let registry = ApprovalRegistry::new();
        let input = json!({"z": 1, "cmd": "ls", "a": true});
        let (request, mut receiver) = registry.request_approval(
            "turn-1",
            "local",
            "board_list_notes",
            input.clone(),
            Some("node".into()),
            Some("board".into()),
        );
        assert_eq!(
            request.input_sha256,
            hash_for(
                &request.approval_id,
                "turn-1",
                "local",
                "board_list_notes",
                &input
            )
        );
        assert_eq!(
            request.byte_len,
            serde_json::to_vec(&input).expect("bytes").len()
        );
        let pending = registry.list_pending();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].board_id.as_deref(), Some("board"));
        assert_eq!(pending[0].node_id.as_deref(), Some("node"));
        assert_eq!(pending[0].request.input, input);

        let mutated = json!({"a": true, "cmd": "rm", "z": 1});
        let swapped = hash_for(
            &request.approval_id,
            "turn-1",
            "local",
            "board_list_notes",
            &mutated,
        );
        assert_ne!(swapped, request.input_sha256);
        assert_eq!(
            registry.resolve(&request.approval_id, ApprovalDecision::Accept, &swapped),
            Err(CoreError::ApprovalMismatch)
        );
        assert_eq!(
            registry.resolve(
                &request.approval_id,
                ApprovalDecision::Accept,
                &request.input_sha256
            ),
            Err(CoreError::ApprovalMismatch)
        );
        assert!(receiver.try_recv().is_err());
        assert!(registry.list_pending().is_empty());

        let (again, mut receiver) =
            registry.request_approval("turn-1", "local", "board_list_notes", input, None, None);
        registry
            .resolve(
                &again.approval_id,
                ApprovalDecision::Accept,
                &again.input_sha256,
            )
            .expect("accept");
        assert_eq!(
            receiver.try_recv().expect("decision"),
            ApprovalDecision::Accept
        );
        assert_eq!(
            registry.resolve(
                &again.approval_id,
                ApprovalDecision::Accept,
                &again.input_sha256
            ),
            Err(CoreError::ApprovalMismatch)
        );
    }

    #[test]
    fn session_allow_is_forbidden_for_exec_and_isolated_by_turn() {
        let registry = ApprovalRegistry::new();
        let (shell, mut shell_rx) = registry.request_approval(
            "turn-parent",
            "workspace",
            "bash",
            json!({"cmd": "ls"}),
            None,
            None,
        );
        assert!(is_session_allow_forbidden("workspace", "bash"));
        assert!(is_session_allow_forbidden("shell", "board_list_notes"));
        assert!(is_session_allow_forbidden("net", "http_get"));
        assert!(is_session_allow_forbidden("files", "write_outside"));
        assert!(is_session_allow_forbidden("board", "board_list_notes"));
        assert!(!is_session_allow_forbidden(
            "branchspace_board",
            "board_list_notes"
        ));
        assert_eq!(
            registry.resolve(
                &shell.approval_id,
                ApprovalDecision::AcceptForSession,
                &shell.input_sha256
            ),
            Err(CoreError::ApprovalMismatch)
        );
        assert!(shell_rx.try_recv().is_err());
        let (shell_again, _) = registry.request_approval(
            "turn-parent",
            "workspace",
            "bash",
            json!({"cmd": "ls"}),
            None,
            None,
        );
        assert_eq!(registry.list_pending().len(), 1);
        assert_ne!(shell_again.approval_id, shell.approval_id);

        let (notes, mut notes_rx) = registry.request_approval(
            "turn-parent",
            "branchspace_board",
            "board_list_notes",
            json!({}),
            None,
            None,
        );
        registry
            .resolve(
                &notes.approval_id,
                ApprovalDecision::AcceptForSession,
                &notes.input_sha256,
            )
            .expect("session");
        assert_eq!(
            notes_rx.try_recv().expect("session decision"),
            ApprovalDecision::AcceptForSession
        );
        let (auto, mut auto_rx) = registry.request_approval(
            "turn-parent",
            "branchspace_board",
            "board_list_notes",
            json!({"page": 2}),
            None,
            None,
        );
        assert_eq!(auto_rx.try_recv().expect("auto"), ApprovalDecision::Accept);
        assert!(registry
            .list_pending()
            .iter()
            .all(|entry| entry.request.approval_id != auto.approval_id));

        let (_subagent, mut sub_rx) = registry.request_approval(
            "turn-child",
            "branchspace_board",
            "board_list_notes",
            json!({}),
            None,
            None,
        );
        assert!(sub_rx.try_recv().is_err());
        assert_eq!(registry.list_pending().len(), 2);

        registry.cancel_turn("turn-parent");
        assert!(registry
            .list_pending()
            .iter()
            .all(|entry| entry.request.turn_id != "turn-parent"));
        let (_after_cancel, mut after_rx) = registry.request_approval(
            "turn-parent",
            "branchspace_board",
            "board_list_notes",
            json!({}),
            None,
            None,
        );
        assert!(after_rx.try_recv().is_err());
        registry.cancel_turn("turn-parent");
        assert_eq!(
            after_rx.try_recv().expect("cancelled"),
            ApprovalDecision::Cancel
        );
        registry.cancel_turn("turn-child");
        assert_eq!(
            sub_rx.try_recv().expect("child cancel"),
            ApprovalDecision::Cancel
        );
        assert!(registry.list_pending().is_empty());
    }

    #[test]
    fn accept_for_session_is_allowlist_only() {
        let denied = [
            ("claude-code", "Write"),
            ("claude-code", "Edit"),
            ("claude-code", "MultiEdit"),
            ("claude-code", "NotebookEdit"),
            ("claude-code", "WebSearch"),
            ("claude-code", "Bash"),
            ("claude-code", "WebFetch"),
            ("claude-code", "Task"),
            ("branchspace_board", "board_patch_note"),
            ("branchspace_board", "board_create_node"),
            ("branchspace_board", "board_update_node"),
            ("branchspace_board", "board_connect_nodes"),
            ("branchspace_board", "board_spawn_subagent"),
            ("branchspace_board", "board_generate_image"),
            ("external-mcp", "read"),
            ("github", "search_files"),
        ];
        for (server, tool) in denied {
            assert!(is_session_allow_forbidden(server, tool), "{server}/{tool}");
            let registry = ApprovalRegistry::new();
            let (request, mut receiver) =
                registry.request_approval("turn", server, tool, json!({}), None, None);
            assert_eq!(
                registry.resolve(
                    &request.approval_id,
                    ApprovalDecision::AcceptForSession,
                    &request.input_sha256
                ),
                Err(CoreError::ApprovalMismatch)
            );
            assert!(receiver.try_recv().is_err());
        }
        let allowed = [
            ("claude-code", "Read"),
            ("codex", "Glob"),
            ("branchspace_board", "Grep"),
            ("claude-code", "board_read_note"),
        ];
        for (server, tool) in allowed {
            assert!(!is_session_allow_forbidden(server, tool), "{server}/{tool}");
            let registry = ApprovalRegistry::new();
            let (request, mut receiver) =
                registry.request_approval("turn", server, tool, json!({}), None, None);
            registry
                .resolve(
                    &request.approval_id,
                    ApprovalDecision::AcceptForSession,
                    &request.input_sha256,
                )
                .expect("session allow");
            assert_eq!(
                receiver.try_recv().expect("decision"),
                ApprovalDecision::AcceptForSession
            );
        }
    }
}
