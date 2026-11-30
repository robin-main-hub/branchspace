use std::collections::HashSet;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use cap_std::ambient_authority;
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::error::CoreError;
use crate::models::{
    BoardDocument, RemoteBoardEntry, RemoteSyncList, SyncConfig, SyncMode, SyncResult,
};
use crate::security::{
    sha256_hex, validate_entity_id, validate_path_component, validate_sha256_hex,
};
use crate::storage::StorageManager;

pub const SYNC_BLOB_MAX_BYTES: usize = 25 * 1024 * 1024;
pub const SHARE_POST_MAX_BYTES: usize = 5 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES: usize = 5 * 1024 * 1024;

const LEDGER_FILE: &str = "sync_ledger.json";
const BACKOFF_SECS: [u64; 4] = [1, 2, 5, 15];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncAssetRef {
    pub subdir: String,
    pub storage_name: String,
    pub sha256: String,
    pub byte_len: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBoardRecord {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub remote_revision: u32,
    pub updated_at: i64,
    pub updated_by_device: String,
    pub content_sha256: String,
    pub assets: Vec<SyncAssetRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncTombstone {
    pub board_id: String,
    pub remote_revision: u64,
    pub deleted_at: i64,
    pub deleted_by_device: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncManifest {
    #[serde(default)]
    pub boards: Vec<SyncBoardRecord>,
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default)]
    pub tombstones: Vec<SyncTombstone>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBoardPayload {
    pub record: SyncBoardRecord,
    pub document: BoardDocument,
    pub history_jsonl: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushRequest {
    pub expected_remote_revision: u32,
    pub device_id: String,
    pub document: BoardDocument,
    pub history_jsonl: String,
    pub assets: Vec<SyncAssetRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushResponse {
    pub remote_revision: u32,
    pub content_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictBody {
    pub remote_revision: u32,
    pub content_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SyncSseEvent {
    BoardUpdated {
        board_id: String,
        remote_revision: u32,
        content_sha256: String,
        updated_by_device: String,
    },
    BoardDeleted {
        board_id: String,
    },
    FoldersChanged {
        folders: Vec<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncSseSignal {
    Connected,
    Disconnected(String),
    Lag,
    Event(SyncSseEvent),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerFile {
    #[serde(default)]
    boards: Vec<LedgerEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LedgerEntry {
    #[serde(default)]
    target_key: String,
    board_id: String,
    last_remote_revision: u32,
    last_content_sha256: String,
    last_synced_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FolderPutBody {
    name: String,
}

enum Remote {
    Relay {
        client: reqwest::Client,
        base: String,
        token: String,
    },
    Folder {
        dir: Dir,
    },
}

enum Plan {
    UpToDate,
    Push { expected: u32 },
    Pull,
    Conflict,
}

pub fn canonical_content_sha256(document: &BoardDocument) -> Result<String, CoreError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Canonical<'a> {
        name: &'a str,
        folder: &'a Option<String>,
        nodes: &'a [crate::models::BoardNode],
        edges: &'a [crate::models::BoardEdge],
    }
    let canonical = Canonical {
        name: &document.name,
        folder: &document.folder,
        nodes: &document.nodes,
        edges: &document.edges,
    };
    let bytes = serde_json::to_vec(&canonical).map_err(|_| CoreError::SerializationError)?;
    Ok(sha256_hex(&bytes))
}

pub fn board_content_sha256(document: &BoardDocument) -> Result<String, CoreError> {
    canonical_content_sha256(document)
}

pub fn sync_target_key(storage: &StorageManager, cfg: &SyncConfig) -> Result<String, CoreError> {
    match cfg.mode {
        SyncMode::Off => Err(CoreError::BridgeUnavailable),
        SyncMode::Relay => {
            let origin = normalize_relay_url(
                cfg.relay_url
                    .as_deref()
                    .ok_or(CoreError::BridgeUnavailable)?,
            )?;
            Ok(format!("relay:{origin}"))
        }
        SyncMode::Folder => {
            let path = storage
                .resolve_sync_folder()?
                .ok_or(CoreError::BridgeUnavailable)?;
            Ok(format!(
                "folder:{}",
                sha256_hex(path.to_string_lossy().as_bytes())
            ))
        }
    }
}

pub fn sync_client() -> Result<reqwest::Client, CoreError> {
    build_client(Some(Duration::from_secs(30)))
}

pub fn sync_sse_client() -> Result<reqwest::Client, CoreError> {
    build_client(None)
}

fn build_client(timeout: Option<Duration>) -> Result<reqwest::Client, CoreError> {
    crate::init_crypto();
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(Duration::from_secs(10))
        .user_agent("BranchSpaceSync");
    if let Some(timeout) = timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|_| CoreError::IoError)
}

pub(crate) fn normalize_relay_url(url: &str) -> Result<String, CoreError> {
    let parsed = url::Url::parse(url).map_err(|_| CoreError::InvalidId)?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::InvalidId);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.host_str().is_none() {
        return Err(CoreError::InvalidId);
    }
    let host = parsed.host_str().ok_or(CoreError::InvalidId)?;
    let mut origin = format!("{}://{host}", parsed.scheme());
    if let Some(port) = parsed.port() {
        origin.push(':');
        origin.push_str(&port.to_string());
    }
    Ok(origin)
}

pub(crate) async fn read_capped(
    response: reqwest::Response,
    max: usize,
) -> Result<Vec<u8>, CoreError> {
    if response
        .content_length()
        .is_some_and(|len| len > max as u64)
    {
        return Err(CoreError::IoError);
    }
    let mut out = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| CoreError::IoError)?;
        if out.len().saturating_add(chunk.len()) > max {
            return Err(CoreError::IoError);
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

pub(crate) async fn relay_send(
    client: &reqwest::Client,
    token: &str,
    method: reqwest::Method,
    url: &str,
    body: Option<Vec<u8>>,
    content_type: Option<&str>,
) -> Result<reqwest::Response, CoreError> {
    let mut request = client
        .request(method, url)
        .header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
    if let Some(content_type) = content_type {
        request = request.header(reqwest::header::CONTENT_TYPE, content_type);
    }
    if let Some(body) = body {
        request = request.body(body);
    }
    let response = request.send().await.map_err(|_| CoreError::IoError)?;
    if response.status().is_redirection() {
        return Err(CoreError::SsrfBlocked);
    }
    Ok(response)
}

pub(crate) async fn upload_missing_blob(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    sha: &str,
    bytes: &[u8],
) -> Result<bool, CoreError> {
    validate_sha256_hex(sha)?;
    if sha256_hex(bytes) != sha || bytes.len() > SYNC_BLOB_MAX_BYTES {
        return Err(CoreError::InvalidId);
    }
    let url = format!("{base}/api/sync/blobs/{sha}");
    let head = relay_send(client, token, reqwest::Method::HEAD, &url, None, None).await?;
    if head.status().is_success() {
        drain(head).await;
        return Ok(false);
    }
    if head.status() != reqwest::StatusCode::NOT_FOUND {
        drain(head).await;
        return Err(CoreError::ProviderError);
    }
    drain(head).await;
    let put = relay_send(
        client,
        token,
        reqwest::Method::PUT,
        &url,
        Some(bytes.to_vec()),
        Some("application/octet-stream"),
    )
    .await?;
    let ok = put.status().is_success();
    drain(put).await;
    if ok {
        Ok(true)
    } else {
        Err(CoreError::ProviderError)
    }
}

async fn drain(response: reqwest::Response) {
    let _ = read_capped(response, 64 * 1024).await;
}

pub async fn test_relay_connection(relay_url: &str, token: &str) -> Result<(), CoreError> {
    let base = normalize_relay_url(relay_url)?;
    let client = sync_client()?;
    let health = client
        .get(format!("{base}/health"))
        .send()
        .await
        .map_err(|_| CoreError::IoError)?;
    if !health.status().is_success() {
        return Err(CoreError::ProviderError);
    }
    let body = read_capped(health, 64 * 1024).await?;
    let json: serde_json::Value =
        serde_json::from_slice(&body).map_err(|_| CoreError::SerializationError)?;
    if json.get("ok") != Some(&serde_json::Value::Bool(true)) {
        return Err(CoreError::ProviderError);
    }
    let manifest = relay_send(
        &client,
        token,
        reqwest::Method::GET,
        &format!("{base}/api/sync/manifest"),
        None,
        None,
    )
    .await?;
    if !manifest.status().is_success() {
        return Err(CoreError::ProviderError);
    }
    drain(manifest).await;
    Ok(())
}

pub async fn list_remote_boards(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
) -> Result<RemoteSyncList, CoreError> {
    let remote = open_remote(storage, cfg, token).await?;
    let manifest = remote_manifest(&remote).await?;
    let local = storage.list_boards()?;
    let mut boards = Vec::new();
    for record in manifest.boards {
        let local_board = local.iter().find(|board| board.id == record.id);
        let in_sync = match local_board {
            Some(board) => board_content_sha256(board)
                .ok()
                .is_some_and(|hash| hash == record.content_sha256),
            None => false,
        };
        let folder_synced = record.folder.as_ref().is_some_and(|folder| {
            cfg.synced_folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(folder))
        });
        let local_synced = cfg.synced_board_ids.iter().any(|id| id == &record.id) || folder_synced;
        boards.push(RemoteBoardEntry {
            id: record.id,
            name: record.name,
            folder: record.folder,
            remote_revision: record.remote_revision,
            updated_at: record.updated_at,
            updated_by_device: record.updated_by_device,
            content_sha256: record.content_sha256,
            asset_count: u32::try_from(record.assets.len()).unwrap_or(u32::MAX),
            local_present: local_board.is_some(),
            local_synced,
            in_sync,
        });
    }
    Ok(RemoteSyncList {
        boards,
        folders: manifest.folders,
    })
}

pub async fn push_board(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
    board_id: &str,
) -> Result<SyncResult, CoreError> {
    sync_board(storage, cfg, token, board_id).await
}

pub async fn pull_board(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
    board_id: &str,
) -> Result<SyncResult, CoreError> {
    sync_board(storage, cfg, token, board_id).await
}

pub async fn sync_all(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
) -> Result<Vec<SyncResult>, CoreError> {
    sync_all_excluding(storage, cfg, token, &[]).await
}

pub async fn sync_all_excluding(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
    excluded: &[String],
) -> Result<Vec<SyncResult>, CoreError> {
    let remote = open_remote(storage, cfg, token).await?;
    let mut ids = cfg.synced_board_ids.clone();
    for board in remote_manifest(&remote).await?.boards {
        if board.folder.as_ref().is_some_and(|folder| {
            cfg.synced_folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(folder))
        }) {
            ids.push(board.id);
        }
    }
    for board in storage.list_boards()? {
        if board.folder.as_ref().is_some_and(|folder| {
            cfg.synced_folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(folder))
        }) {
            ids.push(board.id);
        }
    }
    ids.sort();
    ids.dedup();
    ids.retain(|id| !excluded.contains(id));
    let target = sync_target_key(storage, cfg)?;
    let mut results = Vec::new();
    for id in ids {
        match sync_board_with(storage, cfg, &remote, &id, &target).await {
            Ok(result) => results.push(result),
            Err(_) => results.push(result_for(&id, "error", 0, 0, None, 0, 0)),
        }
    }
    if let Err(err) = propagate_folders(cfg, &remote).await {
        if results.is_empty() {
            return Err(err);
        }
    }
    if let Remote::Folder { dir } = &remote {
        // Same lock as `folder_put_board`: scanning and deleting without it races a
        // payload write and can remove a blob that just became referenced.
        let _lock = lock_folder(dir).await?;
        gc_folder_orphan_blobs_with_grace(dir, Duration::from_secs(24 * 60 * 60))?;
    }
    Ok(results)
}

pub async fn subscribe_relay_events(
    relay_url: &str,
    token: &str,
    mut cancel_rx: oneshot::Receiver<()>,
    tx: mpsc::Sender<SyncSseSignal>,
) -> Result<(), CoreError> {
    let base = normalize_relay_url(relay_url)?;
    let client = sync_sse_client()?;
    let url = format!("{base}/api/sync/events");
    let mut attempt = 0usize;
    loop {
        if cancel_signaled(&mut cancel_rx) {
            return Ok(());
        }
        let connected = tokio::select! {
            _ = &mut cancel_rx => return Ok(()),
            result = relay_send(&client, token, reqwest::Method::GET, &url, None, None) => result,
        };
        match connected {
            Ok(response) if response.status().is_success() => {
                if tx.send(SyncSseSignal::Connected).await.is_err() {
                    return Ok(());
                }
                attempt = 0;
                match read_sse(response, &tx, &mut cancel_rx).await {
                    Ok(false) => return Ok(()),
                    Ok(true) => {
                        if !signal_disconnected(&tx, "eof").await {
                            return Ok(());
                        }
                        if !sse_backoff(&mut attempt, &mut cancel_rx).await {
                            return Ok(());
                        }
                    }
                    Err(err) => {
                        if !signal_disconnected(&tx, &err.to_string()).await {
                            return Ok(());
                        }
                        if !sse_backoff(&mut attempt, &mut cancel_rx).await {
                            return Ok(());
                        }
                    }
                }
            }
            other => {
                let reason = match other {
                    Ok(response) => {
                        let status = response.status().as_u16();
                        drain(response).await;
                        format!("http {status}")
                    }
                    Err(err) => err.to_string(),
                };
                if !signal_disconnected(&tx, &reason).await {
                    return Ok(());
                }
                if !sse_backoff(&mut attempt, &mut cancel_rx).await {
                    return Ok(());
                }
            }
        }
    }
}

async fn signal_disconnected(tx: &mpsc::Sender<SyncSseSignal>, reason: &str) -> bool {
    tx.send(SyncSseSignal::Disconnected(reason.to_owned()))
        .await
        .is_ok()
}

async fn sse_backoff(attempt: &mut usize, cancel_rx: &mut oneshot::Receiver<()>) -> bool {
    let delay = BACKOFF_SECS[(*attempt).min(BACKOFF_SECS.len() - 1)];
    *attempt = (*attempt + 1).min(BACKOFF_SECS.len() - 1);
    tokio::select! {
        _ = &mut *cancel_rx => false,
        _ = tokio::time::sleep(Duration::from_secs(delay)) => true,
    }
}

fn sse_idle_timeout() -> Duration {
    #[cfg(test)]
    if let Ok(ms) = std::env::var("BRANCHSPACE_SSE_IDLE_MS") {
        if let Ok(ms) = ms.parse::<u64>() {
            return Duration::from_millis(ms);
        }
    }
    Duration::from_secs(45)
}

fn cancel_signaled(cancel_rx: &mut oneshot::Receiver<()>) -> bool {
    match cancel_rx.try_recv() {
        Ok(()) | Err(oneshot::error::TryRecvError::Closed) => true,
        Err(oneshot::error::TryRecvError::Empty) => false,
    }
}

async fn read_sse(
    response: reqwest::Response,
    tx: &mpsc::Sender<SyncSseSignal>,
    cancel_rx: &mut oneshot::Receiver<()>,
) -> Result<bool, CoreError> {
    let mut stream = response.bytes_stream();
    let mut buffer = Vec::new();
    loop {
        let chunk = tokio::select! {
            _ = &mut *cancel_rx => return Ok(false),
            chunk = tokio::time::timeout(sse_idle_timeout(), stream.next()) => {
                match chunk {
                    Ok(chunk) => chunk,
                    Err(_) => return Err(CoreError::IoError),
                }
            }
        };
        let Some(chunk) = chunk else {
            return Ok(true);
        };
        let chunk = chunk.map_err(|_| CoreError::IoError)?;
        if buffer.len().saturating_add(chunk.len()) > 2 * 1024 * 1024 {
            return Err(CoreError::IoError);
        }
        buffer.extend_from_slice(&chunk);
        if !dispatch_frames(&mut buffer, tx).await? {
            return Ok(false);
        }
    }
}

async fn dispatch_frames(
    buffer: &mut Vec<u8>,
    tx: &mpsc::Sender<SyncSseSignal>,
) -> Result<bool, CoreError> {
    while let Some(frame) = take_frame(buffer) {
        if let Some(signal) = parse_sse_frame(&frame) {
            if tx.send(signal).await.is_err() {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn take_frame(buffer: &mut Vec<u8>) -> Option<Vec<u8>> {
    if let Some(pos) = find_slice(buffer, b"\r\n\r\n") {
        let frame: Vec<u8> = buffer.drain(..pos).collect();
        buffer.drain(..4);
        return Some(frame);
    }
    if let Some(pos) = find_slice(buffer, b"\n\n") {
        let frame: Vec<u8> = buffer.drain(..pos).collect();
        buffer.drain(..2);
        return Some(frame);
    }
    None
}

fn find_slice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn parse_sse_frame(frame: &[u8]) -> Option<SyncSseSignal> {
    let text = String::from_utf8_lossy(frame);
    let mut data = String::new();
    let mut lag = false;
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        let trimmed = line.trim();
        if trimmed == ":lag" || trimmed == ": lag" {
            lag = true;
        }
        if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim_start());
        }
    }
    if !data.is_empty() && data != "keepalive" {
        if let Ok(event) = serde_json::from_str::<SyncSseEvent>(&data) {
            return Some(SyncSseSignal::Event(event));
        }
    }
    if lag {
        return Some(SyncSseSignal::Lag);
    }
    None
}

async fn sync_board(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
    board_id: &str,
) -> Result<SyncResult, CoreError> {
    let remote = open_remote(storage, cfg, token).await?;
    let target = sync_target_key(storage, cfg)?;
    sync_board_with(storage, cfg, &remote, board_id, &target).await
}

async fn sync_board_with(
    storage: &StorageManager,
    cfg: &SyncConfig,
    remote: &Remote,
    board_id: &str,
    target: &str,
) -> Result<SyncResult, CoreError> {
    validate_entity_id(board_id)?;
    let local = if storage.board_on_disk(board_id)? {
        Some(storage.load_board(board_id).await?)
    } else {
        None
    };
    let expected_local_revision = local.as_ref().map(|document| document.revision);
    let Some(local) = local else {
        let manifest = remote_manifest(remote).await?;
        if !manifest.boards.iter().any(|board| board.id == board_id) {
            forget_ledger_board(storage, target, board_id)?;
            return Ok(result_for(board_id, "removed_remotely", 0, 0, None, 0, 0));
        }
        return pull_into(storage, remote, target, board_id, expected_local_revision).await;
    };
    let local_hash = canonical_content_sha256(&local)?;
    let manifest = remote_manifest(remote).await?;
    let ledger = ledger_entry(storage, target, board_id)?;
    if !manifest.boards.iter().any(|item| item.id == board_id) {
        if let Some(tombstone) = manifest
            .tombstones
            .iter()
            .find(|item| item.board_id == board_id)
        {
            if tombstone_blocks(cfg, &local, ledger.as_ref(), tombstone) {
                return mark_removed_remotely(storage, &local, tombstone);
            }
        }
    }
    let record = manifest.boards.into_iter().find(|item| item.id == board_id);
    let plan = match record.as_ref() {
        None => Plan::Push { expected: 0 },
        Some(remote_board) if remote_board.content_sha256 == local_hash => Plan::UpToDate,
        Some(remote_board) => match ledger.as_ref() {
            None if remote_board.updated_at > local.updated_at => Plan::Conflict,
            None => Plan::Push {
                expected: remote_board.remote_revision,
            },
            Some(entry) => {
                let local_changed = entry.last_content_sha256 != local_hash;
                let remote_changed = entry.last_remote_revision != remote_board.remote_revision
                    || entry.last_content_sha256 != remote_board.content_sha256;
                match (local_changed, remote_changed) {
                    (false, false) => Plan::UpToDate,
                    (true, false) => Plan::Push {
                        expected: entry.last_remote_revision,
                    },
                    (false, true) => Plan::Pull,
                    (true, true) => Plan::Conflict,
                }
            }
        },
    };
    match plan {
        Plan::UpToDate => {
            let remote_board = record.ok_or(CoreError::IoError)?;
            remember(
                storage,
                target,
                board_id,
                remote_board.remote_revision,
                &remote_board.content_sha256,
            )?;
            Ok(result_for(
                board_id,
                "upToDate",
                local.revision,
                remote_board.remote_revision,
                None,
                0,
                0,
            ))
        }
        Plan::Push { expected } => {
            push_existing(storage, cfg, remote, target, &local, &local_hash, expected).await
        }
        Plan::Pull => pull_into(storage, remote, target, board_id, expected_local_revision).await,
        Plan::Conflict => conflict_then_pull(storage, remote, target, &local).await,
    }
}

async fn push_existing(
    storage: &StorageManager,
    cfg: &SyncConfig,
    remote: &Remote,
    target: &str,
    local: &BoardDocument,
    local_hash: &str,
    expected: u32,
) -> Result<SyncResult, CoreError> {
    match send_push(storage, cfg, remote, local, expected).await {
        Ok((response, uploaded)) => {
            if response.content_sha256 != local_hash {
                return Err(CoreError::ProviderError);
            }
            remember(
                storage,
                target,
                &local.id,
                response.remote_revision,
                local_hash,
            )?;
            Ok(result_for(
                &local.id,
                "pushed",
                local.revision,
                response.remote_revision,
                None,
                uploaded,
                0,
            ))
        }
        Err(CoreError::RevisionConflict { .. }) => {
            let manifest = remote_manifest(remote).await?;
            if let Some(record) = manifest.boards.iter().find(|board| board.id == local.id) {
                if record.content_sha256 == local_hash {
                    remember(
                        storage,
                        target,
                        &local.id,
                        record.remote_revision,
                        local_hash,
                    )?;
                    return Ok(result_for(
                        &local.id,
                        "upToDate",
                        local.revision,
                        record.remote_revision,
                        None,
                        0,
                        0,
                    ));
                }
            }
            conflict_then_pull(storage, remote, target, local).await
        }
        Err(err) => Err(err),
    }
}

async fn conflict_then_pull(
    storage: &StorageManager,
    remote: &Remote,
    target: &str,
    local: &BoardDocument,
) -> Result<SyncResult, CoreError> {
    let conflict_id = preserve_conflict(storage, local).await?;
    let pulled = pull_into(storage, remote, target, &local.id, Some(local.revision)).await?;
    Ok(SyncResult {
        action: "conflictSaved".to_owned(),
        conflict_board_id: Some(conflict_id),
        ..pulled
    })
}

async fn preserve_conflict(
    storage: &StorageManager,
    local: &BoardDocument,
) -> Result<String, CoreError> {
    let history = storage.read_board_history_raw(&local.id)?;
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let seed = sanitize_name(&format!("{} (Conflict {stamp})", local.name));
    let mut copy = local.clone();
    copy.id = Uuid::new_v4().to_string();
    validate_entity_id(&copy.id)?;
    copy.name = storage.unique_board_name(&local.folder, &seed)?;
    copy.revision = 0;
    copy.updated_at = now_ms();
    for (subdir, storage_name, bytes) in storage.list_board_assets(&local.id)? {
        storage.write_board_asset_bytes(&copy.id, &subdir, &storage_name, &bytes)?;
    }
    let saved = storage
        .upsert_synced_board(copy, Some(&history), None)
        .await?;
    Ok(saved.id)
}

async fn pull_into(
    storage: &StorageManager,
    remote: &Remote,
    target: &str,
    board_id: &str,
    expected_local_revision: Option<u32>,
) -> Result<SyncResult, CoreError> {
    let payload = remote_board(remote, board_id).await?;
    install_payload(storage, remote, target, payload, expected_local_revision).await
}

async fn install_payload(
    storage: &StorageManager,
    remote: &Remote,
    target: &str,
    payload: SyncBoardPayload,
    expected_local_revision: Option<u32>,
) -> Result<SyncResult, CoreError> {
    let board_id = payload.record.id.clone();
    if payload.document.id != board_id {
        return Err(CoreError::InvalidId);
    }
    let hash = canonical_content_sha256(&payload.document)?;
    if hash != payload.record.content_sha256 {
        return Err(CoreError::InvalidId);
    }
    let downloaded = write_missing_assets(storage, remote, &payload).await?;
    let remote_revision = payload.record.remote_revision;
    let content_hash = payload.record.content_sha256.clone();
    match storage
        .upsert_synced_board(
            payload.document.clone(),
            Some(&payload.history_jsonl),
            expected_local_revision,
        )
        .await
    {
        Ok(saved) => {
            remember(storage, target, &board_id, remote_revision, &content_hash)?;
            Ok(result_for(
                &board_id,
                "pulled",
                saved.revision,
                remote_revision,
                None,
                0,
                downloaded,
            ))
        }
        Err(CoreError::RevisionConflict { .. }) => {
            let latest = storage.load_board(&board_id).await?;
            let conflict_id = preserve_conflict(storage, &latest).await?;
            let saved = storage
                .upsert_synced_board(
                    payload.document,
                    Some(&payload.history_jsonl),
                    Some(latest.revision),
                )
                .await?;
            remember(storage, target, &board_id, remote_revision, &content_hash)?;
            Ok(result_for(
                &board_id,
                "conflictSaved",
                saved.revision,
                remote_revision,
                Some(conflict_id),
                0,
                downloaded,
            ))
        }
        Err(err) => Err(err),
    }
}

async fn write_missing_assets(
    storage: &StorageManager,
    remote: &Remote,
    payload: &SyncBoardPayload,
) -> Result<u32, CoreError> {
    let mut downloaded = 0u32;
    for asset in &payload.record.assets {
        validate_asset(asset)?;
        let have = storage
            .list_board_assets(&payload.document.id)?
            .into_iter()
            .find(|(_, name, bytes)| {
                name == &asset.storage_name && sha256_hex(bytes) == asset.sha256
            });
        if have.is_some() {
            continue;
        }
        let bytes = remote_blob(remote, &asset.sha256).await?;
        if sha256_hex(&bytes) != asset.sha256 || bytes.len() as u64 != asset.byte_len {
            return Err(CoreError::InvalidId);
        }
        storage.write_board_asset_bytes(
            &payload.document.id,
            &asset.subdir,
            &asset.storage_name,
            &bytes,
        )?;
        downloaded = downloaded.saturating_add(1);
    }
    Ok(downloaded)
}

async fn send_push(
    storage: &StorageManager,
    cfg: &SyncConfig,
    remote: &Remote,
    local: &BoardDocument,
    expected: u32,
) -> Result<(SyncPushResponse, u32), CoreError> {
    validate_entity_id(&cfg.device_id)?;
    let history = storage.read_board_history_raw(&local.id)?;
    let staged = stage_assets(storage, &local.id)?;
    let mut uploaded = 0u32;
    for (asset, bytes) in &staged {
        if remote_put_blob(remote, &asset.sha256, bytes).await? {
            uploaded = uploaded.saturating_add(1);
        }
    }
    let request = SyncPushRequest {
        expected_remote_revision: expected,
        device_id: cfg.device_id.clone(),
        document: local.clone(),
        history_jsonl: history,
        assets: staged.into_iter().map(|(asset, _)| asset).collect(),
    };
    let response = remote_put_board(remote, &request).await?;
    Ok((response, uploaded))
}

fn stage_assets(
    storage: &StorageManager,
    board_id: &str,
) -> Result<Vec<(SyncAssetRef, Vec<u8>)>, CoreError> {
    let mut staged = Vec::new();
    for (subdir, storage_name, bytes) in storage.list_board_assets(board_id)? {
        if bytes.len() > SYNC_BLOB_MAX_BYTES {
            return Err(CoreError::IoError);
        }
        let asset = SyncAssetRef {
            subdir,
            storage_name,
            sha256: sha256_hex(&bytes),
            byte_len: bytes.len() as u64,
        };
        validate_asset(&asset)?;
        staged.push((asset, bytes));
    }
    Ok(staged)
}

fn validate_asset(asset: &SyncAssetRef) -> Result<(), CoreError> {
    if !matches!(asset.subdir.as_str(), "images" | "files") {
        return Err(CoreError::PathViolation);
    }
    if asset.storage_name.is_empty()
        || asset.storage_name.contains('/')
        || asset.storage_name.contains('\\')
        || asset.storage_name.contains('\0')
        || asset.storage_name.contains("..")
    {
        return Err(CoreError::PathViolation);
    }
    let _ = validate_path_component(&asset.storage_name)?;
    validate_sha256_hex(&asset.sha256)?;
    if asset.byte_len > SYNC_BLOB_MAX_BYTES as u64 {
        return Err(CoreError::IoError);
    }
    Ok(())
}

async fn propagate_folders(cfg: &SyncConfig, remote: &Remote) -> Result<(), CoreError> {
    let manifest = remote_manifest(remote).await?;
    for folder in &cfg.synced_folders {
        let _ = validate_path_component(folder)?;
        if manifest
            .folders
            .iter()
            .any(|item| item.eq_ignore_ascii_case(folder))
        {
            continue;
        }
        remote_put_folder(remote, folder).await?;
    }
    Ok(())
}

async fn open_remote(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
) -> Result<Remote, CoreError> {
    match cfg.mode {
        SyncMode::Off => Err(CoreError::BridgeUnavailable),
        SyncMode::Relay => {
            let base = normalize_relay_url(
                cfg.relay_url
                    .as_deref()
                    .ok_or(CoreError::BridgeUnavailable)?,
            )?;
            Ok(Remote::Relay {
                client: sync_client()?,
                base,
                token: token.to_owned(),
            })
        }
        SyncMode::Folder => {
            let path = storage
                .resolve_sync_folder()?
                .ok_or(CoreError::BridgeUnavailable)?;
            let dir = Dir::open_ambient_dir(&path, ambient_authority())
                .map_err(|_| CoreError::IoError)?;
            ensure_rel_dir(&dir, Path::new("boards"))?;
            ensure_rel_dir(&dir, Path::new("blobs"))?;
            Ok(Remote::Folder { dir })
        }
    }
}

async fn remote_manifest(remote: &Remote) -> Result<SyncManifest, CoreError> {
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => {
            let response = relay_send(
                client,
                token,
                reqwest::Method::GET,
                &format!("{base}/api/sync/manifest"),
                None,
                None,
            )
            .await?;
            let bytes = success_bytes(response, 8 * 1024 * 1024).await?;
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
        }
        Remote::Folder { dir } => {
            let _lock = lock_folder(dir).await?;
            read_folder_manifest(dir)
        }
    }
}

async fn remote_board(remote: &Remote, board_id: &str) -> Result<SyncBoardPayload, CoreError> {
    validate_entity_id(board_id)?;
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => {
            let response = relay_send(
                client,
                token,
                reqwest::Method::GET,
                &format!("{base}/api/sync/boards/{board_id}"),
                None,
                None,
            )
            .await?;
            let bytes = success_bytes(response, SYNC_BLOB_MAX_BYTES).await?;
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
        }
        Remote::Folder { dir } => {
            let _lock = lock_folder(dir).await?;
            let manifest = read_folder_manifest(dir)?;
            let record = manifest
                .boards
                .iter()
                .find(|board| board.id == board_id)
                .ok_or(CoreError::IoError)?;
            let path = format!("boards/{board_id}/payload_r{}.json", record.remote_revision);
            let bytes = if dir.try_exists(&path).map_err(|_| CoreError::IoError)? {
                read_rel(dir, &path)?
            } else {
                read_rel(dir, &format!("boards/{board_id}/payload.json"))?
            };
            let payload: SyncBoardPayload =
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
            if payload.record.remote_revision != record.remote_revision
                || payload.record.id != record.id
                || canonical_content_sha256(&payload.document)? != record.content_sha256
            {
                return Err(CoreError::ProviderError);
            }
            Ok(payload)
        }
    }
}

async fn remote_blob(remote: &Remote, sha: &str) -> Result<Vec<u8>, CoreError> {
    validate_sha256_hex(sha)?;
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => {
            let response = relay_send(
                client,
                token,
                reqwest::Method::GET,
                &format!("{base}/api/sync/blobs/{sha}"),
                None,
                None,
            )
            .await?;
            let bytes = success_bytes(response, SYNC_BLOB_MAX_BYTES).await?;
            if sha256_hex(&bytes) != sha {
                return Err(CoreError::InvalidId);
            }
            Ok(bytes)
        }
        Remote::Folder { dir } => read_verified_blob(dir, sha),
    }
}

async fn remote_put_blob(remote: &Remote, sha: &str, bytes: &[u8]) -> Result<bool, CoreError> {
    validate_sha256_hex(sha)?;
    if sha256_hex(bytes) != sha {
        return Err(CoreError::InvalidId);
    }
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => upload_missing_blob(client, base, token, sha, bytes).await,
        Remote::Folder { dir } => {
            if read_verified_blob(dir, sha).is_ok() {
                return Ok(false);
            }
            atomic_write_rel(dir, &format!("blobs/{sha}"), bytes)?;
            Ok(true)
        }
    }
}

async fn remote_put_board(
    remote: &Remote,
    request: &SyncPushRequest,
) -> Result<SyncPushResponse, CoreError> {
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => {
            let url = format!("{base}/api/sync/boards/{}", request.document.id);
            let body = serde_json::to_vec(request).map_err(|_| CoreError::SerializationError)?;
            let response = relay_send(
                client,
                token,
                reqwest::Method::PUT,
                &url,
                Some(body),
                Some("application/json"),
            )
            .await?;
            if response.status() == reqwest::StatusCode::CONFLICT {
                let bytes = read_capped(response, 64 * 1024).await?;
                let conflict: SyncConflictBody =
                    serde_json::from_slice(&bytes).unwrap_or(SyncConflictBody {
                        remote_revision: 0,
                        content_sha256: String::new(),
                    });
                return Err(CoreError::RevisionConflict {
                    expected: conflict.remote_revision,
                    actual: request.expected_remote_revision,
                });
            }
            let bytes = success_bytes(response, 64 * 1024).await?;
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
        }
        Remote::Folder { dir } => folder_put_board(dir, request).await,
    }
}

async fn remote_put_folder(remote: &Remote, name: &str) -> Result<(), CoreError> {
    let _ = validate_path_component(name)?;
    match remote {
        Remote::Relay {
            client,
            base,
            token,
        } => {
            let body = serde_json::to_vec(&FolderPutBody {
                name: name.to_owned(),
            })
            .map_err(|_| CoreError::SerializationError)?;
            let response = relay_send(
                client,
                token,
                reqwest::Method::PUT,
                &format!("{base}/api/sync/folders"),
                Some(body),
                Some("application/json"),
            )
            .await?;
            let ok = response.status().is_success();
            drain(response).await;
            if ok {
                Ok(())
            } else {
                Err(CoreError::ProviderError)
            }
        }
        Remote::Folder { dir } => {
            let _lock = lock_folder(dir).await?;
            let mut manifest = read_folder_manifest(dir)?;
            if !manifest
                .folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(name))
            {
                manifest.folders.push(name.to_owned());
                write_manifest_file(dir, &manifest)?;
            }
            Ok(())
        }
    }
}

