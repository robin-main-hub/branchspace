use std::collections::HashMap;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use cap_std::ambient_authority;
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, mpsc, oneshot};
use uuid::Uuid;

use crate::context::render_board_context_md;
use crate::error::CoreError;
use crate::history::{build_replay_snapshots, compute_history_diff, parse_history_jsonl_resilient};
use crate::models::{
    AppConfig, BoardDocument, ChatMessage, CliAgentStatus, EdgeStyle, FileGrantId, GesturePreset,
    HistoryEntry, HistoryEvent, LocalSkillInfo, McpServerConfig, ModelConfig, NavigationSettings,
    NodeData, PersonaPrompt, ProviderConfig, SyncConfig, SyncMode, ThemeMode, ViewMode, Viewport,
};
use crate::security::{validate_entity_id, validate_path_component};

pub const STREAMING_CHECKPOINT_INTERVAL: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BoardChangedEvent {
    pub board_id: String,
    pub revision: u32,
}

#[derive(Debug, Clone)]
pub struct NodeMessagePatch {
    pub node_id: String,
    pub message: ChatMessage,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImportedAsset {
    pub storage_name: String,
    pub mime: String,
    pub byte_len: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessedReaderMetadata {
    pub storage_name: String,
    pub reader_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StoragePaths {
    pub data_root: PathBuf,
    pub config_root: PathBuf,
    pub workspaces_root: PathBuf,
}

enum GrantTarget {
    File(PathBuf),
    Directory(PathBuf),
}

pub struct FileGrantStore {
    grants: Mutex<HashMap<String, GrantTarget>>,
}

impl FileGrantStore {
    pub fn new() -> Self {
        Self {
            grants: Mutex::new(HashMap::new()),
        }
    }

    pub fn issue_file(&self, path: PathBuf) -> Result<FileGrantId, CoreError> {
        let meta = std::fs::symlink_metadata(&path).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CoreError::PathViolation);
        }
        self.insert(GrantTarget::File(path))
    }

    pub fn issue_directory(&self, path: PathBuf) -> Result<FileGrantId, CoreError> {
        let meta = std::fs::symlink_metadata(&path).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CoreError::PathViolation);
        }
        self.insert(GrantTarget::Directory(path))
    }

    pub fn take_file(&self, id: &FileGrantId) -> Result<PathBuf, CoreError> {
        match self.take(id)? {
            GrantTarget::File(path) => Ok(path),
            GrantTarget::Directory(_) => Err(CoreError::PathViolation),
        }
    }

    pub fn take_directory(&self, id: &FileGrantId) -> Result<PathBuf, CoreError> {
        match self.take(id)? {
            GrantTarget::Directory(path) => Ok(path),
            GrantTarget::File(_) => Err(CoreError::PathViolation),
        }
    }

    fn insert(&self, target: GrantTarget) -> Result<FileGrantId, CoreError> {
        let id = Uuid::new_v4().to_string();
        self.grants
            .lock()
            .map_err(|_| CoreError::IoError)?
            .insert(id.clone(), target);
        Ok(FileGrantId(id))
    }

    fn take(&self, id: &FileGrantId) -> Result<GrantTarget, CoreError> {
        self.grants
            .lock()
            .map_err(|_| CoreError::IoError)?
            .remove(&id.0)
            .ok_or(CoreError::InvalidId)
    }
}

impl Default for FileGrantStore {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone)]
pub struct BoardActorHandle {
    tx: mpsc::Sender<ActorOp>,
    events: broadcast::Sender<BoardChangedEvent>,
}

impl BoardActorHandle {
    pub fn subscribe(&self) -> broadcast::Receiver<BoardChangedEvent> {
        self.events.subscribe()
    }

    pub async fn load(&self) -> Result<BoardDocument, CoreError> {
        self.roundtrip(|reply| ActorOp::Load { reply }).await
    }

    pub async fn save(
        &self,
        base_revision: u32,
        document: BoardDocument,
    ) -> Result<BoardDocument, CoreError> {
        self.roundtrip(|reply| ActorOp::Save {
            base_revision,
            document: Box::new(document),
            reply,
        })
        .await
    }

    pub async fn patch_node_message(
        &self,
        base_revision: u32,
        patches: Vec<NodeMessagePatch>,
    ) -> Result<u32, CoreError> {
        self.roundtrip(|reply| ActorOp::PatchNodes {
            base_revision,
            patches,
            reply,
        })
        .await
    }

    pub async fn commit_message_final(
        &self,
        base_revision: u32,
        node_id: String,
        message: ChatMessage,
    ) -> Result<u32, CoreError> {
        self.roundtrip(|reply| ActorOp::CommitMessage {
            base_revision,
            node_id,
            message,
            reply,
        })
        .await
    }

    pub async fn patch_node_message_latest(
        &self,
        patch: NodeMessagePatch,
    ) -> Result<u32, CoreError> {
        self.roundtrip(|reply| ActorOp::PatchLatest { patch, reply })
            .await
    }

    pub async fn commit_message_final_latest(
        &self,
        node_id: String,
        message: ChatMessage,
    ) -> Result<u32, CoreError> {
        self.roundtrip(|reply| ActorOp::CommitLatest {
            node_id,
            message,
            reply,
        })
        .await
    }

    pub async fn shutdown(&self) -> Result<(), CoreError> {
        self.roundtrip(|reply| ActorOp::Shutdown { reply }).await
    }

    pub async fn replace_synced(
        &self,
        document: BoardDocument,
        history_jsonl: Option<String>,
        expected_local_revision: Option<u32>,
    ) -> Result<BoardDocument, CoreError> {
        self.roundtrip(|reply| ActorOp::ReplaceSynced {
            document: Box::new(document),
            history_jsonl,
            expected_local_revision,
            reply,
        })
        .await
    }

    pub async fn touch(&self) -> Result<BoardDocument, CoreError> {
        self.roundtrip(|reply| ActorOp::Touch { reply }).await
    }

    async fn roundtrip<T>(
        &self,
        build: impl FnOnce(oneshot::Sender<Result<T, CoreError>>) -> ActorOp,
    ) -> Result<T, CoreError> {
        let (reply, waiter) = oneshot::channel();
        self.tx
            .send(build(reply))
            .await
            .map_err(|_| CoreError::IoError)?;
        waiter.await.map_err(|_| CoreError::IoError)?
    }
}

enum ActorOp {
    Load {
        reply: oneshot::Sender<Result<BoardDocument, CoreError>>,
    },
    Save {
        base_revision: u32,
        document: Box<BoardDocument>,
        reply: oneshot::Sender<Result<BoardDocument, CoreError>>,
    },
    PatchNodes {
        base_revision: u32,
        patches: Vec<NodeMessagePatch>,
        reply: oneshot::Sender<Result<u32, CoreError>>,
    },
    CommitMessage {
        base_revision: u32,
        node_id: String,
        message: ChatMessage,
        reply: oneshot::Sender<Result<u32, CoreError>>,
    },
    PatchLatest {
        patch: NodeMessagePatch,
        reply: oneshot::Sender<Result<u32, CoreError>>,
    },
    CommitLatest {
        node_id: String,
        message: ChatMessage,
        reply: oneshot::Sender<Result<u32, CoreError>>,
    },
    Shutdown {
        reply: oneshot::Sender<Result<(), CoreError>>,
    },
    ReplaceSynced {
        document: Box<BoardDocument>,
        history_jsonl: Option<String>,
        expected_local_revision: Option<u32>,
        reply: oneshot::Sender<Result<BoardDocument, CoreError>>,
    },
    Touch {
        reply: oneshot::Sender<Result<BoardDocument, CoreError>>,
    },
}

struct ActorState {
    board_id: String,
    document: BoardDocument,
    revision: u32,
    data_dir: Dir,
    record_history: bool,
    events: broadcast::Sender<BoardChangedEvent>,
    last_checkpoint: Option<Instant>,
}

impl ActorState {
    fn handle(&mut self, op: ActorOp) -> bool {
        match op {
            ActorOp::Load { reply } => {
                let _ = reply.send(Ok(self.document.clone()));
                false
            }
            ActorOp::Save {
                base_revision,
                document,
                reply,
            } => {
                let _ = reply.send(self.save(base_revision, *document));
                false
            }
            ActorOp::PatchNodes {
                base_revision,
                patches,
                reply,
            } => {
                let _ = reply.send(self.patch(base_revision, patches));
                false
            }
            ActorOp::CommitMessage {
                base_revision,
                node_id,
                message,
                reply,
            } => {
                let _ = reply.send(self.commit(base_revision, node_id, message));
                false
            }
            ActorOp::PatchLatest { patch, reply } => {
                let _ = reply.send(self.persist_message_latest(patch.node_id, patch.message, true));
                false
            }
            ActorOp::CommitLatest {
                node_id,
                message,
                reply,
            } => {
                let _ = reply.send(self.persist_message_latest(node_id, message, false));
                false
            }
            ActorOp::Shutdown { .. } => {
                unreachable!("actor task drops open handles before the shutdown reply")
            }
            ActorOp::ReplaceSynced {
                document,
                history_jsonl,
                expected_local_revision,
                reply,
            } => {
                let _ = reply.send(self.replace_synced(
                    *document,
                    history_jsonl,
                    expected_local_revision,
                ));
                false
            }
            ActorOp::Touch { reply } => {
                self.emit();
                let _ = reply.send(Ok(self.document.clone()));
                false
            }
        }
    }

    fn save(
        &mut self,
        base_revision: u32,
        mut document: BoardDocument,
    ) -> Result<BoardDocument, CoreError> {
        self.check_revision(base_revision)?;
        if document.id != self.board_id {
            return Err(CoreError::InvalidId);
        }
        let next = self.bump()?;
        document.revision = next;
        document.updated_at = now_ms();
        let previous = self.document.clone();
        self.write_document(&document, true)?;
        if self.record_history {
            let diff = compute_history_diff(Some(&previous), &document, document.updated_at);
            self.append_history(&diff, true)?;
        }
        self.write_context(&document)?;
        self.document = document.clone();
        self.revision = next;
        self.emit();
        Ok(document)
    }

    fn patch(
        &mut self,
        base_revision: u32,
        patches: Vec<NodeMessagePatch>,
    ) -> Result<u32, CoreError> {
        self.check_revision(base_revision)?;
        if patches.is_empty() {
            return Err(CoreError::InvalidId);
        }
        let streaming = patches.iter().any(|patch| patch.message.is_streaming);
        if streaming && !streaming_checkpoint_due(self.last_checkpoint, Instant::now()) {
            return Ok(self.revision);
        }
        let mut document = self.document.clone();
        for patch in &patches {
            apply_message_patch(&mut document, patch)?;
        }
        let next = self.bump()?;
        document.revision = next;
        document.updated_at = now_ms();
        self.write_document(&document, false)?;
        self.document = document;
        self.revision = next;
        if streaming {
            self.last_checkpoint = Some(Instant::now());
        }
        self.emit();
        Ok(next)
    }

