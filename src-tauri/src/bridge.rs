use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use branchspace_core::board_mcp::{BoardSession, BoardToolExecutor};
use branchspace_core::context::render_board_context_md;
use branchspace_core::error::CoreError;
use branchspace_core::models::{
    BoardDocument, BoardEdge, BridgeRequest, BridgeResult, ChatMode, ChatNodeData, ContextMode,
    GroupNodeData, ImageGenState, ImageNodeData, NodeData, NodePosition, NodeType, NoteNodeData,
    NoteSize, ToolStatus,
};
use branchspace_core::storage::StorageManager;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

use crate::state::{lock, new_id};

pub const BOARD_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
pub const NOTE_EDIT_TIMEOUT: Duration = Duration::from_secs(30);
pub const MODE_SWITCH_TIMEOUT: Duration = Duration::from_secs(10);
pub const SUBAGENT_TIMEOUT: Duration = Duration::from_secs(300);

type PendingSender = oneshot::Sender<Result<BridgeResult, CoreError>>;

pub struct BridgeHub {
    pending: Mutex<HashMap<String, PendingSender>>,
    storage: Arc<StorageManager>,
    app: Mutex<Option<AppHandle>>,
    active_subagents: Arc<AtomicUsize>,
}

pub(crate) struct SubagentPermit {
    active: Arc<AtomicUsize>,
}

impl Drop for SubagentPermit {
    fn drop(&mut self) {
        self.active.fetch_sub(1, Ordering::AcqRel);
    }
}

pub(crate) fn admit_subagent(
    active: &Arc<AtomicUsize>,
    session_depth: u32,
) -> Result<(u32, SubagentPermit), CoreError> {
    let next_depth = session_depth.saturating_add(1);
    if next_depth > 2 {
        return Err(CoreError::InvalidId);
    }
    let mut current = active.load(Ordering::Acquire);
    loop {
        if current >= 4 {
            return Err(CoreError::InvalidId);
        }
        match active.compare_exchange(current, current + 1, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => {
                return Ok((
                    next_depth,
                    SubagentPermit {
                        active: Arc::clone(active),
                    },
                ));
            }
            Err(observed) => current = observed,
        }
    }
}