async fn folder_put_board(
    dir: &Dir,
    request: &SyncPushRequest,
) -> Result<SyncPushResponse, CoreError> {
    validate_entity_id(&request.document.id)?;
    validate_entity_id(&request.device_id)?;
    let _ = validate_path_component(&request.document.name)?;
    if let Some(folder) = request
        .document
        .folder
        .as_deref()
        .filter(|folder| !folder.is_empty())
    {
        let _ = validate_path_component(folder)?;
    }
    for asset in &request.assets {
        validate_asset(asset)?;
    }
    let _lock = lock_folder(dir).await?;
    for asset in &request.assets {
        let bytes = read_verified_blob(dir, &asset.sha256)?;
        if bytes.len() as u64 != asset.byte_len {
            return Err(CoreError::InvalidId);
        }
    }
    let mut manifest = read_folder_manifest(dir)?;
    let current = manifest
        .boards
        .iter()
        .find(|board| board.id == request.document.id)
        .map(|board| board.remote_revision)
        .unwrap_or(0);
    if current != request.expected_remote_revision {
        return Err(CoreError::RevisionConflict {
            expected: current,
            actual: request.expected_remote_revision,
        });
    }
    let next = current.checked_add(1).ok_or(CoreError::IoError)?;
    let content_sha256 = board_content_sha256(&request.document)?;
    let record = SyncBoardRecord {
        id: request.document.id.clone(),
        name: request.document.name.clone(),
        folder: request.document.folder.clone(),
        remote_revision: next,
        updated_at: now_ms(),
        updated_by_device: request.device_id.clone(),
        content_sha256: content_sha256.clone(),
        assets: request.assets.clone(),
    };
    let payload = SyncBoardPayload {
        record: record.clone(),
        document: request.document.clone(),
        history_jsonl: request.history_jsonl.clone(),
    };
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|_| CoreError::SerializationError)?;
    atomic_write_rel(
        dir,
        &format!("boards/{}/payload_r{next}.json", request.document.id),
        &bytes,
    )?;
    if let Some(slot) = manifest
        .boards
        .iter_mut()
        .find(|board| board.id == record.id)
    {
        *slot = record.clone();
    } else {
        manifest.boards.push(record.clone());
    }
    manifest
        .tombstones
        .retain(|item| item.board_id != record.id);
    write_manifest_file(dir, &manifest)?;
    let rel = format!("boards/{}", request.document.id);
    for name in folder_names(dir, &rel)? {
        if versioned_payload_revision(&name).is_some_and(|revision| revision != u64::from(next)) {
            let _ = dir.remove_file(format!("{rel}/{name}"));
        }
    }
    Ok(SyncPushResponse {
        remote_revision: next,
        content_sha256,
    })
}