    fn commit(
        &mut self,
        base_revision: u32,
        node_id: String,
        message: ChatMessage,
    ) -> Result<u32, CoreError> {
        self.check_revision(base_revision)?;
        let mut document = self.document.clone();
        apply_message_patch(&mut document, &NodeMessagePatch { node_id, message })?;
        let next = self.bump()?;
        document.revision = next;
        document.updated_at = now_ms();
        let previous = self.document.clone();
        self.write_document(&document, true)?;
        if self.record_history {
            let diff = compute_history_diff(Some(&previous), &document, document.updated_at);
            if let Some(entry) = single_history_event(diff) {
                self.append_history(&[entry], true)?;
            }
        }
        self.write_context(&document)?;
        self.document = document;
        self.revision = next;
        self.last_checkpoint = Some(Instant::now());
        self.emit();
        Ok(next)
    }

    fn persist_message_latest(
        &mut self,
        node_id: String,
        message: ChatMessage,
        streaming: bool,
    ) -> Result<u32, CoreError> {
        let mut document = self.document.clone();
        apply_message_patch(
            &mut document,
            &NodeMessagePatch {
                node_id: node_id.clone(),
                message,
            },
        )?;
        set_chat_streaming(&mut document, &node_id, streaming)?;
        let next = self.bump()?;
        document.revision = next;
        document.updated_at = now_ms();
        let previous = self.document.clone();
        self.write_document(&document, true)?;
        if self.record_history {
            let diff = compute_history_diff(Some(&previous), &document, document.updated_at);
            if let Some(entry) = single_history_event(diff) {
                if matches!(
                    entry.event,
                    HistoryEvent::MessageAdd { .. } | HistoryEvent::MessageUpdate { .. }
                ) {
                    self.append_history(&[entry], true)?;
                }
            }
        }
        self.write_context(&document)?;
        self.document = document;
        self.revision = next;
        if streaming {
            self.last_checkpoint = Some(Instant::now());
        }
        self.emit();
        Ok(next)
    }

    fn check_revision(&self, base_revision: u32) -> Result<(), CoreError> {
        if base_revision == self.revision {
            Ok(())
        } else {
            Err(CoreError::RevisionConflict {
                expected: self.revision,
                actual: base_revision,
            })
        }
    }

    fn bump(&self) -> Result<u32, CoreError> {
        self.revision.checked_add(1).ok_or(CoreError::IoError)
    }

    fn write_document(&self, document: &BoardDocument, sync: bool) -> Result<(), CoreError> {
        write_json(&self.data_dir, &board_json(&self.board_id), document, sync)
    }

    fn append_history(&self, entries: &[HistoryEntry], sync: bool) -> Result<(), CoreError> {
        if entries.is_empty() {
            return Ok(());
        }
        let mut bytes = Vec::new();
        for entry in entries {
            let line = serde_json::to_vec(entry).map_err(|_| CoreError::SerializationError)?;
            bytes.extend_from_slice(&line);
            bytes.push(b'\n');
        }
        append_bytes(&self.data_dir, &history_file(&self.board_id), &bytes, sync)
    }

    fn write_context(&self, document: &BoardDocument) -> Result<(), CoreError> {
        let files = load_files_map(&self.data_dir, &board_rel(&self.board_id));
        let markdown = render_board_context_md(document, &files);
        atomic_write(
            &self.data_dir,
            &context_file(&self.board_id),
            markdown.as_bytes(),
            true,
        )
    }

    fn emit(&self) {
        let _ = self.events.send(BoardChangedEvent {
            board_id: self.board_id.clone(),
            revision: self.revision,
        });
    }

    fn replace_synced(
        &mut self,
        mut document: BoardDocument,
        history_jsonl: Option<String>,
        expected_local_revision: Option<u32>,
    ) -> Result<BoardDocument, CoreError> {
        if document.id != self.board_id {
            return Err(CoreError::InvalidId);
        }
        if let Some(expected) = expected_local_revision {
            if self.revision != expected {
                return Err(CoreError::RevisionConflict {
                    expected,
                    actual: self.revision,
                });
            }
        }
        document.revision = self.revision.max(document.revision).saturating_add(1);
        self.write_document(&document, true)?;
        if let Some(raw) = history_jsonl {
            atomic_write(
                &self.data_dir,
                &history_file(&self.board_id),
                raw.as_bytes(),
                true,
            )?;
        }
        self.write_context(&document)?;
        self.revision = document.revision;
        self.document = document.clone();
        self.emit();
        Ok(document)
    }
}

pub fn streaming_checkpoint_due(last: Option<Instant>, now: Instant) -> bool {
    match last {
        None => true,
        Some(last) => now.saturating_duration_since(last) >= STREAMING_CHECKPOINT_INTERVAL,
    }
}

fn single_history_event(mut entries: Vec<HistoryEntry>) -> Option<HistoryEntry> {
    let message_index = entries.iter().position(|entry| {
        matches!(
            entry.event,
            HistoryEvent::MessageAdd { .. } | HistoryEvent::MessageUpdate { .. }
        )
    });
    if let Some(index) = message_index {
        return Some(entries.swap_remove(index));
    }
    entries.into_iter().next()
}

fn apply_message_patch(
    document: &mut BoardDocument,
    patch: &NodeMessagePatch,
) -> Result<(), CoreError> {
    validate_entity_id(&patch.node_id)?;
    validate_entity_id(&patch.message.id)?;
    let node = document
        .nodes
        .iter_mut()
        .find(|node| node.id == patch.node_id)
        .ok_or(CoreError::InvalidId)?;
    let NodeData::Chat(chat) = &mut node.data else {
        return Err(CoreError::InvalidId);
    };
    if let Some(existing) = chat
        .messages
        .iter_mut()
        .find(|message| message.id == patch.message.id)
    {
        *existing = patch.message.clone();
    } else {
        chat.messages.push(patch.message.clone());
    }
    chat.is_streaming = chat.messages.iter().any(|message| message.is_streaming);
    Ok(())
}

fn set_chat_streaming(
    document: &mut BoardDocument,
    node_id: &str,
    streaming: bool,
) -> Result<(), CoreError> {
    let node = document
        .nodes
        .iter_mut()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    let NodeData::Chat(chat) = &mut node.data else {
        return Err(CoreError::InvalidId);
    };
    chat.is_streaming = streaming;
    Ok(())
}

pub struct StorageManager {
    data_root: PathBuf,
    config_root: PathBuf,
    workspaces_root: PathBuf,
    data_dir: Dir,
    config_dir: Dir,
    grants: FileGrantStore,
    actors: Mutex<HashMap<String, BoardActorHandle>>,
}

impl StorageManager {
    pub fn default_paths() -> Result<StoragePaths, CoreError> {
        let home = user_home_dir().ok_or(CoreError::IoError)?;
        Ok(StoragePaths {
            data_root: home.join("BranchSpaceData"),
            config_root: default_config_root(&home),
            workspaces_root: home.join("BranchSpaceWorkspaces"),
        })
    }

    pub fn open_default() -> Result<Self, CoreError> {
        let paths = Self::default_paths()?;
        Self::open(&paths.data_root, &paths.config_root, &paths.workspaces_root)
    }

    pub fn open(
        data_root: &Path,
        config_root: &Path,
        workspaces_root: &Path,
    ) -> Result<Self, CoreError> {
        create_private_dir(data_root)?;
        create_private_dir(config_root)?;
        create_private_dir(workspaces_root)?;
        let data_root = std::fs::canonicalize(data_root).map_err(|_| CoreError::IoError)?;
        let config_root = std::fs::canonicalize(config_root).map_err(|_| CoreError::IoError)?;
        let workspaces_root =
            std::fs::canonicalize(workspaces_root).map_err(|_| CoreError::IoError)?;
        if path_within(&workspaces_root, &data_root) || path_within(&data_root, &workspaces_root) {
            return Err(CoreError::PathViolation);
        }
        let data_dir = Dir::open_ambient_dir(&data_root, ambient_authority())
            .map_err(|_| CoreError::IoError)?;
        let config_dir = Dir::open_ambient_dir(&config_root, ambient_authority())
            .map_err(|_| CoreError::IoError)?;
        let manager = Self {
            data_root,
            config_root,
            workspaces_root,
            data_dir,
            config_dir,
            grants: FileGrantStore::new(),
            actors: Mutex::new(HashMap::new()),
        };
        ensure_dir(&manager.data_dir, Path::new("boards"))?;
        ensure_dir(&manager.data_dir, Path::new("folders"))?;
        Ok(manager)
    }

    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn config_root(&self) -> &Path {
        &self.config_root
    }

    pub fn workspaces_root(&self) -> &Path {
        &self.workspaces_root
    }

    pub fn issue_file_grant(&self, path: &Path) -> Result<FileGrantId, CoreError> {
        self.grants.issue_file(path.to_path_buf())
    }

    pub fn issue_directory_grant(&self, path: &Path) -> Result<FileGrantId, CoreError> {
        self.grants.issue_directory(path.to_path_buf())
    }

    pub fn list_boards(&self) -> Result<Vec<BoardDocument>, CoreError> {
        let mut documents = Vec::new();
        for id in self.board_ids()? {
            match self.load_disk_board(&id) {
                Ok(document) => documents.push(document),
                Err(error) => {
                    eprintln!("warning: skipping unreadable board {id}: {error}");
                }
            }
        }
        documents.sort_by(|left, right| {
            left.name
                .to_lowercase()
                .cmp(&right.name.to_lowercase())
                .then(left.id.cmp(&right.id))
        });
        Ok(documents)
    }

    pub fn create_board(
        &self,
        name: &str,
        folder: Option<&str>,
    ) -> Result<BoardDocument, CoreError> {
        let name = validate_path_component(name)?;
        let folder = self.normalize_folder(folder)?;
        self.ensure_unique_name(&folder, &name, None)?;
        let id = Uuid::new_v4().to_string();
        validate_entity_id(&id)?;
        let now = now_ms();
        let document = empty_board(id, name, folder, now);
        self.ensure_board_dirs(&document.id)?;
        write_json(&self.data_dir, &board_json(&document.id), &document, true)?;
        if self.history_enabled() {
            let baseline = compute_history_diff(None, &document, now);
            let mut bytes = Vec::new();
            for entry in &baseline {
                bytes.extend(serde_json::to_vec(entry).map_err(|_| CoreError::SerializationError)?);
                bytes.push(b'\n');
            }
            append_bytes(&self.data_dir, &history_file(&document.id), &bytes, true)?;
        }
        let context = render_board_context_md(&document, &HashMap::new());
        atomic_write(
            &self.data_dir,
            &context_file(&document.id),
            context.as_bytes(),
            true,
        )?;
        let handle = self.spawn_actor(&document.id)?;
        self.actors
            .lock()
            .map_err(|_| CoreError::IoError)?
            .insert(document.id.clone(), handle);
        Ok(document)
    }

    pub async fn load_board(&self, id: &str) -> Result<BoardDocument, CoreError> {
        self.actor(id)?.load().await
    }

    pub async fn save_board(
        &self,
        base_revision: u32,
        document: BoardDocument,
    ) -> Result<BoardDocument, CoreError> {
        let id = document.id.clone();
        self.actor(&id)?.save(base_revision, document).await
    }

    pub async fn patch_nodes(
        &self,
        board_id: &str,
        base_revision: u32,
        patches: Vec<NodeMessagePatch>,
    ) -> Result<u32, CoreError> {
        self.actor(board_id)?
            .patch_node_message(base_revision, patches)
            .await
    }