impl BridgeHub {
    pub fn new(storage: Arc<StorageManager>) -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            storage,
            app: Mutex::new(None),
            active_subagents: Arc::new(AtomicUsize::new(0)),
        }
    }

    pub fn bind_app(&self, app: AppHandle) {
        *lock(&self.app) = Some(app);
    }

    pub async fn request(
        &self,
        app: &AppHandle,
        payload: BridgeRequest,
        timeout: Duration,
    ) -> Result<BridgeResult, CoreError> {
        self.dispatch(payload, timeout, |payload| {
            app.emit_to("main", "bridge://request", payload)
                .map_err(|_| CoreError::BridgeUnavailable)
        })
        .await
    }

    pub fn respond(&self, result: BridgeResult) -> Result<(), CoreError> {
        let sender = lock(&self.pending).remove(&result.request_id);
        let Some(sender) = sender else {
            return Err(CoreError::BridgeUnavailable);
        };
        sender
            .send(Ok(result))
            .map_err(|_| CoreError::BridgeUnavailable)
    }

    pub fn fail_all_pending(&self) -> CoreError {
        let pending = std::mem::take(&mut *lock(&self.pending));
        for (_, sender) in pending {
            let _ = sender.send(Err(CoreError::BridgeUnavailable));
        }
        CoreError::BridgeUnavailable
    }

    pub fn timeout_for(request: &BridgeRequest) -> Duration {
        match request {
            BridgeRequest::BoardWrite { .. } => BOARD_WRITE_TIMEOUT,
            BridgeRequest::NoteEdit { .. } => NOTE_EDIT_TIMEOUT,
            BridgeRequest::ModeSwitch { .. } => MODE_SWITCH_TIMEOUT,
            BridgeRequest::Subagent { .. } => SUBAGENT_TIMEOUT,
        }
    }

    async fn dispatch<F>(
        &self,
        payload: BridgeRequest,
        timeout: Duration,
        emit: F,
    ) -> Result<BridgeResult, CoreError>
    where
        F: FnOnce(&BridgeRequest) -> Result<(), CoreError>,
    {
        let id = request_id(&payload).to_owned();
        let (sender, receiver) = oneshot::channel();
        lock(&self.pending).insert(id.clone(), sender);
        if let Err(error) = emit(&payload) {
            lock(&self.pending).remove(&id);
            return Err(error);
        }
        match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(error))) => Err(error),
            Ok(Err(_)) | Err(_) => {
                lock(&self.pending).remove(&id);
                Err(CoreError::BridgeUnavailable)
            }
        }
    }

    async fn execute_tool(
        &self,
        session: &BoardSession,
        tool: &str,
        input: Value,
    ) -> Result<Value, CoreError> {
        match tool {
            "board_list_notes" => self.list_notes(session).await,
            "board_read_note" => self.read_note(session, &input).await,
            "board_read_node_context" => self.read_context(session, &input).await,
            "board_patch_note" => self.patch_note(session, input).await,
            "board_switch_mode" => self.switch_mode(session, input).await,
            "board_spawn_subagent" => self.spawn_subagent(session, input).await,
            "board_create_node"
            | "board_connect_nodes"
            | "board_update_node"
            | "board_generate_image" => self.mutate_and_write(session, tool, input).await,
            _ => Err(CoreError::InvalidId),
        }
    }

    async fn list_notes(&self, session: &BoardSession) -> Result<Value, CoreError> {
        let document = self.storage.load_board(&session.board_id).await?;
        let notes: Vec<Value> = document
            .nodes
            .iter()
            .filter_map(|node| match &node.data {
                NodeData::Note(note) => Some(json!({
                    "nodeId": node.id,
                    "markdown": note.markdown,
                })),
                _ => None,
            })
            .collect();
        Ok(json!({ "notes": notes }))
    }

    async fn read_note(&self, session: &BoardSession, input: &Value) -> Result<Value, CoreError> {
        let node_id = string_field(input, "nodeId", "node_id").ok_or(CoreError::InvalidId)?;
        let document = self.storage.load_board(&session.board_id).await?;
        let markdown = document
            .nodes
            .iter()
            .find(|node| node.id == node_id)
            .and_then(|node| match &node.data {
                NodeData::Note(note) => Some(note.markdown.clone()),
                _ => None,
            })
            .ok_or(CoreError::InvalidId)?;
        Ok(json!({ "nodeId": node_id, "markdown": markdown }))
    }

    async fn read_context(
        &self,
        session: &BoardSession,
        input: &Value,
    ) -> Result<Value, CoreError> {
        let document = self.storage.load_board(&session.board_id).await?;
        let node_id = string_field(input, "nodeId", "node_id")
            .unwrap_or_else(|| session.chat_node_id.clone());
        let page_bodies = crate::page_bridge::page_bodies(&document, self.storage.data_root());
        let rendered = render_board_context_md(&document, &page_bodies);
        Ok(json!({
            "nodeId": node_id,
            "context": rendered,
        }))
    }

    async fn patch_note(&self, session: &BoardSession, input: Value) -> Result<Value, CoreError> {
        let document = self.storage.load_board(&session.board_id).await?;
        let node_id = string_field(&input, "nodeId", "node_id")
            .unwrap_or_else(|| session.chat_node_id.clone());
        let markdown = input
            .get("markdown")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_owned();
        let payload = BridgeRequest::NoteEdit {
            request_id: new_id(),
            board_id: session.board_id.clone(),
            node_id: node_id.clone(),
            markdown: markdown.clone(),
            base_revision: document.revision,
        };
        self.request_bound(
            &session.board_id,
            payload,
            StoredMutation::Note { node_id, markdown },
        )
        .await
    }

    async fn switch_mode(&self, session: &BoardSession, input: Value) -> Result<Value, CoreError> {
        let mode = input
            .get("mode")
            .cloned()
            .and_then(|value| serde_json::from_value::<ChatMode>(value).ok())
            .unwrap_or(ChatMode::Agent);
        let node_id = string_field(&input, "nodeId", "node_id")
            .unwrap_or_else(|| session.chat_node_id.clone());
        let payload = BridgeRequest::ModeSwitch {
            request_id: new_id(),
            board_id: session.board_id.clone(),
            node_id: node_id.clone(),
            mode,
        };
        self.request_bound(
            &session.board_id,
            payload,
            StoredMutation::Mode { node_id, mode },
        )
        .await
    }

    async fn spawn_subagent(
        &self,
        session: &BoardSession,
        input: Value,
    ) -> Result<Value, CoreError> {
        let (next_depth, _permit) = admit_subagent(&self.active_subagents, session.subagent_depth)?;
        let prompt = input
            .get("prompt")
            .and_then(|value| value.as_str())
            .unwrap_or("")
            .to_owned();
        let payload = BridgeRequest::Subagent {
            request_id: new_id(),
            board_id: session.board_id.clone(),
            parent_node_id: session.chat_node_id.clone(),
            prompt,
            depth: next_depth,
        };
        let result = self.request_result(payload).await?;
        if !result.ok {
            return Err(CoreError::IoError);
        }
        Ok(json!({ "ok": result.ok, "revision": result.revision, "output": result.output }))
    }

    async fn mutate_and_write(
        &self,
        session: &BoardSession,
        tool: &str,
        input: Value,
    ) -> Result<Value, CoreError> {
        let mut document = self.storage.load_board(&session.board_id).await?;
        let base_revision = document.revision;
        let reader_cache_node = reader_cache_replacement_node(&document, tool, &input);
        apply_board_tool(&mut document, tool, &input)?;
        let payload = BridgeRequest::BoardWrite {
            request_id: new_id(),
            board_id: session.board_id.clone(),
            base_revision,
            document: document.clone(),
        };
        let result = self
            .request_bound(
                &session.board_id,
                payload,
                StoredMutation::Tool {
                    name: tool.to_owned(),
                    input,
                },
            )
            .await?;
        if self
            .storage
            .load_board(&session.board_id)
            .await
            .ok()
            .is_some_and(|current| current.revision == base_revision)
        {
            let _ = self.storage.save_board(base_revision, document).await;
        }
        if let Some(node_id) = reader_cache_node {
            let _ = self
                .storage
                .clear_processed_markdown(&session.board_id, &node_id);
        }
        Ok(result)
    }

    async fn request_result(&self, payload: BridgeRequest) -> Result<BridgeResult, CoreError> {
        let timeout = Self::timeout_for(&payload);
        let app = lock(&self.app).clone();
        if let Some(app) = app {
            self.request(&app, payload, timeout).await
        } else if cfg!(test) {
            self.dispatch(payload, timeout, |_| Ok(())).await
        } else {
            Err(CoreError::BridgeUnavailable)
        }
    }

    async fn request_bound(
        &self,
        board_id: &str,
        payload: BridgeRequest,
        mutation: StoredMutation,
    ) -> Result<Value, CoreError> {
        let result = self.request_result(payload).await?;
        if result.ok {
            return Ok(json!({ "ok": true, "revision": result.revision }));
        }
        let conflict = result
            .error
            .as_ref()
            .is_some_and(|error| error.code == "revisionConflict");
        if !conflict {
            return Err(CoreError::IoError);
        }
        let mut last_conflict = CoreError::RevisionConflict {
            expected: 0,
            actual: 0,
        };
        for _attempt in 0..3 {
            let mut latest = self.storage.load_board(board_id).await?;
            apply_stored_mutation(&mut latest, &mutation)?;
            match self.storage.save_board(latest.revision, latest).await {
                Ok(saved) => return Ok(json!({ "ok": true, "revision": saved.revision })),
                Err(error @ CoreError::RevisionConflict { .. }) => last_conflict = error,
                Err(error) => return Err(error),
            }
        }
        Err(last_conflict)
    }
}