async fn success_bytes(response: reqwest::Response, max: usize) -> Result<Vec<u8>, CoreError> {
    if !response.status().is_success() {
        let status = response.status();
        drain(response).await;
        return Err(match status.as_u16() {
            401 | 403 => CoreError::SecretStoreError,
            404 => CoreError::InvalidId,
            409 => CoreError::RevisionConflict {
                expected: 0,
                actual: 0,
            },
            _ => CoreError::ProviderError,
        });
    }
    read_capped(response, max).await
}

fn result_for(
    board_id: &str,
    action: &str,
    local_revision: u32,
    remote_revision: u32,
    conflict_board_id: Option<String>,
    uploaded_blobs: u32,
    downloaded_blobs: u32,
) -> SyncResult {
    SyncResult {
        board_id: board_id.to_owned(),
        action: action.to_owned(),
        local_revision,
        remote_revision,
        conflict_board_id,
        uploaded_blobs,
        downloaded_blobs,
    }
}

fn ledger_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn with_ledger<T>(body: impl FnOnce() -> Result<T, CoreError>) -> Result<T, CoreError> {
    let _guard = ledger_lock().lock().map_err(|_| CoreError::IoError)?;
    body()
}

fn ledger_entry(
    storage: &StorageManager,
    target: &str,
    board_id: &str,
) -> Result<Option<LedgerEntry>, CoreError> {
    with_ledger(|| {
        Ok(load_ledger(storage)?.into_iter().find(|entry| {
            !entry.target_key.is_empty() && entry.target_key == target && entry.board_id == board_id
        }))
    })
}

