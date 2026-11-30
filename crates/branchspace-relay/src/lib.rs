#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashSet;
use std::io::{ErrorKind, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxumPath, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use branchspace_core::error::CoreError;
use branchspace_core::models::SharePublished;
use branchspace_core::security::{
    sha256_hex, validate_entity_id, validate_path_component, validate_sha256_hex, validate_slug,
};
use branchspace_core::share::{
    render_share_html, sanitize_bundle_in_place, share_content_security_policy, sniff_share_image,
    strip_image_metadata, ShareBundle, SHARE_IMAGE_MAX_BYTES,
};
use branchspace_core::sync::{
    board_content_sha256, SyncBoardPayload, SyncBoardRecord, SyncConflictBody, SyncManifest,
    SyncPushRequest, SyncPushResponse, SyncSseEvent, SyncTombstone, SHARE_POST_MAX_BYTES,
    SYNC_BLOB_MAX_BYTES,
};
use cap_std::ambient_authority;
use cap_std::fs::{Dir, DirBuilder, OpenOptions};
use futures_util::Stream;
use rand::RngCore;
use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::{broadcast, oneshot, watch};
use uuid::Uuid;

const VERSION: &str = "0.1.0";
const INLINE_ASSET_MAX_BYTES: usize = 5 * 1024 * 1024;

pub struct RelayConfig {
    pub data_dir: PathBuf,
    pub bind_addr: SocketAddr,
    pub auth_token: SecretString,
    pub public_base_url: Option<String>,
}

pub struct RelayHandle {
    pub addr: SocketAddr,
    pub shutdown: Mutex<Option<oneshot::Sender<()>>>,
    stop: watch::Sender<bool>,
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        let _ = self.stop.send(true);
        if let Ok(mut guard) = self.shutdown.lock() {
            if let Some(sender) = guard.take() {
                let _ = sender.send(());
            }
        }
    }
}

struct RelayState {
    dir: Mutex<Dir>,
    token_hash: [u8; 32],
    events: broadcast::Sender<SyncSseEvent>,
    mu: tokio::sync::Mutex<()>,
    public_base: String,
    shutdown_rx: watch::Receiver<bool>,
}

type AppState = Arc<RelayState>;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FolderBody {
    name: String,
}

#[derive(Debug, Deserialize)]
struct DeleteBoardQuery {
    #[serde(default)]
    expected_revision: Option<u64>,
}

enum BoardRemoval {
    Removed,
    Missing,
    Conflict,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharePost {
    #[serde(flatten)]
    bundle: ShareBundle,
    #[serde(default)]
    inline_assets: std::collections::HashMap<String, String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareList {
    shares: Vec<SharePublished>,
}

pub async fn start_relay(config: RelayConfig) -> Result<RelayHandle, CoreError> {
    if config.auth_token.expose_secret().is_empty() {
        return Err(CoreError::InvalidId);
    }
    let listener = TcpListener::bind(config.bind_addr)
        .await
        .map_err(|_| CoreError::IoError)?;
    let addr = listener.local_addr().map_err(|_| CoreError::IoError)?;
    let dir = open_data_dir(&config.data_dir)?;
    let digest = Sha256::digest(config.auth_token.expose_secret().as_bytes());
    let mut token_hash = [0u8; 32];
    token_hash.copy_from_slice(&digest);
    let (events, _) = broadcast::channel(64);
    let public_base = routable_public_base(config.public_base_url, addr);
    let (stop, shutdown_rx) = watch::channel(false);
    let state = Arc::new(RelayState {
        dir: Mutex::new(dir),
        token_hash,
        events,
        mu: tokio::sync::Mutex::new(()),
        public_base,
        shutdown_rx,
    });
    let app = router(state);
    let (shutdown, signal) = oneshot::channel();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = signal.await;
            })
            .await;
    });
    Ok(RelayHandle {
        addr,
        shutdown: Mutex::new(Some(shutdown)),
        stop,
    })
}

pub(crate) fn routable_public_base(configured: Option<String>, bound: SocketAddr) -> String {
    let port = bound.port();
    let fallback = format!("http://127.0.0.1:{port}");
    let Some(raw) = configured else {
        return fallback;
    };
    let raw = raw.trim().trim_end_matches('/');
    if raw.is_empty() {
        return fallback;
    }
    let mut base = if let Some(rest) = raw.strip_prefix("http://0.0.0.0") {
        format!("http://127.0.0.1{rest}")
    } else if let Some(rest) = raw.strip_prefix("https://0.0.0.0") {
        format!("https://127.0.0.1{rest}")
    } else {
        raw.to_owned()
    };
    if let Some(stripped) = base.strip_suffix(":0") {
        base = format!("{stripped}:{port}");
    }
    if base.contains("0.0.0.0") {
        fallback
    } else {
        base
    }
}

#[cfg(unix)]
pub fn detect_tailscale_ipv4() -> Option<String> {
    let output = std::process::Command::new("ifconfig").output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() != Some("inet") {
            continue;
        }
        let Some(ip) = parts.next() else {
            continue;
        };
        if is_tailscale_ip(ip) {
            return Some(ip.to_owned());
        }
    }
    None
}

#[cfg(windows)]
pub fn detect_tailscale_ipv4() -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = std::process::Command::new("ipconfig")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    for token in text.split(|ch: char| !ch.is_ascii_digit() && ch != '.') {
        if is_tailscale_ip(token) {
            return Some(token.to_owned());
        }
    }
    None
}

#[cfg(not(any(unix, windows)))]
pub fn detect_tailscale_ipv4() -> Option<String> {
    None
}

fn is_tailscale_ip(ip: &str) -> bool {
    let mut parts = ip.split('.');
    let Some(first) = parts.next().and_then(|part| part.parse::<u8>().ok()) else {
        return false;
    };
    let Some(second) = parts.next().and_then(|part| part.parse::<u8>().ok()) else {
        return false;
    };
    let Some(_) = parts.next().and_then(|part| part.parse::<u8>().ok()) else {
        return false;
    };
    let Some(_) = parts.next().and_then(|part| part.parse::<u8>().ok()) else {
        return false;
    };
    parts.next().is_none() && first == 100 && (64..128).contains(&second)
}

