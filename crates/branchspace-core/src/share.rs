use std::collections::{HashMap, HashSet};

use base64::Engine;
use regex::Regex;
use serde::Serialize;
use serde_json::Value;

use crate::error::CoreError;
use crate::extractors::build_safe_web_client;
use crate::history::{build_replay_snapshots, compute_history_diff};
use crate::models::{
    BoardDocument, BoardEdge, BoardNode, HistoryEntry, HistoryEvent, NodeData, NodeType,
    NoteNodeData, NoteSize, PageNodeData, ShareAssetAudit, ShareChoices, ShareExportResult,
    SharePrepared, SharePublished, ShareStatus,
};
use crate::security::{sha256_hex, validate_entity_id, validate_sha256_hex, validate_slug};
use crate::storage::StorageManager;
use crate::sync::{self, SYNC_BLOB_MAX_BYTES};

pub const MAX_REMIX_ASSETS: usize = 64;
pub const MAX_ASSET_BYTES: usize = 5 * 1024 * 1024;
pub const SHARE_IMAGE_MAX_BYTES: usize = MAX_ASSET_BYTES;
pub const PORTABLE_ASSET_MAX_BYTES: usize = 20 * 1024 * 1024;
const SHARE_VERSION: u32 = 1;
const MAX_NODES: usize = 500;
const SHARES_FILE: &str = "shares.json";

#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareAssetManifest {
    pub subdir: String,
    pub storage_name: String,
    pub sha256: String,
    pub mime: String,
    pub byte_len: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareBundle {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    pub title: String,
    pub published_at: i64,
    pub allow_remix: bool,
    pub fold_long_messages: bool,
    pub include_deleted_nodes: bool,
    pub document: BoardDocument,
    pub history: Vec<HistoryEntry>,
    pub assets: Vec<ShareAssetManifest>,
}

#[derive(Debug, Clone, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortableSharePackage {
    pub bundle: ShareBundle,
    pub inline_assets: HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SanitizedShare {
    pub document: BoardDocument,
    pub history: Vec<HistoryEntry>,
    pub assets: Vec<ShareAssetManifest>,
    pub audit: ShareAssetAudit,
}

struct StagedShare {
    document: BoardDocument,
    history: Vec<HistoryEntry>,
    assets: Vec<(ShareAssetManifest, Vec<u8>)>,
    audit: ShareAssetAudit,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ShareFile {
    #[serde(default)]
    published: Vec<StoredShare>,
}

#[derive(Debug, Clone, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredShare {
    #[serde(flatten)]
    published: SharePublished,
    #[serde(default)]
    relay_url: String,
}

pub fn sniff_share_image(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n']) {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    }
}

pub fn sanitize_for_share(
    storage: &StorageManager,
    document: &BoardDocument,
    history: &[HistoryEntry],
    choices: &ShareChoices,
) -> Result<SanitizedShare, CoreError> {
    sanitize_for_share_with_pages(storage, document, history, choices, &HashMap::new())
}

pub fn sanitize_for_share_with_pages(
    storage: &StorageManager,
    document: &BoardDocument,
    history: &[HistoryEntry],
    choices: &ShareChoices,
    page_bodies: &HashMap<String, String>,
) -> Result<SanitizedShare, CoreError> {
    let staged = stage_share(storage, document, history, choices, page_bodies)?;
    Ok(SanitizedShare {
        document: staged.document,
        history: staged.history,
        assets: staged
            .assets
            .into_iter()
            .map(|(manifest, _)| manifest)
            .collect(),
        audit: staged.audit,
    })
}

pub async fn prepare_share(
    storage: &StorageManager,
    board_id: &str,
) -> Result<SharePrepared, CoreError> {
    prepare_share_with_pages(storage, board_id, &HashMap::new()).await
}

pub async fn prepare_share_with_pages(
    storage: &StorageManager,
    board_id: &str,
    page_bodies: &HashMap<String, String>,
) -> Result<SharePrepared, CoreError> {
    validate_entity_id(board_id)?;
    let document = storage.load_board(board_id).await?;
    let history = storage.read_history(board_id)?;
    let mut choices = ShareChoices {
        title: document.name.clone(),
        include_deleted_nodes: false,
        fold_long_messages: true,
        allow_remix: false,
        hidden_node_ids: Vec::new(),
    };
    let staged = stage_share(storage, &document, &history, &choices, page_bodies)?;
    choices.title = redact_copy(&choices.title, &mut ShareAssetAudit::default()).0;
    let existing = find_published(storage, board_id)?;
    let steps = replay_steps(&staged.history, &staged.document);
    Ok(SharePrepared {
        board_id: board_id.to_owned(),
        default_title: choices.title.clone(),
        node_count: u32::try_from(staged.document.nodes.len()).unwrap_or(u32::MAX),
        step_count: u32::try_from(steps.len()).unwrap_or(u32::MAX),
        audit: staged.audit,
        existing_slug: existing.as_ref().map(|item| item.slug.clone()),
        existing_share_url: existing.as_ref().map(|item| item.share_url.clone()),
        existing_remix_url: existing.as_ref().and_then(|item| item.remix_url.clone()),
        choices,
    })
}

pub async fn build_portable_package(
    storage: &StorageManager,
    board_id: &str,
    choices: &ShareChoices,
) -> Result<(PortableSharePackage, ShareAssetAudit), CoreError> {
    build_portable_package_with_pages(storage, board_id, choices, &HashMap::new()).await
}

pub async fn build_portable_package_with_pages(
    storage: &StorageManager,
    board_id: &str,
    choices: &ShareChoices,
    page_bodies: &HashMap<String, String>,
) -> Result<(PortableSharePackage, ShareAssetAudit), CoreError> {
    let (bundle, assets, audit) =
        bundle_from_board(storage, board_id, choices, None, page_bodies).await?;
    let inline_assets = inline_map(&assets)?;
    Ok((
        PortableSharePackage {
            bundle,
            inline_assets,
        },
        audit,
    ))
}

pub async fn export_portable(
    storage: &StorageManager,
    board_id: &str,
    choices: &ShareChoices,
) -> Result<(Vec<u8>, ShareExportResult), CoreError> {
    export_portable_with_pages(storage, board_id, choices, &HashMap::new()).await
}

pub async fn export_portable_with_pages(
    storage: &StorageManager,
    board_id: &str,
    choices: &ShareChoices,
    page_bodies: &HashMap<String, String>,
) -> Result<(Vec<u8>, ShareExportResult), CoreError> {
    let (package, audit) =
        build_portable_package_with_pages(storage, board_id, choices, page_bodies).await?;
    let bytes = serde_json::to_vec(&package).map_err(|_| CoreError::SerializationError)?;
    let stem = package
        .bundle
        .slug
        .clone()
        .unwrap_or_else(|| sanitize_file_stem(&package.bundle.title));
    Ok((
        bytes.clone(),
        ShareExportResult {
            file_name: format!("{stem}.branchspace"),
            byte_len: bytes.len(),
            audit,
        },
    ))
}

pub async fn import_remix_package(
    storage: &StorageManager,
    package: PortableSharePackage,
) -> Result<BoardDocument, CoreError> {
    if package.bundle.version != SHARE_VERSION || !package.bundle.allow_remix {
        return Err(CoreError::ProviderError);
    }
    if package.bundle.document.nodes.len() > MAX_NODES {
        return Err(CoreError::PathViolation);
    }
    let mut decoded = Vec::new();
    let mut total = 0usize;
    for asset in &package.bundle.assets {
        let bytes = decode_asset(asset, &package.inline_assets)?;
        total = total
            .checked_add(bytes.len())
            .ok_or(CoreError::PathViolation)?;
        if total > PORTABLE_ASSET_MAX_BYTES {
            return Err(CoreError::PathViolation);
        }
        decoded.push((asset.storage_name.clone(), bytes));
    }
    let mut document = package.bundle.document;
    for node in &mut document.nodes {
        scrub_node(node, &HashMap::new());
    }
    let kept: HashSet<String> = document.nodes.iter().map(|node| node.id.clone()).collect();
    document
        .edges
        .retain(|edge| kept.contains(&edge.source) && kept.contains(&edge.target));
    document.id = uuid::Uuid::new_v4().to_string();
    validate_entity_id(&document.id)?;
    let title = if package.bundle.title.trim().is_empty() {
        document.name.clone()
    } else {
        package.bundle.title.clone()
    };
    let seed = sanitize_file_stem(&format!("{title} (Remix)"));
    document.folder = None;
    document.name = storage.unique_board_name(&document.folder, &seed)?;
    document.revision = 0;
    document.updated_at = now_ms();
    for (storage_name, bytes) in &decoded {
        storage.write_board_asset_bytes(&document.id, "images", storage_name, bytes)?;
    }
    let history = compute_history_diff(None, &document, document.updated_at);
    let raw = history_jsonl(&history)?;
    storage
        .upsert_synced_board(document, Some(&raw), None)
        .await
}

pub async fn fetch_remix_from_url(
    storage: &StorageManager,
    sync_cfg: &crate::models::SyncConfig,
    url: &str,
) -> Result<BoardDocument, CoreError> {
    let parsed = url::Url::parse(url).map_err(|_| CoreError::InvalidId)?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::InvalidId);
    }
    let slug = slug_from_share_url(&parsed)?;
    let origin = origin_of(&parsed);
    let remix_url = format!("{origin}/api/shares/{slug}/remix");
    let relay_match = sync_cfg
        .relay_url
        .as_deref()
        .and_then(|raw| url::Url::parse(raw).ok())
        .is_some_and(|relay| same_origin(&relay, &parsed));
    if !relay_match {
        reject_untrusted_share_url(&remix_url)?;
    }
    let bundle_bytes = if relay_match {
        let client = sync::sync_client()?;
        let response = client
            .get(&remix_url)
            .send()
            .await
            .map_err(|_| CoreError::IoError)?;
        if response.status().is_redirection() {
            return Err(CoreError::SsrfBlocked);
        }
        if !response.status().is_success() {
            return Err(CoreError::ProviderError);
        }
        sync::read_capped(response, SYNC_BLOB_MAX_BYTES).await?
    } else {
        read_public_share_url(&remix_url, SYNC_BLOB_MAX_BYTES).await?
    };
    let bundle: ShareBundle =
        serde_json::from_slice(&bundle_bytes).map_err(|_| CoreError::SerializationError)?;
    if bundle.slug.as_deref().is_some_and(|value| value != slug) {
        return Err(CoreError::InvalidId);
    }
    if bundle.assets.len() > MAX_REMIX_ASSETS {
        return Err(CoreError::PathViolation);
    }
    let mut inline_assets = HashMap::new();
    for asset in &bundle.assets {
        validate_sha256_hex(&asset.sha256)?;
        let asset_url = format!("{origin}/s/{slug}/assets/{}", asset.sha256);
        if !relay_match {
            reject_untrusted_share_url(&asset_url)?;
        }
        let bytes = if relay_match {
            let client = sync::sync_client()?;
            let response = client
                .get(&asset_url)
                .send()
                .await
                .map_err(|_| CoreError::IoError)?;
            if response.status().is_redirection() {
                return Err(CoreError::SsrfBlocked);
            }
            if !response.status().is_success() {
                return Err(CoreError::ProviderError);
            }
            sync::read_capped(response, MAX_ASSET_BYTES).await?
        } else {
            read_public_share_url(&asset_url, MAX_ASSET_BYTES).await?
        };
        if sha256_hex(&bytes) != asset.sha256 || sniff_share_image(&bytes).is_none() {
            return Err(CoreError::InvalidId);
        }
        inline_assets.insert(asset.sha256.clone(), encode_b64(&bytes));
    }
    import_remix_package(
        storage,
        PortableSharePackage {
            bundle,
            inline_assets,
        },
    )
    .await
}