fn remember(
    storage: &StorageManager,
    target: &str,
    board_id: &str,
    revision: u32,
    hash: &str,
) -> Result<(), CoreError> {
    with_ledger(|| {
        let mut boards = load_ledger(storage)?;
        let entry = LedgerEntry {
            target_key: target.to_owned(),
            board_id: board_id.to_owned(),
            last_remote_revision: revision,
            last_content_sha256: hash.to_owned(),
            last_synced_at: now_ms(),
        };
        if let Some(slot) = boards
            .iter_mut()
            .find(|item| item.target_key == target && item.board_id == board_id)
        {
            *slot = entry;
        } else {
            boards.push(entry);
        }
        let bytes = serde_json::to_vec_pretty(&LedgerFile { boards })
            .map_err(|_| CoreError::SerializationError)?;
        storage.write_config_bytes(LEDGER_FILE, &bytes)
    })
}

pub fn ledger_remote_revision(
    storage: &StorageManager,
    target: &str,
    board_id: &str,
) -> Result<Option<u64>, CoreError> {
    Ok(ledger_entry(storage, target, board_id)?.map(|entry| u64::from(entry.last_remote_revision)))
}

pub async fn delete_remote_board(
    storage: &StorageManager,
    cfg: &SyncConfig,
    token: &str,
    board_id: &str,
    expected_revision: Option<u64>,
) -> Result<(), CoreError> {
    validate_entity_id(board_id)?;
    match cfg.mode {
        SyncMode::Off => Err(CoreError::BridgeUnavailable),
        SyncMode::Relay => {
            let remote = open_remote(storage, cfg, token).await?;
            let Remote::Relay {
                client,
                base,
                token,
            } = remote
            else {
                return Err(CoreError::IoError);
            };
            delete_relay_board(&client, &base, &token, board_id, expected_revision).await
        }
        SyncMode::Folder => {
            let remote = open_remote(storage, cfg, token).await?;
            let Remote::Folder { dir } = remote else {
                return Err(CoreError::IoError);
            };
            delete_folder_board(&dir, cfg, board_id, expected_revision).await
        }
    }
}