    pub async fn commit_message_final(
        &self,
        board_id: &str,
        base_revision: u32,
        node_id: &str,
        message: ChatMessage,
    ) -> Result<u32, CoreError> {
        validate_entity_id(node_id)?;
        self.actor(board_id)?
            .commit_message_final(base_revision, node_id.to_owned(), message)
            .await
    }

    pub async fn patch_node_message_latest(
        &self,
        board_id: &str,
        patch: NodeMessagePatch,
    ) -> Result<u32, CoreError> {
        self.actor(board_id)?.patch_node_message_latest(patch).await
    }

    pub async fn commit_message_final_latest(
        &self,
        board_id: &str,
        node_id: &str,
        message: ChatMessage,
    ) -> Result<u32, CoreError> {
        validate_entity_id(node_id)?;
        self.actor(board_id)?
            .commit_message_final_latest(node_id.to_owned(), message)
            .await
    }

    pub async fn flush_and_shutdown_all(&self) -> Result<(), CoreError> {
        let handles: Vec<BoardActorHandle> = self
            .actors
            .lock()
            .map_err(|_| CoreError::IoError)?
            .drain()
            .map(|(_, handle)| handle)
            .collect();
        for handle in handles {
            handle.shutdown().await?;
        }
        Ok(())
    }

    pub async fn delete_board(&self, id: &str) -> Result<(), CoreError> {
        validate_entity_id(id)?;
        let handle = self
            .actors
            .lock()
            .map_err(|_| CoreError::IoError)?
            .remove(id);
        if let Some(handle) = handle {
            handle.shutdown().await?;
        }
        let rel = board_rel(id);
        if self.data_dir.symlink_metadata(&rel).is_ok() {
            self.trash_rel(&rel)?;
        }
        Ok(())
    }

    pub async fn duplicate_board(&self, id: &str) -> Result<BoardDocument, CoreError> {
        let source = self.load_board(id).await?;
        let name = self.unique_copy_name(source.folder.as_ref(), &source.name)?;
        let mut created = self.create_board(&name, source.folder.as_deref())?;
        copy_children(
            &self.data_dir,
            &board_rel(id).join("files"),
            &board_rel(&created.id).join("files"),
        )?;
        copy_children(
            &self.data_dir,
            &board_rel(id).join("images"),
            &board_rel(&created.id).join("images"),
        )?;
        created.nodes = source.nodes;
        created.edges = source.edges;
        created.view_mode = source.view_mode;
        created.last_viewport = source.last_viewport;
        created.last_active_node_id = source.last_active_node_id;
        created.revision = 0;
        self.save_board(0, created).await
    }

    pub async fn rename_board(
        &self,
        id: &str,
        name: &str,
        base_revision: u32,
    ) -> Result<BoardDocument, CoreError> {
        let name = validate_path_component(name)?;
        let mut document = self.load_board(id).await?;
        self.ensure_unique_name(&document.folder, &name, Some(id))?;
        document.name = name;
        self.save_board(base_revision, document).await
    }

    pub async fn move_board(
        &self,
        id: &str,
        folder: Option<&str>,
        base_revision: u32,
    ) -> Result<BoardDocument, CoreError> {
        let folder = self.normalize_folder(folder)?;
        let mut document = self.load_board(id).await?;
        self.ensure_unique_name(&folder, &document.name, Some(id))?;
        document.folder = folder;
        self.save_board(base_revision, document).await
    }

    pub fn search_boards(&self, query: &str) -> Result<Vec<BoardDocument>, CoreError> {
        let needle = query.trim().to_lowercase();
        let mut found = Vec::new();
        for document in self.list_boards()? {
            let name = document.name.to_lowercase();
            let folder = document
                .folder
                .as_deref()
                .unwrap_or_default()
                .to_lowercase();
            if needle.is_empty() || name.contains(&needle) || folder.contains(&needle) {
                found.push(document);
            }
        }
        Ok(found)
    }

    pub fn list_folders(&self) -> Result<Vec<String>, CoreError> {
        self.load_folders()
    }

    pub fn create_folder(&self, name: &str) -> Result<(), CoreError> {
        let name = validate_path_component(name)?;
        let mut folders = self.load_folders()?;
        if folders.iter().any(|folder| names_equal(folder, &name)) {
            return Err(CoreError::PathViolation);
        }
        ensure_dir(&self.data_dir, &Path::new("folders").join(&name))?;
        folders.push(name);
        write_json(&self.data_dir, Path::new("folders.json"), &folders, true)
    }

    pub async fn rename_folder(&self, from: &str, to: &str) -> Result<(), CoreError> {
        let from_name = self
            .load_folders()?
            .into_iter()
            .find(|folder| names_equal(folder, from))
            .ok_or(CoreError::InvalidId)?;
        let to_name = validate_path_component(to)?;
        let mut folders = self.load_folders()?;
        if folders
            .iter()
            .any(|folder| names_equal(folder, &to_name) && !names_equal(folder, &from_name))
        {
            return Err(CoreError::PathViolation);
        }
        let from_rel = Path::new("folders").join(&from_name);
        let to_rel = Path::new("folders").join(&to_name);
        reject_symlinks(&self.data_dir, &normalize_rel(&from_rel)?)?;
        reject_symlinks(&self.data_dir, &normalize_rel(&to_rel)?)?;
        self.data_dir
            .rename(&from_rel, &self.data_dir, &to_rel)
            .map_err(|_| CoreError::IoError)?;
        for folder in &mut folders {
            if names_equal(folder, &from_name) {
                *folder = to_name.clone();
            }
        }
        write_json(&self.data_dir, Path::new("folders.json"), &folders, true)?;
        let ids = self.board_ids()?;
        for id in ids {
            let document = self.load_disk_board(&id)?;
            if document
                .folder
                .as_deref()
                .is_some_and(|folder| names_equal(folder, &from_name))
            {
                let revision = document.revision;
                let mut document = document;
                document.folder = Some(to_name.clone());
                self.save_board(revision, document).await?;
            }
        }
        Ok(())
    }

    pub async fn delete_folder(&self, name: &str) -> Result<(), CoreError> {
        let name = self
            .load_folders()?
            .into_iter()
            .find(|folder| names_equal(folder, name))
            .ok_or(CoreError::InvalidId)?;
        let ids = self.board_ids()?;
        for id in ids {
            let mut document = self.load_disk_board(&id)?;
            if document
                .folder
                .as_deref()
                .is_some_and(|folder| names_equal(folder, &name))
            {
                let revision = document.revision;
                document.folder = None;
                self.save_board(revision, document).await?;
            }
        }
        let rel = Path::new("folders").join(&name);
        if self.data_dir.symlink_metadata(&rel).is_ok() {
            self.trash_rel(&rel)?;
        }
        let folders: Vec<String> = self
            .load_folders()?
            .into_iter()
            .filter(|folder| !names_equal(folder, &name))
            .collect();
        write_json(&self.data_dir, Path::new("folders.json"), &folders, true)
    }

    pub fn load_config(&self) -> Result<AppConfig, CoreError> {
        match read_optional(&self.config_dir, Path::new("config.json"))? {
            None => Ok(default_config()),
            Some(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
            }
        }
    }

    pub fn save_config(&self, config: &AppConfig) -> Result<(), CoreError> {
        write_json(&self.config_dir, Path::new("config.json"), config, true)?;
        write_json(
            &self.config_dir,
            Path::new("providers.json"),
            &config.providers,
            true,
        )?;
        write_json(
            &self.config_dir,
            Path::new("personas.json"),
            &config.personas,
            true,
        )?;
        write_json(
            &self.config_dir,
            Path::new("mcp.json"),
            &config.mcp_servers,
            true,
        )
    }

    pub fn load_providers(&self) -> Result<Vec<ProviderConfig>, CoreError> {
        read_json_vec(&self.config_dir, "providers.json")
    }

    pub fn save_providers(&self, providers: &[ProviderConfig]) -> Result<(), CoreError> {
        write_json(
            &self.config_dir,
            Path::new("providers.json"),
            &providers,
            true,
        )
    }

    pub fn load_models(&self) -> Result<Vec<ModelConfig>, CoreError> {
        read_json_vec(&self.config_dir, "models.json")
    }

    pub fn save_models(&self, models: &[ModelConfig]) -> Result<(), CoreError> {
        write_json(&self.config_dir, Path::new("models.json"), &models, true)
    }

    pub fn load_personas(&self) -> Result<Vec<PersonaPrompt>, CoreError> {
        read_json_vec(&self.config_dir, "personas.json")
    }

    pub fn save_personas(&self, personas: &[PersonaPrompt]) -> Result<(), CoreError> {
        write_json(
            &self.config_dir,
            Path::new("personas.json"),
            &personas,
            true,
        )
    }

    pub fn load_mcp_servers(&self) -> Result<Vec<McpServerConfig>, CoreError> {
        read_json_vec(&self.config_dir, "mcp.json")
    }

    pub fn save_mcp_servers(&self, servers: &[McpServerConfig]) -> Result<(), CoreError> {
        write_json(&self.config_dir, Path::new("mcp.json"), &servers, true)
    }

    pub fn import_document_grant(
        &self,
        board_id: &str,
        grant: &FileGrantId,
    ) -> Result<ImportedAsset, CoreError> {
        self.import_grant(board_id, grant, false)
    }

    pub fn import_image_grant(
        &self,
        board_id: &str,
        grant: &FileGrantId,
    ) -> Result<ImportedAsset, CoreError> {
        self.import_grant(board_id, grant, true)
    }

    /// Persist reader/OCR extracted text for a node. Backs
    /// `read_node_document_text`, so extracted text automatically feeds
    /// downstream linked-window context.
    pub fn write_node_document_text(
        &self,
        board_id: &str,
        node_id: &str,
        markdown: &str,
    ) -> Result<(), CoreError> {
        self.save_processed_markdown(board_id, node_id, markdown)
    }