pub async fn publish_share_to_relay(
    storage: &StorageManager,
    cfg: &crate::models::SyncConfig,
    token: &str,
    board_id: &str,
    choices: &ShareChoices,
) -> Result<SharePublished, CoreError> {
    publish_share_to_relay_with_pages(storage, cfg, token, board_id, choices, &HashMap::new()).await
}

pub async fn publish_share_to_relay_with_pages(
    storage: &StorageManager,
    cfg: &crate::models::SyncConfig,
    token: &str,
    board_id: &str,
    choices: &ShareChoices,
    page_bodies: &HashMap<String, String>,
) -> Result<SharePublished, CoreError> {
    let existing = find_published(storage, board_id)?;
    let (mut bundle, assets, _) = bundle_from_board(
        storage,
        board_id,
        choices,
        existing.as_ref().map(|item| item.slug.clone()),
        page_bodies,
    )
    .await?;
    let base = sync::normalize_relay_url(
        cfg.relay_url
            .as_deref()
            .ok_or(CoreError::BridgeUnavailable)?,
    )?;
    let client = sync::sync_client()?;
    for (manifest, bytes) in &assets {
        sync::upload_missing_blob(&client, &base, token, &manifest.sha256, bytes).await?;
    }
    bundle.published_at = now_ms();
    let body = serde_json::to_vec(&bundle).map_err(|_| CoreError::SerializationError)?;
    if body.len() > sync::SHARE_POST_MAX_BYTES {
        return Err(CoreError::IoError);
    }
    let response = sync::relay_send(
        &client,
        token,
        reqwest::Method::POST,
        &format!("{base}/api/shares"),
        Some(body),
        Some("application/json"),
    )
    .await?;
    if !response.status().is_success() {
        return Err(CoreError::ProviderError);
    }
    let bytes = sync::read_capped(response, 1024 * 1024).await?;
    let published: SharePublished =
        serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
    if published.board_id != board_id {
        return Err(CoreError::InvalidId);
    }
    validate_slug(&published.slug)?;
    store_published(storage, published.clone(), &base)?;
    Ok(published)
}

pub async fn unpublish_share_on_relay(
    storage: &StorageManager,
    cfg: &crate::models::SyncConfig,
    token: &str,
    board_id: &str,
) -> Result<(), CoreError> {
    validate_entity_id(board_id)?;
    let existing = find_published(storage, board_id)?.ok_or(CoreError::InvalidId)?;
    validate_slug(&existing.slug)?;
    let base = sync::normalize_relay_url(
        cfg.relay_url
            .as_deref()
            .ok_or(CoreError::BridgeUnavailable)?,
    )?;
    let stored = stored_relay_url(storage, board_id)?;
    let stored_base = sync::normalize_relay_url(&stored).map_err(|_| CoreError::ProviderError)?;
    if stored_base != base {
        return Err(CoreError::ProviderError);
    }
    let client = sync::sync_client()?;
    let response = sync::relay_send(
        &client,
        token,
        reqwest::Method::DELETE,
        &format!("{base}/api/shares/{}", existing.slug),
        None,
        None,
    )
    .await?;
    if !response.status().is_success() && response.status() != reqwest::StatusCode::NOT_FOUND {
        return Err(CoreError::ProviderError);
    }
    let _ = sync::read_capped(response, 64 * 1024).await;
    remove_published(storage, board_id)
}

pub fn get_share_status(
    storage: &StorageManager,
    board_id: &str,
) -> Result<ShareStatus, CoreError> {
    validate_entity_id(board_id)?;
    match find_published(storage, board_id)? {
        None => Ok(ShareStatus {
            board_id: board_id.to_owned(),
            published: false,
            slug: None,
            share_url: None,
            remix_url: None,
            published_at: None,
            title: None,
            allow_remix: false,
        }),
        Some(item) => Ok(ShareStatus {
            board_id: board_id.to_owned(),
            published: true,
            slug: Some(item.slug),
            share_url: Some(item.share_url),
            remix_url: item.remix_url,
            published_at: Some(item.published_at),
            title: Some(item.title),
            allow_remix: item.allow_remix,
        }),
    }
}