async fn delete_relay_board(
    client: &reqwest::Client,
    base: &str,
    token: &str,
    board_id: &str,
    expected_revision: Option<u64>,
) -> Result<(), CoreError> {
    let mut url = format!("{base}/api/sync/boards/{board_id}");
    if let Some(expected) = expected_revision {
        url.push_str(&format!("?expected_revision={expected}"));
    }
    let response = relay_send(client, token, reqwest::Method::DELETE, &url, None, None).await?;
    if response.status().as_u16() == 404 {
        drain(response).await;
        return Ok(());
    }
    let _ = success_bytes(response, 64 * 1024).await?;
    Ok(())
}

async fn delete_folder_board(
    dir: &Dir,
    cfg: &SyncConfig,
    board_id: &str,
    expected_revision: Option<u64>,
) -> Result<(), CoreError> {
    let _lock = lock_folder(dir).await?;
    let mut manifest = read_folder_manifest(dir)?;
    let Some(index) = manifest
        .boards
        .iter()
        .position(|board| board.id == board_id)
    else {
        return Ok(());
    };
    let current = u64::from(manifest.boards[index].remote_revision);
    if let Some(expected) = expected_revision {
        if expected != current {
            return Err(CoreError::RevisionConflict {
                expected: u32::try_from(expected).unwrap_or(u32::MAX),
                actual: manifest.boards[index].remote_revision,
            });
        }
    }
    manifest.boards.remove(index);
    manifest.tombstones.retain(|item| item.board_id != board_id);
    manifest.tombstones.push(SyncTombstone {
        board_id: board_id.to_owned(),
        remote_revision: current,
        deleted_at: now_ms(),
        deleted_by_device: cfg.device_id.clone(),
    });
    write_manifest_file(dir, &manifest)?;
    let _ = remove_payload_files(dir, board_id);
    gc_folder_orphan_blobs_with_grace(dir, Duration::from_secs(24 * 60 * 60))?;
    Ok(())
}

fn remove_payload_files(dir: &Dir, board_id: &str) -> Result<(), CoreError> {
    let rel = format!("boards/{board_id}");
    for name in folder_names(dir, &rel)? {
        if name == "payload.json" || versioned_payload_revision(&name).is_some() {
            let _ = dir.remove_file(format!("{rel}/{name}"));
        }
    }
    let _ = dir.remove_dir(&rel);
    Ok(())
}

fn versioned_payload_revision(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("payload_r")?.strip_suffix(".json")?;
    if rest.is_empty() || !rest.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest.parse().ok()
}

fn tombstone_blocks(
    cfg: &SyncConfig,
    local: &BoardDocument,
    ledger: Option<&LedgerEntry>,
    tombstone: &SyncTombstone,
) -> bool {
    let known = cfg.synced_board_ids.iter().any(|id| id == &local.id)
        || local.folder.as_ref().is_some_and(|folder| {
            cfg.synced_folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(folder))
        });
    let deleted_after_ledger =
        ledger.is_some_and(|entry| tombstone.deleted_at >= entry.last_synced_at);
    known || deleted_after_ledger
}

fn mark_removed_remotely(
    storage: &StorageManager,
    local: &BoardDocument,
    tombstone: &SyncTombstone,
) -> Result<SyncResult, CoreError> {
    let mut cfg = storage.load_sync_config()?;
    let before = cfg.synced_board_ids.len();
    cfg.synced_board_ids.retain(|id| id != &local.id);
    if cfg.synced_board_ids.len() != before {
        storage.save_sync_config(&cfg)?;
    }
    Ok(result_for(
        &local.id,
        "removed_remotely",
        local.revision,
        u32::try_from(tombstone.remote_revision).unwrap_or(u32::MAX),
        None,
        0,
        0,
    ))
}

pub fn forget_ledger_board(
    storage: &StorageManager,
    target: &str,
    board_id: &str,
) -> Result<(), CoreError> {
    with_ledger(|| {
        let Some(bytes) = storage.read_config_bytes(LEDGER_FILE)? else {
            return Ok(());
        };
        let mut file: LedgerFile =
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
        file.boards.retain(|entry| {
            entry.board_id != board_id
                || (!entry.target_key.is_empty() && entry.target_key != target)
        });
        let next = serde_json::to_vec_pretty(&file).map_err(|_| CoreError::SerializationError)?;
        storage.write_config_bytes(LEDGER_FILE, &next)
    })
}

/// A local deletion retires the board's ledger entries for every sync target,
/// including when sync is currently off.
pub fn forget_local_board_ledger(
    storage: &StorageManager,
    board_id: &str,
) -> Result<(), CoreError> {
    with_ledger(|| {
        let mut boards = load_ledger(storage)?;
        boards.retain(|entry| entry.board_id != board_id);
        let bytes = serde_json::to_vec_pretty(&LedgerFile { boards })
            .map_err(|_| CoreError::SerializationError)?;
        storage.write_config_bytes(LEDGER_FILE, &bytes)
    })
}

fn load_ledger(storage: &StorageManager) -> Result<Vec<LedgerEntry>, CoreError> {
    match storage.read_config_bytes(LEDGER_FILE)? {
        None => Ok(Vec::new()),
        Some(bytes) => {
            let file: LedgerFile =
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
            Ok(file.boards)
        }
    }
}

fn sanitize_name(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch == '/' || ch == ':' || ch == '\\' || ch == '\0' || ch.is_control() {
            out.push('-');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out
        .trim()
        .trim_matches('.')
        .chars()
        .take(180)
        .collect::<String>();
    if trimmed.is_empty() {
        "Board".to_owned()
    } else {
        trimmed
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn write_manifest_file(dir: &Dir, manifest: &SyncManifest) -> Result<(), CoreError> {
    let bytes = serde_json::to_vec_pretty(manifest).map_err(|_| CoreError::SerializationError)?;
    atomic_write_rel(dir, "manifest.json", &bytes)
}

struct AbortFolderGc;

/// Zero-grace GC for tests. Production callers use [`gc_folder_orphan_blobs_with_grace`]
/// with a 24-hour window and must already hold the folder lock.
pub fn gc_folder_orphan_blobs(dir: &Dir) -> Result<usize, CoreError> {
    gc_folder_orphan_blobs_with_grace(dir, Duration::ZERO)
}

/// Deletes blobs under `blobs/` that no board JSON references.
///
/// Callers must hold the folder lock for the whole call. `grace` keeps a blob
/// whose mtime is newer than the window so cloud folders (iCloud, Dropbox) that
/// deliver the blob before `payload.json` are not collected early. If any entry
/// under `boards/` cannot be read, is not valid JSON, or is an unexpected
/// non-JSON file (for example `.payload.json.icloud`), GC deletes nothing.
pub fn gc_folder_orphan_blobs_with_grace(dir: &Dir, grace: Duration) -> Result<usize, CoreError> {
    let Some(refs) = board_blob_refs(dir) else {
        return Ok(0);
    };
    let mut removed = 0usize;
    for name in folder_names(dir, "blobs")? {
        if validate_sha256_hex(&name).is_err() {
            continue;
        }
        let path = format!("blobs/{name}");
        let Ok(meta) = dir.symlink_metadata(&path) else {
            continue;
        };
        if meta.is_symlink()
            || !meta.is_file()
            || refs.contains(&name)
            || blob_within_grace(&meta, grace)
        {
            continue;
        }
        dir.remove_file(&path).map_err(|_| CoreError::IoError)?;
        removed = removed.saturating_add(1);
    }
    Ok(removed)
}

fn board_blob_refs(dir: &Dir) -> Option<HashSet<String>> {
    let mut refs = HashSet::new();
    match walk_boards(dir, "boards", true, &mut refs) {
        Ok(()) => Some(refs),
        Err(AbortFolderGc) => None,
    }
}

fn walk_boards(
    dir: &Dir,
    rel: &str,
    at_root: bool,
    refs: &mut HashSet<String>,
) -> Result<(), AbortFolderGc> {
    let entries = match dir.read_dir(rel) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound && at_root => return Ok(()),
        Err(_) => return Err(AbortFolderGc),
    };
    for entry in entries {
        let entry = entry.map_err(|_| AbortFolderGc)?;
        let name = entry.file_name().into_string().map_err(|_| AbortFolderGc)?;
        if name.is_empty()
            || name == "."
            || name == ".."
            || name.contains('/')
            || name.contains('\0')
        {
            return Err(AbortFolderGc);
        }
        let child = format!("{rel}/{name}");
        let meta = dir.symlink_metadata(&child).map_err(|_| AbortFolderGc)?;
        if meta.is_symlink() {
            return Err(AbortFolderGc);
        }
        if at_root {
            if !meta.is_dir() {
                return Err(AbortFolderGc);
            }
            walk_boards(dir, &child, false, refs)?;
            continue;
        }
        if meta.is_dir() || !meta.is_file() || !name.ends_with(".json") {
            return Err(AbortFolderGc);
        }
        let bytes = read_rel(dir, &child).map_err(|_| AbortFolderGc)?;
        let value =
            serde_json::from_slice::<serde_json::Value>(&bytes).map_err(|_| AbortFolderGc)?;
        collect_folder_shas(&value, refs);
    }
    Ok(())
}

fn blob_within_grace(meta: &cap_std::fs::Metadata, grace: Duration) -> bool {
    if grace.is_zero() {
        return false;
    }
    let Ok(modified) = meta.modified() else {
        return true;
    };
    match modified.into_std().elapsed() {
        Ok(age) => age < grace,
        Err(_) => true,
    }
}

fn collect_folder_shas(value: &serde_json::Value, refs: &mut HashSet<String>) {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(hash) = map.get("sha256").and_then(|item| item.as_str()) {
                if validate_sha256_hex(hash).is_ok() {
                    refs.insert(hash.to_owned());
                }
            }
            for child in map.values() {
                collect_folder_shas(child, refs);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                collect_folder_shas(child, refs);
            }
        }
        _ => {}
    }
}