    pub fn save_processed_markdown(
        &self,
        board_id: &str,
        node_id: &str,
        markdown: &str,
    ) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.md"));
        atomic_write(&self.data_dir, &rel, markdown.as_bytes(), true)?;
        self.clear_processed_reader_metadata(board_id, node_id)
    }

    pub fn save_processed_reader_metadata(
        &self,
        board_id: &str,
        node_id: &str,
        metadata: &ProcessedReaderMetadata,
    ) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.reader.json"));
        let bytes = serde_json::to_vec(metadata).map_err(|_| CoreError::SerializationError)?;
        atomic_write(&self.data_dir, &rel, &bytes, true)
    }

    pub fn read_processed_reader_metadata(
        &self,
        board_id: &str,
        node_id: &str,
    ) -> Result<Option<ProcessedReaderMetadata>, CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.reader.json"));
        let bytes = match read_bytes(&self.data_dir, &rel) {
            Ok(bytes) => bytes,
            Err(CoreError::IoError) => return Ok(None),
            Err(error) => return Err(error),
        };
        serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|_| CoreError::SerializationError)
    }

    pub fn read_node_document_text(
        &self,
        board_id: &str,
        node_id: &str,
    ) -> Result<String, CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.md"));
        let bytes = read_bytes(&self.data_dir, &rel)?;
        String::from_utf8(bytes).map_err(|_| CoreError::SerializationError)
    }

    pub fn clear_processed_markdown(&self, board_id: &str, node_id: &str) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        for name in [format!("{node_id}.md"), format!("{node_id}.reader.json")] {
            let rel = normalize_rel(&board_rel(board_id).join("files").join(name))?;
            reject_symlinks(&self.data_dir, &rel)?;
            match self.data_dir.remove_file(&rel) {
                Ok(()) => {}
                Err(err) if err.kind() == ErrorKind::NotFound => {}
                Err(_) => return Err(CoreError::IoError),
            }
        }
        Ok(())
    }

    fn clear_processed_reader_metadata(
        &self,
        board_id: &str,
        node_id: &str,
    ) -> Result<(), CoreError> {
        let rel = normalize_rel(
            &board_rel(board_id)
                .join("files")
                .join(format!("{node_id}.reader.json")),
        )?;
        reject_symlinks(&self.data_dir, &rel)?;
        match self.data_dir.remove_file(&rel) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            Err(_) => Err(CoreError::IoError),
        }
    }

    pub fn write_node_delimited(
        &self,
        board_id: &str,
        node_id: &str,
        text: &str,
    ) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.delimited"));
        atomic_write(&self.data_dir, &rel, text.as_bytes(), true)
    }

    pub fn read_node_delimited(&self, board_id: &str, node_id: &str) -> Result<String, CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let rel = board_rel(board_id)
            .join("files")
            .join(format!("{node_id}.delimited"));
        let bytes = read_bytes(&self.data_dir, &rel)?;
        String::from_utf8(bytes).map_err(|_| CoreError::SerializationError)
    }

    pub fn list_local_skills(&self) -> Vec<LocalSkillInfo> {
        list_local_skills()
    }

    pub fn resolve_agent_workspace(
        &self,
        board_id: &str,
        grant: Option<&FileGrantId>,
    ) -> Result<PathBuf, CoreError> {
        validate_entity_id(board_id)?;
        let path = if let Some(grant) = grant {
            let granted = self.grants.take_directory(grant)?;
            self.validated_workspace_dir(&granted)?
        } else {
            self.default_workspace_dir(board_id)?
        };
        Ok(path)
    }

    pub fn bind_node_workspace(
        &self,
        board_id: &str,
        node_id: &str,
        grant: &FileGrantId,
    ) -> Result<PathBuf, CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        let granted = self.grants.take_directory(grant)?;
        let path = self.validated_workspace_dir(&granted)?;
        self.store_workspace_binding(board_id, node_id, &path)?;
        Ok(path)
    }

    pub fn resolve_node_workspace(
        &self,
        board_id: &str,
        node_id: &str,
        grant: Option<&FileGrantId>,
    ) -> Result<PathBuf, CoreError> {
        validate_entity_id(board_id)?;
        validate_entity_id(node_id)?;
        if let Some(grant) = grant {
            match self.bind_node_workspace(board_id, node_id, grant) {
                Ok(path) => return Ok(path),
                Err(CoreError::InvalidId) => {}
                Err(error) => return Err(error),
            }
        }
        if let Some(path) = self.lookup_workspace(board_id, node_id)? {
            return Ok(path);
        }
        self.default_workspace_dir(board_id)
    }

    fn default_workspace_dir(&self, board_id: &str) -> Result<PathBuf, CoreError> {
        let dir = self.workspaces_root.join(board_id);
        create_private_dir(&dir)?;
        let path = std::fs::canonicalize(&dir).map_err(|_| CoreError::IoError)?;
        if self.workspace_forbidden(&path) {
            return Err(CoreError::PathViolation);
        }
        Ok(path)
    }

    fn validated_workspace_dir(&self, granted: &Path) -> Result<PathBuf, CoreError> {
        let meta = std::fs::symlink_metadata(granted).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CoreError::PathViolation);
        }
        let path = std::fs::canonicalize(granted).map_err(|_| CoreError::PathViolation)?;
        if self.workspace_forbidden(&path) {
            return Err(CoreError::PathViolation);
        }
        Ok(path)
    }

    fn workspace_forbidden(&self, path: &Path) -> bool {
        path_within(path, &self.data_root)
            || path_within(&self.data_root, path)
            || path_within(path, &self.config_root)
            || path_within(&self.config_root, path)
    }

    fn workspace_key(board_id: &str, node_id: &str) -> String {
        format!("{board_id}:{node_id}")
    }

    fn load_workspace_map(&self) -> Result<HashMap<String, String>, CoreError> {
        match read_optional(&self.config_dir, Path::new("workspaces.json"))? {
            None => Ok(HashMap::new()),
            Some(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
            }
        }
    }

    fn store_workspace_binding(
        &self,
        board_id: &str,
        node_id: &str,
        path: &Path,
    ) -> Result<(), CoreError> {
        let mut map = self.load_workspace_map()?;
        map.insert(
            Self::workspace_key(board_id, node_id),
            path.display().to_string(),
        );
        write_json(&self.config_dir, Path::new("workspaces.json"), &map, true)
    }

    fn lookup_workspace(
        &self,
        board_id: &str,
        node_id: &str,
    ) -> Result<Option<PathBuf>, CoreError> {
        let map = self.load_workspace_map()?;
        let Some(raw) = map.get(&Self::workspace_key(board_id, node_id)) else {
            return Ok(None);
        };
        match self.validated_workspace_dir(Path::new(raw)) {
            Ok(path) => Ok(Some(path)),
            Err(_) => Ok(None),
        }
    }

    pub fn read_history(&self, board_id: &str) -> Result<Vec<HistoryEntry>, CoreError> {
        validate_entity_id(board_id)?;
        match read_optional(&self.data_dir, &history_file(board_id))? {
            None => Ok(Vec::new()),
            Some(bytes) => {
                let raw = String::from_utf8(bytes).map_err(|_| CoreError::SerializationError)?;
                Ok(parse_history_jsonl_resilient(&raw))
            }
        }
    }

    pub fn replay_board(&self, board_id: &str) -> Result<Vec<BoardDocument>, CoreError> {
        Ok(build_replay_snapshots(&self.read_history(board_id)?))
    }

    pub fn subscribe(
        &self,
        board_id: &str,
    ) -> Result<broadcast::Receiver<BoardChangedEvent>, CoreError> {
        Ok(self.actor(board_id)?.subscribe())
    }

    pub fn read_data_bytes(&self, rel: &Path) -> Result<Vec<u8>, CoreError> {
        read_bytes(&self.data_dir, rel)
    }

    pub fn save_board_image_bytes(
        &self,
        board_id: &str,
        bytes: &[u8],
        hint: Option<&str>,
    ) -> Result<ImportedAsset, CoreError> {
        validate_entity_id(board_id)?;
        let (mime, ext) = sniff_asset(bytes, hint);
        if !matches!(ext, "png" | "jpg" | "gif" | "webp" | "svg") {
            return Err(CoreError::PathViolation);
        }
        let storage_name = format!("{}.{ext}", Uuid::new_v4());
        let rel = board_rel(board_id).join("images").join(&storage_name);
        atomic_write(&self.data_dir, &rel, bytes, true)?;
        Ok(ImportedAsset {
            storage_name,
            mime: mime.to_owned(),
            byte_len: bytes.len(),
        })
    }

    pub fn read_file_grant_bytes(
        &self,
        grant: &FileGrantId,
    ) -> Result<(Vec<u8>, String), CoreError> {
        let path = self.grants.take_file(grant)?;
        let bytes = read_outside_file(&path)?;
        let display_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("file")
            .to_owned();
        Ok((bytes, display_name))
    }

    pub fn resolve_board_asset_path(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
    ) -> Result<PathBuf, CoreError> {
        validate_entity_id(board_id)?;
        if !matches!(folder, "files" | "images") {
            return Err(CoreError::PathViolation);
        }
        let safe_name = validate_path_component(storage_name)?;
        let rel = normalize_rel(&board_rel(board_id).join(folder).join(&safe_name))?;
        reject_symlinks(&self.data_dir, &rel)?;
        let full = self.data_root.join(&rel);
        let meta = std::fs::symlink_metadata(&full).map_err(|_| CoreError::IoError)?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(CoreError::PathViolation);
        }
        let canon = std::fs::canonicalize(&full).map_err(|_| CoreError::IoError)?;
        if !path_within(&canon, &self.data_root) {
            return Err(CoreError::PathViolation);
        }
        #[cfg(target_os = "windows")]
        let canon = strip_verbatim_prefix(&canon);
        Ok(canon)
    }

    fn import_grant(
        &self,
        board_id: &str,
        grant: &FileGrantId,
        image: bool,
    ) -> Result<ImportedAsset, CoreError> {
        validate_entity_id(board_id)?;
        let path = self.grants.take_file(grant)?;
        let bytes = read_outside_file(&path)?;
        let hint = path.extension().and_then(|ext| ext.to_str());
        let (mime, ext) = sniff_asset(&bytes, hint);
        if image && !matches!(ext, "png" | "jpg" | "gif" | "webp" | "svg") {
            return Err(CoreError::PathViolation);
        }
        let storage_name = format!("{}.{ext}", Uuid::new_v4());
        let folder = if image { "images" } else { "files" };
        let rel = board_rel(board_id).join(folder).join(&storage_name);
        atomic_write(&self.data_dir, &rel, &bytes, true)?;
        Ok(ImportedAsset {
            storage_name,
            mime: mime.to_owned(),
            byte_len: bytes.len(),
        })
    }

    pub fn list_board_assets(
        &self,
        board_id: &str,
    ) -> Result<Vec<(String, String, Vec<u8>)>, CoreError> {
        validate_entity_id(board_id)?;
        let mut out = Vec::new();
        for subdir in ["images", "files"] {
            let dir_path = board_rel(board_id).join(subdir);
            let entries = match self.data_dir.read_dir(&dir_path) {
                Ok(entries) => entries,
                Err(err) if err.kind() == ErrorKind::NotFound => continue,
                Err(_) => return Err(CoreError::IoError),
            };
            for entry in entries {
                let entry = entry.map_err(|_| CoreError::IoError)?;
                let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                    continue;
                };
                if !asset_name_ok(&name) {
                    continue;
                }
                let rel = dir_path.join(&name);
                let Ok(meta) = self.data_dir.symlink_metadata(&rel) else {
                    continue;
                };
                if meta.is_symlink() || !meta.is_file() {
                    continue;
                }
                let bytes = read_bytes(&self.data_dir, &rel)?;
                out.push((subdir.to_owned(), name, bytes));
            }
        }
        out.sort_by(|left, right| left.0.cmp(&right.0).then(left.1.cmp(&right.1)));
        Ok(out)
    }

    pub fn write_board_asset_bytes(
        &self,
        board_id: &str,
        subdir: &str,
        storage_name: &str,
        bytes: &[u8],
    ) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        if !matches!(subdir, "images" | "files") || !asset_name_ok(storage_name) {
            return Err(CoreError::PathViolation);
        }
        self.ensure_board_dirs(board_id)?;
        let rel = board_rel(board_id).join(subdir).join(storage_name);
        atomic_write(&self.data_dir, &rel, bytes, true)
    }

    pub fn read_board_history_raw(&self, board_id: &str) -> Result<String, CoreError> {
        validate_entity_id(board_id)?;
        match read_optional(&self.data_dir, &history_file(board_id))? {
            None => Ok(String::new()),
            Some(bytes) => String::from_utf8(bytes).map_err(|_| CoreError::SerializationError),
        }
    }

    pub fn write_board_history_raw(&self, board_id: &str, content: &str) -> Result<(), CoreError> {
        validate_entity_id(board_id)?;
        self.ensure_board_dirs(board_id)?;
        atomic_write(
            &self.data_dir,
            &history_file(board_id),
            content.as_bytes(),
            true,
        )
    }

    pub async fn upsert_synced_board(
        &self,
        document: BoardDocument,
        history_jsonl: Option<&str>,
        expected_local_revision: Option<u32>,
    ) -> Result<BoardDocument, CoreError> {
        validate_entity_id(&document.id)?;
        let _ = validate_path_component(&document.name)?;
        if let Some(folder) = document
            .folder
            .as_deref()
            .filter(|folder| !folder.is_empty())
        {
            let _ = validate_path_component(folder)?;
        }
        self.ensure_board_dirs(&document.id)?;
        let running = self
            .actors
            .lock()
            .map_err(|_| CoreError::IoError)?
            .contains_key(&document.id);
        if running || self.disk_board_exists(&document.id)? {
            let history = history_jsonl.map(str::to_owned);
            return self
                .actor(&document.id)?
                .replace_synced(document, history, expected_local_revision)
                .await;
        }
        self.write_synced_disk(&document, history_jsonl)?;
        if tokio::runtime::Handle::try_current().is_ok() {
            let handle = self.spawn_actor(&document.id)?;
            let loaded = handle.touch().await?;
            self.actors
                .lock()
                .map_err(|_| CoreError::IoError)?
                .insert(document.id.clone(), handle);
            return Ok(loaded);
        }
        Ok(document)
    }

    pub fn load_sync_config(&self) -> Result<SyncConfig, CoreError> {
        let mut cfg = match read_optional(&self.config_dir, Path::new("sync.json"))? {
            None => default_sync_config(),
            Some(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?
            }
        };
        let mut dirty = false;
        if validate_entity_id(&cfg.device_id).is_err() {
            cfg.device_id = Uuid::new_v4().to_string();
            dirty = true;
        }
        if cfg.device_name.trim().is_empty() {
            cfg.device_name = default_device_name();
            dirty = true;
        }
        if cfg.local_relay_port == 0 {
            cfg.local_relay_port = 47840;
            dirty = true;
        }
        self.apply_folder_flags(&mut cfg)?;
        if dirty || read_optional(&self.config_dir, Path::new("sync.json"))?.is_none() {
            self.write_sync_config(&cfg)?;
        }
        Ok(cfg)
    }

    pub fn save_sync_config(&self, cfg: &SyncConfig) -> Result<(), CoreError> {
        validate_entity_id(&cfg.device_id)?;
        if cfg.device_name.trim().is_empty() || cfg.device_name.len() > 120 {
            return Err(CoreError::InvalidId);
        }
        if let Some(url) = cfg.relay_url.as_deref() {
            validate_relay_url(url)?;
        }
        for id in &cfg.synced_board_ids {
            validate_entity_id(id)?;
        }
        for folder in &cfg.synced_folders {
            let _ = validate_path_component(folder)?;
        }
        if let Some(name) = cfg.folder_display_name.as_deref() {
            if name.contains('/') || name.contains('\\') || name.contains('\0') {
                return Err(CoreError::PathViolation);
            }
        }
        let mut stored = cfg.clone();
        self.apply_folder_flags(&mut stored)?;
        self.write_sync_config(&stored)
    }

    pub fn bind_sync_folder(&self, path: &Path) -> Result<String, CoreError> {
        let meta = std::fs::symlink_metadata(path).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CoreError::PathViolation);
        }
        let canon = std::fs::canonicalize(path).map_err(|_| CoreError::IoError)?;
        if self.sync_folder_forbidden(&canon) {
            return Err(CoreError::PathViolation);
        }
        let name = canon
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| !name.is_empty() && !name.contains('/') && !name.contains('\\'))
            .ok_or(CoreError::PathViolation)?
            .to_owned();
        let record = SyncFolderFile {
            path: canon.display().to_string(),
        };
        write_json(
            &self.config_dir,
            Path::new("sync_folder.json"),
            &record,
            true,
        )?;
        let mut cfg = self.load_sync_config()?;
        cfg.has_folder_target = true;
        cfg.folder_display_name = Some(name.clone());
        self.write_sync_config(&cfg)?;
        Ok(name)
    }

    pub fn resolve_sync_folder(&self) -> Result<Option<PathBuf>, CoreError> {
        let Some(bytes) = read_optional(&self.config_dir, Path::new("sync_folder.json"))? else {
            return Ok(None);
        };
        let record: SyncFolderFile =
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
        let path = PathBuf::from(&record.path);
        let meta = std::fs::symlink_metadata(&path).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(CoreError::PathViolation);
        }
        let canon = std::fs::canonicalize(&path).map_err(|_| CoreError::IoError)?;
        if self.sync_folder_forbidden(&canon) {
            return Err(CoreError::PathViolation);
        }
        Ok(Some(canon))
    }

    pub fn read_config_bytes(&self, name: &str) -> Result<Option<Vec<u8>>, CoreError> {
        validate_private_config_name(name)?;
        read_optional(&self.config_dir, Path::new(name))
    }

    pub fn write_config_bytes(&self, name: &str, bytes: &[u8]) -> Result<(), CoreError> {
        validate_private_config_name(name)?;
        atomic_write(&self.config_dir, Path::new(name), bytes, true)
    }

    pub fn unique_board_name(
        &self,
        folder: &Option<String>,
        seed: &str,
    ) -> Result<String, CoreError> {
        let seed = validate_path_component(seed)?;
        if self.ensure_unique_name(folder, &seed, None).is_ok() {
            return Ok(seed);
        }
        for index in 2..1000 {
            let candidate = format!("{seed} {index}");
            if candidate.len() > 255 {
                break;
            }
            if self.ensure_unique_name(folder, &candidate, None).is_ok() {
                return Ok(candidate);
            }
        }
        Err(CoreError::PathViolation)
    }

    fn write_sync_config(&self, cfg: &SyncConfig) -> Result<(), CoreError> {
        write_json(&self.config_dir, Path::new("sync.json"), cfg, true)
    }

    fn apply_folder_flags(&self, cfg: &mut SyncConfig) -> Result<(), CoreError> {
        match self.resolve_sync_folder()? {
            Some(path) => {
                cfg.has_folder_target = true;
                if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                    cfg.folder_display_name = Some(name.to_owned());
                }
            }
            None => {
                cfg.has_folder_target = false;
                cfg.folder_display_name = None;
            }
        }
        Ok(())
    }

    fn sync_folder_forbidden(&self, canon: &Path) -> bool {
        path_within(canon, &self.data_root)
            || path_within(canon, &self.config_root)
            || path_within(&self.data_root, canon)
            || path_within(&self.config_root, canon)
    }

    pub fn board_on_disk(&self, id: &str) -> Result<bool, CoreError> {
        self.disk_board_exists(id)
    }

    fn disk_board_exists(&self, id: &str) -> Result<bool, CoreError> {
        validate_entity_id(id)?;
        match self.data_dir.symlink_metadata(board_json(id)) {
            Ok(meta) if meta.is_file() && !meta.is_symlink() => Ok(true),
            Ok(_) => Err(CoreError::PathViolation),
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
            Err(_) => Err(CoreError::IoError),
        }
    }

    fn write_synced_disk(
        &self,
        document: &BoardDocument,
        history_jsonl: Option<&str>,
    ) -> Result<(), CoreError> {
        write_json(&self.data_dir, &board_json(&document.id), document, true)?;
        if let Some(raw) = history_jsonl {
            atomic_write(
                &self.data_dir,
                &history_file(&document.id),
                raw.as_bytes(),
                true,
            )?;
        }
        let files = load_files_map(&self.data_dir, &board_rel(&document.id));
        let markdown = render_board_context_md(document, &files);
        atomic_write(
            &self.data_dir,
            &context_file(&document.id),
            markdown.as_bytes(),
            true,
        )
    }

    fn actor(&self, id: &str) -> Result<BoardActorHandle, CoreError> {
        validate_entity_id(id)?;
        let mut guard = self.actors.lock().map_err(|_| CoreError::IoError)?;
        if let Some(handle) = guard.get(id) {
            return Ok(handle.clone());
        }
        let handle = self.spawn_actor(id)?;
        guard.insert(id.to_owned(), handle.clone());
        Ok(handle)
    }

    fn spawn_actor(&self, id: &str) -> Result<BoardActorHandle, CoreError> {
        if tokio::runtime::Handle::try_current().is_err() {
            return Err(CoreError::IoError);
        }
        let document = self.load_disk_board(id)?;
        let revision = document.revision;
        let data_dir = self.data_dir.try_clone().map_err(|_| CoreError::IoError)?;
        let record_history = self.history_enabled();
        let board_id = id.to_owned();
        let (tx, mut rx) = mpsc::channel(64);
        let (events, _) = broadcast::channel(64);
        let events_task = events.clone();
        tokio::spawn(async move {
            let mut state = ActorState {
                board_id,
                document,
                revision,
                data_dir,
                record_history,
                events: events_task,
                last_checkpoint: None,
            };
            while let Some(op) = rx.recv().await {
                if let ActorOp::Shutdown { reply } = op {
                    // Drop the cloned data-root Dir before the shutdown reply.
                    // delete_board/delete_folder trash immediately afterward; an
                    // open handle without FILE_SHARE_DELETE is ERROR_SHARING_VIOLATION
                    // on Windows.
                    drop(state);
                    let _ = reply.send(Ok(()));
                    break;
                }
                if state.handle(op) {
                    break;
                }
            }
        });
        Ok(BoardActorHandle { tx, events })
    }

    fn history_enabled(&self) -> bool {
        self.load_config()
            .map(|config| config.record_history)
            .unwrap_or(true)
    }

    fn load_disk_board(&self, id: &str) -> Result<BoardDocument, CoreError> {
        validate_entity_id(id)?;
        let bytes = read_bytes(&self.data_dir, &board_json(id))?;
        serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
    }

    fn board_ids(&self) -> Result<Vec<String>, CoreError> {
        let entries = self
            .data_dir
            .read_dir("boards")
            .map_err(|_| CoreError::IoError)?;
        let mut ids = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|_| CoreError::IoError)?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if validate_entity_id(name).is_err() {
                continue;
            }
            let rel = PathBuf::from("boards").join(name);
            let Ok(meta) = self.data_dir.symlink_metadata(&rel) else {
                continue;
            };
            if meta.is_symlink() || !meta.is_dir() {
                continue;
            }
            ids.push(name.to_owned());
        }
        ids.sort();
        Ok(ids)
    }

    fn ensure_board_dirs(&self, id: &str) -> Result<(), CoreError> {
        ensure_dir(&self.data_dir, &board_rel(id))?;
        ensure_dir(&self.data_dir, &board_rel(id).join("files"))?;
        ensure_dir(&self.data_dir, &board_rel(id).join("images"))?;
        Ok(())
    }

    fn load_folders(&self) -> Result<Vec<String>, CoreError> {
        match read_optional(&self.data_dir, Path::new("folders.json"))? {
            None => Ok(Vec::new()),
            Some(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
            }
        }
    }

    fn normalize_folder(&self, folder: Option<&str>) -> Result<Option<String>, CoreError> {
        let Some(folder) = folder.filter(|value| !value.is_empty()) else {
            return Ok(None);
        };
        let name = validate_path_component(folder)?;
        self.load_folders()?
            .into_iter()
            .find(|item| names_equal(item, &name))
            .map(Some)
            .ok_or(CoreError::InvalidId)
    }

    fn ensure_unique_name(
        &self,
        folder: &Option<String>,
        name: &str,
        except: Option<&str>,
    ) -> Result<(), CoreError> {
        let lower = name.to_lowercase();
        for document in self.list_boards()? {
            if except == Some(document.id.as_str()) {
                continue;
            }
            let same_folder = match (&document.folder, folder) {
                (None, None) => true,
                (Some(left), Some(right)) => names_equal(left, right),
                _ => false,
            };
            if same_folder && document.name.to_lowercase() == lower {
                return Err(CoreError::PathViolation);
            }
        }
        Ok(())
    }

    fn unique_copy_name(&self, folder: Option<&String>, name: &str) -> Result<String, CoreError> {
        let folder = folder.cloned();
        let first = format!("{name} copy");
        if self.ensure_unique_name(&folder, &first, None).is_ok() {
            return Ok(first);
        }
        for index in 2..1000 {
            let candidate = format!("{name} copy {index}");
            if self.ensure_unique_name(&folder, &candidate, None).is_ok() {
                return Ok(candidate);
            }
        }
        Err(CoreError::PathViolation)
    }

    fn trash_rel(&self, rel: &Path) -> Result<(), CoreError> {
        let rel = normalize_rel(rel)?;
        reject_symlinks(&self.data_dir, &rel)?;
        let target = self.data_root.join(&rel);
        let meta = std::fs::symlink_metadata(&target).map_err(|_| CoreError::IoError)?;
        if meta.file_type().is_symlink() {
            return Err(CoreError::PathViolation);
        }
        let canon = std::fs::canonicalize(&target).map_err(|_| CoreError::IoError)?;
        if !path_within(&canon, &self.data_root) {
            return Err(CoreError::PathViolation);
        }
        move_to_trash(&canon)
    }
}