pub fn render_share_html(
    bundle: &ShareBundle,
    inline_assets: Option<&HashMap<String, String>>,
    asset_base_url: Option<&str>,
) -> String {
    let mut embedded = bundle.clone();
    let snapshots = if bundle.allow_remix {
        replay_steps(&bundle.history, &bundle.document)
    } else {
        embedded.history.clear();
        vec![bundle.document.clone()]
    };
    let assets: Vec<ViewerAsset> = bundle
        .assets
        .iter()
        .map(|asset| ViewerAsset {
            storage_name: asset.storage_name.clone(),
            sha256: asset.sha256.clone(),
            mime: asset.mime.clone(),
            b64: inline_assets
                .and_then(|map| map.get(&asset.sha256))
                .cloned()
                .filter(|value| !value.is_empty()),
        })
        .collect();
    let asset_base = asset_base_url.filter(|value| {
        Regex::new(r"^/s/[A-Za-z0-9_-]{8,64}/assets$")
            .ok()
            .is_some_and(|regex| regex.is_match(value))
    });
    let payload = ViewerData {
        title: bundle.title.clone(),
        allow_remix: bundle.allow_remix,
        fold_long_messages: bundle.fold_long_messages,
        slug: bundle.slug.clone(),
        asset_base: asset_base.map(str::to_owned),
        snapshots,
        assets,
        bundle: embedded,
    };
    let json = serde_json::to_string(&payload).unwrap_or_else(|_| "{}".to_owned());
    let escaped = escape_json_for_script(&json);
    let viewer_script = VIEWER_SCRIPT;
    let csp = share_meta_csp();
    let remix_buttons = if bundle.allow_remix {
        "  <button id=\"download\" type=\"button\">Download .branchspace</button>\n  <button id=\"remix\" type=\"button\">Copy Remix URL</button>\n"
    } else {
        ""
    };
    format!(
        r#"<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="{csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BranchSpace Share</title>
<style>
:root {{ color-scheme: light; --bg:#FAFAFA; --ink:#171717; --muted:#525252; --card:#FFFFFF; --line:#E5E5E5; --accent:#EA580C; --user:#FFF7ED; --dot:#D4D4D4; }}
html[data-theme="dark"] {{ color-scheme: dark; --bg:#141414; --ink:#FAFAFA; --muted:#A3A3A3; --card:#1C1C1C; --line:#2E2E2E; --accent:#EA580C; --user:#3A2418; --dot:#2A2A2A; }}
* {{ box-sizing: border-box; }}
body {{ margin:0; font-family:"IBM Plex Sans","Segoe UI",system-ui,sans-serif; color:var(--ink); background:var(--bg); }}
header {{ display:flex; gap:12px; align-items:center; padding:12px 16px; border-bottom:1px solid var(--line); background:color-mix(in srgb, var(--bg) 88%, transparent); position:sticky; top:0; z-index:3; }}
h1 {{ font-size:16px; font-weight:600; margin:0; flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }}
button, input[type="range"] {{ font:inherit; }}
button {{ border:1px solid var(--line); background:var(--card); color:var(--ink); border-radius:999px; padding:6px 12px; cursor:pointer; }}
button.primary {{ background:var(--accent); color:white; border-color:transparent; }}
#stage {{ position:relative; height:calc(100vh - 108px); overflow:hidden; background-color:var(--bg); background-image:radial-gradient(var(--dot) 1px, transparent 1px); background-size:22px 22px; }}
#edges, #world {{ position:absolute; inset:0; transform-origin:0 0; }}
#edges {{ width:4000px; height:3000px; overflow:visible; pointer-events:none; }}
.node {{ position:absolute; width:280px; min-height:96px; background:var(--card); border:1px solid var(--line); border-radius:16px; padding:12px; box-shadow:0 10px 30px rgba(0,0,0,.06); }}
.node h2 {{ margin:0 0 8px; font-size:13px; letter-spacing:.02em; color:var(--muted); font-weight:600; }}
.user {{ background:var(--user); border-radius:14px; padding:8px 10px; margin:6px 0 6px 32px; }}
.assistant {{ margin:6px 32px 6px 0; line-height:1.5; }}
.prose {{ white-space:pre-wrap; word-break:break-word; }}
.fold {{ margin-top:6px; }}
img.shot {{ max-width:100%; border-radius:12px; display:block; }}
footer {{ display:flex; gap:10px; align-items:center; padding:10px 16px; border-top:1px solid var(--line); }}
#counter {{ min-width:72px; color:var(--muted); font-variant-numeric:tabular-nums; }}
#scrub {{ flex:1; accent-color:var(--accent); }}
#copied {{ color:var(--muted); font-size:12px; max-width:280px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }}
</style>
</head>
<body>
<header>
  <h1 id="title"></h1>
  <button id="theme" type="button">Dark</button>
  <button id="play" class="primary" type="button">Play</button>
  <button id="prev" type="button">Prev</button>
  <button id="next" type="button">Next</button>
{remix_buttons}  <span id="copied"></span>
</header>
<div id="stage">
  <svg id="edges" xmlns="http://www.w3.org/2000/svg"></svg>
  <div id="world"></div>
</div>
<footer>
  <span id="counter"></span>
  <input id="scrub" type="range" min="0" max="0" value="0">
</footer>
<script id="branchspace-data" type="application/json">{escaped}</script>
<script>{viewer_script}</script>
</body>
</html>
"#
    )
}

fn stage_share(
    storage: &StorageManager,
    document: &BoardDocument,
    history: &[HistoryEntry],
    choices: &ShareChoices,
    page_bodies: &HashMap<String, String>,
) -> Result<StagedShare, CoreError> {
    let hidden = hidden_set(&choices.hidden_node_ids)?;
    let mut projected = project_document(document.clone(), &hidden, None, page_bodies);
    let live: HashSet<String> = projected.nodes.iter().map(|node| node.id.clone()).collect();
    let mut filtered = Vec::new();
    for entry in history {
        if let Some(event) = filter_event(
            entry.event.clone(),
            &hidden,
            &live,
            choices.include_deleted_nodes,
            page_bodies,
        ) {
            filtered.push(HistoryEntry {
                v: entry.v,
                t: entry.t,
                event,
            });
        }
    }
    let mut audit = ShareAssetAudit::default();
    projected = redact_model(&projected, &mut audit)?;
    let history_out = if choices.include_deleted_nodes {
        redact_model(&filtered, &mut audit)?
    } else {
        let baseline = HistoryEntry {
            v: 1,
            t: projected.updated_at,
            event: HistoryEvent::Baseline {
                document: projected.clone(),
            },
        };
        redact_model(&vec![baseline], &mut audit)?
    };
    let _title = redact_copy(&choices.title, &mut audit).0;
    let assets = collect_assets(storage, &projected.id, &projected, &mut audit)?;
    Ok(StagedShare {
        document: projected,
        history: history_out,
        assets,
        audit,
    })
}

async fn bundle_from_board(
    storage: &StorageManager,
    board_id: &str,
    choices: &ShareChoices,
    slug: Option<String>,
    page_bodies: &HashMap<String, String>,
) -> Result<
    (
        ShareBundle,
        Vec<(ShareAssetManifest, Vec<u8>)>,
        ShareAssetAudit,
    ),
    CoreError,
> {
    validate_entity_id(board_id)?;
    let document = storage.load_board(board_id).await?;
    let history = storage.read_history(board_id)?;
    let staged = stage_share(storage, &document, &history, choices, page_bodies)?;
    let (title, _) = redact_copy(&choices.title, &mut ShareAssetAudit::default());
    let title = if title.trim().is_empty() {
        staged.document.name.clone()
    } else {
        title
    };
    let bundle = ShareBundle {
        version: SHARE_VERSION,
        slug,
        title,
        published_at: now_ms(),
        allow_remix: choices.allow_remix,
        fold_long_messages: choices.fold_long_messages,
        include_deleted_nodes: choices.include_deleted_nodes,
        document: staged.document,
        history: staged.history,
        assets: staged
            .assets
            .iter()
            .map(|(manifest, _)| manifest.clone())
            .collect(),
    };
    Ok((bundle, staged.assets, staged.audit))
}

fn hidden_set(ids: &[String]) -> Result<HashSet<String>, CoreError> {
    let mut hidden = HashSet::new();
    for id in ids {
        validate_entity_id(id)?;
        hidden.insert(id.clone());
    }
    Ok(hidden)
}

fn project_document(
    mut document: BoardDocument,
    hidden: &HashSet<String>,
    live_only: Option<&HashSet<String>>,
    page_bodies: &HashMap<String, String>,
) -> BoardDocument {
    document.nodes.retain(|node| {
        !hidden.contains(&node.id)
            && match live_only {
                None => true,
                Some(live) => live.contains(&node.id),
            }
    });
    for node in &mut document.nodes {
        scrub_node(node, page_bodies);
    }
    let ids: HashSet<String> = document.nodes.iter().map(|node| node.id.clone()).collect();
    document.edges.retain(|edge| edge_kept(edge, &ids));
    document
}

fn edge_kept(edge: &BoardEdge, ids: &HashSet<String>) -> bool {
    ids.contains(&edge.source) && ids.contains(&edge.target)
}

fn filter_event(
    event: HistoryEvent,
    hidden: &HashSet<String>,
    live: &HashSet<String>,
    include_deleted: bool,
    page_bodies: &HashMap<String, String>,
) -> Option<HistoryEvent> {
    match event {
        HistoryEvent::Baseline { document } => {
            let live_only = if include_deleted { None } else { Some(live) };
            Some(HistoryEvent::Baseline {
                document: project_document(document, hidden, live_only, page_bodies),
            })
        }
        HistoryEvent::NodeAdd { mut node } => {
            if drop_id(&node.id, hidden, live, include_deleted) {
                return None;
            }
            scrub_node(&mut node, page_bodies);
            Some(HistoryEvent::NodeAdd { node })
        }
        HistoryEvent::NodeRemove { node_id } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::NodeRemove { node_id })
            }
        }
        HistoryEvent::NodeMove { node_id, position } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::NodeMove { node_id, position })
            }
        }
        HistoryEvent::NodeResize {
            node_id,
            width,
            height,
        } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::NodeResize {
                    node_id,
                    width,
                    height,
                })
            }
        }
        HistoryEvent::NodeUpdate { node_id, mut data } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                return None;
            }
            scrub_data(&node_id, &mut data, page_bodies);
            Some(HistoryEvent::NodeUpdate { node_id, data })
        }
        HistoryEvent::MessageAdd { node_id, message } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::MessageAdd { node_id, message })
            }
        }
        HistoryEvent::MessageUpdate { node_id, message } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::MessageUpdate { node_id, message })
            }
        }
        HistoryEvent::MessageRemove {
            node_id,
            message_id,
        } => {
            if drop_id(&node_id, hidden, live, include_deleted) {
                None
            } else {
                Some(HistoryEvent::MessageRemove {
                    node_id,
                    message_id,
                })
            }
        }
        HistoryEvent::EdgeAdd { edge } => {
            if drop_id(&edge.source, hidden, live, include_deleted)
                || drop_id(&edge.target, hidden, live, include_deleted)
            {
                None
            } else {
                Some(HistoryEvent::EdgeAdd { edge })
            }
        }
        HistoryEvent::EdgeRemove { edge_id } => Some(HistoryEvent::EdgeRemove { edge_id }),
    }
}

fn drop_id(
    id: &str,
    hidden: &HashSet<String>,
    live: &HashSet<String>,
    include_deleted: bool,
) -> bool {
    hidden.contains(id) || (!include_deleted && !live.contains(id))
}

fn scrub_node(node: &mut BoardNode, page_bodies: &HashMap<String, String>) {
    scrub_data(&node.id, &mut node.data, page_bodies);
    if node.node_type == NodeType::Page {
        node.node_type = NodeType::Note;
    }
}

fn page_markdown(
    node_id: &str,
    page: &PageNodeData,
    page_bodies: &HashMap<String, String>,
) -> String {
    page_bodies.get(node_id).cloned().unwrap_or_else(|| {
        format!(
            "# {}\n\n[page unavailable]",
            page.title.as_deref().unwrap_or(page.page_id.as_str())
        )
    })
}

fn scrub_data(node_id: &str, data: &mut NodeData, page_bodies: &HashMap<String, String>) {
    let materialized = if let NodeData::Page(page) = &data {
        Some(page_markdown(node_id, page, page_bodies))
    } else {
        None
    };
    if let Some(markdown) = materialized {
        *data = NodeData::Note(NoteNodeData {
            font_size: None,
            markdown,
            size: NoteSize::Portrait,
            version: 1,
            extra: serde_json::Map::new(),
        });
    }
    match data {
        NodeData::Chat(chat) => {
            chat.workspace_grant = None;
            strip_extra(&mut chat.extra);
        }
        NodeData::Image(image) => strip_extra(&mut image.extra),
        NodeData::Document(document) => strip_extra(&mut document.extra),
        NodeData::Note(note) => strip_extra(&mut note.extra),
        NodeData::Webpage(page) => strip_extra(&mut page.extra),
        NodeData::MediaPost(post) => strip_extra(&mut post.extra),
        NodeData::Sketch(sketch) => strip_extra(&mut sketch.extra),
        NodeData::Group(group) => strip_extra(&mut group.extra),
        NodeData::Deck(deck) => strip_extra(&mut deck.extra),
        NodeData::Page(_) => {}
    }
}

fn strip_extra(extra: &mut serde_json::Map<String, Value>) {
    extra.retain(|key, _| !dangerous_key(key));
}

fn dangerous_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    [
        "path",
        "secret",
        "token",
        "key",
        "credential",
        "password",
        "auth",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

fn redact_model<T>(value: &T, audit: &mut ShareAssetAudit) -> Result<T, CoreError>
where
    T: Serialize + serde::de::DeserializeOwned,
{
    let mut json = serde_json::to_value(value).map_err(|_| CoreError::SerializationError)?;
    redact_value(&mut json, audit);
    serde_json::from_value(json).map_err(|_| CoreError::SerializationError)
}

fn redact_value(value: &mut Value, audit: &mut ShareAssetAudit) {
    match value {
        Value::String(text) => {
            let (next, _) = redact_copy(text, audit);
            *text = next;
        }
        Value::Array(items) => {
            for item in items {
                redact_value(item, audit);
            }
        }
        Value::Object(map) => {
            for (_, item) in map {
                redact_value(item, audit);
            }
        }
        _ => {}
    }
}

fn redact_copy(input: &str, audit: &mut ShareAssetAudit) -> (String, ()) {
    let with_paths = redact_local_paths(input, &mut audit.stripped_paths);
    let with_secrets = replace_counted(
        &with_paths,
        secret_regex(),
        "[REDACTED]",
        &mut audit.redacted_secrets,
    );
    (with_secrets, ())
}

fn replace_counted(
    input: &str,
    regex: Option<&Regex>,
    replacement: &str,
    counter: &mut u32,
) -> String {
    let Some(regex) = regex else {
        return input.to_owned();
    };
    let matches = u32::try_from(regex.find_iter(input).count()).unwrap_or(u32::MAX);
    *counter = counter.saturating_add(matches);
    regex.replace_all(input, replacement).into_owned()
}

fn secret_regex() -> Option<&'static Regex> {
    static RE: std::sync::OnceLock<Option<Regex>> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(concat!(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|",
            r"github_pat_[A-Za-z0-9_]{20,}|",
            r"gh[opsu]_[A-Za-z0-9]{20,}|",
            r"AKIA[0-9A-Z]{16}|",
            r"xai-[A-Za-z0-9_-]{20,}|",
            r"gsk_[A-Za-z0-9]{20,}|",
            r"pplx-[A-Za-z0-9]{20,}|",
            r"hf_[A-Za-z0-9]{20,}|",
            r"sk_live_[A-Za-z0-9]{16,}|",
            r"sk_test_[A-Za-z0-9]{16,}|",
            r"sk-ant-[A-Za-z0-9_-]{20,}|",
            r"sk-[A-Za-z0-9_-]{20,}|",
            r"AIza[0-9A-Za-z_-]{30,}|",
            r"xox[baprs]-[A-Za-z0-9-]{10,}|",
            r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|",
            r#"(?i:(?:api[_-]?key|access[_-]?token|secret[_-]?key|client[_-]?secret|password)\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{12,}['"]?)|"#,
            r"Bearer [A-Za-z0-9._-]{20,}"
        ))
        .ok()
    })
    .as_ref()
}