fn router(state: AppState) -> Router {
    let protected = Router::new()
        .route("/api/sync/manifest", get(manifest))
        .route(
            "/api/sync/boards/{board_id}",
            get(get_board).put(put_board).delete(delete_board),
        )
        .route("/api/sync/folders", put(put_folder))
        .route("/api/sync/folders/{name}", delete(delete_folder))
        .route(
            "/api/sync/blobs/{sha256}",
            get(get_blob).put(put_blob).head(head_blob),
        )
        .route("/api/sync/events", get(events))
        .route("/api/sync/gc", post(gc_blobs))
        .route("/api/shares", get(list_shares).post(post_share))
        .route("/api/shares/{slug}", delete(delete_share))
        .layer(from_fn_with_state(state.clone(), require_auth));
    Router::new()
        .route("/health", get(health))
        .route("/favicon.ico", get(|| async { StatusCode::NO_CONTENT }))
        .route("/s/{slug}", get(share_page))
        .route("/s/{slug}/assets/{sha256}", get(share_asset))
        .route("/api/shares/{slug}/remix", get(share_remix))
        .merge(protected)
        .layer(DefaultBodyLimit::max(SYNC_BLOB_MAX_BYTES))
        .with_state(state)
}

async fn require_auth(State(state): State<AppState>, request: Request, next: Next) -> Response {
    if request.headers().contains_key(header::ORIGIN) {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }
    let presented = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or("");
    if !token_matches(presented, &state.token_hash) {
        return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
    }
    next.run(request).await
}

fn token_matches(token: &str, expected: &[u8; 32]) -> bool {
    let digest = Sha256::digest(token.as_bytes());
    bool::from(digest.as_slice().ct_eq(expected.as_slice()))
}

async fn health() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "ok": true, "version": VERSION }))
}

