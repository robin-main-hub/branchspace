//! Local page service.
//!
//! Transaction order matches the Arin page runtime: idempotency key first, then revision
//! compare-and-swap, then a new revision. Storage is a directory of atomic renames, not a
//! shared database. Restoring a revision appends a new revision; it never rewrites history.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

use crate::fsio::atomic_write;
use crate::relevance::RelevanceSource;
use crate::statuses::{StatusError, StatusStore};
use crate::tasks::{self, TaskChange, TaskItem};

const HISTORY_LIMIT: usize = 50;
const NOTE_NAMESPACE: Uuid = Uuid::from_bytes([
    0x6f, 0x3c, 0x1a, 0x0e, 0x4b, 0x2d, 0x5e, 0x77, 0x9c, 0x11, 0x8a, 0x2b, 0x4d, 0x6e, 0x0f, 0x13,
]);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevisionConflict {
    pub expected: u64,
    pub actual: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageMutationRequest {
    pub page_id: String,
    pub expected_revision: u64,
    pub operation_id: String,
    pub title: Option<String>,
    pub markdown: String,
    pub author: Option<String>,
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TaskSetRequest {
    pub page_id: String,
    pub expected_revision: u64,
    pub operation_id: String,
    pub changes: Vec<TaskChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum StatusPatch {
    Set { status_id: String },
    Clear,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PageMetaPatchRequest {
    pub page_id: String,
    pub expected_revision: u64,
    pub operation_id: String,
    #[serde(default)]
    pub status: Option<StatusPatch>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageRef {
    pub page_id: String,
    pub revision: u64,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageReceipt {
    pub page_id: String,
    pub revision: u64,
    pub operation_id: String,
    pub content_sha256: String,
    pub committed_at: String,
    pub request_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct PageChanged {
    pub page_id: String,
    pub revision: u64,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NoteProvenance {
    pub board_id: String,
    pub node_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistorySnapshot {
    pub revision: u64,
    pub title: String,
    pub markdown: String,
    pub author: Option<String>,
    pub tags: Vec<String>,
    #[serde(default)]
    pub status_id: Option<String>,
    pub content_sha256: String,
    pub saved_at: String,
    pub operation_id: String,
    #[serde(default, skip_serializing_if = "is_false")]
    pub task_only: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSummary {
    pub page_id: String,
    pub title: String,
    pub revision: u64,
    pub updated_at: String,
    pub tags: Vec<String>,
    pub status_id: Option<String>,
    pub task_done: u32,
    pub task_total: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageView {
    pub page_id: String,
    pub title: String,
    pub markdown: String,
    pub revision: u64,
    pub author: Option<String>,
    pub tags: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
    pub content_sha256: String,
    pub provenance: Option<NoteProvenance>,
    pub history: Vec<HistorySnapshot>,
    pub status_id: Option<String>,
    pub tasks: Vec<TaskItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PageMeta {
    page_id: String,
    title: String,
    revision: u64,
    author: Option<String>,
    tags: Vec<String>,
    #[serde(default)]
    status_id: Option<String>,
    content_sha256: String,
    created_at: String,
    updated_at: String,
    current_markdown: String,
    provenance: Option<NoteProvenance>,
    history: Vec<HistorySnapshot>,
    receipts: BTreeMap<String, PageReceipt>,
    outbox: Vec<PageChanged>,
    last_operation_id: String,
}

#[derive(Debug, Error)]
pub enum PageError {
    #[error("revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
    #[error("idempotency conflict for {operation_id}")]
    IdempotencyConflict { operation_id: String },
    #[error("page not found: {0}")]
    NotFound(String),
    #[error("revision {revision} not found on page {page_id}")]
    RevisionNotFound { page_id: String, revision: u64 },
    #[error("invalid id")]
    InvalidId,
    #[error("task anchor mismatch: {task_index}")]
    TaskAnchorMismatch { task_index: u32 },
    #[error("invalid task batch: {0}")]
    InvalidTaskBatch(String),
    #[error("unknown status: {0}")]
    UnknownStatus(String),
    #[error("invalid tag: {0}")]
    InvalidTag(String),
    #[error("page integrity failure for {0}")]
    Integrity(String),
    #[error("lock poisoned")]
    LockPoisoned,
    #[error("revision overflow")]
    Overflow,
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
}

pub struct PageStore {
    data_dir: PathBuf,
    pages_root: PathBuf,
    gate: Mutex<()>,
}

pub struct PageService {
    store: PageStore,
}

impl PageService {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, PageError> {
        Ok(Self {
            store: PageStore::open(data_dir)?,
        })
    }

    pub fn list_relevance_sources(&self) -> Result<Vec<RelevanceSource>, PageError> {
        self.store.read_relevance_sources()
    }
}

impl Deref for PageService {
    type Target = PageStore;

    fn deref(&self) -> &Self::Target {
        &self.store
    }
}

impl PageStore {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, PageError> {
        let data_dir = data_dir.as_ref().to_path_buf();
        let pages_root = data_dir.join("pages");
        fs::create_dir_all(pages_root.join("operations"))?;
        Ok(Self {
            data_dir,
            pages_root,
            gate: Mutex::new(()),
        })
    }

    pub fn root(&self) -> &Path {
        &self.data_dir
    }

    pub fn list_pages(&self) -> Result<Vec<PageSummary>, PageError> {
        let _guard = self.lock()?;
        let catalog = StatusStore::open(self.root())
            .map_err(map_status_err)?
            .get()
            .map_err(map_status_err)?;
        let mut pages: Vec<PageSummary> = self
            .read_all_metas()?
            .into_iter()
            .map(|meta| summary_of(meta, &catalog))
            .collect();
        pages.sort_by(|left, right| {
            right
                .updated_at
                .cmp(&left.updated_at)
                .then(left.page_id.cmp(&right.page_id))
        });
        Ok(pages)
    }

    pub fn get_page(&self, page_id: &str) -> Result<PageView, PageError> {
        let _guard = self.lock()?;
        let meta = self
            .load_meta(page_id)?
            .ok_or_else(|| PageError::NotFound(page_id.to_owned()))?;
        self.repair_projection(&meta)?;
        let status_id = self.resolved_status(&meta.status_id)?;
        Ok(view_of(meta, status_id))
    }

    pub fn create_page(
        &self,
        title: &str,
        markdown: &str,
        operation_id: &str,
    ) -> Result<PageRef, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(operation_id)?;
        let digest = digest_value(&serde_json::json!({
            "kind": "create",
            "title": title,
            "markdown": markdown,
            "operation_id": operation_id,
        }))?;
        if let Some(existing) = self.find_receipt(operation_id)? {
            return Ok(replay(existing, &digest)?.into());
        }
        let now = now_rfc3339();
        let page_id = Uuid::new_v4().to_string();
        let receipt = receipt_for(&page_id, 1, operation_id, markdown, &now, &digest);
        let meta = fresh_meta(
            &page_id,
            title.trim(),
            markdown,
            FreshMetaSeed {
                author: None,
                tags: None,
                provenance: None,
                now: &now,
                receipt: &receipt,
            },
        );
        self.commit(&meta, &receipt)?;
        Ok(receipt.into())
    }

    pub fn promote_from_note(
        &self,
        board_id: &str,
        node_id: &str,
        title: &str,
        markdown: &str,
        operation_id: &str,
    ) -> Result<PageRef, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(operation_id)?;
        if board_id.is_empty() || node_id.is_empty() {
            return Err(PageError::InvalidId);
        }
        let digest = digest_value(&serde_json::json!({
            "kind": "promote",
            "board_id": board_id,
            "node_id": node_id,
            "title": title,
            "markdown": markdown,
            "operation_id": operation_id,
        }))?;
        if let Some(existing) = self.find_receipt(operation_id)? {
            return Ok(replay(existing, &digest)?.into());
        }
        let page_id = note_page_id(board_id, node_id);
        if let Some(mut meta) = self.load_meta(&page_id)? {
            let now = now_rfc3339();
            let receipt = receipt_for(
                &meta.page_id,
                meta.revision,
                operation_id,
                &meta.current_markdown,
                &now,
                &digest,
            );
            meta.receipts
                .insert(operation_id.to_owned(), receipt.clone());
            self.commit(&meta, &receipt)?;
            return Ok(receipt.into());
        }
        let now = now_rfc3339();
        let provenance = NoteProvenance {
            board_id: board_id.to_owned(),
            node_id: node_id.to_owned(),
        };
        let receipt = receipt_for(&page_id, 1, operation_id, markdown, &now, &digest);
        let meta = fresh_meta(
            &page_id,
            title.trim(),
            markdown,
            FreshMetaSeed {
                author: None,
                tags: None,
                provenance: Some(provenance),
                now: &now,
                receipt: &receipt,
            },
        );
        self.commit(&meta, &receipt)?;
        Ok(receipt.into())
    }

    pub fn mutate(&self, request: &PageMutationRequest) -> Result<PageReceipt, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(&request.operation_id)?;
        validate_storage_id(&request.page_id)?;
        let digest = digest_value(&serde_json::to_value(request)?)?;
        if let Some(existing) = self.find_receipt(&request.operation_id)? {
            return replay(existing, &digest);
        }
        let mut meta = self
            .load_meta(&request.page_id)?
            .ok_or_else(|| PageError::NotFound(request.page_id.clone()))?;
        if meta.revision != request.expected_revision {
            return Err(PageError::RevisionConflict {
                expected: request.expected_revision,
                actual: meta.revision,
            });
        }
        let now = now_rfc3339();
        let previous = snapshot_of(&meta);
        push_history(&mut meta.history, previous);
        meta.revision = meta.revision.checked_add(1).ok_or(PageError::Overflow)?;
        if let Some(title) = &request.title {
            meta.title = title.trim().to_owned();
        }
        if let Some(author) = &request.author {
            meta.author = Some(author.clone());
        }
        if let Some(tags) = &request.tags {
            meta.tags = normalize_tags(tags)?;
        }
        meta.current_markdown = request.markdown.clone();
        meta.content_sha256 = content_hash(&meta.current_markdown);
        meta.updated_at = now.clone();
        meta.last_operation_id = request.operation_id.clone();
        let receipt = receipt_for(
            &meta.page_id,
            meta.revision,
            &request.operation_id,
            &meta.current_markdown,
            &now,
            &digest,
        );
        meta.outbox.push(PageChanged {
            page_id: meta.page_id.clone(),
            revision: meta.revision,
            operation_id: request.operation_id.clone(),
        });
        meta.receipts
            .insert(request.operation_id.clone(), receipt.clone());
        self.commit(&meta, &receipt)?;
        Ok(receipt)
    }

    pub fn restore_revision(
        &self,
        page_id: &str,
        target_revision: u64,
        expected_revision: u64,
        operation_id: &str,
    ) -> Result<PageReceipt, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(operation_id)?;
        validate_storage_id(page_id)?;
        let digest = digest_value(&serde_json::json!({
            "kind": "restore",
            "page_id": page_id,
            "target_revision": target_revision,
            "expected_revision": expected_revision,
            "operation_id": operation_id,
        }))?;
        if let Some(existing) = self.find_receipt(operation_id)? {
            return replay(existing, &digest);
        }
        let mut meta = self
            .load_meta(page_id)?
            .ok_or_else(|| PageError::NotFound(page_id.to_owned()))?;
        if meta.revision != expected_revision {
            return Err(PageError::RevisionConflict {
                expected: expected_revision,
                actual: meta.revision,
            });
        }
        let restored = if target_revision == meta.revision {
            snapshot_of(&meta)
        } else {
            meta.history
                .iter()
                .find(|snapshot| snapshot.revision == target_revision)
                .cloned()
                .ok_or(PageError::RevisionNotFound {
                    page_id: page_id.to_owned(),
                    revision: target_revision,
                })?
        };
        let now = now_rfc3339();
        let previous = snapshot_of(&meta);
        push_history(&mut meta.history, previous);
        meta.revision = meta.revision.checked_add(1).ok_or(PageError::Overflow)?;
        meta.title = restored.title;
        meta.author = restored.author;
        // Tags are workflow metadata and stay independent of restored content.
        // Workflow status is independent of restored content.
        meta.current_markdown = restored.markdown;
        meta.content_sha256 = content_hash(&meta.current_markdown);
        meta.updated_at = now.clone();
        meta.last_operation_id = operation_id.to_owned();
        let receipt = receipt_for(
            &meta.page_id,
            meta.revision,
            operation_id,
            &meta.current_markdown,
            &now,
            &digest,
        );
        meta.outbox.push(PageChanged {
            page_id: meta.page_id.clone(),
            revision: meta.revision,
            operation_id: operation_id.to_owned(),
        });
        meta.receipts
            .insert(operation_id.to_owned(), receipt.clone());
        self.commit(&meta, &receipt)?;
        Ok(receipt)
    }

    pub fn set_tasks(&self, request: &TaskSetRequest) -> Result<PageReceipt, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(&request.operation_id)?;
        validate_storage_id(&request.page_id)?;
        let digest = digest_value(&serde_json::to_value(request)?)?;
        if let Some(existing) = self.find_receipt(&request.operation_id)? {
            return replay(existing, &digest);
        }
        let mut meta = self
            .load_meta(&request.page_id)?
            .ok_or_else(|| PageError::NotFound(request.page_id.clone()))?;
        if meta.revision != request.expected_revision {
            return Err(PageError::RevisionConflict {
                expected: request.expected_revision,
                actual: meta.revision,
            });
        }
        let markdown = tasks::set_tasks(&meta.current_markdown, &request.changes).map_err(
            |err| match err {
                tasks::TaskError::AnchorMismatch { task_index } => {
                    PageError::TaskAnchorMismatch { task_index }
                }
                tasks::TaskError::EmptyChanges => {
                    PageError::InvalidTaskBatch("empty task changes".to_owned())
                }
                tasks::TaskError::TooManyChanges => {
                    PageError::InvalidTaskBatch("too many task changes".to_owned())
                }
            },
        )?;
        let now = now_rfc3339();
        let mut previous = snapshot_of(&meta);
        previous.task_only = true;
        match meta.history.last_mut() {
            Some(last) if last.task_only => {
                last.saved_at = now.clone();
                last.operation_id = meta.last_operation_id.clone();
            }
            _ => push_history(&mut meta.history, previous),
        }
        meta.revision = meta.revision.checked_add(1).ok_or(PageError::Overflow)?;
        meta.current_markdown = markdown;
        meta.content_sha256 = content_hash(&meta.current_markdown);
        meta.updated_at = now.clone();
        meta.last_operation_id = request.operation_id.clone();
        let receipt = receipt_for(
            &meta.page_id,
            meta.revision,
            &request.operation_id,
            &meta.current_markdown,
            &now,
            &digest,
        );
        meta.outbox.push(PageChanged {
            page_id: meta.page_id.clone(),
            revision: meta.revision,
            operation_id: request.operation_id.clone(),
        });
        meta.receipts
            .insert(request.operation_id.clone(), receipt.clone());
        self.commit(&meta, &receipt)?;
        Ok(receipt)
    }

    pub fn patch_meta(&self, request: &PageMetaPatchRequest) -> Result<PageReceipt, PageError> {
        let _guard = self.lock()?;
        validate_operation_id(&request.operation_id)?;
        validate_storage_id(&request.page_id)?;
        let digest = digest_value(&serde_json::to_value(request)?)?;
        if let Some(existing) = self.find_receipt(&request.operation_id)? {
            return replay(existing, &digest);
        }
        let mut meta = self
            .load_meta(&request.page_id)?
            .ok_or_else(|| PageError::NotFound(request.page_id.clone()))?;
        if meta.revision != request.expected_revision {
            return Err(PageError::RevisionConflict {
                expected: request.expected_revision,
                actual: meta.revision,
            });
        }
        let next_status = match &request.status {
            Some(StatusPatch::Set { status_id }) => {
                let id = status_id.trim();
                if id.is_empty() || !self.status_is_active(id)? {
                    return Err(PageError::UnknownStatus(status_id.clone()));
                }
                Some(Some(id.to_owned()))
            }
            Some(StatusPatch::Clear) => Some(None),
            None => None,
        };
        let next_tags = if let Some(tags) = &request.tags {
            Some(normalize_tags(tags)?)
        } else {
            None
        };
        let now = now_rfc3339();
        if let Some(status_id) = next_status {
            meta.status_id = status_id;
        }
        if let Some(tags) = next_tags {
            meta.tags = tags;
        }
        meta.revision = meta.revision.checked_add(1).ok_or(PageError::Overflow)?;
        meta.content_sha256 = content_hash(&meta.current_markdown);
        meta.updated_at = now.clone();
        meta.last_operation_id = request.operation_id.clone();
        let receipt = receipt_for(
            &meta.page_id,
            meta.revision,
            &request.operation_id,
            &meta.current_markdown,
            &now,
            &digest,
        );
        meta.outbox.push(PageChanged {
            page_id: meta.page_id.clone(),
            revision: meta.revision,
            operation_id: request.operation_id.clone(),
        });
        meta.receipts
            .insert(request.operation_id.clone(), receipt.clone());
        self.commit(&meta, &receipt)?;
        Ok(receipt)
    }

    pub fn outbox(&self) -> Result<Vec<PageChanged>, PageError> {
        let _guard = self.lock()?;
        let mut events = Vec::new();
        for meta in self.read_all_metas()? {
            events.extend(meta.outbox);
        }
        events.sort();
        Ok(events)
    }

    fn commit(&self, meta: &PageMeta, receipt: &PageReceipt) -> Result<(), PageError> {
        let mut stored = meta.clone();
        cap_logs(&mut stored, &receipt.operation_id);
        write_json(&self.meta_path(&stored.page_id)?, &stored)?;
        atomic_write(
            &self.md_path(&stored.page_id)?,
            stored.current_markdown.as_bytes(),
        )?;
        write_json(&self.operation_path(&receipt.operation_id), receipt)?;
        self.project_outbox()?;
        Ok(())
    }

    fn project_outbox(&self) -> Result<(), PageError> {
        let mut events = Vec::new();
        for meta in self.read_all_metas()? {
            events.extend(meta.outbox);
        }
        events.sort();
        let mut body = String::new();
        for event in events {
            body.push_str(&serde_json::to_string(&event)?);
            body.push('\n');
        }
        atomic_write(&self.pages_root.join("outbox.jsonl"), body.as_bytes())?;
        Ok(())
    }

    fn repair_projection(&self, meta: &PageMeta) -> Result<(), PageError> {
        if content_hash(&meta.current_markdown) != meta.content_sha256 {
            return Err(PageError::Integrity(meta.page_id.clone()));
        }
        let path = self.md_path(&meta.page_id)?;
        let needs_repair = match fs::read(&path) {
            Ok(bytes) => content_hash(&String::from_utf8_lossy(&bytes)) != meta.content_sha256,
            Err(err) if err.kind() == io::ErrorKind::NotFound => true,
            Err(err) => return Err(err.into()),
        };
        if needs_repair {
            atomic_write(&path, meta.current_markdown.as_bytes())?;
        }
        Ok(())
    }

    fn find_receipt(&self, operation_id: &str) -> Result<Option<PageReceipt>, PageError> {
        let path = self.operation_path(operation_id);
        if path.exists() {
            let bytes = fs::read(path)?;
            return Ok(Some(serde_json::from_slice(&bytes)?));
        }
        for meta in self.read_all_metas()? {
            if let Some(receipt) = meta.receipts.get(operation_id) {
                return Ok(Some(receipt.clone()));
            }
        }
        Ok(None)
    }

    fn load_meta(&self, page_id: &str) -> Result<Option<PageMeta>, PageError> {
        validate_storage_id(page_id)?;
        let path = self.meta_path(page_id)?;
        if !path.exists() {
            return Ok(None);
        }
        let bytes = fs::read(path)?;
        Ok(Some(serde_json::from_slice(&bytes)?))
    }

    fn read_all_metas(&self) -> Result<Vec<PageMeta>, PageError> {
        let mut metas = Vec::new();
        for entry in fs::read_dir(&self.pages_root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.') || !name.ends_with(".meta.json") {
                continue;
            }
            let Ok(bytes) = fs::read(entry.path()) else {
                continue;
            };
            let Ok(meta) = serde_json::from_slice(&bytes) else {
                continue;
            };
            metas.push(meta);
        }
        Ok(metas)
    }

    fn resolved_status(&self, status_id: &Option<String>) -> Result<Option<String>, PageError> {
        let catalog = StatusStore::open(self.root())
            .map_err(map_status_err)?
            .get()
            .map_err(map_status_err)?;
        Ok(catalog.resolve_status_id(status_id.as_deref()))
    }

    fn status_is_active(&self, status_id: &str) -> Result<bool, PageError> {
        StatusStore::open(self.root())
            .map_err(map_status_err)?
            .has_active(status_id)
            .map_err(map_status_err)
    }

    fn read_relevance_sources(&self) -> Result<Vec<RelevanceSource>, PageError> {
        let _guard = self.lock()?;
        let mut sources = Vec::new();
        for entry in fs::read_dir(&self.pages_root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.') || !name.ends_with(".meta.json") {
                continue;
            }
            let source = read_relevance_record(&fs::read(entry.path())?)?;
            if source.page_id.is_empty() {
                continue;
            }
            sources.push(source);
        }
        sources.sort_by(|left, right| left.page_id.cmp(&right.page_id));
        Ok(sources)
    }

    fn lock(&self) -> Result<MutexGuard<'_, ()>, PageError> {
        self.gate.lock().map_err(|_| PageError::LockPoisoned)
    }

    fn meta_path(&self, page_id: &str) -> Result<PathBuf, PageError> {
        validate_storage_id(page_id)?;
        Ok(self.pages_root.join(format!("{page_id}.meta.json")))
    }

    fn md_path(&self, page_id: &str) -> Result<PathBuf, PageError> {
        validate_storage_id(page_id)?;
        Ok(self.pages_root.join(format!("{page_id}.md")))
    }

    fn operation_path(&self, operation_id: &str) -> PathBuf {
        self.pages_root
            .join("operations")
            .join(format!("{}.json", operation_file_key(operation_id)))
    }
}

struct FreshMetaSeed<'a> {
    author: Option<String>,
    tags: Option<Vec<String>>,
    provenance: Option<NoteProvenance>,
    now: &'a str,
    receipt: &'a PageReceipt,
}

fn fresh_meta(page_id: &str, title: &str, markdown: &str, seed: FreshMetaSeed<'_>) -> PageMeta {
    PageMeta {
        page_id: page_id.to_owned(),
        title: title.to_owned(),
        revision: seed.receipt.revision,
        author: seed.author,
        tags: seed.tags.unwrap_or_default(),
        status_id: None,
        content_sha256: content_hash(markdown),
        created_at: seed.now.to_owned(),
        updated_at: seed.now.to_owned(),
        current_markdown: markdown.to_owned(),
        provenance: seed.provenance,
        history: Vec::new(),
        receipts: BTreeMap::from([(seed.receipt.operation_id.clone(), seed.receipt.clone())]),
        outbox: vec![PageChanged {
            page_id: page_id.to_owned(),
            revision: seed.receipt.revision,
            operation_id: seed.receipt.operation_id.clone(),
        }],
        last_operation_id: seed.receipt.operation_id.clone(),
    }
}

fn receipt_for(
    page_id: &str,
    revision: u64,
    operation_id: &str,
    markdown: &str,
    committed_at: &str,
    request_digest: &str,
) -> PageReceipt {
    PageReceipt {
        page_id: page_id.to_owned(),
        revision,
        operation_id: operation_id.to_owned(),
        content_sha256: content_hash(markdown),
        committed_at: committed_at.to_owned(),
        request_digest: request_digest.to_owned(),
    }
}

fn snapshot_of(meta: &PageMeta) -> HistorySnapshot {
    HistorySnapshot {
        revision: meta.revision,
        title: meta.title.clone(),
        markdown: meta.current_markdown.clone(),
        author: meta.author.clone(),
        tags: meta.tags.clone(),
        status_id: meta.status_id.clone(),
        content_sha256: meta.content_sha256.clone(),
        saved_at: meta.updated_at.clone(),
        operation_id: meta.last_operation_id.clone(),
        task_only: false,
    }
}

fn read_relevance_record(bytes: &[u8]) -> Result<RelevanceSource, PageError> {
    #[derive(Deserialize)]
    struct RelevanceMeta {
        page_id: String,
        title: String,
        #[serde(default)]
        tags: Vec<String>,
        current_markdown: String,
    }
    let record: RelevanceMeta = serde_json::from_slice(bytes)?;
    Ok(RelevanceSource {
        page_id: record.page_id,
        title: record.title,
        tags: record.tags,
        text: record.current_markdown,
    })
}

fn push_history(history: &mut Vec<HistorySnapshot>, snapshot: HistorySnapshot) {
    history.push(snapshot);
    if history.len() > HISTORY_LIMIT {
        let overflow = history.len() - HISTORY_LIMIT;
        history.drain(0..overflow);
    }
}

fn view_of(meta: PageMeta, status_id: Option<String>) -> PageView {
    let tasks = tasks::parse_tasks(&meta.current_markdown);
    PageView {
        page_id: meta.page_id,
        title: meta.title,
        markdown: meta.current_markdown,
        revision: meta.revision,
        author: meta.author,
        tags: meta.tags,
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        content_sha256: meta.content_sha256,
        provenance: meta.provenance,
        history: meta.history,
        status_id,
        tasks,
    }
}

fn summary_of(meta: PageMeta, catalog: &crate::statuses::StatusCatalog) -> PageSummary {
    let parsed = tasks::parse_tasks(&meta.current_markdown);
    PageSummary {
        page_id: meta.page_id,
        title: meta.title,
        revision: meta.revision,
        updated_at: meta.updated_at,
        tags: meta.tags,
        status_id: catalog.resolve_status_id(meta.status_id.as_deref()),
        task_done: u32::try_from(parsed.iter().filter(|task| task.checked).count())
            .unwrap_or(u32::MAX),
        task_total: u32::try_from(parsed.len()).unwrap_or(u32::MAX),
    }
}

fn map_status_err(err: StatusError) -> PageError {
    match err {
        StatusError::Io(source) => PageError::Io(source),
        StatusError::Json(source) => PageError::Json(source),
        StatusError::LockPoisoned => PageError::LockPoisoned,
        StatusError::Overflow => PageError::Overflow,
        other => PageError::UnknownStatus(other.to_string()),
    }
}

const LOG_LIMIT: usize = 200;

fn cap_logs(meta: &mut PageMeta, keep_operation: &str) {
    if meta.outbox.len() > LOG_LIMIT {
        let overflow = meta.outbox.len() - LOG_LIMIT;
        meta.outbox.drain(0..overflow);
    }
    if meta.receipts.len() <= LOG_LIMIT {
        return;
    }
    let mut ordered: Vec<PageReceipt> = meta.receipts.values().cloned().collect();
    ordered.sort_by(|left, right| {
        left.committed_at
            .cmp(&right.committed_at)
            .then(left.operation_id.cmp(&right.operation_id))
    });
    let mut extra = meta.receipts.len() - LOG_LIMIT;
    for receipt in ordered {
        if extra == 0 {
            break;
        }
        if receipt.operation_id == keep_operation {
            continue;
        }
        meta.receipts.remove(&receipt.operation_id);
        extra -= 1;
    }
}

fn normalize_tags(tags: &[String]) -> Result<Vec<String>, PageError> {
    let mut normalized = Vec::new();
    let mut seen = BTreeSet::new();
    for raw in tags {
        let tag = normalize_tag(raw)?;
        let key = tag.to_lowercase();
        if seen.insert(key) {
            normalized.push(tag);
        }
    }
    if normalized.len() > 16 {
        return Err(PageError::InvalidTag("too many tags".to_owned()));
    }
    Ok(normalized)
}

fn normalize_tag(raw: &str) -> Result<String, PageError> {
    if raw.contains(',') || raw.contains('\n') || raw.contains('\r') {
        return Err(PageError::InvalidTag(raw.to_owned()));
    }
    let trimmed = raw.trim().trim_start_matches('#').trim();
    let collapsed = trimmed.split_whitespace().collect::<Vec<_>>().join(" ");
    let len = collapsed.chars().count();
    if !(1..=32).contains(&len) {
        return Err(PageError::InvalidTag(raw.to_owned()));
    }
    Ok(collapsed)
}

fn replay(existing: PageReceipt, digest: &str) -> Result<PageReceipt, PageError> {
    if existing.request_digest != digest {
        return Err(PageError::IdempotencyConflict {
            operation_id: existing.operation_id,
        });
    }
    Ok(existing)
}

fn note_page_id(board_id: &str, node_id: &str) -> String {
    Uuid::new_v5(&NOTE_NAMESPACE, format!("{board_id}\n{node_id}").as_bytes()).to_string()
}

impl From<PageReceipt> for PageRef {
    fn from(receipt: PageReceipt) -> Self {
        PageRef {
            page_id: receipt.page_id,
            revision: receipt.revision,
            operation_id: receipt.operation_id,
        }
    }
}

fn digest_value(value: &serde_json::Value) -> Result<String, PageError> {
    Ok(sha256_hex(&serde_json::to_vec(value)?))
}

fn content_hash(markdown: &str) -> String {
    sha256_hex(markdown.as_bytes())
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn validate_storage_id(id: &str) -> Result<(), PageError> {
    if id.is_empty()
        || id.len() > 80
        || !id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return Err(PageError::InvalidId);
    }
    Ok(())
}

fn validate_operation_id(id: &str) -> Result<(), PageError> {
    if id.is_empty()
        || id.len() > 200
        || id
            .chars()
            .any(|ch| ch.is_control() || ch == '/' || ch == '\\')
    {
        return Err(PageError::InvalidId);
    }
    Ok(())
}

fn operation_file_key(operation_id: &str) -> String {
    if operation_id.len() <= 80
        && operation_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        operation_id.to_owned()
    } else {
        sha256_hex(operation_id.as_bytes())
    }
}

fn write_json(path: &Path, value: &impl Serialize) -> Result<(), PageError> {
    let mut bytes = serde_json::to_vec_pretty(value)?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch() -> PathBuf {
        let path = std::env::temp_dir().join(format!("vellote-pages-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("scratch");
        path
    }

    fn request(
        page_id: &str,
        expected: u64,
        operation_id: &str,
        markdown: &str,
    ) -> PageMutationRequest {
        PageMutationRequest {
            page_id: page_id.to_owned(),
            expected_revision: expected,
            operation_id: operation_id.to_owned(),
            title: None,
            markdown: markdown.to_owned(),
            author: Some("test-author".to_owned()),
            tags: Some(vec!["vellote".to_owned()]),
        }
    }

    #[test]
    fn create_get_list_and_idempotent_replay_does_not_duplicate_revision() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("First", "hello", "op-create")
            .expect("create");
        let replay = pages
            .create_page("First", "hello", "op-create")
            .expect("replay");
        assert_eq!(created, replay);
        assert_eq!(created.revision, 1);
        let page = pages.get_page(&created.page_id).expect("get");
        assert_eq!(page.markdown, "hello");
        assert_eq!(page.history.len(), 0);
        let listed = pages.list_pages().expect("list");
        assert_eq!(listed.len(), 1);
        let md = fs::read_to_string(dir.join("pages").join(format!("{}.md", created.page_id)))
            .expect("md");
        assert_eq!(md, "hello");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn mutate_conflicts_then_replays_exact_receipt() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages.create_page("Note", "v1", "op-c").expect("create");
        let first = pages
            .mutate(&request(&created.page_id, 1, "op-m", "v2"))
            .expect("mutate");
        assert_eq!(first.revision, 2);
        let replay = pages
            .mutate(&request(&created.page_id, 1, "op-m", "v2"))
            .expect("replay");
        assert_eq!(first, replay);
        assert_eq!(pages.get_page(&created.page_id).expect("get").revision, 2);
        let conflict = pages
            .mutate(&request(&created.page_id, 1, "op-other", "v3"))
            .expect_err("conflict");
        assert!(matches!(
            conflict,
            PageError::RevisionConflict {
                expected: 1,
                actual: 2
            }
        ));
        let changed = pages
            .mutate(&request(&created.page_id, 99, "op-m", "different"))
            .expect_err("digest");
        assert!(matches!(changed, PageError::IdempotencyConflict { .. }));
        assert_eq!(
            pages.get_page(&created.page_id).expect("get").markdown,
            "v2"
        );
        let events = pages.outbox().expect("outbox");
        assert_eq!(
            events
                .iter()
                .filter(|event| event.operation_id == "op-m")
                .count(),
            1
        );
        assert!(!dir.join("pages").join("backlinks.json").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn restore_creates_a_new_revision_and_keeps_history() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages.create_page("Note", "one", "op-1").expect("create");
        pages
            .mutate(&request(&created.page_id, 1, "op-2", "two"))
            .expect("mutate");
        let before = pages.get_page(&created.page_id).expect("before");
        let original = before
            .history
            .iter()
            .find(|snapshot| snapshot.revision == 1)
            .expect("rev1")
            .clone();
        assert_eq!(original.markdown, "one");
        let restored = pages
            .restore_revision(&created.page_id, 1, 2, "op-restore")
            .expect("restore");
        assert_eq!(restored.revision, 3);
        let after = pages.get_page(&created.page_id).expect("after");
        assert_eq!(after.markdown, "one");
        assert_eq!(after.revision, 3);
        let still = after
            .history
            .iter()
            .find(|snapshot| snapshot.revision == 1)
            .expect("kept");
        assert_eq!(still, &original);
        assert!(after
            .history
            .iter()
            .any(|snapshot| snapshot.revision == 2 && snapshot.markdown == "two"));
        let replay = pages
            .restore_revision(&created.page_id, 1, 2, "op-restore")
            .expect("replay");
        assert_eq!(replay, restored);
        assert_eq!(
            pages.get_page(&created.page_id).expect("stable").revision,
            3
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn history_is_bounded_without_rewriting_retained_snapshots() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages.create_page("Bound", "v1", "op-b0").expect("create");
        for (expected, step) in (1u64..).zip(1..=51) {
            pages
                .mutate(&request(
                    &created.page_id,
                    expected,
                    &format!("op-b{step}"),
                    &format!("v{}", step + 1),
                ))
                .expect("step");
        }
        let page = pages.get_page(&created.page_id).expect("get");
        assert_eq!(page.revision, 52);
        assert_eq!(page.history.len(), HISTORY_LIMIT);
        assert!(page.history.iter().all(|snapshot| snapshot.revision >= 2));
        assert_eq!(page.history[0].revision, 2);
        assert_eq!(page.history[0].markdown, "v2");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn promote_from_note_is_stable_for_the_same_node() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let first = pages
            .promote_from_note("board-1", "node-9", "From note", "body", "op-promote")
            .expect("promote");
        let again = pages
            .promote_from_note("board-1", "node-9", "From note", "body", "op-promote")
            .expect("replay");
        assert_eq!(first, again);
        let other_op = pages
            .promote_from_note("board-1", "node-9", "Changed", "other", "op-promote-2")
            .expect("same note");
        assert_eq!(other_op.page_id, first.page_id);
        assert_eq!(other_op.revision, first.revision);
        let page = pages.get_page(&first.page_id).expect("get");
        assert_eq!(page.markdown, "body");
        assert_eq!(page.provenance.expect("provenance").node_id, "node-9");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn missing_operation_index_still_replays_from_page_receipt() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Indexed", "body", "op-index")
            .expect("create");
        let op_path = dir.join("pages").join("operations").join("op-index.json");
        fs::remove_file(&op_path).expect("remove index");
        let replay = pages
            .create_page("Indexed", "body", "op-index")
            .expect("scan replay");
        assert_eq!(replay.page_id, created.page_id);
        assert_eq!(replay.revision, 1);
        assert_eq!(pages.list_pages().expect("list").len(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn task_edits_replay_and_anchor_mismatch_does_not_commit() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Tasks", "- [ ] alpha\n- [x] beta\n", "op-task-create")
            .expect("create");
        let request = TaskSetRequest {
            page_id: created.page_id.clone(),
            expected_revision: 1,
            operation_id: "op-task-set".to_owned(),
            changes: vec![TaskChange {
                task_index: 0,
                expected_text: "alpha".to_owned(),
                checked: true,
            }],
        };
        let first = pages.set_tasks(&request).expect("set");
        let replay = pages.set_tasks(&request).expect("replay");
        assert_eq!(first, replay);
        assert_eq!(first.revision, 2);
        let page = pages.get_page(&created.page_id).expect("get");
        assert!(page.tasks[0].checked);
        assert_eq!(page.revision, 2);
        let mismatch = pages
            .set_tasks(&TaskSetRequest {
                page_id: created.page_id.clone(),
                expected_revision: 2,
                operation_id: "op-task-bad".to_owned(),
                changes: vec![TaskChange {
                    task_index: 0,
                    expected_text: "nope".to_owned(),
                    checked: false,
                }],
            })
            .expect_err("anchor");
        assert!(matches!(
            mismatch,
            PageError::TaskAnchorMismatch { task_index: 0 }
        ));
        assert_eq!(
            pages.get_page(&created.page_id).expect("stable").revision,
            2
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn old_meta_without_status_id_still_opens() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Old", "- [ ] keep\n", "op-old")
            .expect("create");
        let path = dir
            .join("pages")
            .join(format!("{}.meta.json", created.page_id));
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("meta")).expect("json");
        value.as_object_mut().expect("object").remove("status_id");
        fs::write(&path, serde_json::to_vec_pretty(&value).expect("encode")).expect("rewrite");
        let page = pages.get_page(&created.page_id).expect("old meta");
        assert_eq!(page.status_id, None);
        assert_eq!(page.tasks.len(), 1);
        assert_eq!(page.tasks[0].text, "keep");
        let listed = pages.list_pages().expect("list");
        assert_eq!(listed[0].task_total, 1);
        assert_eq!(listed[0].task_done, 0);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn patch_meta_sets_status_and_restore_keeps_workflow_status() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Status", "one", "op-status-c")
            .expect("create");
        let patched = pages
            .patch_meta(&PageMetaPatchRequest {
                page_id: created.page_id.clone(),
                expected_revision: 1,
                operation_id: "op-status-set".to_owned(),
                status: Some(StatusPatch::Set {
                    status_id: "status-doing".to_owned(),
                }),
                tags: Some(vec![
                    " #Alpha ".to_owned(),
                    "alpha".to_owned(),
                    "Beta  One".to_owned(),
                ]),
            })
            .expect("patch");
        assert_eq!(patched.revision, 2);
        let replay = pages
            .patch_meta(&PageMetaPatchRequest {
                page_id: created.page_id.clone(),
                expected_revision: 1,
                operation_id: "op-status-set".to_owned(),
                status: Some(StatusPatch::Set {
                    status_id: "status-doing".to_owned(),
                }),
                tags: Some(vec![
                    " #Alpha ".to_owned(),
                    "alpha".to_owned(),
                    "Beta  One".to_owned(),
                ]),
            })
            .expect("replay");
        assert_eq!(patched, replay);
        let page = pages.get_page(&created.page_id).expect("get");
        assert_eq!(page.status_id.as_deref(), Some("status-doing"));
        assert_eq!(page.tags, vec!["Alpha".to_owned(), "Beta One".to_owned()]);
        assert!(page.history.is_empty());
        assert!(pages
            .outbox()
            .expect("outbox")
            .iter()
            .any(|event| event.operation_id == "op-status-set" && event.revision == 2));
        pages
            .mutate(&request(&created.page_id, 2, "op-status-m", "two"))
            .expect("mutate");
        let restored = pages
            .restore_revision(&created.page_id, 2, 3, "op-status-restore")
            .expect("restore");
        assert_eq!(restored.revision, 4);
        let after = pages.get_page(&created.page_id).expect("after");
        assert_eq!(after.markdown, "one");
        assert_eq!(after.status_id.as_deref(), Some("status-doing"));
        let unknown = pages
            .patch_meta(&PageMetaPatchRequest {
                page_id: created.page_id.clone(),
                expected_revision: 4,
                operation_id: "op-status-unknown".to_owned(),
                status: Some(StatusPatch::Set {
                    status_id: "status-missing".to_owned(),
                }),
                tags: None,
            })
            .expect_err("unknown");
        assert!(matches!(unknown, PageError::UnknownStatus(_)));
        let bad_tag = pages
            .patch_meta(&PageMetaPatchRequest {
                page_id: created.page_id.clone(),
                expected_revision: 4,
                operation_id: "op-tag-bad".to_owned(),
                status: None,
                tags: Some(vec!["has,comma".to_owned()]),
            })
            .expect_err("tag");
        assert!(matches!(bad_tag, PageError::InvalidTag(_)));
        assert_eq!(
            pages
                .get_page(&created.page_id)
                .expect("unchanged")
                .revision,
            4
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn repeated_task_toggles_do_not_evict_prose_history() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Prose", "draft 0\n- [ ] alpha\n", "op-prose-0")
            .expect("create");
        for (expected, step) in (1u64..).zip(1..=5) {
            pages
                .mutate(&request(
                    &created.page_id,
                    expected,
                    &format!("op-prose-{step}"),
                    &format!("draft {step}\n- [ ] alpha\n"),
                ))
                .expect("prose");
        }
        let before = pages.get_page(&created.page_id).expect("before");
        assert_eq!(before.history.len(), 5);
        assert!(before.history.iter().all(|snapshot| !snapshot.task_only));
        let mut expected = before.revision;
        for step in 1..=60 {
            let receipt = pages
                .set_tasks(&TaskSetRequest {
                    page_id: created.page_id.clone(),
                    expected_revision: expected,
                    operation_id: format!("op-toggle-{step}"),
                    changes: vec![TaskChange {
                        task_index: 0,
                        expected_text: "alpha".to_owned(),
                        checked: step % 2 == 1,
                    }],
                })
                .expect("toggle");
            expected = receipt.revision;
        }
        let after = pages.get_page(&created.page_id).expect("after");
        assert_eq!(after.revision, before.revision + 60);
        assert_eq!(
            after
                .history
                .iter()
                .filter(|snapshot| snapshot.task_only)
                .count(),
            1
        );
        for snapshot in &before.history {
            assert!(after.history.iter().any(|kept| {
                kept.revision == snapshot.revision
                    && kept.markdown == snapshot.markdown
                    && !kept.task_only
            }));
        }
        assert!(after.history.len() <= before.history.len() + 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn burst_task_toggle_restore_returns_to_initial_state() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let original = "draft\n- [ ] alpha\n";
        let created = pages
            .create_page("Burst", original, "op-burst-create")
            .expect("create");
        let mut expected = created.revision;
        for step in 1..=5 {
            let receipt = pages
                .set_tasks(&TaskSetRequest {
                    page_id: created.page_id.clone(),
                    expected_revision: expected,
                    operation_id: format!("op-burst-toggle-{step}"),
                    changes: vec![TaskChange {
                        task_index: 0,
                        expected_text: "alpha".to_owned(),
                        checked: step % 2 == 1,
                    }],
                })
                .expect("toggle");
            expected = receipt.revision;
        }
        let after = pages.get_page(&created.page_id).expect("after");
        assert_eq!(after.markdown, "draft\n- [x] alpha\n");
        let snapshot = after
            .history
            .iter()
            .find(|snapshot| snapshot.task_only)
            .expect("burst snapshot");
        assert_eq!(snapshot.revision, created.revision);
        assert_eq!(snapshot.markdown, original);
        let restored = pages
            .restore_revision(
                &created.page_id,
                snapshot.revision,
                after.revision,
                "op-burst-restore",
            )
            .expect("restore");
        assert_eq!(restored.revision, after.revision + 1);
        let page = pages.get_page(&created.page_id).expect("restored");
        assert_eq!(page.markdown, original);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn relevance_sources_skip_history_payload() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages
            .create_page("Linked", "see [[Other]]", "op-rel-create")
            .expect("create");
        pages
            .mutate(&PageMutationRequest {
                page_id: created.page_id.clone(),
                expected_revision: 1,
                operation_id: "op-rel-tags".to_owned(),
                title: None,
                markdown: "see [[Other]]".to_owned(),
                author: None,
                tags: Some(vec!["Alpha".to_owned()]),
            })
            .expect("tags");
        let path = dir
            .join("pages")
            .join(format!("{}.meta.json", created.page_id));
        let mut value: serde_json::Value =
            serde_json::from_slice(&fs::read(&path).expect("meta")).expect("json");
        value["history"] = serde_json::json!("not-a-snapshot-list");
        fs::write(&path, serde_json::to_vec(&value).expect("encode")).expect("rewrite");
        let sources = pages.list_relevance_sources().expect("sources");
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].page_id, created.page_id);
        assert_eq!(sources[0].title, "Linked");
        assert_eq!(sources[0].tags, vec!["Alpha".to_owned()]);
        assert_eq!(sources[0].text, "see [[Other]]");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn receipts_and_outbox_keep_the_newest_two_hundred() {
        let dir = scratch();
        let pages = PageService::open(&dir).expect("open");
        let created = pages.create_page("Cap", "v1", "op-cap-0").expect("create");
        for (expected, step) in (1u64..).zip(1..=200) {
            pages
                .mutate(&request(
                    &created.page_id,
                    expected,
                    &format!("op-cap-{step}"),
                    &format!("v{}", step + 1),
                ))
                .expect("step");
        }
        let meta_path = dir
            .join("pages")
            .join(format!("{}.meta.json", created.page_id));
        let meta: serde_json::Value =
            serde_json::from_slice(&fs::read(&meta_path).expect("read")).expect("json");
        assert_eq!(meta["receipts"].as_object().expect("receipts").len(), 200);
        assert_eq!(meta["outbox"].as_array().expect("outbox").len(), 200);
        assert!(meta["receipts"].get("op-cap-0").is_none());
        assert!(meta["receipts"].get("op-cap-200").is_some());
        let _ = fs::remove_dir_all(dir);
    }
}