enum StoredMutation {
    Tool { name: String, input: Value },
    Note { node_id: String, markdown: String },
    Mode { node_id: String, mode: ChatMode },
}

fn apply_stored_mutation(
    document: &mut BoardDocument,
    mutation: &StoredMutation,
) -> Result<(), CoreError> {
    match mutation {
        StoredMutation::Tool { name, input } => apply_board_tool(document, name, input),
        StoredMutation::Note { node_id, markdown } => {
            let node = document
                .nodes
                .iter_mut()
                .find(|node| node.id == *node_id)
                .ok_or(CoreError::InvalidId)?;
            match &mut node.data {
                NodeData::Note(note) => {
                    note.markdown = markdown.clone();
                    note.version = note.version.saturating_add(1);
                    Ok(())
                }
                _ => Err(CoreError::InvalidId),
            }
        }
        StoredMutation::Mode { node_id, mode } => {
            let node = document
                .nodes
                .iter_mut()
                .find(|node| node.id == *node_id)
                .ok_or(CoreError::InvalidId)?;
            match &mut node.data {
                NodeData::Chat(chat) => {
                    chat.prior_mode = Some(chat.chat_mode);
                    chat.mode_switched = Some(true);
                    chat.chat_mode = *mode;
                    Ok(())
                }
                _ => Err(CoreError::InvalidId),
            }
        }
    }
}