fn move_to_trash(path: &Path) -> Result<(), CoreError> {
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut context = trash::TrashContext::new();
    #[cfg(target_os = "macos")]
    {
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        context.set_delete_method(DeleteMethod::NsFileManager);
    }
    #[cfg(target_os = "windows")]
    {
        let stripped = strip_verbatim_prefix(path);
        delete_with_retry(&context, &stripped)
    }
    #[cfg(not(target_os = "windows"))]
    {
        context.delete(path).map_err(|_| CoreError::IoError)
    }
}

#[cfg(target_os = "windows")]
fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    let text = path.as_os_str().to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        let mut unc = String::from(r"\\");
        unc.push_str(rest);
        return PathBuf::from(unc);
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest.to_owned());
    }
    path.to_path_buf()
}

#[cfg(target_os = "windows")]
fn delete_with_retry(context: &trash::TrashContext, path: &Path) -> Result<(), CoreError> {
    const MAX_RETRIES: u32 = 4;
    let mut attempt = 0u32;
    loop {
        match context.delete(path) {
            Ok(()) => return Ok(()),
            Err(error) if windows_trash_error_is_transient(&error) && attempt < MAX_RETRIES => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => return Err(CoreError::IoError),
        }
    }
}

#[cfg(target_os = "windows")]
fn windows_trash_error_is_transient(error: &trash::Error) -> bool {
    match error {
        trash::Error::Os { code, description } => {
            windows_os_code_is_transient(*code) || description_is_transient(description)
        }
        _ => false,
    }
}

