//! Local page service.
//!
//! Transaction order matches the Arin page runtime: idempotency key first, then revision
//! compare-and-swap, then a new revision. Storage is a directory of atomic renames, not a
//! shared database. Restoring a revision appends a new revision; it never rewrites history.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use chrono::{SecondsFormat, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use uuid::Uuid;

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
    pub content_sha256: String,
    pub saved_at: String,
    pub operation_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageSummary {
    pub page_id: String,
    pub title: String,
    pub revision: u64,
    pub updated_at: String,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PageMeta {
    page_id: String,
    title: String,
    revision: u64,
    author: Option<String>,
    tags: Vec<String>,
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
    root: PathBuf,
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
}

impl Deref for PageService {
    type Target = PageStore;

    fn deref(&self) -> &Self::Target {
        &self.store
    }
}

impl PageStore {
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, PageError> {
        let root = data_dir.as_ref().join("pages");
        fs::create_dir_all(root.join("operations"))?;
        Ok(Self {
            root,
            gate: Mutex::new(()),
        })
    }

    pub fn list_pages(&self) -> Result<Vec<PageSummary>, PageError> {
        let _guard = self.lock()?;
        let mut pages: Vec<PageSummary> = self
            .read_all_metas()?
            .into_iter()
            .map(|meta| PageSummary {
                page_id: meta.page_id,
                title: meta.title,
                revision: meta.revision,
                updated_at: meta.updated_at,
            })
            .collect();
        pages.sort_by(|left, right| left.page_id.cmp(&right.page_id));
        Ok(pages)
    }

    pub fn get_page(&self, page_id: &str) -> Result<PageView, PageError> {
        let _guard = self.lock()?;
        let meta = self
            .load_meta(page_id)?
            .ok_or_else(|| PageError::NotFound(page_id.to_owned()))?;
        self.repair_projection(&meta)?;
        Ok(view_of(meta))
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
            meta.tags = tags.clone();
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
        meta.tags = restored.tags;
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
        write_json(&self.meta_path(&meta.page_id)?, meta)?;
        atomic_write(
            &self.md_path(&meta.page_id)?,
            meta.current_markdown.as_bytes(),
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
        atomic_write(&self.root.join("outbox.jsonl"), body.as_bytes())?;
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
        for entry in fs::read_dir(&self.root)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if name.starts_with('.') || !name.ends_with(".meta.json") {
                continue;
            }
            let bytes = fs::read(entry.path())?;
            metas.push(serde_json::from_slice(&bytes)?);
        }
        Ok(metas)
    }

    fn lock(&self) -> Result<MutexGuard<'_, ()>, PageError> {
        self.gate.lock().map_err(|_| PageError::LockPoisoned)
    }

    fn meta_path(&self, page_id: &str) -> Result<PathBuf, PageError> {
        validate_storage_id(page_id)?;
        Ok(self.root.join(format!("{page_id}.meta.json")))
    }

    fn md_path(&self, page_id: &str) -> Result<PathBuf, PageError> {
        validate_storage_id(page_id)?;
        Ok(self.root.join(format!("{page_id}.md")))
    }

    fn operation_path(&self, operation_id: &str) -> PathBuf {
        self.root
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
        content_sha256: meta.content_sha256.clone(),
        saved_at: meta.updated_at.clone(),
        operation_id: meta.last_operation_id.clone(),
    }
}

fn push_history(history: &mut Vec<HistorySnapshot>, snapshot: HistorySnapshot) {
    history.push(snapshot);
    if history.len() > HISTORY_LIMIT {
        let overflow = history.len() - HISTORY_LIMIT;
        history.drain(0..overflow);
    }
}

fn view_of(meta: PageMeta) -> PageView {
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
    }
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

fn atomic_write(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent"))?;
    fs::create_dir_all(parent)?;
    let name = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no file name"))?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(io::Error::other)?
        .as_nanos();
    let tmp = parent.join(format!(
        ".{}.{}.{nanos}.tmp",
        name.to_string_lossy(),
        std::process::id()
    ));
    let write_result = (|| {
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok::<(), io::Error>(())
    })();
    if let Err(err) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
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
            author: Some("author-a".to_owned()),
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
}