impl BoardToolExecutor for BridgeHub {
    fn execute<'a>(
        &'a self,
        session: &'a BoardSession,
        tool: &'a str,
        input: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, CoreError>> + Send + 'a>> {
        Box::pin(async move { self.execute_tool(session, tool, input).await })
    }
}

fn request_id(payload: &BridgeRequest) -> &str {
    match payload {
        BridgeRequest::BoardWrite { request_id, .. }
        | BridgeRequest::NoteEdit { request_id, .. }
        | BridgeRequest::ModeSwitch { request_id, .. }
        | BridgeRequest::Subagent { request_id, .. } => request_id,
    }
}

fn string_field(input: &Value, camel: &str, snake: &str) -> Option<String> {
    input
        .get(camel)
        .or_else(|| input.get(snake))
        .and_then(|value| value.as_str())
        .map(str::to_owned)
}

fn reader_cache_replacement_node(
    document: &BoardDocument,
    tool: &str,
    input: &Value,
) -> Option<String> {
    if tool != "board_update_node" {
        return None;
    }
    let node_id = string_field(input, "nodeId", "node_id")?;
    let data = serde_json::from_value::<NodeData>(input.get("data")?.clone()).ok()?;
    let next_storage = node_storage_name(&data);
    let current = document.nodes.iter().find(|node| node.id == node_id)?;
    let old_storage_name = node_storage_name(&current.data)?;
    let changed = match next_storage {
        Some(next_storage) => next_storage != old_storage_name,
        None => true,
    };
    changed.then_some(node_id)
}

fn node_storage_name(data: &NodeData) -> Option<&str> {
    match data {
        NodeData::Image(image) => image.storage_name.as_deref(),
        NodeData::Document(document) => document.meta.storage_name.as_deref(),
        _ => None,
    }
}

fn apply_board_tool(
    document: &mut BoardDocument,
    tool: &str,
    input: &Value,
) -> Result<(), CoreError> {
    match tool {
        "board_create_node" => {
            let node = node_from_tool(input)?;
            document.nodes.push(node);
            Ok(())
        }
        "board_connect_nodes" => {
            let source = string_field(input, "source", "source").ok_or(CoreError::InvalidId)?;
            let target = string_field(input, "target", "target").ok_or(CoreError::InvalidId)?;
            document.edges.push(BoardEdge {
                id: string_field(input, "id", "id").unwrap_or_else(new_id),
                source,
                target,
                source_handle: None,
                target_handle: None,
                label: None,
            });
            Ok(())
        }
        "board_update_node" => {
            let node_id = string_field(input, "nodeId", "node_id").ok_or(CoreError::InvalidId)?;
            let node = document
                .nodes
                .iter_mut()
                .find(|node| node.id == node_id)
                .ok_or(CoreError::InvalidId)?;
            if let Some(data) = input.get("data") {
                if let Ok(parsed) = serde_json::from_value::<NodeData>(data.clone()) {
                    node.data = parsed;
                }
            }
            if let Some(markdown) = input.get("markdown").and_then(|value| value.as_str()) {
                if let NodeData::Note(note) = &mut node.data {
                    note.markdown = markdown.to_owned();
                }
            }
            Ok(())
        }
        "board_generate_image" => {
            let node_id = string_field(input, "nodeId", "node_id").ok_or(CoreError::InvalidId)?;
            let prompt = input
                .get("prompt")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_owned();
            let node = document
                .nodes
                .iter_mut()
                .find(|node| node.id == node_id)
                .ok_or(CoreError::InvalidId)?;
            if let NodeData::Image(image) = &mut node.data {
                image.generation = Some(ImageGenState {
                    prompt,
                    aspect_ratio: input
                        .get("aspectRatio")
                        .and_then(|value| value.as_str())
                        .unwrap_or("1:1")
                        .to_owned(),
                    status: ToolStatus::Pending,
                    provider_id: None,
                    model_id: None,
                    storage_name: None,
                });
            }
            Ok(())
        }
        _ => Err(CoreError::InvalidId),
    }
}