#[cfg(target_os = "windows")]
fn windows_os_code_is_transient(code: i32) -> bool {
    matches!(
        code as u32,
        5 | 32
            | 33
            | 145
            | 0x8007_0005
            | 0x8007_0020
            | 0x8007_0021
            | 0x8007_0091
            | 0x8027_0021
            | 0x8027_0027
            | 0x8027_0028
            | 0x8027_003D
    )
}

#[cfg(target_os = "windows")]
fn description_is_transient(description: &str) -> bool {
    let lower = description.to_ascii_lowercase();
    lower.contains("sharing violation")
        || lower.contains("in use by another process")
        || lower.contains("lock violation")
}

pub fn list_local_skills() -> Vec<LocalSkillInfo> {
    let mut skills = Vec::new();
    let Some(home) = user_home_dir() else {
        return skills;
    };
    collect_skills(&home.join(".claude/skills"), "claude", &mut skills);
    collect_skills(&home.join(".agents/skills"), "agents", &mut skills);
    skills.sort_by(|left, right| {
        left.source
            .cmp(&right.source)
            .then(left.name.cmp(&right.name))
    });
    skills
}

fn collect_skills(dir: &Path, source: &str, out: &mut Vec<LocalSkillInfo>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(meta) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if name.starts_with('.') || name.is_empty() {
            continue;
        }
        if meta.is_dir() || name.ends_with(".md") {
            let skill_name = name.strip_suffix(".md").unwrap_or(&name);
            if !skill_name.is_empty() {
                out.push(LocalSkillInfo {
                    name: skill_name.to_owned(),
                    source: source.to_owned(),
                });
            }
        }
    }
}

#[derive(Debug, Serialize, serde::Deserialize)]
struct SyncFolderFile {
    path: String,
}

fn asset_name_ok(name: &str) -> bool {
    !name.is_empty()
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
        && !name.contains("..")
        && validate_path_component(name).is_ok()
}

fn validate_private_config_name(name: &str) -> Result<(), CoreError> {
    if matches!(name, "sync_ledger.json" | "shares.json") {
        Ok(())
    } else {
        Err(CoreError::InvalidId)
    }
}

fn validate_relay_url(url: &str) -> Result<(), CoreError> {
    let parsed = url::Url::parse(url).map_err(|_| CoreError::InvalidId)?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::InvalidId);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.host_str().is_none() {
        return Err(CoreError::InvalidId);
    }
    Ok(())
}

fn default_device_name() -> String {
    std::env::var("HOSTNAME")
        .ok()
        .filter(|name| !name.trim().is_empty() && name.len() <= 120)
        .unwrap_or_else(|| "BranchSpace".to_owned())
}

fn default_sync_config() -> SyncConfig {
    SyncConfig {
        mode: SyncMode::Off,
        relay_url: None,
        device_id: Uuid::new_v4().to_string(),
        device_name: default_device_name(),
        auto_sync: true,
        has_relay_token: false,
        has_folder_target: false,
        folder_display_name: None,
        synced_board_ids: Vec::new(),
        synced_folders: Vec::new(),
        local_relay_port: 47840,
        local_relay_lan: false,
    }
}

fn empty_board(id: String, name: String, folder: Option<String>, now: i64) -> BoardDocument {
    BoardDocument {
        id,
        name,
        folder,
        revision: 0,
        view_mode: ViewMode::Canvas,
        last_viewport: Viewport {
            x: 0.0,
            y: 0.0,
            zoom: 1.0,
        },
        last_active_node_id: None,
        created_at: now,
        updated_at: now,
        nodes: Vec::new(),
        edges: Vec::new(),
    }
}

fn default_config() -> AppConfig {
    AppConfig {
        theme: ThemeMode::System,
        navigation: NavigationSettings {
            gesture_preset: GesturePreset::Trackpad,
            pinch_zoom_sensitivity: 8,
        },
        edge_style: EdgeStyle::Default,
        ui_sounds: false,
        record_history: true,
        global_shortcut: "Alt+/".to_owned(),
        providers: Vec::new(),
        provider_summaries: Vec::new(),
        personas: Vec::new(),
        mcp_servers: Vec::new(),
        skills: Vec::new(),
        cli_agents: Vec::<CliAgentStatus>::new(),
        default_chat_model: None,
        default_title_model: None,
        default_orchestrator_model: None,
        claude_code_options: None,
        codex_options: None,
    }
}

fn board_rel(id: &str) -> PathBuf {
    PathBuf::from("boards").join(id)
}

fn board_json(id: &str) -> PathBuf {
    board_rel(id).join("board.json")
}

fn history_file(id: &str) -> PathBuf {
    board_rel(id).join("history.jsonl")
}

fn context_file(id: &str) -> PathBuf {
    board_rel(id).join("board-context.md")
}

fn names_equal(left: &str, right: &str) -> bool {
    left.to_lowercase() == right.to_lowercase()
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn path_within(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
}

fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

fn default_config_root(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home.join("Library/Application Support/BranchSpace/config")
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Roaming"))
            .join("BranchSpace")
            .join("config")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("branchspace")
    }
}

fn set_private_dir_mode(builder: &mut DirBuilder) {
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    #[cfg(not(unix))]
    {
        let _ = builder;
    }
}

fn open_private_options(options: &mut OpenOptions) {
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    #[cfg(not(unix))]
    {
        let _ = options;
    }
}

fn set_private_file_mode(file: &mut cap_std::fs::File) -> Result<(), CoreError> {
    #[cfg(unix)]
    {
        use cap_std::fs::PermissionsExt;
        file.set_permissions(cap_std::fs::Permissions::from_mode(0o600))
            .map_err(|_| CoreError::IoError)?;
    }
    #[cfg(not(unix))]
    {
        let _ = file;
    }
    Ok(())
}

fn create_private_dir(path: &Path) -> Result<(), CoreError> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path).or_else(|err| {
        if path.is_dir() {
            Ok(())
        } else {
            let _ = err;
            Err(CoreError::IoError)
        }
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| CoreError::IoError)?;
    }
    Ok(())
}

fn normalize_rel(path: &Path) -> Result<PathBuf, CoreError> {
    if path.as_os_str().is_empty() {
        return Err(CoreError::PathViolation);
    }
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(part) => {
                let text = part.to_str().ok_or(CoreError::PathViolation)?;
                out.push(validate_path_component(text)?);
            }
            Component::CurDir => {}
            Component::RootDir | Component::ParentDir | Component::Prefix(_) => {
                return Err(CoreError::PathViolation);
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(CoreError::PathViolation);
    }
    Ok(out)
}

fn reject_symlinks(dir: &Dir, path: &Path) -> Result<(), CoreError> {
    let mut cursor = PathBuf::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err(CoreError::PathViolation);
        };
        cursor.push(part);
        match dir.symlink_metadata(&cursor) {
            Ok(meta) if meta.is_symlink() => return Err(CoreError::PathViolation),
            Ok(_) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(CoreError::IoError),
        }
    }
    Ok(())
}

fn ensure_dir(dir: &Dir, path: &Path) -> Result<(), CoreError> {
    let path = normalize_rel(path)?;
    reject_symlinks(dir, &path)?;
    match dir.symlink_metadata(&path) {
        Ok(meta) if meta.is_dir() && !meta.is_symlink() => return Ok(()),
        Ok(_) => return Err(CoreError::PathViolation),
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(_) => return Err(CoreError::IoError),
    }
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    set_private_dir_mode(&mut builder);
    dir.create_dir_with(&path, &builder)
        .map_err(|_| CoreError::IoError)
}