pub fn redact_export_secrets(input: &str) -> (String, u32) {
    let mut count = 0u32;
    let redacted = replace_counted(input, secret_regex(), "[redacted]", &mut count);
    (redacted, count)
}

fn redact_local_paths(input: &str, counter: &mut u32) -> String {
    let chars: Vec<char> = input.chars().collect();
    let mut out = String::with_capacity(input.len());
    let mut index = 0;
    while index < chars.len() {
        if let Some(end) = local_path_end(&chars, index) {
            *counter = counter.saturating_add(1);
            out.push_str("[path]");
            index = end;
            continue;
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

fn local_path_end(chars: &[char], start: usize) -> Option<usize> {
    let prefixes = [
        "/Users/",
        "/home/",
        "/private/",
        "/var/",
        "/tmp/",
        "/Volumes/",
        "~/",
    ];
    let prefix_len = prefixes.iter().find_map(|prefix| {
        let prefix_chars: Vec<char> = prefix.chars().collect();
        if start + prefix_chars.len() <= chars.len()
            && chars[start..start + prefix_chars.len()] == prefix_chars[..]
        {
            Some(prefix_chars.len())
        } else {
            None
        }
    });
    let prefix_len = prefix_len.or_else(|| {
        if start + 3 <= chars.len()
            && chars[start].is_ascii_alphabetic()
            && chars[start + 1] == ':'
            && chars[start + 2] == '\\'
        {
            Some(3)
        } else {
            None
        }
    })?;
    let mut end = start + prefix_len;
    while end < chars.len() && !path_stop(chars[end]) {
        end += 1;
    }
    while end > start + prefix_len {
        let ch = chars[end - 1];
        if ch.is_whitespace() || matches!(ch, '.' | ',' | ';' | ':' | '!' | '?' | ')' | ']' | '}') {
            end -= 1;
        } else {
            break;
        }
    }
    if end <= start + prefix_len {
        return None;
    }
    Some(end)
}

fn path_stop(ch: char) -> bool {
    matches!(ch, '"' | '\'' | '<' | '>' | '\n' | '\r' | '|' | '`')
}

pub fn strip_image_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.starts_with(&[0xFF, 0xD8]) {
        strip_jpeg_metadata(bytes)
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1A, b'\n']) {
        strip_png_metadata(bytes)
    } else if bytes.len() >= 12 && bytes.starts_with(b"RIFF") && &bytes[8..12] == b"WEBP" {
        strip_webp_metadata(bytes)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        strip_gif_metadata(bytes)
    } else {
        bytes.to_vec()
    }
}

fn strip_webp_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 12 {
        return bytes.to_vec();
    }
    let mut kept = Vec::new();
    let mut index = 12usize;
    let mut changed = false;
    while index + 8 <= bytes.len() {
        let kind = [
            bytes[index],
            bytes[index + 1],
            bytes[index + 2],
            bytes[index + 3],
        ];
        let size = u32::from_le_bytes([
            bytes[index + 4],
            bytes[index + 5],
            bytes[index + 6],
            bytes[index + 7],
        ]) as usize;
        let Some(data_end) = index
            .checked_add(8)
            .and_then(|start| start.checked_add(size))
        else {
            return bytes.to_vec();
        };
        if data_end > bytes.len() {
            return bytes.to_vec();
        }
        let padded = if size % 2 == 1 {
            let Some(next) = data_end.checked_add(1) else {
                return bytes.to_vec();
            };
            if next > bytes.len() {
                if data_end != bytes.len() {
                    return bytes.to_vec();
                }
                data_end
            } else {
                next
            }
        } else {
            data_end
        };
        let drop_chunk = &kind == b"EXIF" || &kind == b"XMP ";
        if drop_chunk {
            changed = true;
        } else if &kind == b"VP8X" && size >= 1 {
            let mut chunk = bytes[index..padded].to_vec();
            let cleared = chunk[8] & !0x0C;
            if cleared != chunk[8] {
                chunk[8] = cleared;
                changed = true;
            }
            kept.extend_from_slice(&chunk);
        } else {
            kept.extend_from_slice(&bytes[index..padded]);
        }
        index = padded;
    }
    if index != bytes.len() || !changed {
        return bytes.to_vec();
    }
    let payload = 4usize.saturating_add(kept.len());
    let Ok(riff_size) = u32::try_from(payload) else {
        return bytes.to_vec();
    };
    let mut out = Vec::with_capacity(8 + payload);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&riff_size.to_le_bytes());
    out.extend_from_slice(b"WEBP");
    out.extend_from_slice(&kept);
    out
}

fn strip_gif_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 13 {
        return bytes.to_vec();
    }
    let packed = bytes[10];
    let global_colors = if packed & 0x80 != 0 {
        3usize.saturating_mul(1usize << ((packed & 0x07) + 1))
    } else {
        0
    };
    let Some(mut index) = 13usize.checked_add(global_colors) else {
        return bytes.to_vec();
    };
    if index > bytes.len() {
        return bytes.to_vec();
    }
    let mut out = bytes[..index].to_vec();
    let mut changed = false;
    while index < bytes.len() {
        match bytes[index] {
            0x3B => {
                out.push(0x3B);
                index += 1;
                break;
            }
            0x2C => {
                let Some(next) = gif_image_end(bytes, index) else {
                    return bytes.to_vec();
                };
                out.extend_from_slice(&bytes[index..next]);
                index = next;
            }
            0x21 => {
                if index + 2 > bytes.len() {
                    return bytes.to_vec();
                }
                let label = bytes[index + 1];
                let Some(next) = gif_subblocks_end(bytes, index + 2) else {
                    return bytes.to_vec();
                };
                let drop_block =
                    label == 0xFE || (label == 0xFF && gif_is_xmp(&bytes[index..next]));
                if drop_block {
                    changed = true;
                } else {
                    out.extend_from_slice(&bytes[index..next]);
                }
                index = next;
            }
            _ => return bytes.to_vec(),
        }
    }
    if index != bytes.len() || !changed {
        return bytes.to_vec();
    }
    out
}

fn gif_is_xmp(block: &[u8]) -> bool {
    block.len() >= 14 && block[0] == 0x21 && block[1] == 0xFF && &block[3..14] == b"XMP DataXMP"
}

fn gif_image_end(bytes: &[u8], index: usize) -> Option<usize> {
    if index + 10 > bytes.len() {
        return None;
    }
    let packed = bytes[index + 9];
    let mut pos = index + 10;
    if packed & 0x80 != 0 {
        let colors = 3usize.saturating_mul(1usize << ((packed & 0x07) + 1));
        pos = pos.checked_add(colors)?;
    }
    if pos >= bytes.len() {
        return None;
    }
    pos = pos.checked_add(1)?;
    gif_subblocks_end(bytes, pos)
}

fn gif_subblocks_end(bytes: &[u8], mut pos: usize) -> Option<usize> {
    loop {
        if pos >= bytes.len() {
            return None;
        }
        let size = bytes[pos] as usize;
        pos = pos.checked_add(1)?;
        if size == 0 {
            return Some(pos);
        }
        pos = pos.checked_add(size)?;
        if pos > bytes.len() {
            return None;
        }
    }
}

fn strip_jpeg_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 2 {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..2]);
    let mut index = 2usize;
    while index + 1 < bytes.len() {
        if bytes[index] != 0xFF {
            out.extend_from_slice(&bytes[index..]);
            break;
        }
        while index + 1 < bytes.len() && bytes[index + 1] == 0xFF {
            index += 1;
        }
        if index + 1 >= bytes.len() {
            break;
        }
        let marker = bytes[index + 1];
        if marker == 0xD9 {
            out.extend_from_slice(&[0xFF, 0xD9]);
            break;
        }
        if marker == 0xDA {
            out.extend_from_slice(&bytes[index..]);
            break;
        }
        if marker == 0x00 || marker == 0x01 || (0xD0..=0xD7).contains(&marker) {
            out.extend_from_slice(&[0xFF, marker]);
            index += 2;
            continue;
        }
        if index + 3 >= bytes.len() {
            out.extend_from_slice(&bytes[index..]);
            break;
        }
        let len = u16::from_be_bytes([bytes[index + 2], bytes[index + 3]]) as usize;
        let Some(segment_end) = index
            .checked_add(2)
            .and_then(|start| start.checked_add(len))
        else {
            out.extend_from_slice(&bytes[index..]);
            break;
        };
        if len < 2 || segment_end > bytes.len() {
            out.extend_from_slice(&bytes[index..]);
            break;
        }
        let strip = (0xE1..=0xEF).contains(&marker) || marker == 0xFE;
        if !strip {
            out.extend_from_slice(&bytes[index..segment_end]);
        }
        index = segment_end;
    }
    out
}

fn strip_png_metadata(bytes: &[u8]) -> Vec<u8> {
    if bytes.len() < 8 {
        return bytes.to_vec();
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[..8]);
    let mut index = 8usize;
    while index + 12 <= bytes.len() {
        let len = u32::from_be_bytes([
            bytes[index],
            bytes[index + 1],
            bytes[index + 2],
            bytes[index + 3],
        ]) as usize;
        let kind = [
            bytes[index + 4],
            bytes[index + 5],
            bytes[index + 6],
            bytes[index + 7],
        ];
        let Some(end) = index.checked_add(12).and_then(|base| base.checked_add(len)) else {
            out.extend_from_slice(&bytes[index..]);
            break;
        };
        if end > bytes.len() {
            out.extend_from_slice(&bytes[index..]);
            break;
        }
        let drop_chunk =
            &kind == b"eXIf" || &kind == b"tEXt" || &kind == b"zTXt" || &kind == b"iTXt";
        if !drop_chunk {
            out.extend_from_slice(&bytes[index..end]);
        }
        index = end;
        if &kind == b"IEND" {
            break;
        }
    }
    out
}

pub fn viewer_script_csp_hash() -> String {
    use sha2::{Digest, Sha256};
    base64::engine::general_purpose::STANDARD.encode(Sha256::digest(VIEWER_SCRIPT.as_bytes()))
}