async fn manifest(State(state): State<AppState>) -> Response {
    let _guard = state.mu.lock().await;
    match io_dir(&state, read_manifest).await {
        Ok(manifest) => Json(manifest).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn get_board(
    State(state): State<AppState>,
    AxumPath(board_id): AxumPath<String>,
) -> Response {
    if validate_entity_id(&board_id).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    match io_dir(&state, move |dir| read_payload(dir, &board_id)).await {
        Ok(Some(payload)) => Json(payload).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn put_board(
    State(state): State<AppState>,
    AxumPath(board_id): AxumPath<String>,
    body: Bytes,
) -> Response {
    if validate_entity_id(&board_id).is_err() || body.len() > SYNC_BLOB_MAX_BYTES {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Ok(request) = serde_json::from_slice::<SyncPushRequest>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if request.document.id != board_id || validate_entity_id(&request.device_id).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    let device_id = request.device_id.clone();
    let applied = io_dir(&state, move |dir| apply_push(dir, &request)).await;
    match applied {
        Ok(Ok(response)) => {
            let _ = state.events.send(SyncSseEvent::BoardUpdated {
                board_id,
                remote_revision: response.remote_revision,
                content_sha256: response.content_sha256.clone(),
                updated_by_device: device_id,
            });
            Json(response).into_response()
        }
        Ok(Err(conflict)) => (StatusCode::CONFLICT, Json(conflict)).into_response(),
        Err(CoreError::InvalidId) | Err(CoreError::PathViolation) => {
            StatusCode::BAD_REQUEST.into_response()
        }
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn delete_board(
    State(state): State<AppState>,
    AxumPath(board_id): AxumPath<String>,
    Query(query): Query<DeleteBoardQuery>,
) -> Response {
    if validate_entity_id(&board_id).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let expected = query.expected_revision;
    let _guard = state.mu.lock().await;
    let event_id = board_id.clone();
    match io_dir(&state, move |dir| {
        let removed = remove_board(dir, &board_id, expected)?;
        if matches!(removed, BoardRemoval::Removed) {
            gc_orphan_blobs(dir, Duration::from_secs(60))?;
        }
        Ok(removed)
    })
    .await
    {
        Ok(BoardRemoval::Removed) => {
            let _ = state
                .events
                .send(SyncSseEvent::BoardDeleted { board_id: event_id });
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(BoardRemoval::Missing) => StatusCode::NOT_FOUND.into_response(),
        Ok(BoardRemoval::Conflict) => StatusCode::CONFLICT.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn put_folder(State(state): State<AppState>, body: Bytes) -> Response {
    let Ok(folder) = serde_json::from_slice::<FolderBody>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if validate_path_component(&folder.name).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    match io_dir(&state, move |dir| insert_folder(dir, &folder.name)).await {
        Ok(folders) => {
            let _ = state.events.send(SyncSseEvent::FoldersChanged { folders });
            StatusCode::NO_CONTENT.into_response()
        }
        Err(CoreError::PathViolation) => StatusCode::BAD_REQUEST.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn delete_folder(
    State(state): State<AppState>,
    AxumPath(name): AxumPath<String>,
) -> Response {
    if validate_path_component(&name).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    match io_dir(&state, move |dir| remove_folder(dir, &name)).await {
        Ok(Some(folders)) => {
            let _ = state.events.send(SyncSseEvent::FoldersChanged { folders });
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn head_blob(State(state): State<AppState>, AxumPath(sha256): AxumPath<String>) -> Response {
    if validate_sha256_hex(&sha256).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match io_dir(&state, move |dir| blob_exists(dir, &sha256)).await {
        Ok(true) => StatusCode::OK.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn get_blob(State(state): State<AppState>, AxumPath(sha256): AxumPath<String>) -> Response {
    if validate_sha256_hex(&sha256).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    match io_dir(&state, move |dir| read_blob(dir, &sha256)).await {
        Ok(Some(bytes)) => bytes.into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn put_blob(
    State(state): State<AppState>,
    AxumPath(sha256): AxumPath<String>,
    body: Bytes,
) -> Response {
    if validate_sha256_hex(&sha256).is_err() || body.len() > SYNC_BLOB_MAX_BYTES {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if !sha_matches(&body, &sha256) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    match io_dir(&state, move |dir| write_blob(dir, &sha256, &body)).await {
        Ok(()) => StatusCode::OK.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn events(
    State(state): State<AppState>,
) -> Sse<impl Stream<Item = Result<Event, std::convert::Infallible>>> {
    let rx = state.events.subscribe();
    let shutdown = state.shutdown_rx.clone();
    let stream = futures_util::stream::unfold(
        (rx, shutdown),
        |(mut rx, mut shutdown)| async move {
            tokio::select! {
                biased;
                changed = shutdown.changed() => {
                    if changed.is_err() || *shutdown.borrow() {
                        None
                    } else {
                        Some((Ok(Event::default().comment("lag")), (rx, shutdown)))
                    }
                }
                item = rx.recv() => match item {
                    Ok(event) => {
                        let data = serde_json::to_string(&event).unwrap_or_else(|_| "{}".to_owned());
                        Some((Ok(Event::default().event("message").data(data)), (rx, shutdown)))
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        Some((Ok(Event::default().comment("lag")), (rx, shutdown)))
                    }
                    Err(broadcast::error::RecvError::Closed) => None,
                },
            }
        },
    );
    Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    )
}

async fn list_shares(State(state): State<AppState>) -> Response {
    let _guard = state.mu.lock().await;
    let base = state.public_base.clone();
    match io_dir(&state, move |dir| read_share_list(dir, &base)).await {
        Ok(shares) => Json(ShareList { shares }).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn post_share(State(state): State<AppState>, body: Bytes) -> Response {
    if body.len() > SHARE_POST_MAX_BYTES {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    }
    let Ok(mut post) = serde_json::from_slice::<SharePost>(&body) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    if sanitize_bundle_in_place(&mut post.bundle).is_err() || inline_asset_caps(&post).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let _guard = state.mu.lock().await;
    let base = state.public_base.clone();
    match io_dir(&state, move |dir| store_share(dir, post, &base)).await {
        Ok(published) => (StatusCode::OK, Json(published)).into_response(),
        Err(CoreError::InvalidId) | Err(CoreError::PathViolation) => {
            StatusCode::BAD_REQUEST.into_response()
        }
        Err(CoreError::RevisionConflict { .. }) => StatusCode::CONFLICT.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn delete_share(State(state): State<AppState>, AxumPath(slug): AxumPath<String>) -> Response {
    if validate_slug(&slug).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let _guard = state.mu.lock().await;
    match io_dir(&state, move |dir| delete_stored_share(dir, &slug)).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

async fn share_page(State(state): State<AppState>, AxumPath(slug): AxumPath<String>) -> Response {
    if validate_slug(&slug).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let loaded = io_dir(&state, {
        let slug = slug.clone();
        move |dir| read_share(dir, &slug)
    })
    .await;
    let Ok(Some(bundle)) = loaded else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let html = render_share_html(&bundle, None, Some(&format!("/s/{slug}/assets")));
    let mut response = (StatusCode::OK, html).into_response();
    let headers = response.headers_mut();
    let csp = match HeaderValue::from_str(&share_content_security_policy()) {
        Ok(value) => value,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    let frame_options = HeaderValue::from_static("DENY");
    headers.insert(header::CONTENT_SECURITY_POLICY, csp);
    headers.insert(header::X_FRAME_OPTIONS, frame_options);
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/html; charset=utf-8"),
    );
    response
}

async fn share_asset(
    State(state): State<AppState>,
    AxumPath((slug, sha256)): AxumPath<(String, String)>,
) -> Response {
    if validate_slug(&slug).is_err() || validate_sha256_hex(&sha256).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let loaded = io_dir(&state, move |dir| {
        let Some(bundle) = read_share(dir, &slug)? else {
            return Ok(None);
        };
        if !bundle.assets.iter().any(|asset| asset.sha256 == sha256) {
            return Ok(None);
        }
        let Some(bytes) = read_blob(dir, &sha256)? else {
            return Ok(None);
        };
        if bytes.len() > SHARE_IMAGE_MAX_BYTES || !sha_matches(&bytes, &sha256) {
            return Ok(None);
        }
        let Some(mime) = sniff_share_image(&bytes) else {
            return Ok(None);
        };
        Ok(Some((mime.to_owned(), bytes)))
    })
    .await;
    let Ok(Some((mime, bytes))) = loaded else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut response = (StatusCode::OK, bytes).into_response();
    if let Ok(value) = HeaderValue::from_str(&mime) {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    response.headers_mut().insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}

async fn share_remix(State(state): State<AppState>, AxumPath(slug): AxumPath<String>) -> Response {
    if validate_slug(&slug).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match io_dir(&state, move |dir| read_share(dir, &slug)).await {
        Ok(Some(bundle)) if bundle.allow_remix => Json(bundle).into_response(),
        Ok(Some(_)) => StatusCode::FORBIDDEN.into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

fn apply_push(
    dir: &Dir,
    request: &SyncPushRequest,
) -> Result<Result<SyncPushResponse, SyncConflictBody>, CoreError> {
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
        if !matches!(asset.subdir.as_str(), "images" | "files") {
            return Err(CoreError::PathViolation);
        }
        validate_sha256_hex(&asset.sha256)?;
        let Some(bytes) = read_blob(dir, &asset.sha256)? else {
            return Err(CoreError::InvalidId);
        };
        if bytes.len() as u64 != asset.byte_len {
            return Err(CoreError::InvalidId);
        }
    }
    let mut manifest = read_manifest(dir)?;
    let current = manifest
        .boards
        .iter()
        .find(|board| board.id == request.document.id)
        .map(|board| (board.remote_revision, board.content_sha256.clone()));
    let current_rev = current.as_ref().map(|(revision, _)| *revision).unwrap_or(0);
    if current_rev != request.expected_remote_revision {
        return Ok(Err(SyncConflictBody {
            remote_revision: current_rev,
            content_sha256: current.map(|(_, hash)| hash).unwrap_or_default(),
        }));
    }
    let next = current_rev.checked_add(1).ok_or(CoreError::IoError)?;
    let content_sha256 = board_content_sha256(&request.document)?;
    let record = SyncBoardRecord {
        id: request.document.id.clone(),
        name: request.document.name.clone(),
        folder: request.document.folder.clone(),
        remote_revision: next,
        updated_at: chrono::Utc::now().timestamp_millis(),
        updated_by_device: request.device_id.clone(),
        content_sha256: content_sha256.clone(),
        assets: request.assets.clone(),
    };
    let payload = SyncBoardPayload {
        record: record.clone(),
        document: request.document.clone(),
        history_jsonl: request.history_jsonl.clone(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|_| CoreError::SerializationError)?;
    atomic_write(
        dir,
        &format!("boards/{}/payload_r{next}.json", request.document.id),
        &bytes,
    )?;
    if let Some(slot) = manifest
        .boards
        .iter_mut()
        .find(|board| board.id == record.id)
    {
        *slot = record;
    } else {
        manifest.boards.push(record);
    }
    manifest
        .tombstones
        .retain(|item| item.board_id != request.document.id);
    write_manifest(dir, &manifest)?;
    let _ = delete_superseded_payloads(dir, &request.document.id, next);
    Ok(Ok(SyncPushResponse {
        remote_revision: next,
        content_sha256,
    }))
}

fn store_share(
    dir: &Dir,
    mut post: SharePost,
    public_base: &str,
) -> Result<SharePublished, CoreError> {
    if post.bundle.version != 1
        || post.bundle.title.trim().is_empty()
        || post.bundle.title.len() > 200
    {
        return Err(CoreError::InvalidId);
    }
    validate_entity_id(&post.bundle.document.id)?;
    if post.bundle.document.nodes.len() > 500 {
        return Err(CoreError::PathViolation);
    }
    let mut total = 0usize;
    for (sha, encoded) in &post.inline_assets {
        validate_sha256_hex(sha)?;
        let decoded = base64_decode(encoded)?;
        if decoded.len() > INLINE_ASSET_MAX_BYTES {
            return Err(CoreError::IoError);
        }
        let bytes = strip_image_metadata(&decoded);
        if bytes.len() > INLINE_ASSET_MAX_BYTES {
            return Err(CoreError::IoError);
        }
        total = total.saturating_add(bytes.len());
        if total > SYNC_BLOB_MAX_BYTES {
            return Err(CoreError::IoError);
        }
        if !sha_matches(&bytes, sha) || sniff_share_image(&bytes).is_none() {
            return Err(CoreError::InvalidId);
        }
        if read_blob(dir, sha)?.is_none() {
            write_blob(dir, sha, &bytes)?;
        }
    }
    for asset in &post.bundle.assets {
        validate_sha256_hex(&asset.sha256)?;
        let Some(bytes) = read_blob(dir, &asset.sha256)? else {
            return Err(CoreError::InvalidId);
        };
        if !sha_matches(&bytes, &asset.sha256) || sniff_share_image(&bytes).is_none() {
            return Err(CoreError::InvalidId);
        }
    }
    let slug = match post.bundle.slug.clone().filter(|slug| !slug.is_empty()) {
        Some(slug) => {
            validate_slug(&slug)?;
            if let Some(existing) = read_share(dir, &slug)? {
                if existing.document.id != post.bundle.document.id {
                    return Err(CoreError::RevisionConflict {
                        expected: 0,
                        actual: 0,
                    });
                }
            }
            slug
        }
        None => fresh_slug(dir)?,
    };
    post.bundle.slug = Some(slug.clone());
    let published_at = chrono::Utc::now().timestamp_millis();
    post.bundle.published_at = published_at;
    let bytes = serde_json::to_vec(&post.bundle).map_err(|_| CoreError::SerializationError)?;
    atomic_write(dir, &format!("shares/{slug}/share.json"), &bytes)?;
    let share_url = format!("{public_base}/s/{slug}");
    let remix_url = if post.bundle.allow_remix {
        Some(format!("{public_base}/api/shares/{slug}/remix"))
    } else {
        None
    };
    Ok(SharePublished {
        board_id: post.bundle.document.id.clone(),
        slug,
        share_url,
        remix_url,
        published_at,
        title: post.bundle.title.clone(),
        allow_remix: post.bundle.allow_remix,
    })
}

fn fresh_slug(dir: &Dir) -> Result<String, CoreError> {
    for _ in 0..8 {
        let mut bytes = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut bytes);
        let slug = hex::encode(bytes);
        validate_slug(&slug)?;
        if read_share(dir, &slug)?.is_none() {
            return Ok(slug);
        }
    }
    Err(CoreError::IoError)
}

fn base64_decode(encoded: &str) -> Result<Vec<u8>, CoreError> {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| CoreError::InvalidId)
}

fn insert_folder(dir: &Dir, name: &str) -> Result<Vec<String>, CoreError> {
    let mut manifest = read_manifest(dir)?;
    if !manifest
        .folders
        .iter()
        .any(|item| item.eq_ignore_ascii_case(name))
    {
        manifest.folders.push(name.to_owned());
        write_manifest(dir, &manifest)?;
    }
    Ok(manifest.folders)
}

fn remove_folder(dir: &Dir, name: &str) -> Result<Option<Vec<String>>, CoreError> {
    let mut manifest = read_manifest(dir)?;
    let before = manifest.folders.len();
    manifest
        .folders
        .retain(|item| !item.eq_ignore_ascii_case(name));
    if manifest.folders.len() == before {
        return Ok(None);
    }
    write_manifest(dir, &manifest)?;
    Ok(Some(manifest.folders))
}

async fn gc_blobs(State(state): State<AppState>) -> Response {
    let _guard = state.mu.lock().await;
    match io_dir(&state, |dir| gc_orphan_blobs(dir, Duration::ZERO)).await {
        Ok(removed) => Json(serde_json::json!({ "removed": removed })).into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

pub fn gc_orphan_blobs(dir: &Dir, grace: Duration) -> Result<usize, CoreError> {
    // A board or share we cannot read is still a live reference. Skipping it
    // would delete its blobs, so an uncertain scan deletes nothing.
    let refs = match referenced_blob_hashes(dir) {
        Ok(refs) => refs,
        Err(_) => return Ok(0),
    };
    let mut removed = 0usize;
    for name in list_dir_names(dir, "blobs")? {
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
            || within_grace(&meta, grace)
        {
            continue;
        }
        dir.remove_file(&path).map_err(|_| CoreError::IoError)?;
        removed = removed.saturating_add(1);
    }
    Ok(removed)
}

fn referenced_blob_hashes(dir: &Dir) -> Result<HashSet<String>, CoreError> {
    let mut refs = HashSet::new();
    walk_json_hashes(dir, "boards", &mut refs)?;
    walk_json_hashes(dir, "shares", &mut refs)?;
    Ok(refs)
}

fn walk_json_hashes(dir: &Dir, rel: &str, refs: &mut HashSet<String>) -> Result<(), CoreError> {
    for name in list_dir_names_strict(dir, rel)? {
        if name.contains('/') || name.contains('\0') {
            return Err(CoreError::IoError);
        }
        let child = format!("{rel}/{name}");
        let meta = dir
            .symlink_metadata(&child)
            .map_err(|_| CoreError::IoError)?;
        if meta.is_symlink() {
            return Err(CoreError::IoError);
        }
        if meta.is_dir() {
            walk_json_hashes(dir, &child, refs)?;
        } else if name.ends_with(".json") {
            let bytes = read_optional(dir, &child)?.ok_or(CoreError::IoError)?;
            let value = serde_json::from_slice::<serde_json::Value>(&bytes)
                .map_err(|_| CoreError::SerializationError)?;
            collect_sha_fields(&value, refs);
        }
    }
    Ok(())
}

fn collect_sha_fields(value: &serde_json::Value, refs: &mut HashSet<String>) {
    match value {
        serde_json::Value::Object(map) => {
            if let Some(hash) = map.get("sha256").and_then(|item| item.as_str()) {
                if validate_sha256_hex(hash).is_ok() {
                    refs.insert(hash.to_owned());
                }
            }
            for child in map.values() {
                collect_sha_fields(child, refs);
            }
        }
        serde_json::Value::Array(items) => {
            for child in items {
                collect_sha_fields(child, refs);
            }
        }
        _ => {}
    }
}

fn list_dir_names_strict(dir: &Dir, rel: &str) -> Result<Vec<String>, CoreError> {
    let entries = match dir.read_dir(rel) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(CoreError::IoError),
    };
    let mut names = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| CoreError::IoError)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| CoreError::IoError)?;
        names.push(name);
    }
    Ok(names)
}

fn list_dir_names(dir: &Dir, rel: &str) -> Result<Vec<String>, CoreError> {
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

fn within_grace(meta: &cap_std::fs::Metadata, grace: Duration) -> bool {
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

fn remove_board(
    dir: &Dir,
    board_id: &str,
    expected_revision: Option<u64>,
) -> Result<BoardRemoval, CoreError> {
    let mut manifest = read_manifest(dir)?;
    let Some(index) = manifest
        .boards
        .iter()
        .position(|board| board.id == board_id)
    else {
        return Ok(BoardRemoval::Missing);
    };
    let current = u64::from(manifest.boards[index].remote_revision);
    if expected_revision.is_some_and(|expected| expected != current) {
        return Ok(BoardRemoval::Conflict);
    }
    manifest.boards.remove(index);
    manifest.tombstones.retain(|item| item.board_id != board_id);
    manifest.tombstones.push(SyncTombstone {
        board_id: board_id.to_owned(),
        remote_revision: current,
        deleted_at: chrono::Utc::now().timestamp_millis(),
        deleted_by_device: "relay".to_owned(),
    });
    write_manifest(dir, &manifest)?;
    delete_board_payloads(dir, board_id)?;
    Ok(BoardRemoval::Removed)
}

fn delete_board_payloads(dir: &Dir, board_id: &str) -> Result<(), CoreError> {
    let rel = format!("boards/{board_id}");
    for name in list_dir_names(dir, &rel)? {
        if name != "payload.json" && versioned_payload_revision(&name).is_none() {
            continue;
        }
        let path = format!("{rel}/{name}");
        match dir.symlink_metadata(&path) {
            Ok(meta) if meta.is_symlink() => return Err(CoreError::PathViolation),
            Ok(_) => dir.remove_file(&path).map_err(|_| CoreError::IoError)?,
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(_) => return Err(CoreError::IoError),
        }
    }
    let _ = dir.remove_dir(&rel);
    Ok(())
}

fn delete_superseded_payloads(dir: &Dir, board_id: &str, keep: u32) -> Result<(), CoreError> {
    let rel = format!("boards/{board_id}");
    for name in list_dir_names(dir, &rel)? {
        let Some(revision) = versioned_payload_revision(&name) else {
            continue;
        };
        if revision == u64::from(keep) {
            continue;
        }
        let _ = dir.remove_file(format!("{rel}/{name}"));
    }
    Ok(())
}

fn versioned_payload_revision(name: &str) -> Option<u64> {
    let rest = name.strip_prefix("payload_r")?.strip_suffix(".json")?;
    if rest.is_empty() || !rest.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    rest.parse().ok()
}

fn read_manifest(dir: &Dir) -> Result<SyncManifest, CoreError> {
    match read_optional(dir, "manifest.json")? {
        None => Ok(SyncManifest::default()),
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError),
    }
}

fn write_manifest(dir: &Dir, manifest: &SyncManifest) -> Result<(), CoreError> {
    let bytes = serde_json::to_vec(&manifest).map_err(|_| CoreError::SerializationError)?;
    atomic_write(dir, "manifest.json", &bytes)
}

fn read_payload(dir: &Dir, board_id: &str) -> Result<Option<SyncBoardPayload>, CoreError> {
    let manifest = read_manifest(dir)?;
    let Some(record) = manifest.boards.iter().find(|board| board.id == board_id) else {
        return Ok(None);
    };
    let versioned = format!("boards/{board_id}/payload_r{}.json", record.remote_revision);
    let bytes = match read_optional(dir, &versioned)? {
        Some(bytes) => bytes,
        None => match read_optional(dir, &format!("boards/{board_id}/payload.json"))? {
            Some(bytes) => bytes,
            None => return Ok(None),
        },
    };
    Ok(Some(
        serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?,
    ))
}

fn read_share(dir: &Dir, slug: &str) -> Result<Option<ShareBundle>, CoreError> {
    validate_slug(slug)?;
    match read_optional(dir, &format!("shares/{slug}/share.json"))? {
        None => Ok(None),
        Some(bytes) => Ok(Some(
            serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?,
        )),
    }
}

fn read_share_list(dir: &Dir, public_base: &str) -> Result<Vec<SharePublished>, CoreError> {
    let entries = match dir.read_dir("shares") {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(CoreError::IoError),
    };
    let mut shares = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| CoreError::IoError)?;
        let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if validate_slug(&name).is_err() {
            continue;
        }
        if let Some(bundle) = read_share(dir, &name)? {
            shares.push(published_from_bundle(&bundle, public_base));
        }
    }
    Ok(shares)
}

fn published_from_bundle(bundle: &ShareBundle, public_base: &str) -> SharePublished {
    let slug = bundle.slug.clone().unwrap_or_default();
    SharePublished {
        board_id: bundle.document.id.clone(),
        slug: slug.clone(),
        share_url: format!("{public_base}/s/{slug}"),
        remix_url: if bundle.allow_remix {
            Some(format!("{public_base}/api/shares/{slug}/remix"))
        } else {
            None
        },
        published_at: bundle.published_at,
        title: bundle.title.clone(),
        allow_remix: bundle.allow_remix,
    }
}

fn delete_stored_share(dir: &Dir, slug: &str) -> Result<bool, CoreError> {
    if read_share(dir, slug)?.is_none() {
        return Ok(false);
    }
    let path = format!("shares/{slug}/share.json");
    dir.remove_file(&path).map_err(|_| CoreError::IoError)?;
    let _ = dir.remove_dir(format!("shares/{slug}"));
    Ok(true)
}

fn blob_exists(dir: &Dir, sha: &str) -> Result<bool, CoreError> {
    Ok(read_blob(dir, sha)?.is_some())
}

fn read_blob(dir: &Dir, sha: &str) -> Result<Option<Vec<u8>>, CoreError> {
    validate_sha256_hex(sha)?;
    let path = format!("blobs/{sha}");
    match read_optional(dir, &path)? {
        None => Ok(None),
        Some(bytes) if sha_matches(&bytes, sha) => Ok(Some(bytes)),
        Some(_) => Err(CoreError::InvalidId),
    }
}

fn write_blob(dir: &Dir, sha: &str, bytes: &[u8]) -> Result<(), CoreError> {
    validate_sha256_hex(sha)?;
    if !sha_matches(bytes, sha) {
        return Err(CoreError::InvalidId);
    }
    atomic_write(dir, &format!("blobs/{sha}"), bytes)
}

fn sha_matches(bytes: &[u8], expected: &str) -> bool {
    let got = sha256_hex(bytes);
    got.len() == expected.len() && bool::from(got.as_bytes().ct_eq(expected.as_bytes()))
}

async fn io_dir<T, F>(state: &RelayState, f: F) -> Result<T, CoreError>
where
    T: Send + 'static,
    F: FnOnce(&Dir) -> Result<T, CoreError> + Send + 'static,
{
    let dir = {
        let guard = state.dir.lock().map_err(|_| CoreError::IoError)?;
        guard.try_clone().map_err(|_| CoreError::IoError)?
    };
    tokio::task::spawn_blocking(move || f(&dir))
        .await
        .map_err(|_| CoreError::IoError)?
}

fn inline_asset_caps(post: &SharePost) -> Result<(), CoreError> {
    let mut total = 0usize;
    for encoded in post.inline_assets.values() {
        let estimate = encoded.len() / 4 * 3;
        if estimate > INLINE_ASSET_MAX_BYTES {
            return Err(CoreError::IoError);
        }
        total = total.saturating_add(estimate);
        if total > SYNC_BLOB_MAX_BYTES {
            return Err(CoreError::IoError);
        }
    }
    Ok(())
}

fn open_data_dir(path: &Path) -> Result<Dir, CoreError> {
    create_private_dir(path)?;
    let canon = std::fs::canonicalize(path).map_err(|_| CoreError::IoError)?;
    let dir = Dir::open_ambient_dir(&canon, ambient_authority()).map_err(|_| CoreError::IoError)?;
    ensure_dir(&dir, Path::new("boards"))?;
    ensure_dir(&dir, Path::new("blobs"))?;
    ensure_dir(&dir, Path::new("shares"))?;
    recover_uncommitted_payloads(&dir)?;
    Ok(dir)
}

fn recover_uncommitted_payloads(dir: &Dir) -> Result<(), CoreError> {
    let manifest = match read_optional(dir, "manifest.json")? {
        None => SyncManifest::default(),
        Some(bytes) => match serde_json::from_slice::<SyncManifest>(&bytes) {
            Ok(manifest) => manifest,
            Err(_) => return Ok(()),
        },
    };
    for board_id in list_dir_names(dir, "boards")? {
        let rel = format!("boards/{board_id}");
        let Ok(meta) = dir.symlink_metadata(&rel) else {
            continue;
        };
        if meta.is_symlink() || !meta.is_dir() {
            continue;
        }
        let keep = manifest
            .boards
            .iter()
            .find(|board| board.id == board_id)
            .map(|board| u64::from(board.remote_revision));
        for name in list_dir_names(dir, &rel)? {
            let Some(revision) = versioned_payload_revision(&name) else {
                continue;
            };
            if keep.is_some_and(|keep| keep == revision) {
                continue;
            }
            let _ = dir.remove_file(format!("{rel}/{name}"));
        }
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
        if err.kind() == ErrorKind::AlreadyExists {
            Ok(())
        } else {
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

fn ensure_dir(dir: &Dir, path: &Path) -> Result<(), CoreError> {
    let mut builder = DirBuilder::new();
    builder.recursive(true);
    set_private_dir_mode(&mut builder);
    match dir.create_dir_with(path, &builder) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(()),
        Err(_) if dir.metadata(path).is_ok() => Ok(()),
        Err(_) => Err(CoreError::IoError),
    }
}

fn atomic_write(dir: &Dir, rel: &str, bytes: &[u8]) -> Result<(), CoreError> {
    reject_rel(rel)?;
    let path = PathBuf::from(rel);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            ensure_dir(dir, parent)?;
        }
    }
    let parent = path.parent().unwrap_or(Path::new(""));
    let temp = parent.join(format!(".{}.tmp", Uuid::new_v4()));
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

fn read_optional(dir: &Dir, rel: &str) -> Result<Option<Vec<u8>>, CoreError> {
    reject_rel(rel)?;
    match dir.symlink_metadata(rel) {
        Ok(meta) if meta.is_symlink() => return Err(CoreError::PathViolation),
        Ok(meta) if !meta.is_file() => return Err(CoreError::PathViolation),
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(CoreError::IoError),
    }
    dir.read(rel).map(Some).map_err(|_| CoreError::IoError)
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

#[cfg(test)]
mod tests {
    use super::routable_public_base;
    use std::net::SocketAddr;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn public_base_never_advertises_unspecified_or_port_zero() {
        let bound: SocketAddr = "0.0.0.0:47840".parse().expect("addr");
        assert_eq!(routable_public_base(None, bound), "http://127.0.0.1:47840");
        assert_eq!(
            routable_public_base(Some("http://0.0.0.0:47840".into()), bound),
            "http://127.0.0.1:47840"
        );
        let ephemeral: SocketAddr = "0.0.0.0:32123".parse().expect("addr");
        assert_eq!(
            routable_public_base(Some("http://100.64.1.2:0".into()), ephemeral),
            "http://100.64.1.2:32123"
        );
    }

    #[test]
    fn orphan_blobs_respect_share_refs_and_the_grace_window() {
        let root =
            std::env::temp_dir().join(format!("branchspace-relay-gc-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("boards/board-a")).expect("boards");
        std::fs::create_dir_all(root.join("shares/demo")).expect("shares");
        std::fs::create_dir_all(root.join("blobs")).expect("blobs");
        let keep = "ab".repeat(32);
        let shared = "cd".repeat(32);
        let orphan = "ef".repeat(32);
        let fresh = "12".repeat(32);
        std::fs::write(root.join("blobs").join(&keep), b"keep").expect("keep");
        std::fs::write(root.join("blobs").join(&shared), b"share").expect("share");
        std::fs::write(root.join("blobs").join(&orphan), b"orphan").expect("orphan");
        std::fs::write(root.join("blobs").join(&fresh), b"fresh").expect("fresh");
        std::fs::write(root.join("blobs").join("notes.txt"), b"skip").expect("skip");
        let old = std::fs::File::options()
            .write(true)
            .open(root.join("blobs").join(&orphan))
            .expect("open");
        old.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(120))
            .expect("mtime");
        drop(old);
        std::fs::write(
            root.join("boards/board-a/payload.json"),
            format!(r#"{{"record":{{"assets":[{{"sha256":"{keep}"}}]}}}}"#),
        )
        .expect("payload");
        std::fs::write(
            root.join("shares/demo/share.json"),
            format!(r#"{{"assets":[{{"sha256":"{shared}"}}]}}"#),
        )
        .expect("share");
        let dir =
            cap_std::fs::Dir::open_ambient_dir(&root, cap_std::ambient_authority()).expect("dir");
        let removed =
            super::gc_orphan_blobs(&dir, std::time::Duration::from_secs(60)).expect("grace");
        assert_eq!(removed, 1);
        assert!(!root.join("blobs").join(&orphan).exists());
        assert!(root.join("blobs").join(&fresh).exists());
        let removed = super::gc_orphan_blobs(&dir, std::time::Duration::ZERO).expect("now");
        assert_eq!(removed, 1);
        assert!(!root.join("blobs").join(&fresh).exists());
        assert!(root.join("blobs").join(&keep).exists());
        assert!(root.join("blobs").join(&shared).exists());
        assert!(root.join("blobs").join("notes.txt").exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn corrupt_board_json_aborts_relay_gc_without_deleting_blobs() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-gc-abort-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(root.join("boards/board-ok")).expect("ok board");
        std::fs::create_dir_all(root.join("boards/board-bad")).expect("bad board");
        std::fs::create_dir_all(root.join("blobs")).expect("blobs");
        let keep = "ab".repeat(32);
        let orphan = "cd".repeat(32);
        std::fs::write(root.join("blobs").join(&keep), b"keep").expect("keep");
        std::fs::write(root.join("blobs").join(&orphan), b"orphan").expect("orphan");
        let old = std::fs::File::options()
            .write(true)
            .open(root.join("blobs").join(&orphan))
            .expect("open");
        old.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(3600))
            .expect("mtime");
        drop(old);
        std::fs::write(
            root.join("boards/board-ok/payload.json"),
            format!(r#"{{"record":{{"assets":[{{"sha256":"{keep}"}}]}}}}"#),
        )
        .expect("payload");
        std::fs::write(root.join("boards/board-bad/payload.json"), b"{").expect("corrupt");
        let dir =
            cap_std::fs::Dir::open_ambient_dir(&root, cap_std::ambient_authority()).expect("dir");
        let removed = super::gc_orphan_blobs(&dir, std::time::Duration::ZERO).expect("gc");
        assert_eq!(removed, 0);
        assert!(root.join("blobs").join(&keep).exists());
        assert!(root.join("blobs").join(&orphan).exists());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn favicon_is_public_no_content_without_bearer_auth() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-favicon-{}",
            uuid::Uuid::new_v4()
        ));
        let handle = super::start_relay(super::RelayConfig {
            data_dir: root.clone(),
            bind_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_token: secrecy::SecretString::from("test-token"),
            public_base_url: None,
        })
        .await
        .expect("relay");
        let favicon = http_exchange(
            handle.addr,
            b"GET /favicon.ico HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            favicon.starts_with("HTTP/1.1 204"),
            "favicon without bearer auth: {favicon}"
        );
        let protected = http_exchange(
            handle.addr,
            b"GET /api/sync/manifest HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(
            protected.starts_with("HTTP/1.1 401"),
            "protected route without bearer auth: {protected}"
        );
        drop(handle);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn share_page_sets_csp_and_frame_options() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-share-headers-{}",
            uuid::Uuid::new_v4()
        ));
        let slug = "demo123456789012";
        std::fs::create_dir_all(root.join("shares").join(slug)).expect("share dir");
        let bundle = serde_json::json!({
            "version": 1,
            "slug": slug,
            "title": "Demo",
            "publishedAt": 1,
            "allowRemix": false,
            "foldLongMessages": false,
            "includeDeletedNodes": false,
            "document": {
                "id": "board-demo",
                "name": "Demo",
                "revision": 1,
                "viewMode": "canvas",
                "lastViewport": {"x": 0, "y": 0, "zoom": 1},
                "createdAt": 1,
                "updatedAt": 1,
                "nodes": [],
                "edges": []
            },
            "history": [],
            "assets": []
        });
        std::fs::write(
            root.join("shares").join(slug).join("share.json"),
            bundle.to_string(),
        )
        .expect("share");
        let handle = super::start_relay(super::RelayConfig {
            data_dir: root.clone(),
            bind_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_token: secrecy::SecretString::from("test-token"),
            public_base_url: None,
        })
        .await
        .expect("relay");
        let response = http_exchange(
            handle.addr,
            b"GET /s/demo123456789012 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert!(response.starts_with("HTTP/1.1 200"), "status: {response}");
        let lower = response.to_ascii_lowercase();
        assert!(lower.contains("content-security-policy:"));
        assert!(lower.contains("frame-ancestors 'none'"));
        assert!(lower.contains("x-frame-options: deny"));
        drop(handle);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn delete_records_a_tombstone_and_manifest_returns_it() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-tombstone-{}",
            uuid::Uuid::new_v4()
        ));
        let handle = super::start_relay(super::RelayConfig {
            data_dir: root.clone(),
            bind_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_token: secrecy::SecretString::from("test-token"),
            public_base_url: None,
        })
        .await
        .expect("relay");
        let put = authed_exchange(
            handle.addr,
            "PUT",
            "/api/sync/boards/board-a",
            Some(&push_body("board-a", 0)),
        )
        .await;
        assert!(put.starts_with("HTTP/1.1 200"), "{put}");
        assert!(root.join("boards/board-a/payload_r1.json").exists());
        assert!(!root.join("boards/board-a/payload.json").exists());
        let deleted =
            authed_exchange(handle.addr, "DELETE", "/api/sync/boards/board-a", None).await;
        assert!(deleted.starts_with("HTTP/1.1 204"), "{deleted}");
        let manifest = authed_exchange(handle.addr, "GET", "/api/sync/manifest", None).await;
        assert!(manifest.starts_with("HTTP/1.1 200"), "{manifest}");
        let body = http_body(&manifest);
        let parsed: super::SyncManifest = serde_json::from_str(body).expect("manifest");
        assert!(parsed.boards.is_empty());
        assert_eq!(parsed.tombstones.len(), 1);
        assert_eq!(parsed.tombstones[0].board_id, "board-a");
        assert_eq!(parsed.tombstones[0].remote_revision, 1);
        assert_eq!(parsed.tombstones[0].deleted_by_device, "relay");
        let missing = authed_exchange(handle.addr, "GET", "/api/sync/boards/board-a", None).await;
        assert!(missing.starts_with("HTTP/1.1 404"), "{missing}");
        drop(handle);
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn delete_expected_revision_mismatch_returns_409_and_writes_nothing() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-delete-409-{}",
            uuid::Uuid::new_v4()
        ));
        let handle = super::start_relay(super::RelayConfig {
            data_dir: root.clone(),
            bind_addr: "127.0.0.1:0".parse().expect("addr"),
            auth_token: secrecy::SecretString::from("test-token"),
            public_base_url: None,
        })
        .await
        .expect("relay");
        let put = authed_exchange(
            handle.addr,
            "PUT",
            "/api/sync/boards/board-a",
            Some(&push_body("board-a", 0)),
        )
        .await;
        assert!(put.starts_with("HTTP/1.1 200"), "{put}");
        let conflict = authed_exchange(
            handle.addr,
            "DELETE",
            "/api/sync/boards/board-a?expected_revision=9",
            None,
        )
        .await;
        assert!(conflict.starts_with("HTTP/1.1 409"), "{conflict}");
        let still = authed_exchange(handle.addr, "GET", "/api/sync/boards/board-a", None).await;
        assert!(still.starts_with("HTTP/1.1 200"), "{still}");
        let manifest = authed_exchange(handle.addr, "GET", "/api/sync/manifest", None).await;
        let parsed: super::SyncManifest =
            serde_json::from_str(http_body(&manifest)).expect("manifest");
        assert_eq!(parsed.boards.len(), 1);
        assert!(parsed.tombstones.is_empty());
        assert!(root.join("boards/board-a/payload_r1.json").exists());
        drop(handle);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn startup_drops_uncommitted_orphan_payload_and_keeps_committed_revision() {
        let root = std::env::temp_dir().join(format!(
            "branchspace-relay-orphan-payload-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(root.join("boards/board-a")).expect("boards");
        let committed =
            br#"{"record":{"id":"board-a","remoteRevision":2},"document":{"id":"board-a"}}"#;
        std::fs::write(root.join("boards/board-a/payload_r2.json"), committed).expect("rev2");
        std::fs::write(root.join("boards/board-a/payload_r3.json"), b"orphan").expect("rev3");
        std::fs::write(root.join("boards/board-a/payload.json"), b"legacy").expect("legacy");
        let manifest = serde_json::json!({
            "boards": [{
                "id": "board-a",
                "name": "Board",
                "remoteRevision": 2,
                "updatedAt": 1,
                "updatedByDevice": "device-a",
                "contentSha256": "ab".repeat(32),
                "assets": []
            }],
            "folders": [],
            "tombstones": []
        });
        std::fs::write(root.join("manifest.json"), manifest.to_string()).expect("manifest");
        let _dir = super::open_data_dir(&root).expect("recover");
        assert!(root.join("boards/board-a/payload_r2.json").exists());
        assert!(!root.join("boards/board-a/payload_r3.json").exists());
        assert!(root.join("boards/board-a/payload.json").exists());
        assert_eq!(
            std::fs::read(root.join("manifest.json")).expect("manifest bytes"),
            manifest.to_string().into_bytes()
        );
        let corrupt = root.join("corrupt");
        std::fs::create_dir_all(corrupt.join("boards/board-b")).expect("corrupt boards");
        std::fs::write(corrupt.join("manifest.json"), b"{").expect("bad manifest");
        std::fs::write(corrupt.join("boards/board-b/payload_r9.json"), b"keep").expect("keep");
        let _corrupt_dir = super::open_data_dir(&corrupt).expect("corrupt open");
        assert!(corrupt.join("boards/board-b/payload_r9.json").exists());
        let _ = std::fs::remove_dir_all(root);
        let _ = std::fs::remove_dir_all(corrupt);
    }

    fn push_body(id: &str, expected: u32) -> String {
        serde_json::json!({
            "expectedRemoteRevision": expected,
            "deviceId": "device-a",
            "document": {
                "id": id,
                "name": "Board",
                "revision": 1,
                "viewMode": "canvas",
                "lastViewport": {"x": 0.0, "y": 0.0, "zoom": 1.0},
                "createdAt": 1,
                "updatedAt": 1,
                "nodes": [],
                "edges": []
            },
            "historyJsonl": "",
            "assets": []
        })
        .to_string()
    }

    fn http_body(response: &str) -> &str {
        response
            .split_once("\r\n\r\n")
            .map(|(_, body)| body)
            .unwrap_or(response)
    }

    async fn authed_exchange(
        addr: SocketAddr,
        method: &str,
        path: &str,
        body: Option<&str>,
    ) -> String {
        let mut request = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer test-token\r\nConnection: close\r\n"
        );
        if let Some(body) = body {
            request.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            ));
        } else {
            request.push_str("\r\n");
        }
        http_exchange(addr, request.as_bytes()).await
    }

    async fn http_exchange(addr: SocketAddr, request: &[u8]) -> String {
        let mut stream = tokio::net::TcpStream::connect(addr).await.expect("connect");
        stream.write_all(request).await.expect("write");
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.expect("read");
        String::from_utf8_lossy(&buf).into_owned()
    }
}