fn folder_names(dir: &Dir, rel: &str) -> Result<Vec<String>, CoreError> {
    let entries = match dir.read_dir(rel) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(CoreError::IoError),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| CoreError::IoError)?;
        if let Ok(name) = entry.file_name().into_string() {
            names.push(name);
        }
    }
    Ok(names)
}

fn read_verified_blob(dir: &Dir, sha: &str) -> Result<Vec<u8>, CoreError> {
    validate_sha256_hex(sha)?;
    let bytes = read_rel(dir, &format!("blobs/{sha}"))?;
    if sha256_hex(&bytes) != sha || bytes.len() > SYNC_BLOB_MAX_BYTES {
        return Err(CoreError::InvalidId);
    }
    Ok(bytes)
}

struct FolderLock<'a> {
    dir: &'a Dir,
}

impl Drop for FolderLock<'_> {
    fn drop(&mut self) {
        let _ = self.dir.remove_file(".sync.lock");
    }
}

fn lock_is_stale(dir: &Dir) -> bool {
    let Ok(meta) = dir.metadata(".sync.lock") else {
        return false;
    };
    let Ok(modified) = meta.modified() else {
        return false;
    };
    mtime_is_stale(modified)
}

fn mtime_is_stale(modified: cap_std::time::SystemTime) -> bool {
    modified
        .into_std()
        .elapsed()
        .map(|age| age >= Duration::from_secs(60))
        .unwrap_or(false)
}

async fn lock_folder(dir: &Dir) -> Result<FolderLock<'_>, CoreError> {
    if lock_is_stale(dir) {
        let _ = dir.remove_file(".sync.lock");
    }
    for _ in 0..50 {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        open_private_options(&mut options);
        if dir.open_with(".sync.lock", &options).is_ok() {
            return Ok(FolderLock { dir });
        }
        if lock_is_stale(dir) {
            let _ = dir.remove_file(".sync.lock");
            continue;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    Err(CoreError::IoError)
}

fn ensure_rel_dir(dir: &Dir, path: &Path) -> Result<(), CoreError> {
    reject_rel(&path_to_rel(path)?)?;
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    set_private_dir_mode(&mut builder);
    match dir.create_dir_with(path, &builder) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(_) => {
            if dir.metadata(path).is_ok() {
                Ok(())
            } else {
                Err(CoreError::IoError)
            }
        }
    }
}

fn atomic_write_rel(dir: &Dir, rel: &str, bytes: &[u8]) -> Result<(), CoreError> {
    reject_rel(rel)?;
    let path = PathBuf::from(rel);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            ensure_rel_dir(dir, parent)?;
        }
    }
    let parent = path.parent().unwrap_or(Path::new(""));
    let temp = parent.join(format!(".{}.tmp", Uuid::new_v4()));
    let temp_rel = path_to_rel(&temp)?;
    reject_rel(&temp_rel)?;
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    open_private_options(&mut options);
    let write_result = (|| {
        let mut file = dir
            .open_with(&temp, &options)
            .map_err(|_| CoreError::IoError)?;
        set_private_file_mode(&mut file)?;
        file.write_all(bytes).map_err(|_| CoreError::IoError)?;
        file.sync_all().map_err(|_| CoreError::IoError)?;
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

fn read_rel(dir: &Dir, rel: &str) -> Result<Vec<u8>, CoreError> {
    read_capped_file(dir, rel, SYNC_BLOB_MAX_BYTES)
}

fn read_capped_file(dir: &Dir, rel: &str, max: usize) -> Result<Vec<u8>, CoreError> {
    reject_rel(rel)?;
    let file = dir.open(rel).map_err(|_| CoreError::IoError)?;
    let mut limited = file.take((max + 1) as u64);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|_| CoreError::IoError)?;
    if bytes.len() > max {
        return Err(CoreError::IoError);
    }
    Ok(bytes)
}

fn read_folder_manifest(dir: &Dir) -> Result<SyncManifest, CoreError> {
    reject_rel("manifest.json")?;
    let file = match dir.open("manifest.json") {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(SyncManifest::default()),
        Err(_) => return Err(CoreError::IoError),
    };
    let mut limited = file.take((MAX_SNAPSHOT_BYTES + 1) as u64);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|_| CoreError::IoError)?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(CoreError::IoError);
    }
    serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)
}

fn reject_rel(rel: &str) -> Result<(), CoreError> {
    if rel.is_empty() || rel.starts_with('/') || rel.contains('\0') || rel.contains('\\') {
        return Err(CoreError::PathViolation);
    }
    if rel
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(CoreError::PathViolation);
    }
    Ok(())
}