pub fn share_meta_csp() -> String {
    format!(
        "default-src 'none'; script-src 'sha256-{}'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
        viewer_script_csp_hash()
    )
}

pub fn share_content_security_policy() -> String {
    format!("{}; frame-ancestors 'none'", share_meta_csp())
}

pub fn sanitize_bundle_in_place(bundle: &mut ShareBundle) -> Result<(), CoreError> {
    let mut audit = ShareAssetAudit::default();
    bundle.title = redact_copy(&bundle.title, &mut audit).0;
    bundle.document = redact_model(&bundle.document, &mut audit)?;
    bundle.history = redact_model(&bundle.history, &mut audit)?;
    if !bundle.include_deleted_nodes {
        bundle.history = vec![HistoryEntry {
            v: 1,
            t: bundle.document.updated_at,
            event: HistoryEvent::Baseline {
                document: bundle.document.clone(),
            },
        }];
    }
    clear_bundle_workspace_grants(bundle);
    Ok(())
}

fn clear_bundle_workspace_grants(bundle: &mut ShareBundle) {
    clear_document_workspace_grants(&mut bundle.document);
    for entry in &mut bundle.history {
        match &mut entry.event {
            HistoryEvent::Baseline { document } => clear_document_workspace_grants(document),
            HistoryEvent::NodeAdd { node } => clear_data_workspace_grant(&mut node.data),
            HistoryEvent::NodeUpdate { data, .. } => clear_data_workspace_grant(data),
            _ => {}
        }
    }
}

fn clear_document_workspace_grants(document: &mut BoardDocument) {
    for node in &mut document.nodes {
        clear_data_workspace_grant(&mut node.data);
    }
}

fn clear_data_workspace_grant(data: &mut NodeData) {
    if let NodeData::Chat(chat) = data {
        chat.workspace_grant = None;
    }
}

fn collect_assets(
    storage: &StorageManager,
    board_id: &str,
    document: &BoardDocument,
    audit: &mut ShareAssetAudit,
) -> Result<Vec<(ShareAssetManifest, Vec<u8>)>, CoreError> {
    let mut names = Vec::new();
    for node in &document.nodes {
        match &node.data {
            NodeData::Image(image) => push_name(&mut names, image.storage_name.as_deref()),
            NodeData::MediaPost(post) => {
                push_name(&mut names, post.thumbnail_storage_name.as_deref())
            }
            NodeData::Sketch(sketch) => push_name(&mut names, sketch.storage_name.as_deref()),
            NodeData::Chat(chat) => {
                for message in &chat.messages {
                    for part in &message.parts {
                        if let crate::models::MessagePart::Image { storage_name, .. } = part {
                            push_name(&mut names, Some(storage_name));
                        }
                    }
                }
            }
            NodeData::Document(_)
            | NodeData::Note(_)
            | NodeData::Webpage(_)
            | NodeData::Group(_)
            | NodeData::Deck(_)
            | NodeData::Page(_) => {}
        }
    }
    names.sort();
    names.dedup();
    audit.total_images = u32::try_from(names.len()).unwrap_or(u32::MAX);
    let listed = storage.list_board_assets(board_id)?;
    let mut ready = Vec::new();
    for name in names {
        let found = listed
            .iter()
            .find(|(subdir, storage_name, _)| subdir == "images" && storage_name == &name);
        let Some((_, _, raw)) = found else {
            audit.skipped_images = audit.skipped_images.saturating_add(1);
            continue;
        };
        let bytes = strip_image_metadata(raw);
        if bytes.len() > SHARE_IMAGE_MAX_BYTES {
            audit.skipped_images = audit.skipped_images.saturating_add(1);
            continue;
        }
        let Some(mime) = sniff_share_image(&bytes) else {
            audit.skipped_images = audit.skipped_images.saturating_add(1);
            continue;
        };
        audit.ready_images = audit.ready_images.saturating_add(1);
        ready.push((
            ShareAssetManifest {
                subdir: "images".to_owned(),
                storage_name: name,
                sha256: sha256_hex(&bytes),
                mime: mime.to_owned(),
                byte_len: bytes.len(),
            },
            bytes,
        ));
    }
    Ok(ready)
}

fn push_name(names: &mut Vec<String>, name: Option<&str>) {
    if let Some(name) = name.filter(|name| !name.is_empty()) {
        names.push(name.to_owned());
    }
}

fn inline_map(
    assets: &[(ShareAssetManifest, Vec<u8>)],
) -> Result<HashMap<String, String>, CoreError> {
    let mut total = 0usize;
    let mut map = HashMap::new();
    for (manifest, bytes) in assets {
        total = total
            .checked_add(bytes.len())
            .ok_or(CoreError::PathViolation)?;
        if total > PORTABLE_ASSET_MAX_BYTES {
            return Err(CoreError::PathViolation);
        }
        map.insert(manifest.sha256.clone(), encode_b64(bytes));
    }
    Ok(map)
}

fn decode_asset(
    asset: &ShareAssetManifest,
    inline: &HashMap<String, String>,
) -> Result<Vec<u8>, CoreError> {
    validate_sha256_hex(&asset.sha256)?;
    if asset.subdir != "images"
        || asset.storage_name.contains('/')
        || asset.storage_name.contains('\\')
        || asset.storage_name.contains("..")
        || asset.storage_name.contains('\0')
    {
        return Err(CoreError::PathViolation);
    }
    let encoded = inline.get(&asset.sha256).ok_or(CoreError::InvalidId)?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| CoreError::InvalidId)?;
    if sha256_hex(&bytes) != asset.sha256 || bytes.len() != asset.byte_len {
        return Err(CoreError::InvalidId);
    }
    let Some(mime) = sniff_share_image(&bytes) else {
        return Err(CoreError::PathViolation);
    };
    if mime != asset.mime || bytes.len() > SHARE_IMAGE_MAX_BYTES {
        return Err(CoreError::PathViolation);
    }
    Ok(bytes)
}

fn encode_b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn replay_steps(history: &[HistoryEntry], document: &BoardDocument) -> Vec<BoardDocument> {
    let mut snapshots = build_replay_snapshots(history);
    if snapshots.last() != Some(document) {
        snapshots.push(document.clone());
    }
    if snapshots.is_empty() {
        snapshots.push(document.clone());
    }
    snapshots
}

fn history_jsonl(entries: &[HistoryEntry]) -> Result<String, CoreError> {
    let mut raw = String::new();
    for entry in entries {
        raw.push_str(&serde_json::to_string(entry).map_err(|_| CoreError::SerializationError)?);
        raw.push('\n');
    }
    Ok(raw)
}

fn load_share_file(storage: &StorageManager) -> Result<ShareFile, CoreError> {
    match storage.read_config_bytes(SHARES_FILE)? {
        None => Ok(ShareFile::default()),
        Some(bytes) => serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError),
    }
}

fn find_published(
    storage: &StorageManager,
    board_id: &str,
) -> Result<Option<SharePublished>, CoreError> {
    Ok(load_share_file(storage)?
        .published
        .into_iter()
        .find(|item| item.published.board_id == board_id)
        .map(|item| item.published))
}

fn stored_relay_url(storage: &StorageManager, board_id: &str) -> Result<String, CoreError> {
    load_share_file(storage)?
        .published
        .into_iter()
        .find(|item| item.published.board_id == board_id)
        .map(|item| item.relay_url)
        .ok_or(CoreError::InvalidId)
}

fn store_published(
    storage: &StorageManager,
    published: SharePublished,
    relay_url: &str,
) -> Result<(), CoreError> {
    let mut file = load_share_file(storage)?;
    let stored = StoredShare {
        published,
        relay_url: relay_url.to_owned(),
    };
    if let Some(slot) = file
        .published
        .iter_mut()
        .find(|item| item.published.board_id == stored.published.board_id)
    {
        *slot = stored;
    } else {
        file.published.push(stored);
    }
    let bytes = serde_json::to_vec_pretty(&file).map_err(|_| CoreError::SerializationError)?;
    storage.write_config_bytes(SHARES_FILE, &bytes)
}

fn remove_published(storage: &StorageManager, board_id: &str) -> Result<(), CoreError> {
    let mut file = load_share_file(storage)?;
    file.published
        .retain(|item| item.published.board_id != board_id);
    let bytes = serde_json::to_vec_pretty(&file).map_err(|_| CoreError::SerializationError)?;
    storage.write_config_bytes(SHARES_FILE, &bytes)
}

fn slug_from_share_url(url: &url::Url) -> Result<String, CoreError> {
    let segments: Vec<&str> = url
        .path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    let slug = if segments.len() == 2 && segments[0] == "s" {
        segments[1]
    } else if segments.len() == 4
        && segments[0] == "api"
        && segments[1] == "shares"
        && segments[3] == "remix"
    {
        segments[2]
    } else {
        return Err(CoreError::InvalidId);
    };
    validate_slug(slug)?;
    Ok(slug.to_owned())
}

fn reject_untrusted_share_url(url: &str) -> Result<(), CoreError> {
    let parsed = crate::extractors::validate_external_url(url)?;
    crate::extractors::validate_public_url(&parsed)?;
    if let Some(host) = parsed.host_str() {
        if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            if !crate::extractors::is_public_ip(ip) {
                return Err(CoreError::SsrfBlocked);
            }
        }
    }
    Ok(())
}

async fn read_public_share_url(url: &str, max: usize) -> Result<Vec<u8>, CoreError> {
    reject_untrusted_share_url(url)?;
    let client = build_safe_web_client()?;
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|_| CoreError::IoError)?;
    if response.status().is_redirection() {
        return Err(CoreError::SsrfBlocked);
    }
    if !response.status().is_success() {
        return Err(CoreError::ProviderError);
    }
    sync::read_capped(response, max).await
}

fn origin_of(url: &url::Url) -> String {
    let host = url.host_str().unwrap_or("");
    let mut origin = format!("{}://{host}", url.scheme());
    if let Some(port) = url.port() {
        origin.push(':');
        origin.push_str(&port.to_string());
    }
    origin
}

fn same_origin(left: &url::Url, right: &url::Url) -> bool {
    left.scheme() == right.scheme()
        && left.host() == right.host()
        && left.port_or_known_default() == right.port_or_known_default()
}