fn atomic_write(dir: &Dir, path: &Path, bytes: &[u8], sync: bool) -> Result<(), CoreError> {
    let path = normalize_rel(path)?;
    reject_symlinks(dir, &path)?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            ensure_dir(dir, parent)?;
        }
    }
    let mut temp = path.clone();
    temp.set_file_name(format!(".{}.tmp", Uuid::new_v4()));
    let temp = normalize_rel(&temp)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    open_private_options(&mut options);
    let write_result = (|| {
        let mut file = dir
            .open_with(&temp, &options)
            .map_err(|_| CoreError::IoError)?;
        set_private_file_mode(&mut file)?;
        file.write_all(bytes).map_err(|_| CoreError::IoError)?;
        if sync {
            file.sync_all().map_err(|_| CoreError::IoError)?;
        }
        drop(file);
        dir.rename(&temp, dir, &path)
            .map_err(|_| CoreError::IoError)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = dir.remove_file(&temp);
    }
    write_result
}

fn append_bytes(dir: &Dir, path: &Path, bytes: &[u8], sync: bool) -> Result<(), CoreError> {
    let path = normalize_rel(path)?;
    reject_symlinks(dir, &path)?;
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            ensure_dir(dir, parent)?;
        }
    }
    let needs_newline = match dir.metadata(&path) {
        Ok(meta) if meta.len() > 0 => {
            let mut file = dir.open(&path).map_err(|_| CoreError::IoError)?;
            file.seek(SeekFrom::End(-1))
                .map_err(|_| CoreError::IoError)?;
            let mut last = [0u8; 1];
            file.read_exact(&mut last).map_err(|_| CoreError::IoError)?;
            last[0] != b'\n'
        }
        _ => false,
    };
    let mut options = OpenOptions::new();
    options.create(true).append(true).write(true);
    open_private_options(&mut options);
    let mut file = dir
        .open_with(&path, &options)
        .map_err(|_| CoreError::IoError)?;
    set_private_file_mode(&mut file)?;
    if needs_newline {
        file.write_all(b"\n").map_err(|_| CoreError::IoError)?;
    }
    file.write_all(bytes).map_err(|_| CoreError::IoError)?;
    if sync {
        file.sync_all().map_err(|_| CoreError::IoError)?;
    }
    Ok(())
}

fn read_bytes(dir: &Dir, path: &Path) -> Result<Vec<u8>, CoreError> {
    let path = normalize_rel(path)?;
    reject_symlinks(dir, &path)?;
    dir.read(&path).map_err(|_| CoreError::IoError)
}

fn read_optional(dir: &Dir, path: &Path) -> Result<Option<Vec<u8>>, CoreError> {
    let path = normalize_rel(path)?;
    reject_symlinks(dir, &path)?;
    match dir.read(&path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(CoreError::IoError),
    }
}

fn write_json<T: Serialize>(
    dir: &Dir,
    path: &Path,
    value: &T,
    sync: bool,
) -> Result<(), CoreError> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| CoreError::SerializationError)?;
    atomic_write(dir, path, &bytes, sync)
}

fn read_json_vec<T: DeserializeOwned>(dir: &Dir, name: &str) -> Result<Vec<T>, CoreError> {
    match read_optional(dir, Path::new(name))? {
        None => Ok(Vec::new()),
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError),
    }
}

fn load_files_map(dir: &Dir, board: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let files = board.join("files");
    let Ok(entries) = dir.read_dir(&files) else {
        return map;
    };
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".md") else {
            continue;
        };
        if validate_entity_id(stem).is_err() {
            continue;
        }
        let path = files.join(&name);
        let Ok(bytes) = read_bytes(dir, &path) else {
            continue;
        };
        if let Ok(text) = String::from_utf8(bytes) {
            map.insert(stem.to_owned(), text);
        }
    }
    map
}

fn copy_children(dir: &Dir, from: &Path, to: &Path) -> Result<(), CoreError> {
    let Ok(entries) = dir.read_dir(from) else {
        return Ok(());
    };
    ensure_dir(dir, to)?;
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if validate_path_component(&name).is_err() {
            continue;
        }
        let src = from.join(&name);
        let Ok(meta) = dir.symlink_metadata(&src) else {
            continue;
        };
        if meta.is_symlink() || !meta.is_file() {
            continue;
        }
        let bytes = read_bytes(dir, &src)?;
        atomic_write(dir, &to.join(name), &bytes, true)?;
    }
    Ok(())
}

fn read_outside_file(path: &Path) -> Result<Vec<u8>, CoreError> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| CoreError::PathViolation)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CoreError::PathViolation);
    }
    if meta.len() > 64 * 1024 * 1024 {
        return Err(CoreError::IoError);
    }
    std::fs::read(path).map_err(|_| CoreError::IoError)
}

fn sniff_asset(bytes: &[u8], hint: Option<&str>) -> (&'static str, &'static str) {
    if bytes.starts_with(b"%PDF-") {
        return ("application/pdf", "pdf");
    }
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n']) {
        return ("image/png", "png");
    }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return ("image/jpeg", "jpg");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return ("image/gif", "gif");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return ("image/webp", "webp");
    }
    if bytes.starts_with(b"PK\x03\x04") {
        if zip_has(bytes, "word/document.xml") {
            return (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                "docx",
            );
        }
        if zip_has(bytes, "mimetype") {
            return ("application/epub+zip", "epub");
        }
        return ("application/zip", "zip");
    }
    if let Some(ext) = hint {
        let ext = ext.trim_start_matches('.').to_ascii_lowercase();
        let mapped = match ext.as_str() {
            "md" | "markdown" => Some(("text/markdown", "md")),
            "txt" => Some(("text/plain", "txt")),
            "json" => Some(("application/json", "json")),
            "csv" => Some(("text/csv", "csv")),
            "tsv" => Some(("text/tab-separated-values", "tsv")),
            "html" | "htm" => Some(("text/html", "html")),
            "xml" => Some(("application/xml", "xml")),
            "svg" => Some(("image/svg+xml", "svg")),
            _ => None,
        };
        if let Some(pair) = mapped {
            if std::str::from_utf8(bytes).is_ok() {
                return pair;
            }
        }
    }
    if std::str::from_utf8(bytes).is_ok() {
        ("text/plain", "txt")
    } else {
        ("application/octet-stream", "bin")
    }
}