fn node_from_tool(input: &Value) -> Result<branchspace_core::models::BoardNode, CoreError> {
    let kind = input
        .get("type")
        .or_else(|| input.get("nodeType"))
        .and_then(|value| value.as_str())
        .unwrap_or("note");
    let (node_type, data) = match kind {
        "chat" => (
            NodeType::Chat,
            NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: ContextMode::Smart,
                messages: Vec::new(),
                is_streaming: false,
                title: string_field(input, "title", "title"),
                provider_id: None,
                model_id: None,
                reasoning_effort: None,
                branch_from_message_id: None,
                prior_mode: None,
                mode_switched: None,
                workspace_grant: None,
                extra: serde_json::Map::new(),
            }),
        ),
        "image" => (
            NodeType::Image,
            NodeData::Image(ImageNodeData {
                alt: string_field(input, "title", "title"),
                storage_name: None,
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ),
        "group" => (
            NodeType::Group,
            NodeData::Group(GroupNodeData {
                title: string_field(input, "title", "title").unwrap_or_else(|| "Group".to_owned()),
                extra: serde_json::Map::new(),
            }),
        ),
        _ => (
            NodeType::Note,
            NodeData::Note(NoteNodeData {
                font_size: None,
                markdown: input
                    .get("markdown")
                    .and_then(|value| value.as_str())
                    .unwrap_or("")
                    .to_owned(),
                size: NoteSize::Portrait,
                version: 1,
                extra: serde_json::Map::new(),
            }),
        ),
    };
    Ok(branchspace_core::models::BoardNode {
        id: string_field(input, "id", "id").unwrap_or_else(new_id),
        node_type,
        position: NodePosition {
            x: input
                .get("x")
                .and_then(|value| value.as_f64())
                .unwrap_or(80.0),
            y: input
                .get("y")
                .and_then(|value| value.as_f64())
                .unwrap_or(80.0),
        },
        width: Some(340.0),
        height: Some(460.0),
        parent_id: None,
        style: None,
        data,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use branchspace_core::models::{BoardNode, ChatMode};
    use branchspace_core::storage::ProcessedReaderMetadata;

    fn temp_storage() -> Arc<StorageManager> {
        let root =
            std::env::temp_dir().join(format!("branchspace-bridge-{}", uuid::Uuid::new_v4()));
        let storage =
            StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work"))
                .expect("storage");
        Arc::new(storage)
    }

    fn mode_switch(id: &str) -> BridgeRequest {
        BridgeRequest::ModeSwitch {
            request_id: id.to_owned(),
            board_id: "board".to_owned(),
            node_id: "node".to_owned(),
            mode: ChatMode::Agent,
        }
    }

    #[test]
    fn bridge_timeouts_match_contract() {
        assert_eq!(BOARD_WRITE_TIMEOUT, Duration::from_secs(30));
        assert_eq!(NOTE_EDIT_TIMEOUT, Duration::from_secs(30));
        assert_eq!(MODE_SWITCH_TIMEOUT, Duration::from_secs(10));
        assert_eq!(SUBAGENT_TIMEOUT, Duration::from_secs(300));
        assert_eq!(
            BridgeHub::timeout_for(&mode_switch("id")),
            MODE_SWITCH_TIMEOUT
        );
    }

    #[tokio::test]
    async fn bridge_request_times_out_and_fail_all_pending_rejects() {
        let hub = BridgeHub::new(temp_storage());
        let error = hub
            .dispatch(
                mode_switch("timeout"),
                Duration::from_millis(40),
                |_| Ok(()),
            )
            .await;
        assert!(matches!(error, Err(CoreError::BridgeUnavailable)));
        assert!(lock(&hub.pending).is_empty());

        let hub = Arc::new(BridgeHub::new(temp_storage()));
        let waiting = Arc::clone(&hub);
        let task = tokio::spawn(async move {
            waiting
                .dispatch(mode_switch("reload"), Duration::from_secs(5), |_| Ok(()))
                .await
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(hub.fail_all_pending(), CoreError::BridgeUnavailable);
        let error = task.await.expect("join");
        assert!(matches!(error, Err(CoreError::BridgeUnavailable)));
    }

    #[tokio::test]
    async fn bridge_respond_completes_pending_request() {
        let hub = Arc::new(BridgeHub::new(temp_storage()));
        let waiting = Arc::clone(&hub);
        let task = tokio::spawn(async move {
            waiting
                .dispatch(mode_switch("ok"), Duration::from_secs(5), |_| Ok(()))
                .await
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        hub.respond(BridgeResult {
            request_id: "ok".to_owned(),
            ok: true,
            revision: Some(4),
            output: Some("done".to_owned()),
            error: None,
        })
        .expect("respond");
        let result = task.await.expect("join").expect("result");
        assert!(result.ok);
        assert_eq!(result.revision, Some(4));
    }

    fn session(depth: u32) -> BoardSession {
        BoardSession {
            board_id: "board".into(),
            chat_node_id: "chat".into(),
            turn_id: "turn".into(),
            chat_mode: ChatMode::Orchestrator,
            allowed_tools: Vec::new(),
            subagent_depth: depth,
            allow_permission_prompt: false,
        }
    }

    #[tokio::test]
    async fn subagent_depth_ignores_model_zero_and_caps_parallelism() {
        let hub = BridgeHub::new(temp_storage());
        let rejected = hub
            .spawn_subagent(&session(2), json!({"depth": 0, "prompt": "nested"}))
            .await;
        assert!(matches!(rejected, Err(CoreError::InvalidId)));
        let active = Arc::new(AtomicUsize::new(0));
        let mut permits = Vec::new();
        for _ in 0..4 {
            let (depth, permit) = admit_subagent(&active, 0).expect("slot");
            assert_eq!(depth, 1);
            permits.push(permit);
        }
        assert!(matches!(
            admit_subagent(&active, 0),
            Err(CoreError::InvalidId)
        ));
        drop(permits);
        let (depth, permit) = admit_subagent(&active, 1).expect("after release");
        assert_eq!(depth, 2);
        drop(permit);
        assert_eq!(active.load(Ordering::Acquire), 0);
        let _ = hub;
    }

    #[tokio::test]
    async fn revision_conflict_commits_on_latest_storage_revision() {
        let storage = temp_storage();
        let created = storage.create_board("Board", None).expect("board");
        let hub = Arc::new(BridgeHub::new(Arc::clone(&storage)));
        let board_id = created.id.clone();
        let waiting = Arc::clone(&hub);
        let task_board = board_id.clone();
        let task = tokio::spawn(async move {
            let session = BoardSession {
                board_id: task_board,
                chat_node_id: "chat".into(),
                turn_id: "turn".into(),
                chat_mode: ChatMode::Agent,
                allowed_tools: Vec::new(),
                subagent_depth: 0,
                allow_permission_prompt: false,
            };
            waiting
                .mutate_and_write(
                    &session,
                    "board_create_node",
                    json!({"type": "note", "id": "made-note", "markdown": "from-agent"}),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !lock(&hub.pending).is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("bridge request");
        let mut current = storage.load_board(&board_id).await.expect("load");
        current.name = "newer".into();
        let bumped = storage
            .save_board(current.revision, current)
            .await
            .expect("bump");
        let request_id = lock(&hub.pending).keys().next().cloned().expect("id");
        hub.respond(BridgeResult {
            request_id,
            ok: false,
            revision: None,
            output: None,
            error: Some(
                CoreError::RevisionConflict {
                    expected: bumped.revision,
                    actual: bumped.revision.saturating_sub(1),
                }
                .payload(),
            ),
        })
        .expect("respond");
        let value = task.await.expect("join").expect("fallback");
        assert_eq!(value["ok"], json!(true));
        let loaded = storage.load_board(&board_id).await.expect("saved");
        assert_eq!(loaded.name, "newer");
        assert!(loaded.revision > bumped.revision);
        assert_eq!(value["revision"], json!(loaded.revision));
        assert!(loaded.nodes.iter().any(|node| node.id == "made-note"));
    }

    #[tokio::test]
    async fn board_update_node_clears_replaced_image_reader_cache() {
        let storage = temp_storage();
        let mut board = storage.create_board("Board", None).expect("board");
        board.nodes.push(BoardNode {
            id: "image".to_owned(),
            node_type: NodeType::Image,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Image(ImageNodeData {
                alt: Some("old image".to_owned()),
                storage_name: Some("old.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        });
        let saved = storage.save_board(0, board).await.expect("save");
        storage
            .save_processed_markdown(&saved.id, "image", "old reader text")
            .expect("markdown");
        storage
            .save_processed_reader_metadata(
                &saved.id,
                "image",
                &ProcessedReaderMetadata {
                    storage_name: "old.png".to_owned(),
                    reader_mode: "os-ocr".to_owned(),
                    provider_id: None,
                    model_id: None,
                },
            )
            .expect("metadata");

        let hub = Arc::new(BridgeHub::new(Arc::clone(&storage)));
        let waiting = Arc::clone(&hub);
        let board_id = saved.id.clone();
        let task = tokio::spawn(async move {
            let session = BoardSession {
                board_id,
                chat_node_id: "chat".into(),
                turn_id: "turn".into(),
                chat_mode: ChatMode::Agent,
                allowed_tools: Vec::new(),
                subagent_depth: 0,
                allow_permission_prompt: false,
            };
            waiting
                .mutate_and_write(
                    &session,
                    "board_update_node",
                    json!({
                        "nodeId": "image",
                        "data": {"kind": "image", "alt": "new image", "storageName": "new.png"}
                    }),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !lock(&hub.pending).is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("bridge request");
        let request_id = lock(&hub.pending).keys().next().cloned().expect("id");
        hub.respond(BridgeResult {
            request_id,
            ok: true,
            revision: Some(saved.revision),
            output: None,
            error: None,
        })
        .expect("respond");

        task.await.expect("join").expect("updated");
        assert!(storage
            .read_node_document_text(&saved.id, "image")
            .is_err());
        assert_eq!(
            storage
                .read_processed_reader_metadata(&saved.id, "image")
                .expect("metadata"),
            None
        );
    }

    #[tokio::test]
    async fn board_update_node_keeps_reader_cache_when_only_alt_changes() {
        let storage = temp_storage();
        let mut board = storage.create_board("Board", None).expect("board");
        board.nodes.push(BoardNode {
            id: "image".to_owned(),
            node_type: NodeType::Image,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Image(ImageNodeData {
                alt: Some("old image".to_owned()),
                storage_name: Some("old.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        });
        let saved = storage.save_board(0, board).await.expect("save");
        storage
            .save_processed_markdown(&saved.id, "image", "old reader text")
            .expect("markdown");
        storage
            .save_processed_reader_metadata(
                &saved.id,
                "image",
                &ProcessedReaderMetadata {
                    storage_name: "old.png".to_owned(),
                    reader_mode: "os-ocr".to_owned(),
                    provider_id: None,
                    model_id: None,
                },
            )
            .expect("metadata");

        let hub = Arc::new(BridgeHub::new(Arc::clone(&storage)));
        let waiting = Arc::clone(&hub);
        let board_id = saved.id.clone();
        let task = tokio::spawn(async move {
            let session = BoardSession {
                board_id,
                chat_node_id: "chat".into(),
                turn_id: "turn".into(),
                chat_mode: ChatMode::Agent,
                allowed_tools: Vec::new(),
                subagent_depth: 0,
                allow_permission_prompt: false,
            };
            waiting
                .mutate_and_write(
                    &session,
                    "board_update_node",
                    json!({
                        "nodeId": "image",
                        "data": {"kind": "image", "alt": "new alt", "storageName": "old.png"}
                    }),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !lock(&hub.pending).is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("bridge request");
        let request_id = lock(&hub.pending).keys().next().cloned().expect("id");
        hub.respond(BridgeResult {
            request_id,
            ok: true,
            revision: Some(saved.revision),
            output: None,
            error: None,
        })
        .expect("respond");

        task.await.expect("join").expect("updated");
        assert_eq!(
            storage
                .read_node_document_text(&saved.id, "image")
                .expect("markdown"),
            "old reader text"
        );
        assert!(storage
            .read_processed_reader_metadata(&saved.id, "image")
            .expect("metadata")
            .is_some());
    }
}