fn sanitize_file_stem(name: &str) -> String {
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
        .take(80)
        .collect::<String>();
    if trimmed.is_empty() {
        "share".to_owned()
    } else {
        trimmed
    }
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn escape_json_for_script(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    for ch in json.chars() {
        match ch {
            '<' => out.push_str("\\u003c"),
            '>' => out.push_str("\\u003e"),
            '&' => out.push_str("\\u0026"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            _ => out.push(ch),
        }
    }
    out
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ViewerAsset {
    storage_name: String,
    sha256: String,
    mime: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    b64: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ViewerData {
    title: String,
    allow_remix: bool,
    fold_long_messages: bool,
    slug: Option<String>,
    asset_base: Option<String>,
    snapshots: Vec<BoardDocument>,
    assets: Vec<ViewerAsset>,
    bundle: ShareBundle,
}

const VIEWER_SCRIPT: &str = r##"
(function () {
  var raw = document.getElementById("branchspace-data").textContent || "{}";
  var data = JSON.parse(raw);
  var snapshots = data.snapshots || [];
  var index = Math.max(0, snapshots.length - 1);
  var playing = false;
  var timer = null;
  var panX = 48;
  var panY = 36;
  var scale = 1;
  var svgNS = "http://www.w3.org/2000/svg";
  var world = document.getElementById("world");
  var edges = document.getElementById("edges");
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function applyTransform() {
    var value = "translate(" + panX + "px," + panY + "px) scale(" + scale + ")";
    world.style.transform = value;
    edges.style.transform = value;
  }
  function assetFor(storageName) {
    var assets = data.assets || [];
    for (var i = 0; i < assets.length; i++) {
      if (assets[i].storageName === storageName) return assets[i];
    }
    return null;
  }
  function imageSrc(storageName) {
    var asset = assetFor(storageName);
    if (!asset || !/^[0-9a-f]{64}$/.test(asset.sha256 || "")) return "";
    if (asset.b64 && /^image\/(png|jpeg|gif|webp)$/.test(asset.mime || "") && /^[A-Za-z0-9+/]+=*$/.test(asset.b64)) {
      var inline = "data:" + asset.mime + ";base64," + asset.b64;
      if (/^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(inline)) return inline;
    }
    var base = data.assetBase || "";
    if (/^\/s\/[A-Za-z0-9_-]{8,64}\/assets$/.test(base)) return base + "/" + asset.sha256;
    return "";
  }
  function addFold(parent, text) {
    var full = String(text || "");
    if (data.foldLongMessages && full.length > 1200) {
      var shown = el("div", "prose", full.slice(0, 1200) + "…");
      var button = el("button", "fold", "Show more");
      button.type = "button";
      button.addEventListener("click", function () {
        var open = button.textContent === "Show less";
        shown.textContent = open ? full.slice(0, 1200) + "…" : full;
        button.textContent = open ? "Show more" : "Show less";
      });
      parent.appendChild(shown);
      parent.appendChild(button);
      return;
    }
    parent.appendChild(el("div", "prose", full));
  }
  function renderChat(card, chat) {
    card.appendChild(el("h2", "", chat.title || "Chat"));
    (chat.messages || []).forEach(function (message) {
      var bubble = el("div", message.role === "user" ? "user" : "assistant", "");
      (message.parts || []).forEach(function (part) {
        if (part.kind === "text" || part.kind === "reasoning") addFold(bubble, part.text || "");
        else if (part.kind === "image") {
          var src = imageSrc(part.storageName);
          if (src) {
            var img = el("img", "shot", "");
            img.alt = part.alt || "";
            img.src = src;
            bubble.appendChild(img);
          }
        } else if (part.kind === "tool" && part.invocation) {
          addFold(bubble, "Tool " + (part.invocation.toolName || ""));
        }
      });
      card.appendChild(bubble);
    });
  }
  function renderNode(node) {
    var card = el("article", "node", "");
    card.style.left = ((node.position && node.position.x) || 0) + "px";
    card.style.top = ((node.position && node.position.y) || 0) + "px";
    if (node.width) card.style.width = node.width + "px";
    var dataNode = node.data || {};
    var kind = dataNode.kind || node.type;
    if (kind === "chat") renderChat(card, dataNode);
    else if (kind === "note") { card.appendChild(el("h2", "", "Note")); addFold(card, dataNode.markdown || ""); }
    else if (kind === "document") { card.appendChild(el("h2", "", (dataNode.meta && dataNode.meta.displayName) || "Document")); addFold(card, dataNode.text || ""); }
    else if (kind === "image") {
      card.appendChild(el("h2", "", "Image"));
      var src = imageSrc(dataNode.storageName);
      if (src) { var img = el("img", "shot", ""); img.alt = dataNode.alt || ""; img.src = src; card.appendChild(img); }
    } else if (kind === "webpage") { card.appendChild(el("h2", "", dataNode.title || "Webpage")); addFold(card, dataNode.markdown || dataNode.url || ""); }
    else if (kind === "mediaPost") { card.appendChild(el("h2", "", dataNode.title || dataNode.platform || "Media")); var thumb = imageSrc(dataNode.thumbnailStorageName); if (thumb) { var media = el("img", "shot", ""); media.alt = ""; media.src = thumb; card.appendChild(media); } addFold(card, dataNode.transcript || dataNode.url || ""); }
    else if (kind === "sketch") {
      card.appendChild(el("h2", "", "Sketch"));
      var svg = document.createElementNS(svgNS, "svg");
      svg.setAttribute("viewBox", "0 0 1000 1000");
      svg.setAttribute("width", "100%");
      svg.setAttribute("height", "160");
      (dataNode.strokes || []).forEach(function (stroke) {
        var line = document.createElementNS(svgNS, "polyline");
        var color = /^#[0-9A-Fa-f]{3,8}$/.test(stroke.color || "") ? stroke.color : "#171717";
        line.setAttribute("fill", "none");
        line.setAttribute("stroke", color);
        line.setAttribute("stroke-width", String(Math.max(1, Math.min(32, Number(stroke.width) || 2))));
        line.setAttribute("points", (stroke.points || []).map(function (point) { return (Number(point.x) || 0) + "," + (Number(point.y) || 0); }).join(" "));
        svg.appendChild(line);
      });
      card.appendChild(svg);
    } else if (kind === "group") card.appendChild(el("h2", "", dataNode.title || "Group"));
    else if (kind === "deck") card.appendChild(el("h2", "", (dataNode.title || "Deck") + " (" + ((dataNode.memberOrder || []).length) + ")"));
    else card.appendChild(el("h2", "", kind || "Node"));
    return card;
  }
  function drawEdge(edge, nodes) {
    var source = null; var target = null;
    nodes.forEach(function (node) { if (node.id === edge.source) source = node; if (node.id === edge.target) target = node; });
    if (!source || !target) return;
    var x1 = ((source.position && source.position.x) || 0) + 140;
    var y1 = ((source.position && source.position.y) || 0) + 28;
    var x2 = ((target.position && target.position.x) || 0) + 140;
    var y2 = ((target.position && target.position.y) || 0) + 28;
    var curve = Math.max(48, Math.abs(x2 - x1) * 0.45);
    var path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", "M " + x1 + " " + y1 + " C " + (x1 + curve) + " " + y1 + ", " + (x2 - curve) + " " + y2 + ", " + x2 + " " + y2);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "#EA580C");
    path.setAttribute("stroke-width", "2");
    edges.appendChild(path);
  }
  function render() {
    clear(world); clear(edges);
    var doc = snapshots[index] || { nodes: [], edges: [], name: "" };
    document.getElementById("title").textContent = data.title || doc.name || "Share";
    document.getElementById("counter").textContent = (index + 1) + " / " + Math.max(1, snapshots.length);
    var scrub = document.getElementById("scrub");
    scrub.max = String(Math.max(0, snapshots.length - 1));
    scrub.value = String(index);
    (doc.nodes || []).forEach(function (node) { world.appendChild(renderNode(node)); });
    (doc.edges || []).forEach(function (edge) { drawEdge(edge, doc.nodes || []); });
    applyTransform();
  }
  function setPlaying(next) {
    playing = next;
    document.getElementById("play").textContent = playing ? "Pause" : "Play";
    if (timer) clearInterval(timer);
    timer = null;
    if (!playing) return;
    timer = setInterval(function () {
      if (index >= snapshots.length - 1) { setPlaying(false); return; }
      index += 1; render();
    }, 800);
  }
  document.getElementById("play").addEventListener("click", function () { setPlaying(!playing); });
  document.getElementById("prev").addEventListener("click", function () { setPlaying(false); index = Math.max(0, index - 1); render(); });
  document.getElementById("next").addEventListener("click", function () { setPlaying(false); index = Math.min(snapshots.length - 1, index + 1); render(); });
  document.getElementById("scrub").addEventListener("input", function (event) { setPlaying(false); index = Number(event.target.value) || 0; render(); });
  document.getElementById("theme").addEventListener("click", function () {
    var root = document.documentElement;
    var next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
    root.setAttribute("data-theme", next);
    this.textContent = next === "dark" ? "Light" : "Dark";
  });
  var download = document.getElementById("download");
  if (download && data.allowRemix) download.addEventListener("click", function () {
    var inline = {};
    (data.assets || []).forEach(function (asset) { if (asset.b64 && asset.sha256) inline[asset.sha256] = asset.b64; });
    var portable = { bundle: data.bundle, inlineAssets: inline };
    var blob = new Blob([JSON.stringify(portable)], { type: "application/json" });
    var link = el("a", "", "");
    var url = URL.createObjectURL(blob);
    link.href = url;
    link.download = (data.slug || "board") + ".branchspace";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  });
  var remix = document.getElementById("remix");
  if (remix && data.allowRemix && data.assetBase) remix.addEventListener("click", function () {
    var slug = data.slug || "";
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(slug)) return;
    var url = location.origin + "/api/shares/" + slug + "/remix";
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url);
    document.getElementById("copied").textContent = url;
  });
  window.addEventListener("keydown", function (event) {
    var tag = event.target && event.target.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "BUTTON") return;
    if (event.key === " " || event.code === "Space") { event.preventDefault(); setPlaying(!playing); }
    else if (event.key === "ArrowLeft") { setPlaying(false); index = Math.max(0, index - 1); render(); }
    else if (event.key === "ArrowRight") { setPlaying(false); index = Math.min(snapshots.length - 1, index + 1); render(); }
  });
  var stage = document.getElementById("stage");
  var drag = null;
  stage.addEventListener("pointerdown", function (event) {
    if (event.target !== stage) return;
    drag = { x: event.clientX, y: event.clientY, panX: panX, panY: panY };
  });
  window.addEventListener("pointermove", function (event) {
    if (!drag) return;
    panX = drag.panX + (event.clientX - drag.x);
    panY = drag.panY + (event.clientY - drag.y);
    applyTransform();
  });
  window.addEventListener("pointerup", function () { drag = null; });
  stage.addEventListener("wheel", function (event) {
    event.preventDefault();
    var next = scale * (event.deltaY > 0 ? 0.92 : 1.08);
    scale = Math.max(0.25, Math.min(2.5, next));
    applyTransform();
  }, { passive: false });
  render();
})();
"##;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        ChatMode, ChatNodeData, ContextMode, MessagePart, MessageRole, NodePosition, NodeType,
        NoteNodeData, NoteSize, ViewMode, Viewport,
    };
    use std::io::Write;

    fn sample(text: &str) -> BoardDocument {
        BoardDocument {
            id: "board1234".to_owned(),
            name: "Demo".to_owned(),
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
            nodes: vec![BoardNode {
                id: "note1234".to_owned(),
                node_type: NodeType::Note,
                position: NodePosition { x: 10.0, y: 20.0 },
                width: None,
                height: None,
                parent_id: None,
                style: None,
                data: NodeData::Note(NoteNodeData {
                    font_size: None,
                    markdown: text.to_owned(),
                    size: NoteSize::Letter,
                    version: 1,
                    extra: serde_json::Map::new(),
                }),
            }],
            edges: Vec::new(),
        }
    }

    #[test]
    fn html_escapes_script_closers() {
        let document = sample("</script><script>alert(1)</script>");
        let bundle = ShareBundle {
            version: 1,
            slug: Some("abcdef12".to_owned()),
            title: "Demo".to_owned(),
            published_at: 1,
            allow_remix: false,
            fold_long_messages: true,
            include_deleted_nodes: false,
            document: document.clone(),
            history: Vec::new(),
            assets: Vec::new(),
        };
        let html = render_share_html(&bundle, None, None);
        assert!(!html.contains("</script><script>"));
        assert!(html.contains("\\u003c/script\\u003e"));
        assert!(!html.contains("innerHTML"));
        assert!(html.contains("script-src 'sha256-"));
        assert!(!html.contains("script-src 'unsafe-inline'"));
        assert!(html.contains(&viewer_script_csp_hash()));
        let meta_csp = share_meta_csp();
        assert!(!meta_csp.contains("frame-ancestors"));
        assert!(html.contains(&format!(
            "http-equiv=\"Content-Security-Policy\" content=\"{meta_csp}\""
        )));
        assert!(!html.contains("frame-ancestors"));
        let header_csp = share_content_security_policy();
        assert!(header_csp.contains("frame-ancestors 'none'"));
        assert!(header_csp.starts_with(&meta_csp));
        assert!(!html.contains("Download .branchspace"));
        assert!(!html.contains("Copy Remix URL"));
        let _ = ChatMode::Chat;
        let _ = ContextMode::Smart;
        let _ = MessageRole::User;
        let _ = MessagePart::Text {
            text: String::new(),
        };
        let _ = ChatNodeData {
            font_size: None,
            chat_mode: ChatMode::Chat,
            context_mode: ContextMode::Smart,
            messages: Vec::new(),
            is_streaming: false,
            title: None,
            provider_id: None,
            model_id: None,
            reasoning_effort: None,
            branch_from_message_id: None,
            prior_mode: None,
            mode_switched: None,
            workspace_grant: None,
            extra: serde_json::Map::new(),
        };
    }

    #[test]
    fn viewer_script_parses_as_valid_javascript() {
        let mut child = std::process::Command::new("node")
            .args([
                "-e",
                "new Function(require(\"fs\").readFileSync(0, \"utf8\"))",
            ])
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .expect("node");
        child
            .stdin
            .take()
            .expect("stdin")
            .write_all(VIEWER_SCRIPT.as_bytes())
            .expect("write script");
        let output = child.wait_with_output().expect("wait");
        assert!(
            output.status.success(),
            "VIEWER_SCRIPT failed to parse: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let bundle = ShareBundle {
            version: 1,
            slug: Some("abcdef12".to_owned()),
            title: "Demo".to_owned(),
            published_at: 1,
            allow_remix: false,
            fold_long_messages: true,
            include_deleted_nodes: false,
            document: sample("hello"),
            history: Vec::new(),
            assets: Vec::new(),
        };
        let html = render_share_html(&bundle, None, None);
        assert!(html.starts_with("<!DOCTYPE html>"));
        assert!(html.contains("</html>"));
        let marker = "<script>";
        let start = html.rfind(marker).expect("inline script") + marker.len();
        let end = start + html[start..].find("</script>").expect("script close");
        let inline = &html[start..end];
        assert_eq!(inline, VIEWER_SCRIPT);
        let inline_hash = {
            use base64::Engine;
            use sha2::{Digest, Sha256};
            base64::engine::general_purpose::STANDARD.encode(Sha256::digest(inline.as_bytes()))
        };
        let hash = viewer_script_csp_hash();
        assert_eq!(inline_hash, hash);
        assert!(html.contains(&format!("script-src 'sha256-{hash}'")));
    }

    #[test]
    fn sanitize_bundle_clears_chat_workspace_grants() {
        let chat = ChatNodeData {
            font_size: None,
            chat_mode: ChatMode::Chat,
            context_mode: ContextMode::Smart,
            messages: Vec::new(),
            is_streaming: false,
            title: None,
            provider_id: None,
            model_id: None,
            reasoning_effort: None,
            branch_from_message_id: None,
            prior_mode: None,
            mode_switched: None,
            workspace_grant: Some(crate::models::FileGrantId("grant-secret".to_owned())),
            extra: serde_json::Map::new(),
        };
        let mut document = sample("hello");
        document.nodes.push(BoardNode {
            id: "chat1234".to_owned(),
            node_type: NodeType::Chat,
            position: NodePosition { x: 1.0, y: 2.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Chat(chat.clone()),
        });
        let mut bundle = ShareBundle {
            version: 1,
            slug: None,
            title: "Demo".to_owned(),
            published_at: 1,
            allow_remix: true,
            fold_long_messages: true,
            include_deleted_nodes: true,
            document,
            history: vec![HistoryEntry {
                v: 1,
                t: 1,
                event: HistoryEvent::NodeUpdate {
                    node_id: "chat1234".into(),
                    data: NodeData::Chat(chat),
                },
            }],
            assets: Vec::new(),
        };
        sanitize_bundle_in_place(&mut bundle).expect("sanitize");
        assert!(chat_grant(&bundle.document.nodes[1].data).is_none());
        match &bundle.history[0].event {
            HistoryEvent::NodeUpdate { data, .. } => assert!(chat_grant(data).is_none()),
            other => panic!("unexpected history event: {other:?}"),
        }
    }

    fn chat_grant(data: &NodeData) -> Option<&crate::models::FileGrantId> {
        match data {
            NodeData::Chat(chat) => chat.workspace_grant.as_ref(),
            _ => None,
        }
    }

    fn temp_storage() -> (std::path::PathBuf, crate::storage::StorageManager) {
        let root = std::env::temp_dir().join(format!("branchspace-share-{}", uuid::Uuid::new_v4()));
        let storage = crate::storage::StorageManager::open(
            &root.join("data"),
            &root.join("config"),
            &root.join("work"),
        )
        .expect("storage");
        (root, storage)
    }

    #[test]
    fn redacts_provider_tokens_paths_and_private_keys() {
        let mut audit = ShareAssetAudit::default();
        let sample = concat!(
            "AKIAIOSFODNN7EXAMPLE ",
            "github_pat_abcdefghijklmnopqrst ",
            "xai-abcdefghijklmnopqrstuvwxyz ",
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U ",
            "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY----- ",
            "done"
        );
        let (redacted, _) = redact_copy(sample, &mut audit);
        assert!(!redacted.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(!redacted.contains("github_pat_"));
        assert!(!redacted.contains("xai-abcdefghijklmnopqrstuvwxyz"));
        assert!(!redacted.contains("eyJhbGciOiJIUzI1NiJ9"));
        assert!(!redacted.contains("BEGIN PRIVATE KEY"));
        assert!(redacted.contains("[REDACTED]"));
        assert!(audit.redacted_secrets >= 5);
        let (private_path, _) = redact_copy("see /private/var/tmp/x now", &mut audit);
        let (home_path, _) = redact_copy("open ~/secret please", &mut audit);
        assert!(!private_path.contains("/private/var/tmp/x"));
        assert!(!home_path.contains("~/secret"));
        assert!(private_path.contains("[path]"));
        assert!(home_path.contains("[path]"));
        assert!(audit.stripped_paths >= 2);
    }

    #[test]
    fn strips_jpeg_app1_and_png_text_chunks() {
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, b'J', b'F'];
        let exif = b"ExifGPSSECRET";
        let len = u16::try_from(2 + exif.len()).expect("len");
        jpeg.extend_from_slice(&[0xFF, 0xE1]);
        jpeg.extend_from_slice(&len.to_be_bytes());
        jpeg.extend_from_slice(exif);
        jpeg.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x02, 0x11, 0x22, 0xFF, 0xD9]);
        let stripped = strip_image_metadata(&jpeg);
        assert!(!stripped.windows(11).any(|window| window == b"ExifGPSSECR"));
        assert!(stripped.windows(2).any(|window| window == b"JF"));
        assert!(stripped.starts_with(&[0xFF, 0xD8]));
        assert!(stripped.windows(2).any(|window| window == [0xFF, 0xDA]));

        let mut png = vec![0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1A, b'\n'];
        png.extend_from_slice(&png_chunk(b"IHDR", b"hdrdata"));
        png.extend_from_slice(&png_chunk(b"tEXt", b"SECRETPATH"));
        png.extend_from_slice(&png_chunk(b"IDAT", b"pixels"));
        png.extend_from_slice(&png_chunk(b"IEND", b""));
        let stripped = strip_image_metadata(&png);
        assert!(!stripped.windows(10).any(|window| window == b"SECRETPATH"));
        assert!(stripped.windows(4).any(|window| window == b"IHDR"));
        assert!(stripped.windows(4).any(|window| window == b"IDAT"));
        assert!(stripped.windows(4).any(|window| window == b"IEND"));
    }

    #[test]
    fn strips_webp_exif_xmp_and_gif_comment_extensions() {
        let mut webp = Vec::new();
        let vp8x = {
            let mut data = vec![0x1C];
            data.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0, 0]);
            data
        };
        let exif = b"EXIFSECRET";
        let xmp = b"XMPSECRET";
        let image = b"PIXELS!";
        let mut chunks = Vec::new();
        chunks.extend(riff_chunk(b"VP8X", &vp8x));
        chunks.extend(riff_chunk(b"EXIF", exif));
        chunks.extend(riff_chunk(b"XMP ", xmp));
        chunks.extend(riff_chunk(b"VP8 ", image));
        let payload = 4 + chunks.len();
        webp.extend_from_slice(b"RIFF");
        webp.extend_from_slice(&u32::try_from(payload).expect("size").to_le_bytes());
        webp.extend_from_slice(b"WEBP");
        webp.extend_from_slice(&chunks);
        let stripped = strip_image_metadata(&webp);
        assert!(stripped.starts_with(b"RIFF"));
        assert_eq!(&stripped[8..12], b"WEBP");
        assert!(!stripped.windows(10).any(|window| window == b"EXIFSECRET"));
        assert!(!stripped.windows(9).any(|window| window == b"XMPSECRET"));
        assert!(stripped.windows(7).any(|window| window == b"PIXELS!"));
        let size = u32::from_le_bytes(stripped[4..8].try_into().expect("size"));
        assert_eq!(size as usize, stripped.len() - 8);
        let vp8x_at = stripped
            .windows(4)
            .position(|window| window == b"VP8X")
            .expect("vp8x");
        assert_eq!(stripped[vp8x_at + 8] & 0x0C, 0);
        assert_eq!(stripped[vp8x_at + 8] & 0x10, 0x10);
        let broken = b"RIFF\x04\x00\x00\x00WEBPSECRET";
        assert_eq!(strip_image_metadata(broken), broken);

        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&[0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
        gif.extend_from_slice(&[0x21, 0xF9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]);
        gif.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        gif.extend_from_slice(b"NETSCAPE2.0");
        gif.extend_from_slice(&[0x03, 0x01, 0x00, 0x00, 0x00]);
        gif.extend_from_slice(&[0x21, 0xFE, 0x09]);
        gif.extend_from_slice(b"GIFSECRET");
        gif.push(0x00);
        gif.extend_from_slice(&[0x21, 0xFF, 0x0B]);
        gif.extend_from_slice(b"XMP DataXMP");
        gif.push(0x09);
        gif.extend_from_slice(b"XMPSECRET");
        gif.push(0x00);
        gif.extend_from_slice(&[
            0x2C, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x02, 0x02, 0x4C, 0x01,
            0x00, 0x3B,
        ]);
        let stripped = strip_image_metadata(&gif);
        assert!(stripped.starts_with(b"GIF89a"));
        assert!(!stripped.windows(9).any(|window| window == b"GIFSECRET"));
        assert!(!stripped.windows(9).any(|window| window == b"XMPSECRET"));
        assert!(stripped.windows(11).any(|window| window == b"NETSCAPE2.0"));
        assert!(stripped.windows(2).any(|window| window == [0x21, 0xF9]));
        assert!(stripped.contains(&0x2C));
        assert!(stripped.ends_with(&[0x3B]));
        let truncated = b"GIF89a\x01\x00";
        assert_eq!(strip_image_metadata(truncated), truncated);
    }

    fn riff_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = Vec::new();
        chunk.extend_from_slice(kind);
        chunk.extend_from_slice(&u32::try_from(data.len()).expect("len").to_le_bytes());
        chunk.extend_from_slice(data);
        if data.len() % 2 == 1 {
            chunk.push(0);
        }
        chunk
    }

    fn png_chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut chunk = Vec::new();
        let len = u32::try_from(data.len()).expect("len");
        chunk.extend_from_slice(&len.to_be_bytes());
        chunk.extend_from_slice(kind);
        chunk.extend_from_slice(data);
        chunk.extend_from_slice(&[0, 0, 0, 0]);
        chunk
    }

    #[test]
    fn deleted_text_on_a_surviving_node_is_not_replayed() {
        let (root, storage) = temp_storage();
        let mut document = sample("FINAL_TEXT");
        let history = vec![HistoryEntry {
            v: 1,
            t: 1,
            event: HistoryEvent::NodeUpdate {
                node_id: "note1234".into(),
                data: NodeData::Note(NoteNodeData {
                    font_size: None,
                    markdown: "SUPERSEDED_SECRET".into(),
                    size: NoteSize::Letter,
                    version: 1,
                    extra: serde_json::Map::new(),
                }),
            },
        }];
        let choices = ShareChoices {
            title: "Demo".into(),
            include_deleted_nodes: false,
            fold_long_messages: true,
            allow_remix: false,
            hidden_node_ids: Vec::new(),
        };
        let sanitized =
            sanitize_for_share(&storage, &document, &history, &choices).expect("sanitize");
        let dumped = serde_json::to_string(&sanitized.history).expect("json");
        assert!(!dumped.contains("SUPERSEDED_SECRET"));
        assert!(dumped.contains("FINAL_TEXT"));
        document.revision = 9;
        let _ = document;
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn fetch_remix_rejects_loopback_and_metadata_addresses() {
        let (root, storage) = temp_storage();
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.relay_url = Some("https://relay.example".into());
        for url in [
            "http://127.0.0.1:9999/s/abcdefgh1234",
            "http://169.254.169.254/s/abcdefgh1234",
        ] {
            let err = fetch_remix_from_url(&storage, &cfg, url)
                .await
                .expect_err("blocked");
            assert!(
                matches!(err, CoreError::SsrfBlocked),
                "{url} returned {err:?}"
            );
        }
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn unpublish_against_a_different_relay_keeps_the_local_record() {
        let (root, storage) = temp_storage();
        let board_id = "board1234".to_owned();
        store_published(
            &storage,
            SharePublished {
                board_id: board_id.clone(),
                slug: "abcdefgh".into(),
                share_url: "http://127.0.0.1:1111/s/abcdefgh".into(),
                remix_url: None,
                published_at: 1,
                title: "Demo".into(),
                allow_remix: false,
            },
            "http://127.0.0.1:1111",
        )
        .expect("store");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.relay_url = Some("http://127.0.0.1:2222".into());
        cfg.mode = crate::models::SyncMode::Relay;
        let err = unpublish_share_on_relay(&storage, &cfg, "token", &board_id)
            .await
            .expect_err("mismatch");
        assert!(matches!(err, CoreError::ProviderError));
        let status = get_share_status(&storage, &board_id).expect("status");
        assert!(status.published);
        assert_eq!(status.slug.as_deref(), Some("abcdefgh"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn prepare_share_defaults_allow_remix_to_false() {
        let (root, storage) = temp_storage();
        let board = storage.create_board("Demo", None).expect("board");
        let prepared = prepare_share(&storage, &board.id).await.expect("prepare");
        assert!(!prepared.choices.allow_remix);
        let _ = std::fs::remove_dir_all(root);
    }

    fn page_node(id: &str, page_id: &str, title: Option<&str>) -> BoardNode {
        BoardNode {
            id: id.to_owned(),
            node_type: NodeType::Page,
            position: NodePosition { x: 3.0, y: 4.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Page(PageNodeData {
                font_size: None,
                page_id: page_id.to_owned(),
                title: title.map(str::to_owned),
            }),
        }
    }

    #[tokio::test]
    async fn page_nodes_materialize_into_notes_for_share_and_portable() {
        let (root, storage) = temp_storage();
        let mut board = storage.create_board("Pages", None).expect("board");
        board
            .nodes
            .push(page_node("page1234", "doc-9", Some("Spec")));
        board.nodes.push(page_node("page5678", "missing", None));
        let saved = storage
            .save_board(board.revision, board)
            .await
            .expect("save");
        let mut secret_pages = HashMap::new();
        secret_pages.insert(
            "page1234".to_owned(),
            "AKIAIOSFODNN7EXAMPLE live".to_owned(),
        );
        let prepared = prepare_share_with_pages(&storage, &saved.id, &secret_pages)
            .await
            .expect("prepare");
        assert_eq!(prepared.node_count, 2);
        assert!(prepared.audit.redacted_secrets >= 1);

        let mut pages = HashMap::new();
        pages.insert("page1234".to_owned(), "live page body".to_owned());
        let choices = ShareChoices {
            title: "Pages".to_owned(),
            include_deleted_nodes: true,
            fold_long_messages: true,
            allow_remix: false,
            hidden_node_ids: Vec::new(),
        };
        let (bytes, _) = export_portable_with_pages(&storage, &saved.id, &choices, &pages)
            .await
            .expect("export");
        let raw = String::from_utf8(bytes.clone()).expect("utf8");
        assert!(!raw.contains("\"kind\":\"page\""));
        assert!(!raw.contains("\"type\":\"page\""));
        let package: PortableSharePackage = serde_json::from_slice(&bytes).expect("package");
        assert_eq!(package.bundle.document.nodes.len(), 2);
        match &package.bundle.document.nodes[0].data {
            NodeData::Note(note) => {
                assert_eq!(note.markdown, "live page body");
                assert_eq!(note.size, NoteSize::Portrait);
                assert_eq!(note.version, 1);
            }
            other => panic!("expected note, got {other:?}"),
        }
        assert_eq!(package.bundle.document.nodes[0].node_type, NodeType::Note);
        match &package.bundle.document.nodes[1].data {
            NodeData::Note(note) => {
                assert_eq!(note.markdown, "# missing\n\n[page unavailable]");
            }
            other => panic!("expected fallback note, got {other:?}"),
        }
        assert!(package
            .bundle
            .history
            .iter()
            .all(|entry| !format!("{:?}", entry.event).contains("Page(")));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn export_secret_redaction_covers_supported_provider_key_shapes() {
        let xai = format!("xai-{}", "a1B2".repeat(7));
        let anthropic = format!("sk-ant-api03-{}", "c3D4".repeat(7));
        let openai = format!("sk-proj-{}", "e5F6".repeat(7));
        let groq = format!("gsk_{}", "g7H8".repeat(7));
        let perplexity = format!("pplx-{}", "i9J0".repeat(7));
        let google = format!("AIza{}", "k1L2".repeat(9));
        let keys = [&xai, &anthropic, &openai, &groq, &perplexity, &google];

        let markdown = format!(
            "# Export\n\n- xai: {xai}\n- anthropic: {anthropic}\n- openai: {openai}\n- groq: {groq}\n- perplexity: {perplexity}\n- google: {google}\n\nSummary remains intact."
        );
        let (redacted, count) = redact_export_secrets(&markdown);
        assert_eq!(count, 6);
        for key in keys {
            assert!(!redacted.contains(key.as_str()), "key leaked: {key}");
        }
        assert!(redacted.contains("# Export"));
        assert!(redacted.contains("Summary remains intact."));

        let benign = "sk-short xai-team task-list";
        let (unchanged, zero) = redact_export_secrets(benign);
        assert_eq!(zero, 0);
        assert_eq!(unchanged, benign);
    }
}