fn zip_has(bytes: &[u8], name: &str) -> bool {
    let Ok(mut archive) = zip::ZipArchive::new(std::io::Cursor::new(bytes)) else {
        return false;
    };
    let found = archive.by_name(name).is_ok();
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::File as StdFile;

    use crate::models::{
        ChatMode, ChatNodeData, ContextMode, MessagePart, MessageRole, NodePosition, NodeType,
        ProviderKind,
    };

    struct TempRoot(PathBuf);

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_manager() -> (TempRoot, StorageManager) {
        let root = std::env::temp_dir().join(format!("branchspace-b1-{}", Uuid::new_v4()));
        let manager =
            StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work"))
                .expect("open");
        (TempRoot(root), manager)
    }

    fn chat_message(id: &str, text: &str, streaming: bool) -> ChatMessage {
        ChatMessage {
            id: id.to_owned(),
            role: MessageRole::Assistant,
            parts: vec![MessagePart::Text {
                text: text.to_owned(),
            }],
            created_at: 5,
            is_streaming: streaming,
            parent_message_id: None,
        }
    }

    fn chat_node(messages: Vec<ChatMessage>) -> crate::models::BoardNode {
        crate::models::BoardNode {
            id: "chat1".to_owned(),
            node_type: NodeType::Chat,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: Some(320.0),
            height: Some(240.0),
            parent_id: None,
            style: None,
            data: NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Agent,
                context_mode: ContextMode::Smart,
                messages,
                is_streaming: false,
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

    #[test]
    fn list_boards_skips_unreadable_board_file() {
        let (_guard, manager) = temp_manager();
        let good = empty_board("goodboard".to_owned(), "Good".to_owned(), None, 1);
        manager.ensure_board_dirs(&good.id).expect("dirs");
        write_json(&manager.data_dir, &board_json(&good.id), &good, true).expect("write good");
        manager.ensure_board_dirs("badboard").expect("bad dirs");
        atomic_write(
            &manager.data_dir,
            &board_json("badboard"),
            b"{not-json",
            true,
        )
        .expect("write bad");
        let listed = manager.list_boards().expect("list");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "goodboard");
        assert_eq!(listed[0].name, "Good");
    }

    #[tokio::test]
    async fn delete_folder_unfiles_boards_instead_of_trashing_them() {
        let (_guard, manager) = temp_manager();
        manager.create_folder("Keepers").unwrap();
        let board = manager.create_board("Survivor", Some("Keepers")).unwrap();
        manager.delete_folder("Keepers").await.unwrap();
        assert!(manager.board_on_disk(&board.id).unwrap());
        let loaded = manager.load_board(&board.id).await.unwrap();
        assert_eq!(loaded.folder, None);
        let listed = manager.list_boards().unwrap();
        assert!(listed.iter().any(|entry| entry.id == board.id));
    }

    #[test]
    fn cap_std_rejects_symlinks_and_duplicate_folder_case() {
        let (guard, manager) = temp_manager();
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let outside = guard.0.join("secret.txt");
            std::fs::write(&outside, b"secret").unwrap();
            symlink(&outside, manager.data_root().join("escape")).unwrap();
            assert_eq!(
                manager.read_data_bytes(Path::new("escape")).unwrap_err(),
                CoreError::PathViolation
            );
            symlink(&outside, manager.data_root().join("boards").join("leak")).unwrap();
            assert_eq!(
                manager
                    .read_data_bytes(Path::new("boards/leak"))
                    .unwrap_err(),
                CoreError::PathViolation
            );
        }
        #[cfg(not(unix))]
        {
            let _ = &guard;
        }
        manager.create_folder("Notes").unwrap();
        assert_eq!(
            manager.create_folder("notes").unwrap_err(),
            CoreError::PathViolation
        );
        assert_eq!(manager.list_folders().unwrap(), vec!["Notes".to_owned()]);
    }

    #[test]
    fn config_roundtrip_and_workspace_stays_outside_data() {
        let (_guard, manager) = temp_manager();
        let mut config = manager.load_config().unwrap();
        config.ui_sounds = true;
        config.providers.push(ProviderConfig {
            id: "openai".to_owned(),
            kind: ProviderKind::OpenAi,
            display_name: "OpenAI".to_owned(),
            enabled: true,
            base_url: None,
            wire_protocol: None,
        });
        manager.save_config(&config).unwrap();
        assert!(manager.load_config().unwrap().ui_sounds);
        assert_eq!(manager.load_providers().unwrap().len(), 1);
        manager
            .save_models(&[ModelConfig {
                provider_id: "openai".to_owned(),
                model_id: "gpt".to_owned(),
                display_name: None,
            }])
            .unwrap();
        assert_eq!(manager.load_models().unwrap()[0].model_id, "gpt");
        let nested = manager.data_root().join("nested-work");
        std::fs::create_dir_all(&nested).unwrap();
        let bad = manager.issue_directory_grant(&nested).unwrap();
        assert!(manager
            .resolve_agent_workspace("board1", Some(&bad))
            .is_err());
        assert!(list_local_skills()
            .iter()
            .all(|skill| !skill.name.is_empty()));
    }

    #[tokio::test]
    async fn actor_revision_streaming_hold_and_torn_history() {
        let (_guard, manager) = temp_manager();
        let created = manager.create_board("Alpha", None).unwrap();
        assert_eq!(created.revision, 0);
        let mut rx = manager.subscribe(&created.id).unwrap();
        let mut next = created.clone();
        next.nodes.push(chat_node(Vec::new()));
        let saved = manager.save_board(0, next).await.unwrap();
        assert_eq!(saved.revision, 1);
        let event = rx.recv().await.unwrap();
        assert_eq!(event.revision, 1);
        let conflict = manager.save_board(0, saved.clone()).await.unwrap_err();
        assert_eq!(
            conflict,
            CoreError::RevisionConflict {
                expected: 1,
                actual: 0
            }
        );
        let history_before = manager.read_history(&created.id).unwrap().len();
        let streaming_rev = manager
            .patch_nodes(
                &created.id,
                1,
                vec![NodeMessagePatch {
                    node_id: "chat1".to_owned(),
                    message: chat_message("m1", "partial token", true),
                }],
            )
            .await
            .unwrap();
        assert_eq!(streaming_rev, 2);
        let coalesced = manager
            .patch_nodes(
                &created.id,
                streaming_rev,
                vec![NodeMessagePatch {
                    node_id: "chat1".to_owned(),
                    message: chat_message("m1", "partial token more", true),
                }],
            )
            .await
            .unwrap();
        assert_eq!(coalesced, streaming_rev);
        let raw_history =
            String::from_utf8(manager.read_data_bytes(&history_file(&created.id)).unwrap())
                .unwrap();
        assert!(!raw_history.contains("partial token"));
        assert_eq!(
            manager.read_history(&created.id).unwrap().len(),
            history_before
        );
        let final_rev = manager
            .commit_message_final(
                &created.id,
                streaming_rev,
                "chat1",
                chat_message("m1", "final answer", false),
            )
            .await
            .unwrap();
        assert_eq!(final_rev, 3);
        let mut history_path = manager.data_root().join("boards").join(&created.id);
        history_path.push("history.jsonl");
        let mut file = StdFile::options().append(true).open(&history_path).unwrap();
        file.write_all(b"{\"v\":1,\"t\":9,\"event\":{\"op\":\"nodeAdd\"")
            .unwrap();
        drop(file);
        let recovered = manager.read_history(&created.id).unwrap();
        assert!(recovered.iter().any(|entry| match &entry.event {
            HistoryEvent::MessageAdd { message, .. }
            | HistoryEvent::MessageUpdate { message, .. } => {
                message.parts.iter().any(
                    |part| matches!(part, MessagePart::Text { text } if text == "final answer"),
                )
            }
            _ => false,
        }));
        assert!(recovered.len() < raw_history.lines().count() + 3);
        let replay = manager.replay_board(&created.id).unwrap();
        assert!(!replay.is_empty());
        manager.create_folder("Notes").unwrap();
        let moved = manager
            .move_board(&created.id, Some("Notes"), final_rev)
            .await
            .unwrap();
        assert_eq!(moved.folder.as_deref(), Some("Notes"));
        let renamed = manager
            .rename_board(&created.id, "Beta", moved.revision)
            .await
            .unwrap();
        assert_eq!(renamed.name, "Beta");
        assert_eq!(manager.search_boards("beta").unwrap().len(), 1);
        let duplicate = manager.duplicate_board(&created.id).await.unwrap();
        assert_ne!(duplicate.id, created.id);
        assert!(duplicate.name.to_lowercase().contains("copy"));
        manager
            .save_processed_markdown(&created.id, "chat1", "문서")
            .unwrap();
        assert_eq!(
            manager
                .read_node_document_text(&created.id, "chat1")
                .unwrap(),
            "문서"
        );
        manager
            .write_node_delimited(&created.id, "chat1", "a\tb")
            .unwrap();
        assert_eq!(
            manager.read_node_delimited(&created.id, "chat1").unwrap(),
            "a\tb"
        );
        let picture = _guard.0.join("pic.png");
        std::fs::write(&picture, b"\x89PNG\r\n\x1a\nimage").unwrap();
        let grant = manager.issue_file_grant(&picture).unwrap();
        let imported = manager.import_image_grant(&created.id, &grant).unwrap();
        assert!(imported.storage_name.ends_with(".png"));
        assert!(manager.import_image_grant(&created.id, &grant).is_err());
        let workspace = manager.resolve_agent_workspace(&created.id, None).unwrap();
        assert!(workspace.starts_with(manager.workspaces_root()));
        assert!(!workspace.starts_with(manager.data_root()));
        manager.delete_board(&duplicate.id).await.unwrap();
        assert!(manager
            .list_boards()
            .unwrap()
            .iter()
            .all(|board| board.id != duplicate.id));
        manager.delete_folder("Notes").await.unwrap();
        assert!(manager.list_folders().unwrap().is_empty());
    }

    #[tokio::test]
    async fn latest_checkpoint_keeps_interleaved_board_edits() {
        let (_guard, manager) = temp_manager();
        let created = manager.create_board("Stream", None).unwrap();
        let mut document = created.clone();
        document.nodes.push(chat_node(Vec::new()));
        let saved = manager.save_board(0, document).await.unwrap();
        let checkpoint = manager
            .patch_node_message_latest(
                &created.id,
                NodeMessagePatch {
                    node_id: "chat1".into(),
                    message: chat_message("m1", "partial", true),
                },
            )
            .await
            .unwrap();
        assert!(checkpoint > saved.revision);
        let mut concurrent = manager.load_board(&created.id).await.unwrap();
        concurrent.nodes[0].position.x = 42.0;
        if let NodeData::Chat(chat) = &mut concurrent.nodes[0].data {
            chat.chat_mode = ChatMode::Orchestrator;
            chat.prior_mode = Some(ChatMode::Agent);
            chat.mode_switched = Some(true);
        }
        let edited = manager.save_board(checkpoint, concurrent).await.unwrap();
        let final_rev = manager
            .commit_message_final_latest(&created.id, "chat1", chat_message("m1", "done", false))
            .await
            .unwrap();
        assert!(final_rev > edited.revision);
        let loaded = manager.load_board(&created.id).await.unwrap();
        assert_eq!(loaded.nodes[0].position.x, 42.0);
        let NodeData::Chat(chat) = &loaded.nodes[0].data else {
            panic!("chat");
        };
        assert_eq!(chat.chat_mode, ChatMode::Orchestrator);
        assert_eq!(chat.prior_mode, Some(ChatMode::Agent));
        assert_eq!(chat.mode_switched, Some(true));
        assert!(!chat.is_streaming);
        assert!(chat.messages.iter().any(|message| {
            message
                .parts
                .iter()
                .any(|part| matches!(part, MessagePart::Text { text } if text == "done"))
        }));
        manager.flush_and_shutdown_all().await.unwrap();
        let reopened = manager.load_board(&created.id).await.unwrap();
        assert_eq!(reopened.revision, final_rev);
    }

    #[tokio::test]
    async fn reader_sidecar_tracks_source_and_clear_removes_both_files() {
        let (_guard, manager) = temp_manager();
        let created = manager.create_board("Reader", None).unwrap();
        let metadata = ProcessedReaderMetadata {
            storage_name: "guide.pdf".to_owned(),
            reader_mode: "ai".to_owned(),
            provider_id: Some("openai".to_owned()),
            model_id: Some("gpt-4o".to_owned()),
        };
        manager
            .save_processed_markdown(&created.id, "node-1", "reader text")
            .unwrap();
        manager
            .save_processed_reader_metadata(&created.id, "node-1", &metadata)
            .unwrap();
        assert_eq!(
            manager
                .read_processed_reader_metadata(&created.id, "node-1")
                .unwrap(),
            Some(metadata.clone())
        );

        manager
            .save_processed_markdown(&created.id, "node-1", "replacement text")
            .unwrap();
        assert_eq!(
            manager
                .read_processed_reader_metadata(&created.id, "node-1")
                .unwrap(),
            None,
            "writing new processed text must invalidate the old reader sidecar"
        );

        manager
            .save_processed_reader_metadata(&created.id, "node-1", &metadata)
            .unwrap();
        manager
            .clear_processed_markdown(&created.id, "node-1")
            .unwrap();
        assert!(manager
            .read_node_document_text(&created.id, "node-1")
            .is_err());
        assert_eq!(
            manager
                .read_processed_reader_metadata(&created.id, "node-1")
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn append_repairs_torn_history_line() {
        let (_guard, manager) = temp_manager();
        let created = manager.create_board("Torn", None).unwrap();
        let mut document = created.clone();
        document.nodes.push(chat_node(Vec::new()));
        let saved = manager.save_board(0, document).await.unwrap();
        let mut history_path = manager.data_root().join("boards").join(&created.id);
        history_path.push("history.jsonl");
        let mut file = StdFile::options().append(true).open(&history_path).unwrap();
        file.write_all(b"{\"v\":1,\"t\":1,\"event\":{\"op\":\"torn")
            .unwrap();
        drop(file);
        manager
            .commit_message_final_latest(
                &created.id,
                "chat1",
                chat_message("m-torn", "recovered", false),
            )
            .await
            .unwrap();
        let history = manager.read_history(&created.id).unwrap();
        assert!(history.iter().any(|entry| match &entry.event {
            HistoryEvent::MessageAdd { message, .. }
            | HistoryEvent::MessageUpdate { message, .. } => {
                message.id == "m-torn"
            }
            _ => false,
        }));
        let _ = saved;
    }

    #[tokio::test]
    async fn node_workspace_binding_survives_reopen_and_rejects_config_root() {
        let (guard, manager) = temp_manager();
        let outside = guard.0.join("agent-work");
        std::fs::create_dir_all(&outside).unwrap();
        let board = manager.create_board("Bound", None).unwrap();
        let grant = manager.issue_directory_grant(&outside).unwrap();
        let bound = manager
            .bind_node_workspace(&board.id, "node1", &grant)
            .unwrap();
        assert_eq!(bound, std::fs::canonicalize(&outside).unwrap());
        let turn2 = manager
            .resolve_node_workspace(&board.id, "node1", None)
            .unwrap();
        assert_eq!(turn2, bound);
        let reopened = StorageManager::open(
            manager.data_root(),
            manager.config_root(),
            manager.workspaces_root(),
        )
        .unwrap();
        let turn3 = reopened
            .resolve_node_workspace(&board.id, "node1", None)
            .unwrap();
        assert_eq!(turn3, bound);
        let inside = manager.config_root().join("secret-dir");
        std::fs::create_dir_all(&inside).unwrap();
        let bad = manager.issue_directory_grant(&inside).unwrap();
        assert!(matches!(
            manager.bind_node_workspace(&board.id, "node2", &bad),
            Err(CoreError::PathViolation)
        ));
    }
}