fn path_to_rel(path: &Path) -> Result<String, CoreError> {
    path.to_str()
        .map(|text| text.replace('\\', "/"))
        .ok_or(CoreError::PathViolation)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{SyncMode, ViewMode, Viewport};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn concurrent_identical_pushes_and_stale_revision_create_no_conflicts() {
        let (root, storage) = open_temp();
        let board = storage.create_board("Concurrent", None).expect("board");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("mkdir");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("config");
        cfg.mode = SyncMode::Folder;
        let (a, b) = tokio::join!(
            push_board(&storage, &cfg, "", &board.id),
            push_board(&storage, &cfg, "", &board.id)
        );
        assert!(a.expect("first").conflict_board_id.is_none());
        assert!(b.expect("second").conflict_board_id.is_none());
        // Force the 409 branch regardless of task scheduling.
        let remote = open_remote(&storage, &cfg, "").await.expect("remote");
        let target = sync_target_key(&storage, &cfg).expect("target");
        let doc = storage.load_board(&board.id).await.expect("load");
        let hash = canonical_content_sha256(&doc).expect("hash");
        let result = push_existing(&storage, &cfg, &remote, &target, &doc, &hash, 0)
            .await
            .expect("stale push");
        assert_eq!(result.action, "upToDate");
        assert_eq!(
            ledger_remote_revision(&storage, &target, &board.id).expect("ledger"),
            Some(1)
        );
        assert_eq!(storage.list_boards().expect("boards").len(), 1);
        assert!(storage
            .list_boards()
            .expect("boards")
            .iter()
            .all(|b| !b.name.contains("(Conflict")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn folder_discovery_and_immutable_payload_commit() {
        let (root, source) = open_temp();
        let (other_root, receiver) = open_temp();
        let board = source.create_board("Shared", None).expect("create");
        let mut doc = source.load_board(&board.id).await.expect("load");
        doc.folder = Some("Inbox".into());
        let doc = source.save_board(doc.revision, doc).await.expect("save");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("mkdir");
        source.bind_sync_folder(&folder).expect("bind source");
        receiver.bind_sync_folder(&folder).expect("bind receiver");
        let mut cfg = source.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Folder;
        push_board(&source, &cfg, "", &board.id)
            .await
            .expect("push");
        let dir = folder.join("boards").join(&board.id);
        assert!(dir.join("payload_r1.json").exists());
        assert!(!dir.join("payload.json").exists());
        // An uncommitted future revision must not become visible to readers.
        std::fs::write(dir.join("payload_r2.json"), b"invalid uncommitted payload")
            .expect("future");
        let mut other_cfg = receiver.load_sync_config().expect("cfg");
        other_cfg.mode = SyncMode::Folder;
        other_cfg.synced_folders = vec!["inbox".into()];
        let listed = list_remote_boards(&receiver, &other_cfg, "")
            .await
            .expect("list");
        assert!(listed.boards[0].local_synced);
        assert!(!listed.boards[0].local_present);
        let results = sync_all(&receiver, &other_cfg, "").await.expect("discover");
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].action, "pulled");
        assert_eq!(
            receiver.load_board(&board.id).await.expect("received").name,
            "Shared"
        );
        let mut changed = doc;
        changed.name = "Updated".into();
        source
            .save_board(changed.revision, changed)
            .await
            .expect("edit");
        push_board(&source, &cfg, "", &board.id)
            .await
            .expect("update");
        assert!(dir.join("payload_r2.json").exists());
        assert!(!dir.join("payload_r1.json").exists());
        let remote = open_remote(&source, &cfg, "").await.expect("remote");
        assert_eq!(
            remote_board(&remote, &board.id)
                .await
                .expect("payload")
                .document
                .name,
            "Updated"
        );
        // Legacy readers remain supported, but a stale fallback must never
        // silently stand in for a newer committed payload.
        std::fs::rename(dir.join("payload_r2.json"), dir.join("payload.json")).expect("legacy");
        assert_eq!(
            remote_board(&remote, &board.id)
                .await
                .expect("legacy read")
                .record
                .remote_revision,
            2
        );
        let mut legacy: SyncBoardPayload =
            serde_json::from_slice(&std::fs::read(dir.join("payload.json")).expect("read"))
                .expect("json");
        legacy.record.remote_revision = 1;
        std::fs::write(
            dir.join("payload.json"),
            serde_json::to_vec(&legacy).expect("json"),
        )
        .expect("stale");
        assert!(remote_board(&remote, &board.id).await.is_err());
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(other_root);
    }

    fn open_temp() -> (PathBuf, StorageManager) {
        let root = std::env::temp_dir().join(format!("branchspace-sync-core-{}", Uuid::new_v4()));
        let storage =
            StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work"))
                .expect("storage");
        (root, storage)
    }

    fn write_folder_board(
        root: &Path,
        document: &BoardDocument,
        remote_revision: u32,
        updated_at: i64,
    ) {
        let hash = canonical_content_sha256(document).expect("hash");
        let record = SyncBoardRecord {
            id: document.id.clone(),
            name: document.name.clone(),
            folder: document.folder.clone(),
            remote_revision,
            updated_at,
            updated_by_device: "remote-device".into(),
            content_sha256: hash,
            assets: Vec::new(),
        };
        let payload = SyncBoardPayload {
            record: record.clone(),
            document: document.clone(),
            history_jsonl: "remote-history\n".into(),
        };
        let dir = root.join("boards").join(&document.id);
        std::fs::create_dir_all(&dir).expect("board dir");
        std::fs::create_dir_all(root.join("blobs")).expect("blobs");
        std::fs::write(
            dir.join("payload.json"),
            serde_json::to_vec_pretty(&payload).expect("payload"),
        )
        .expect("write payload");
        let manifest = SyncManifest {
            boards: vec![record],
            ..SyncManifest::default()
        };
        std::fs::write(
            root.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).expect("manifest"),
        )
        .expect("write manifest");
    }

    #[test]
    fn canonical_hash_ignores_revision_and_timestamps() {
        let mut left = BoardDocument {
            id: "board-a".into(),
            name: "Same".into(),
            folder: None,
            revision: 1,
            view_mode: ViewMode::Canvas,
            last_viewport: Viewport {
                x: 0.0,
                y: 0.0,
                zoom: 1.0,
            },
            last_active_node_id: None,
            created_at: 10,
            updated_at: 20,
            nodes: Vec::new(),
            edges: Vec::new(),
        };
        let mut right = left.clone();
        right.revision = 99;
        right.updated_at = 8_000;
        right.created_at = 1;
        right.id = "board-b".into();
        assert_eq!(
            canonical_content_sha256(&left).expect("left"),
            canonical_content_sha256(&right).expect("right")
        );
        left.name = "Different".into();
        assert_ne!(
            canonical_content_sha256(&left).expect("changed"),
            canonical_content_sha256(&right).expect("right")
        );
    }

    #[test]
    fn sse_idle_timeout_is_forty_five_seconds() {
        assert_eq!(sse_idle_timeout(), Duration::from_secs(45));
    }

    #[tokio::test]
    async fn sse_reconnects_after_eof_instead_of_exiting() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let hits = std::sync::Arc::new(AtomicUsize::new(0));
        let hits_task = std::sync::Arc::clone(&hits);
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                hits_task.fetch_add(1, Ordering::SeqCst);
                let _ = tokio::io::AsyncWriteExt::write_all(
                    &mut socket,
                    b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\n\r\n: hello\n\n",
                )
                .await;
                drop(socket);
                if hits_task.load(Ordering::SeqCst) >= 2 {
                    break;
                }
            }
        });
        let (tx, mut rx) = mpsc::channel(8);
        let (cancel_tx, cancel_rx) = oneshot::channel();
        let url = format!("http://{addr}");
        let task =
            tokio::spawn(async move { subscribe_relay_events(&url, "token", cancel_rx, tx).await });
        let mut connected = 0;
        let mut disconnected = 0;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(8);
        while tokio::time::Instant::now() < deadline && (connected < 2 || disconnected < 1) {
            match tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
                Ok(Some(SyncSseSignal::Connected)) => connected += 1,
                Ok(Some(SyncSseSignal::Disconnected(_))) => disconnected += 1,
                _ => break,
            }
        }
        let _ = cancel_tx.send(());
        let joined = tokio::time::timeout(Duration::from_secs(3), task).await;
        assert!(connected >= 2, "connected {connected}");
        assert!(disconnected >= 1, "disconnected {disconnected}");
        assert!(matches!(joined, Ok(Ok(Ok(())))));
        assert!(hits.load(Ordering::SeqCst) >= 2);
    }

    #[tokio::test]
    async fn pull_keeps_an_edit_made_while_the_fetch_is_in_flight_and_bumps_revision() {
        let (root, storage) = open_temp();
        let created = storage.create_board("KEEP-ME", None).expect("create");
        let edited = {
            let mut doc = storage.load_board(&created.id).await.expect("load");
            doc.name = "KEEP-ME".into();
            storage.save_board(doc.revision, doc).await.expect("save")
        };
        storage
            .write_board_history_raw(&edited.id, "HISTORY-MARKER\n")
            .expect("history");
        let stale = edited.revision.saturating_sub(1);
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("folder");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![edited.id.clone()];
        storage.save_sync_config(&cfg).expect("save cfg");
        let cfg = storage.load_sync_config().expect("reload");
        let mut remote_doc = edited.clone();
        remote_doc.name = "FROM-REMOTE".into();
        remote_doc.revision = 7;
        let hash = canonical_content_sha256(&remote_doc).expect("hash");
        let payload = SyncBoardPayload {
            record: SyncBoardRecord {
                id: remote_doc.id.clone(),
                name: remote_doc.name.clone(),
                folder: remote_doc.folder.clone(),
                remote_revision: 7,
                updated_at: remote_doc.updated_at,
                updated_by_device: "remote-device".into(),
                content_sha256: hash,
                assets: Vec::new(),
            },
            document: remote_doc,
            history_jsonl: "remote-history\n".into(),
        };
        let remote = open_remote(&storage, &cfg, "").await.expect("remote");
        let target = sync_target_key(&storage, &cfg).expect("target");
        let result = install_payload(&storage, &remote, &target, payload, Some(stale))
            .await
            .expect("install");
        assert_eq!(result.action, "conflictSaved");
        let conflict_id = result.conflict_board_id.expect("conflict id");
        let conflict = storage.load_board(&conflict_id).await.expect("conflict");
        assert!(conflict.name.contains("KEEP-ME"));
        assert!(conflict.name.contains("Conflict"));
        let conflict_history = storage
            .read_board_history_raw(&conflict_id)
            .expect("copy history");
        assert!(conflict_history.contains("HISTORY-MARKER"));
        let pulled = storage.load_board(&edited.id).await.expect("pulled");
        assert_eq!(pulled.name, "FROM-REMOTE");
        assert!(pulled.revision > edited.revision);
        assert!(pulled.revision > 7);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn folder_switch_does_not_overwrite_newer_local_edits() {
        let (root, storage) = open_temp();
        let created = storage.create_board("Seed", None).expect("create");
        let local = {
            let mut doc = storage.load_board(&created.id).await.expect("load");
            doc.name = "Newer Local".into();
            storage.save_board(doc.revision, doc).await.expect("save")
        };
        let folder_a = root.join("folder-a");
        let folder_b = root.join("folder-b");
        std::fs::create_dir_all(&folder_a).expect("a");
        std::fs::create_dir_all(&folder_b).expect("b");
        storage.bind_sync_folder(&folder_a).expect("bind a");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![created.id.clone()];
        storage.save_sync_config(&cfg).expect("save cfg");
        let cfg = storage.load_sync_config().expect("reload");
        let pushed = sync_board(&storage, &cfg, "", &created.id)
            .await
            .expect("push");
        assert_eq!(pushed.action, "pushed");
        let mut older = local.clone();
        older.name = "Older Remote".into();
        older.updated_at = 1;
        write_folder_board(&folder_b, &older, 3, 1);
        storage.bind_sync_folder(&folder_b).expect("bind b");
        let cfg = storage.load_sync_config().expect("cfg b");
        let synced = sync_board(&storage, &cfg, "", &created.id)
            .await
            .expect("sync b");
        assert_ne!(synced.action, "pulled");
        assert_ne!(synced.action, "conflictSaved");
        let kept = storage.load_board(&created.id).await.expect("kept");
        assert_eq!(kept.name, "Newer Local");
        assert_eq!(storage.list_boards().expect("list").len(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn folder_orphan_blobs_are_deleted_when_unreferenced() {
        let root = std::env::temp_dir().join(format!("branchspace-folder-gc-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("boards/board-a")).expect("boards");
        std::fs::create_dir_all(root.join("blobs")).expect("blobs");
        let keep = "ab".repeat(32);
        let orphan = "cd".repeat(32);
        std::fs::write(root.join("blobs").join(&keep), b"keep").expect("keep");
        std::fs::write(root.join("blobs").join(&orphan), b"orphan").expect("orphan");
        std::fs::write(root.join("blobs").join("notes.txt"), b"skip").expect("skip");
        std::fs::write(
            root.join("boards/board-a/payload.json"),
            format!(r#"{{"record":{{"assets":[{{"sha256":"{keep}"}}]}}}}"#),
        )
        .expect("payload");
        let dir = Dir::open_ambient_dir(&root, ambient_authority()).expect("dir");
        let removed = gc_folder_orphan_blobs(&dir).expect("gc");
        assert_eq!(removed, 1);
        assert!(root.join("blobs").join(&keep).exists());
        assert!(!root.join("blobs").join(&orphan).exists());
        assert!(root.join("blobs").join("notes.txt").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    fn sha_hex(byte: u8) -> String {
        format!("{byte:02x}").repeat(32)
    }

    fn write_blob(root: &Path, name: &str, bytes: &[u8]) {
        std::fs::create_dir_all(root.join("blobs")).expect("blobs");
        std::fs::write(root.join("blobs").join(name), bytes).expect("blob");
    }

    fn age_blob(root: &Path, name: &str, age: Duration) {
        let file = std::fs::File::options()
            .write(true)
            .open(root.join("blobs").join(name))
            .expect("open blob");
        file.set_modified(std::time::SystemTime::now() - age)
            .expect("mtime");
    }

    fn open_dir(root: &Path) -> Dir {
        Dir::open_ambient_dir(root, ambient_authority()).expect("dir")
    }

    #[test]
    fn recent_orphan_blob_is_preserved_inside_the_grace_window() {
        let root =
            std::env::temp_dir().join(format!("branchspace-folder-gc-grace-{}", Uuid::new_v4()));
        let keep = sha_hex(0xab);
        let orphan = sha_hex(0xcd);
        std::fs::create_dir_all(root.join("boards/board-a")).expect("boards");
        write_blob(&root, &keep, b"keep");
        write_blob(&root, &orphan, b"orphan");
        std::fs::write(
            root.join("boards/board-a/payload.json"),
            format!(r#"{{"assets":[{{"sha256":"{keep}"}}]}}"#),
        )
        .expect("payload");
        let dir = open_dir(&root);
        let removed = gc_folder_orphan_blobs_with_grace(&dir, Duration::from_secs(24 * 60 * 60))
            .expect("grace");
        assert_eq!(removed, 0);
        assert!(root.join("blobs").join(&keep).exists());
        assert!(root.join("blobs").join(&orphan).exists());
        let removed = gc_folder_orphan_blobs(&dir).expect("zero grace");
        assert_eq!(removed, 1);
        assert!(root.join("blobs").join(&keep).exists());
        assert!(!root.join("blobs").join(&orphan).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn unreadable_or_placeholder_boards_abort_gc_and_delete_nothing() {
        let keep = sha_hex(0x11);
        let orphan = sha_hex(0x22);

        let corrupt =
            std::env::temp_dir().join(format!("branchspace-folder-gc-bad-{}", Uuid::new_v4()));
        std::fs::create_dir_all(corrupt.join("boards/board-a")).expect("boards");
        write_blob(&corrupt, &keep, b"keep");
        write_blob(&corrupt, &orphan, b"orphan");
        age_blob(&corrupt, &orphan, Duration::from_secs(48 * 60 * 60));
        std::fs::write(corrupt.join("boards/board-a/payload.json"), b"{").expect("corrupt");
        let dir = open_dir(&corrupt);
        assert_eq!(
            gc_folder_orphan_blobs_with_grace(&dir, Duration::ZERO).expect("abort"),
            0
        );
        assert!(corrupt.join("blobs").join(&orphan).exists());
        assert!(corrupt.join("blobs").join(&keep).exists());
        let _ = std::fs::remove_dir_all(&corrupt);

        let placeholder =
            std::env::temp_dir().join(format!("branchspace-folder-gc-icloud-{}", Uuid::new_v4()));
        std::fs::create_dir_all(placeholder.join("boards/board-a")).expect("boards");
        write_blob(&placeholder, &orphan, b"orphan");
        age_blob(&placeholder, &orphan, Duration::from_secs(48 * 60 * 60));
        std::fs::write(
            placeholder.join("boards/board-a/.payload.json.icloud"),
            b"placeholder",
        )
        .expect("icloud");
        let dir = open_dir(&placeholder);
        assert_eq!(
            gc_folder_orphan_blobs_with_grace(&dir, Duration::ZERO).expect("abort"),
            0
        );
        assert!(placeholder.join("blobs").join(&orphan).exists());
        let _ = std::fs::remove_dir_all(&placeholder);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let unreadable = std::env::temp_dir().join(format!(
                "branchspace-folder-gc-unreadable-{}",
                Uuid::new_v4()
            ));
            std::fs::create_dir_all(unreadable.join("boards/board-a")).expect("boards");
            write_blob(&unreadable, &orphan, b"orphan");
            age_blob(&unreadable, &orphan, Duration::from_secs(48 * 60 * 60));
            let payload = unreadable.join("boards/board-a/payload.json");
            std::fs::write(&payload, b"{}").expect("payload");
            std::fs::set_permissions(&payload, std::fs::Permissions::from_mode(0o000))
                .expect("mode");
            let dir = open_dir(&unreadable);
            assert_eq!(
                gc_folder_orphan_blobs_with_grace(&dir, Duration::ZERO).expect("abort"),
                0
            );
            assert!(unreadable.join("blobs").join(&orphan).exists());
            std::fs::set_permissions(&payload, std::fs::Permissions::from_mode(0o644))
                .expect("restore");
            let _ = std::fs::remove_dir_all(&unreadable);
        }
    }

    #[test]
    fn expired_orphan_blob_is_removed_when_every_board_parses() {
        let root =
            std::env::temp_dir().join(format!("branchspace-folder-gc-expired-{}", Uuid::new_v4()));
        let keep = sha_hex(0xab);
        let orphan = sha_hex(0xef);
        std::fs::create_dir_all(root.join("boards/board-a")).expect("boards");
        write_blob(&root, &keep, b"keep");
        write_blob(&root, &orphan, b"orphan");
        age_blob(&root, &keep, Duration::from_secs(48 * 60 * 60));
        age_blob(&root, &orphan, Duration::from_secs(48 * 60 * 60));
        std::fs::write(
            root.join("boards/board-a/payload.json"),
            format!(r#"{{"record":{{"assets":[{{"sha256":"{keep}"}}]}}}}"#),
        )
        .expect("payload");
        let dir = open_dir(&root);
        let removed =
            gc_folder_orphan_blobs_with_grace(&dir, Duration::from_secs(24 * 60 * 60)).expect("gc");
        assert_eq!(removed, 1);
        assert!(root.join("blobs").join(&keep).exists());
        assert!(!root.join("blobs").join(&orphan).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn canonical_hash_ignores_view_mode_viewport_and_active_node() {
        let mut left = BoardDocument {
            id: "board-ui".into(),
            name: "Same".into(),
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
            nodes: Vec::new(),
            edges: Vec::new(),
        };
        let mut right = left.clone();
        right.view_mode = ViewMode::Linear;
        right.last_viewport = Viewport {
            x: 40.0,
            y: -12.0,
            zoom: 1.5,
        };
        right.last_active_node_id = Some("node-1".into());
        assert_eq!(
            canonical_content_sha256(&left).expect("left"),
            canonical_content_sha256(&right).expect("right")
        );
        left.name = "Changed".into();
        assert_ne!(
            canonical_content_sha256(&left).expect("changed"),
            canonical_content_sha256(&right).expect("right")
        );
    }

    #[test]
    fn lag_comment_is_a_signal_and_other_comments_are_not() {
        assert_eq!(parse_sse_frame(b": lag\n\n"), Some(SyncSseSignal::Lag));
        assert_eq!(parse_sse_frame(b":lag\n"), Some(SyncSseSignal::Lag));
        assert_eq!(parse_sse_frame(b": keepalive\n\n"), None);
        assert_eq!(parse_sse_frame(b": hello\n\n"), None);
        assert_eq!(parse_sse_frame(b"data: keepalive\n\n"), None);
    }

    #[tokio::test]
    async fn identical_remote_hash_skips_conflict_copy_when_ledger_diverged() {
        let (root, storage) = open_temp();
        let created = storage.create_board("Original", None).expect("create");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("folder");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![created.id.clone()];
        storage.save_sync_config(&cfg).expect("save cfg");
        let cfg = storage.load_sync_config().expect("reload");
        let pushed = sync_board(&storage, &cfg, "", &created.id)
            .await
            .expect("push");
        assert_eq!(pushed.action, "pushed");
        let local = {
            let mut doc = storage.load_board(&created.id).await.expect("load");
            doc.name = "Converged".into();
            storage.save_board(doc.revision, doc).await.expect("save")
        };
        let mut remote_doc = local.clone();
        remote_doc.revision = 9;
        remote_doc.updated_at = 1;
        remote_doc.view_mode = ViewMode::Linear;
        write_folder_board(&folder, &remote_doc, 9, 1);
        let synced = sync_board(&storage, &cfg, "", &created.id)
            .await
            .expect("sync");
        assert_eq!(synced.action, "upToDate");
        assert!(synced.conflict_board_id.is_none());
        assert_eq!(storage.list_boards().expect("list").len(), 1);
        let kept = storage.load_board(&created.id).await.expect("kept");
        assert_eq!(kept.name, "Converged");
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn tombstone_prevents_offline_reupload_and_keeps_the_local_board() {
        let (root, storage) = open_temp();
        let created = storage.create_board("Keep Local", None).expect("create");
        let mut with_folder = storage.load_board(&created.id).await.expect("load");
        with_folder.folder = Some("Inbox".into());
        let saved = storage
            .save_board(with_folder.revision, with_folder)
            .await
            .expect("folder");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("folder");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![saved.id.clone()];
        cfg.synced_folders = vec!["Inbox".into()];
        storage.save_sync_config(&cfg).expect("save cfg");
        let cfg = storage.load_sync_config().expect("reload");
        let manifest = SyncManifest {
            tombstones: vec![SyncTombstone {
                board_id: saved.id.clone(),
                remote_revision: 4,
                deleted_at: now_ms(),
                deleted_by_device: "other-device".into(),
            }],
            ..SyncManifest::default()
        };
        std::fs::write(
            folder.join("manifest.json"),
            serde_json::to_vec_pretty(&manifest).expect("manifest"),
        )
        .expect("write");
        let removed = sync_board(&storage, &cfg, "", &saved.id)
            .await
            .expect("sync");
        assert_eq!(removed.action, "removed_remotely");
        assert_eq!(removed.remote_revision, 4);
        assert!(storage.board_on_disk(&saved.id).expect("disk"));
        let cfg = storage.load_sync_config().expect("cfg after");
        assert!(!cfg.synced_board_ids.iter().any(|id| id == &saved.id));
        assert!(!folder
            .join("boards")
            .join(&saved.id)
            .join("payload.json")
            .exists());
        let again = sync_all(&storage, &cfg, "")
            .await
            .expect("folder candidate");
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].action, "removed_remotely");
        assert!(!folder
            .join("boards")
            .join(&saved.id)
            .join("payload.json")
            .exists());
        assert_eq!(storage.list_boards().expect("list").len(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn delete_remote_board_sends_expected_revision() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut buf = vec![0u8; 2048];
            let Ok(n) = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await else {
                return;
            };
            let _ = tx.send(String::from_utf8_lossy(&buf[..n]).into_owned());
            let _ = tokio::io::AsyncWriteExt::write_all(
                &mut socket,
                b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        });
        let (root, storage) = open_temp();
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Relay;
        cfg.relay_url = Some(format!("http://{addr}"));
        storage.save_sync_config(&cfg).expect("save");
        delete_remote_board(&storage, &cfg, "token", "board-a", Some(7))
            .await
            .expect("delete");
        let request = rx.await.expect("request");
        assert!(
            request.contains("DELETE /api/sync/boards/board-a?expected_revision=7 "),
            "{request}"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
