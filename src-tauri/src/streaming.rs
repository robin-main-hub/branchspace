use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::PathBuf;
use std::time::Instant;

use branchspace_core::board_mcp::BoardSession;
use branchspace_core::cli_agents::{
    run_claude_code, run_claude_code_with_options, run_codex_app_server,
    run_codex_app_server_with_options, CliAttachment, CliRun, PreparedMcpServer,
};
use branchspace_core::context::render_board_context_md_prioritized;
use branchspace_core::error::CoreError;
use branchspace_core::mcp_client::{self, RemoteMcp, StdioMcpPool};
use branchspace_core::models::{
    AppConfig, ApprovalDecision, ChatMessage, ChatMode, ChatNodeData, ChatStreamRequest,
    ChatToolHints, CliAgentKind, ContextMode, EditPreset, EditTextAiRequest, GenerateImageRequest,
    ImageGenState, McpServerConfig, McpTransport, MessagePart, MessageRole, ModelConfig, NodeData,
    ProviderConfig, ProviderKind, StreamEvent, ToolInvocationView, ToolStatus,
};
use branchspace_core::providers::{
    self, ChatAttachment, ProviderChatItem, ProviderMessage, ProviderToolCall, ProviderToolDef,
    StreamControl,
};
use branchspace_core::secrets::{
    mcp_env_account, mcp_headers_account, provider_account, SecretExpose,
};
use branchspace_core::storage::{streaming_checkpoint_due, NodeMessagePatch, StorageManager};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::AppHandle;
use tokio::sync::{mpsc, oneshot, watch, Notify};

use crate::state::{new_id, now_ms, AppState};

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenerateTitleRequest {
    pub board_id: String,
    pub node_id: String,
    pub text: String,
    pub base_revision: u32,
    #[serde(default)]
    pub model: Option<ModelConfig>,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscribeAudioRequest {
    pub board_id: String,
    pub node_id: String,
    pub base_revision: u32,
    #[serde(default)]
    pub grant: Option<branchspace_core::models::FileGrantId>,
    #[serde(default)]
    pub audio_base64: Option<String>,
    #[serde(default)]
    pub mime_type: Option<String>,
}

pub fn resolve_chat_model(
    node: &ChatNodeData,
    request: &ChatStreamRequest,
    config: &AppConfig,
) -> ModelConfig {
    if let (Some(provider_id), Some(model_id)) = (&node.provider_id, &node.model_id) {
        if !provider_id.is_empty() && !model_id.is_empty() {
            return ModelConfig {
                provider_id: provider_id.clone(),
                model_id: model_id.clone(),
                display_name: None,
            };
        }
    }
    if !request.model.provider_id.is_empty() && !request.model.model_id.is_empty() {
        return request.model.clone();
    }
    let fallback = match request.chat_mode {
        ChatMode::Orchestrator => config.default_orchestrator_model.clone(),
        _ => config.default_chat_model.clone(),
    };
    fallback.unwrap_or_else(|| request.model.clone())
}

const CHAT_ATTACHMENT_TOTAL_MAX_BYTES: usize = 12 * 1024 * 1024;
const CHAT_ATTACHMENT_MAX_COUNT: usize = 4;

enum AssetRead {
    Ok(Vec<u8>),
    TooLarge,
    IoError,
}

async fn read_board_asset_bounded(
    state: &AppState,
    board_id: &str,
    folder: &str,
    storage_name: &str,
    max_bytes: usize,
) -> AssetRead {
    let path = match state
        .storage
        .resolve_board_asset_path(board_id, folder, storage_name)
    {
        Ok(path) => path,
        Err(_) => return AssetRead::IoError,
    };
    let Ok(metadata) = tokio::fs::metadata(&path).await else {
        return AssetRead::IoError;
    };
    if metadata.len() > max_bytes as u64 {
        return AssetRead::TooLarge;
    }
    tokio::fs::read(path)
        .await
        .map_or(AssetRead::IoError, AssetRead::Ok)
}

fn data_url_bytes(value: &str) -> Option<(String, Vec<u8>)> {
    let rest = value.strip_prefix("data:")?;
    let (metadata, encoded) = rest.split_once(";base64,")?;
    if !matches!(
        metadata.to_ascii_lowercase().as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp"
    ) {
        return None;
    }
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded).ok()?;
    Some((metadata.to_ascii_lowercase(), bytes))
}

fn stored_image_mime(storage_name: &str) -> Option<String> {
    let ext = storage_name.rsplit('.').next()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png".to_owned()),
        "jpg" | "jpeg" => Some("image/jpeg".to_owned()),
        "gif" => Some("image/gif".to_owned()),
        "webp" => Some("image/webp".to_owned()),
        _ => None,
    }
}

fn push_attachment(
    attachments: &mut Vec<ChatAttachment>,
    skipped: &mut Vec<(String, String)>,
    label: String,
    mime_type: String,
    bytes: Vec<u8>,
    max_bytes: usize,
) -> bool {
    if attachments.len() >= CHAT_ATTACHMENT_MAX_COUNT
        || bytes.len() > max_bytes
        || attachments
            .iter()
            .map(|attachment| attachment.bytes.len())
            .sum::<usize>()
            .saturating_add(bytes.len())
            > CHAT_ATTACHMENT_TOTAL_MAX_BYTES
    {
        skipped.push((
            label,
            "Attachment skipped: exceeds size or per-turn attachment budget.".to_owned(),
        ));
        return false;
    }
    attachments.push(ChatAttachment {
        label,
        mime_type,
        bytes,
    });
    true
}

async fn process_image_attachment(
    state: &impl ChatAssetReader,
    board_id: &str,
    storage_name: &str,
    label: String,
    max_bytes: usize,
    attachments: &mut Vec<ChatAttachment>,
    skipped: &mut Vec<(String, String)>,
) -> bool {
    if let Some((mime_type, bytes)) = data_url_bytes(storage_name) {
        return push_attachment(attachments, skipped, label, mime_type, bytes, max_bytes);
    }
    let Some(mime_type) = stored_image_mime(storage_name) else {
        skipped.push((label, "unsupported image format".to_owned()));
        return false;
    };
    match state
        .read_chat_asset(board_id, "images", storage_name, max_bytes)
        .await
    {
        AssetRead::Ok(bytes) => {
            push_attachment(attachments, skipped, label, mime_type, bytes, max_bytes)
        }
        AssetRead::TooLarge => {
            skipped.push((
                label,
                "Attachment skipped: exceeds size or per-turn attachment budget.".to_owned(),
            ));
            false
        }
        AssetRead::IoError => {
            skipped.push((label, "attachment file could not be read".to_owned()));
            false
        }
    }
}

struct CollectedAttachments {
    attachments: Vec<ChatAttachment>,
    skipped: Vec<(String, String)>,
}

trait ChatAssetReader {
    fn read_chat_asset(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
        max_bytes: usize,
    ) -> impl Future<Output = AssetRead> + Send;
}

impl ChatAssetReader for &AppState {
    fn read_chat_asset(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
        max_bytes: usize,
    ) -> impl Future<Output = AssetRead> + Send {
        read_board_asset_bounded(self, board_id, folder, storage_name, max_bytes)
    }
}

pub const CLI_ATTACHMENT_MAX_IMAGES: usize = 4;
pub const CLI_ATTACHMENT_MAX_IMAGE_BYTES: usize = 3_750_000;

fn cli_attachment_skips(
    board: &branchspace_core::models::BoardDocument,
    source_ids: &[String],
) -> CollectedAttachments {
    // Images are now delivered to CLI agents via CliAttachment blocks; only
    // report nodes that can never be delivered (empty storage names).
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut skipped = Vec::new();
    for source_id in source_ids {
        let Some(node) = nodes_by_id.get(source_id.as_str()) else {
            continue;
        };
        match &node.data {
            NodeData::Image(image) => {
                if image
                    .storage_name
                    .as_deref()
                    .is_none_or(|name| name.is_empty())
                {
                    skipped.push((
                        image.alt.clone().unwrap_or_else(|| "image".to_owned()),
                        "image has no stored file to send".to_owned(),
                    ));
                }
            }
            NodeData::Sketch(sketch)
                if sketch
                    .storage_name
                    .as_deref()
                    .is_none_or(|name| name.is_empty()) =>
            {
                skipped.push((
                    format!("[sketch: {} strokes]", sketch.strokes.len()),
                    "sketch has no stored file to send".to_owned(),
                ));
            }
            _ => {}
        }
    }
    CollectedAttachments {
        attachments: Vec::new(),
        skipped,
    }
}

fn node_is_pdf(document: &branchspace_core::models::DocumentNodeData) -> bool {
    document
        .meta
        .extension
        .as_deref()
        .map(|extension| extension.trim_start_matches('.'))
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
        || document
            .meta
            .mime
            .as_deref()
            .is_some_and(|mime| mime.to_ascii_lowercase().contains("pdf"))
}

trait CliAssetReader {
    fn load_cli_image(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
    ) -> impl Future<Output = Option<(Vec<u8>, String, PathBuf)>> + Send;
    fn resolve_cli_asset_path(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
    ) -> Option<PathBuf>;
}

impl CliAssetReader for &AppState {
    fn load_cli_image(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
    ) -> impl Future<Output = Option<(Vec<u8>, String, PathBuf)>> + Send {
        load_cli_image_bytes(self, board_id, folder, storage_name)
    }

    fn resolve_cli_asset_path(
        &self,
        board_id: &str,
        folder: &str,
        storage_name: &str,
    ) -> Option<PathBuf> {
        self.storage
            .resolve_board_asset_path(board_id, folder, storage_name)
            .ok()
    }
}

fn push_cli_image(
    images: &mut Vec<CliAttachment>,
    skipped: &mut Vec<(String, String)>,
    label: String,
    mime: String,
    bytes: Vec<u8>,
    local_path: PathBuf,
    asset_dirs: &mut Vec<PathBuf>,
) {
    if images.len() >= CLI_ATTACHMENT_MAX_IMAGES {
        skipped.push((
            label,
            format!("image not sent: over the {CLI_ATTACHMENT_MAX_IMAGES}-image CLI limit."),
        ));
        return;
    }
    if bytes.len() > CLI_ATTACHMENT_MAX_IMAGE_BYTES {
        skipped.push((
            label,
            "image not sent: exceeds CLI attachment size cap.".to_owned(),
        ));
        return;
    }
    if let Some(parent) = local_path.parent() {
        let dir = parent.to_path_buf();
        if !asset_dirs.iter().any(|seen| seen == &dir) {
            asset_dirs.push(dir);
        }
    }
    images.push(CliAttachment::image(
        mime,
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
        local_path,
        label,
    ));
}

async fn load_cli_image_bytes(
    state: &AppState,
    board_id: &str,
    folder: &str,
    storage_name: &str,
) -> Option<(Vec<u8>, String, PathBuf)> {
    if let Some((_mime, _bytes)) = data_url_bytes(storage_name) {
        return None;
    }
    let mime = stored_image_mime(storage_name)?;
    let path = state
        .storage
        .resolve_board_asset_path(board_id, folder, storage_name)
        .ok()?;
    let bytes = tokio::fs::read(&path).await.ok()?;
    if bytes.len() > CLI_ATTACHMENT_MAX_IMAGE_BYTES {
        return None;
    }
    Some((bytes, mime, path))
}

fn collect_embedded_chat_images(chat: &ChatNodeData, out: &mut Vec<(String, String)>) {
    for message in &chat.messages {
        if message.is_streaming {
            continue;
        }
        for part in &message.parts {
            if let MessagePart::Image { storage_name, alt } = part {
                if storage_name.trim().is_empty() || storage_name.starts_with("data:") {
                    continue;
                }
                let label = alt.clone().unwrap_or_else(|| "chat image".to_owned());
                if !out.iter().any(|(name, _)| name == storage_name) {
                    out.push((storage_name.clone(), label));
                }
            }
        }
    }
}

fn embedded_chat_image_sources(
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
    context_mode: ContextMode,
) -> Vec<(String, String)> {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut embedded: Vec<(String, String)> = Vec::new();
    if let Some(target) = nodes_by_id.get(node_id) {
        if let NodeData::Chat(chat) = &target.data {
            let mut own: Vec<(String, String)> = Vec::new();
            collect_embedded_chat_images(chat, &mut own);
            own.reverse();
            embedded.extend(own);
        }
    }
    if context_mode == ContextMode::Smart {
        let hops: HashMap<String, usize> = ancestor_hops(board, node_id).into_iter().collect();
        let mut ancestor_chats: Vec<(&String, usize)> =
            hops.iter().map(|(id, hop)| (id, *hop)).collect();
        ancestor_chats.sort_by_key(|(_, hop)| *hop);
        for (ancestor_id, _) in ancestor_chats {
            if let Some(node) = nodes_by_id.get(ancestor_id.as_str()) {
                if let NodeData::Chat(chat) = &node.data {
                    let mut mine: Vec<(String, String)> = Vec::new();
                    collect_embedded_chat_images(chat, &mut mine);
                    mine.reverse();
                    for entry in mine {
                        if !embedded.iter().any(|(name, _)| name == &entry.0) {
                            embedded.push(entry);
                        }
                    }
                }
            }
        }
    }
    embedded
}

/// Collect CLI image/PDF attachments from the multi-hop ancestor + mention
/// list plus embedded `MessagePart::Image`s in the target chat and ancestor
/// chats (closest/newest first, capped at 4 images). PDFs contribute their
/// extracted text (already in `files_map` / `<node>`) plus a path reference
/// note; raw PDF bytes are never placed in image blocks.
async fn collect_cli_attachments(
    state: impl CliAssetReader,
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
    source_ids: &[String],
    context_mode: ContextMode,
    files_map: &HashMap<String, String>,
) -> (
    Vec<CliAttachment>,
    Vec<PathBuf>,
    Vec<(String, String)>,
    Vec<String>,
) {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut images: Vec<CliAttachment> = Vec::new();
    let mut asset_dirs: Vec<PathBuf> = Vec::new();
    let mut skipped: Vec<(String, String)> = Vec::new();
    let mut pdf_notes: Vec<String> = Vec::new();

    for source_id in source_ids {
        let Some(node) = nodes_by_id.get(source_id.as_str()) else {
            continue;
        };
        match &node.data {
            NodeData::Image(image) => {
                let storage_name = image.storage_name.as_deref().unwrap_or_default();
                let label = image.alt.clone().unwrap_or_else(|| "image".to_owned());
                if storage_name.is_empty() {
                    continue;
                }
                if images
                    .iter()
                    .any(|att| att.label == label && att.local_path.ends_with(storage_name))
                {
                    continue;
                }
                match state
                    .load_cli_image(&board.id, "images", storage_name)
                    .await
                {
                    Some((bytes, mime, path)) => {
                        push_cli_image(
                            &mut images,
                            &mut skipped,
                            label,
                            mime,
                            bytes,
                            path,
                            &mut asset_dirs,
                        );
                    }
                    None => skipped.push((
                        label,
                        "image could not be read or exceeds the CLI size cap.".to_owned(),
                    )),
                }
            }
            NodeData::Sketch(sketch) => {
                let Some(storage_name) = sketch.storage_name.as_deref() else {
                    continue;
                };
                if storage_name.is_empty() {
                    continue;
                }
                let label = format!("[sketch: {} strokes]", sketch.strokes.len());
                match state
                    .load_cli_image(&board.id, "images", storage_name)
                    .await
                {
                    Some((bytes, mime, path)) => {
                        push_cli_image(
                            &mut images,
                            &mut skipped,
                            label,
                            mime,
                            bytes,
                            path,
                            &mut asset_dirs,
                        );
                    }
                    None => skipped.push((
                        label,
                        "sketch could not be read or exceeds the CLI size cap.".to_owned(),
                    )),
                }
            }
            NodeData::Document(document) if node_is_pdf(document) => {
                if let Some(storage_name) = document.meta.storage_name.as_deref() {
                    if let Some(path) =
                        state.resolve_cli_asset_path(&board.id, "files", storage_name)
                    {
                        if let Some(parent) = path.parent() {
                            let dir = parent.to_path_buf();
                            if !asset_dirs.iter().any(|seen| seen == &dir) {
                                asset_dirs.push(dir);
                            }
                        }
                        let has_text = files_map
                            .get(&node.id)
                            .is_some_and(|text| !text.trim().is_empty())
                            || document
                                .text
                                .as_deref()
                                .is_some_and(|text| !text.trim().is_empty());
                        let note = if has_text {
                            format!(
                                "PDF '{}' extracted text is in <node> context; original file: {}",
                                document.meta.display_name,
                                path.display()
                            )
                        } else {
                            format!(
                                "PDF '{}' has no extracted text yet; original file: {}",
                                document.meta.display_name,
                                path.display()
                            )
                        };
                        pdf_notes.push(note);
                    } else {
                        skipped.push((
                            document.meta.display_name.clone(),
                            "PDF file could not be read".to_owned(),
                        ));
                    }
                }
            }
            _ => {}
        }
    }

    // Only after explicit linked/mentioned sources are collected do we fill
    // remaining image slots from historical embedded chat images (target chat
    // newest-first, then ancestors closest-first).
    for (storage_name, label) in embedded_chat_image_sources(board, node_id, context_mode) {
        if images.len() >= CLI_ATTACHMENT_MAX_IMAGES {
            skipped.push((
                label,
                format!("image not sent: over the {CLI_ATTACHMENT_MAX_IMAGES}-image CLI limit."),
            ));
            continue;
        }
        if images
            .iter()
            .any(|att| att.local_path.ends_with(&storage_name))
        {
            continue;
        }
        match state
            .load_cli_image(&board.id, "images", &storage_name)
            .await
        {
            Some((bytes, mime, path)) => {
                push_cli_image(
                    &mut images,
                    &mut skipped,
                    label,
                    mime,
                    bytes,
                    path,
                    &mut asset_dirs,
                );
            }
            None => skipped.push((label, "chat image could not be read".to_owned())),
        }
    }

    (images, asset_dirs, skipped, pdf_notes)
}

async fn collect_chat_attachments(
    state: impl ChatAssetReader,
    board: &branchspace_core::models::BoardDocument,
    provider_kind: ProviderKind,
    model_id: &str,
    node_id: &str,
    source_ids: &[String],
    context_mode: ContextMode,
) -> CollectedAttachments {
    let mut attachments = Vec::new();
    let mut skipped = Vec::new();
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let supports_vision = providers::provider_supports_vision(provider_kind, model_id);
    let max_image_bytes = providers::provider_max_image_bytes(provider_kind);
    let mut seen_images: HashSet<String> = HashSet::new();
    let mut image_count = 0usize;

    // Explicitly linked/mentioned sources win over historical embedded images
    // so newly added PDFs and images are never crowded out by old chat images.
    for source_id in source_ids {
        let Some(node) = nodes_by_id.get(source_id.as_str()) else {
            continue;
        };
        match &node.data {
            NodeData::Image(image) => {
                let storage_name = image.storage_name.as_deref().unwrap_or_default();
                let label = image.alt.clone().unwrap_or_else(|| "image".to_owned());
                if storage_name.is_empty() {
                    continue;
                }
                if !seen_images.insert(storage_name.to_owned()) {
                    continue;
                }
                if !supports_vision {
                    skipped.push((
                        label,
                        format!("Image not sent: {model_id} does not support image input."),
                    ));
                    continue;
                }
                if image_count >= CLI_ATTACHMENT_MAX_IMAGES {
                    skipped.push((
                        label,
                        format!(
                            "Image not sent: over the {CLI_ATTACHMENT_MAX_IMAGES}-image limit."
                        ),
                    ));
                    continue;
                }
                if process_image_attachment(
                    &state,
                    &board.id,
                    storage_name,
                    label,
                    max_image_bytes,
                    &mut attachments,
                    &mut skipped,
                )
                .await
                {
                    image_count += 1;
                }
            }
            NodeData::Sketch(sketch) => {
                let Some(storage_name) = sketch.storage_name.as_deref() else {
                    continue;
                };
                if !seen_images.insert(storage_name.to_owned()) {
                    continue;
                }
                let label = format!("[sketch: {} strokes]", sketch.strokes.len());
                if !supports_vision {
                    skipped.push((
                        label,
                        format!("Image not sent: {model_id} does not support image input."),
                    ));
                    continue;
                }
                if image_count >= CLI_ATTACHMENT_MAX_IMAGES {
                    skipped.push((
                        label,
                        format!(
                            "Image not sent: over the {CLI_ATTACHMENT_MAX_IMAGES}-image limit."
                        ),
                    ));
                    continue;
                }
                if process_image_attachment(
                    &state,
                    &board.id,
                    storage_name,
                    label,
                    max_image_bytes,
                    &mut attachments,
                    &mut skipped,
                )
                .await
                {
                    image_count += 1;
                }
            }
            NodeData::Document(document) => {
                let supports_pdf = providers::provider_supports_pdf(provider_kind, model_id);
                let label = document.meta.display_name.clone();
                let is_pdf = document
                    .meta
                    .extension
                    .as_deref()
                    .map(|extension| extension.trim_start_matches('.'))
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
                    || document
                        .meta
                        .mime
                        .as_deref()
                        .is_some_and(|mime| mime.to_ascii_lowercase().contains("pdf"));
                if !supports_pdf || !is_pdf {
                    if is_pdf
                        && document
                            .meta
                            .storage_name
                            .as_deref()
                            .is_some_and(|name| !name.is_empty())
                    {
                        skipped.push((
                            label,
                            format!(
                                "PDF binary not sent: {model_id} does not support native PDF attachments (extracted text context used if available)."
                            ),
                        ));
                    }
                    continue;
                }
                let Some(storage_name) = document.meta.storage_name.as_deref() else {
                    continue;
                };
                let max_bytes = max_image_bytes;
                match state
                    .read_chat_asset(&board.id, "files", storage_name, max_bytes)
                    .await
                {
                    AssetRead::Ok(bytes) => {
                        push_attachment(
                            &mut attachments,
                            &mut skipped,
                            label,
                            "application/pdf".to_owned(),
                            bytes,
                            max_bytes,
                        );
                    }
                    AssetRead::TooLarge => {
                        skipped.push((
                            label,
                            "Attachment skipped: exceeds size or per-turn attachment budget."
                                .to_owned(),
                        ));
                    }
                    AssetRead::IoError => {
                        skipped.push((label, "attachment file could not be read".to_owned()));
                    }
                }
            }
            _ => {}
        }
    }

    for (storage_name, label) in embedded_chat_image_sources(board, node_id, context_mode) {
        if !seen_images.insert(storage_name.clone()) {
            continue;
        }
        if !supports_vision {
            skipped.push((
                label,
                format!("Image not sent: {model_id} does not support image input."),
            ));
            continue;
        }
        if image_count >= CLI_ATTACHMENT_MAX_IMAGES {
            skipped.push((
                label,
                format!("Image not sent: over the {CLI_ATTACHMENT_MAX_IMAGES}-image limit."),
            ));
            continue;
        }
        if process_image_attachment(
            &state,
            &board.id,
            &storage_name,
            label,
            max_image_bytes,
            &mut attachments,
            &mut skipped,
        )
        .await
        {
            image_count += 1;
        }
    }
    CollectedAttachments {
        attachments,
        skipped,
    }
}

pub fn cli_kind(provider_id: &str) -> Option<CliAgentKind> {
    match provider_id {
        "claude-code" => Some(CliAgentKind::ClaudeCode),
        "codex" => Some(CliAgentKind::Codex),
        _ => None,
    }
}

pub fn mention_node_ids(text: &str) -> Vec<String> {
    let mut ids = Vec::new();
    let mut rest = text;
    while let Some(index) = rest.find("](node://") {
        let start = index + "](node://".len();
        let tail = &rest[start..];
        let end = tail.find(')').unwrap_or(tail.len());
        let id = &tail[..end];
        if !id.is_empty()
            && !id.chars().any(char::is_whitespace)
            && !ids.iter().any(|seen| seen == id)
        {
            ids.push(id.to_owned());
        }
        rest = &tail[end..];
    }
    ids
}

fn incoming_map(board: &branchspace_core::models::BoardDocument) -> HashMap<&str, Vec<&str>> {
    let mut incoming: HashMap<&str, Vec<&str>> = HashMap::new();
    for edge in &board.edges {
        incoming
            .entry(edge.target.as_str())
            .or_default()
            .push(edge.source.as_str());
    }
    for sources in incoming.values_mut() {
        sources.sort_unstable();
    }
    incoming
}

fn node_is_isolated(board: &branchspace_core::models::BoardDocument, id: &str) -> bool {
    board.nodes.iter().any(|node| {
        node.id == id
            && matches!(
                &node.data,
                NodeData::Chat(chat) if chat.context_mode == ContextMode::Isolated
            )
    })
}

pub fn ancestor_ids(board: &branchspace_core::models::BoardDocument, target: &str) -> Vec<String> {
    ancestor_hops(board, target)
        .into_iter()
        .map(|(id, _)| id)
        .collect()
}

/// BFS hop distances from target following the same isolated-stop rule:
/// an isolated chat ancestor is included but its own parents are not walked.
pub fn ancestor_hops(
    board: &branchspace_core::models::BoardDocument,
    target: &str,
) -> Vec<(String, usize)> {
    use std::collections::VecDeque;
    let incoming = incoming_map(board);
    let mut dist: HashMap<String, usize> = HashMap::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    dist.insert(target.to_owned(), 0);
    queue.push_back(target.to_owned());
    while let Some(current) = queue.pop_front() {
        let current_dist = dist[&current];
        // Stop expanding past an isolated ancestor (but the target itself
        // always expands even if the target is isolated).
        if current != target && node_is_isolated(board, &current) {
            continue;
        }
        let mut sources: Vec<&str> = incoming.get(current.as_str()).cloned().unwrap_or_default();
        sources.sort_unstable();
        for source in sources {
            if dist.contains_key(source) {
                continue;
            }
            dist.insert(source.to_owned(), current_dist + 1);
            queue.push_back(source.to_owned());
        }
    }
    // Deterministic oldest-ancestor -> closest-parent order: DFS post-order.
    let mut ordered: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    walk_ancestors(&incoming, board, target, target, &mut seen, &mut ordered);
    ordered
        .into_iter()
        .filter_map(|id| dist.get(&id).map(|hop| (id, *hop)))
        .collect()
}

fn walk_ancestors(
    incoming: &HashMap<&str, Vec<&str>>,
    board: &branchspace_core::models::BoardDocument,
    target: &str,
    current: &str,
    seen: &mut HashSet<String>,
    ordered: &mut Vec<String>,
) {
    if !seen.insert(current.to_owned()) {
        return;
    }
    // An isolated ancestor is included but its own parents are not walked.
    let stop_here = current != target && node_is_isolated(board, current);
    if !stop_here {
        if let Some(sources) = incoming.get(current) {
            for source in sources {
                walk_ancestors(incoming, board, target, source, seen, ordered);
            }
        }
    }
    if current != target {
        ordered.push(current.to_owned());
    }
}

pub fn build_provider_messages(
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
    prompt: &str,
    mode: ContextMode,
    persona: Option<&str>,
    files: &HashMap<String, String>,
    tool_hints: Option<&ChatToolHints>,
) -> Vec<ProviderMessage> {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mentions = mention_node_ids(prompt);
    let mention_ids: HashSet<String> = mentions.iter().cloned().collect();
    let mut selected_ids = Vec::new();
    if mode == ContextMode::Smart {
        for id in ancestor_ids(board, node_id) {
            if nodes_by_id.contains_key(id.as_str()) {
                selected_ids.push(id);
            }
        }
    }
    for id in mentions {
        if id != node_id
            && nodes_by_id.contains_key(id.as_str())
            && !selected_ids.iter().any(|seen| seen == &id)
        {
            selected_ids.push(id);
        }
    }
    // Branch dedup (P1-2): a branched child copies its direct parent chat's
    // messages into its own history, so exclude direct 1-hop parent chat
    // bodies while keeping their ancestors (2+ hop), non-chat linked nodes,
    // and file attachments.
    let mut excluded_direct_parents: HashSet<String> = HashSet::new();
    if let Some(target) = nodes_by_id.get(node_id) {
        if let NodeData::Chat(chat) = &target.data {
            if let Some(branch_from) = chat.branch_from_message_id.as_deref() {
                // Only dedup when the child actually copied the parent's
                // messages (true branch). Advisor/Committee preset nodes set
                // branch_from_message_id without copying, so they keep context.
                let child_copied_branch = chat
                    .messages
                    .iter()
                    .any(|message| message.id == branch_from);
                for edge in &board.edges {
                    if edge.target == node_id {
                        if let Some(source) = nodes_by_id.get(edge.source.as_str()) {
                            if mention_ids.contains(&source.id) {
                                continue;
                            }
                            if child_copied_branch {
                                if let NodeData::Chat(source_chat) = &source.data {
                                    if source_chat
                                        .messages
                                        .iter()
                                        .any(|message| message.id == branch_from)
                                    {
                                        excluded_direct_parents.insert(source.id.clone());
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    // Hop distances for closest-parent-first budget priority. Explicitly
    // @mentioned nodes always rank first even when they are distant ancestors.
    let mut hop_by_id: HashMap<String, usize> = ancestor_hops(board, node_id).into_iter().collect();
    for mentioned in &mention_ids {
        hop_by_id.insert(mentioned.clone(), 0);
    }
    let selected: Vec<_> = selected_ids
        .iter()
        .filter(|id| !excluded_direct_parents.contains(*id))
        .filter_map(|id| nodes_by_id.get(id.as_str()).copied())
        .cloned()
        .collect();
    let mut context_board = board.clone();
    context_board.nodes = selected;
    let rendered = render_board_context_md_prioritized(&context_board, files, &hop_by_id);
    let mut system = String::new();
    if let Some(persona) = persona.filter(|text| !text.trim().is_empty()) {
        system.push_str(persona);
        system.push_str("\n\n");
    }
    system.push_str(&rendered);
    if let Some(hints) = tool_hints {
        // The same system directive is used for every provider, including Google
        // when web search is requested and no custom MCP tools are attached.
        // A google_search grounding field is not added to the JSON body, so
        // custom, OpenAI, and Ollama endpoints cannot fail with HTTP 400.
        if let Some(directive) = branchspace_core::providers::tool_preference_directive(
            hints.web_search,
            hints.image_gen,
            hints.code_exec,
        ) {
            if !system.trim().is_empty() {
                system.push_str("\n\n");
            }
            system.push_str(&directive);
        }
    }
    let mut messages = Vec::new();
    if !system.trim().is_empty() {
        messages.push(ProviderMessage {
            role: "system".to_owned(),
            content: system,
            attachments: Vec::new(),
        });
    }
    if let Some(node) = nodes_by_id.get(node_id) {
        if let NodeData::Chat(chat) = &node.data {
            for message in &chat.messages {
                if message.is_streaming {
                    continue;
                }
                let content = match message.role {
                    // Replaying prior reasoning blocks and tool calls confuses
                    // providers and can duplicate side effects, so assistant
                    // context carries only visible text.
                    MessageRole::Assistant => message_text_parts(message),
                    _ => message_text(message),
                };
                if content.is_empty() {
                    continue;
                }
                let role = match message.role {
                    MessageRole::Assistant => "assistant",
                    MessageRole::System => "system",
                    MessageRole::Tool => "tool",
                    MessageRole::User => "user",
                };
                messages.push(ProviderMessage {
                    role: role.to_owned(),
                    content,
                    attachments: Vec::new(),
                });
            }
        }
    }
    let already_ends_with_prompt = messages
        .last()
        .is_some_and(|last| last.role == "user" && last.content.trim() == prompt.trim());
    if !already_ends_with_prompt {
        messages.push(ProviderMessage {
            role: "user".to_owned(),
            content: prompt.to_owned(),
            attachments: Vec::new(),
        });
    }
    messages
}

#[allow(clippy::too_many_arguments)]
pub fn build_provider_messages_with_attachments(
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
    prompt: &str,
    mode: ContextMode,
    persona: Option<&str>,
    files: &HashMap<String, String>,
    tool_hints: Option<&ChatToolHints>,
    attachments: &[ChatAttachment],
) -> Vec<ProviderMessage> {
    let mut messages =
        build_provider_messages(board, node_id, prompt, mode, persona, files, tool_hints);
    let Some(last) = messages.last_mut().filter(|message| message.role == "user") else {
        return messages;
    };
    last.attachments.extend(attachments.iter().cloned());
    messages
}

fn selected_attachment_node_ids(
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
    prompt: &str,
    mode: ContextMode,
) -> Vec<String> {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut selected_ids = Vec::new();
    if mode != ContextMode::Isolated {
        for id in ancestor_ids(board, node_id) {
            if nodes_by_id.contains_key(id.as_str()) {
                selected_ids.push(id);
            }
        }
    }
    for id in mention_node_ids(prompt) {
        if id != node_id
            && nodes_by_id.contains_key(id.as_str())
            && !selected_ids.iter().any(|seen| seen == &id)
        {
            selected_ids.push(id);
        }
    }
    let mut expanded = selected_ids.clone();
    for id in &selected_ids {
        let Some(node) = nodes_by_id.get(id.as_str()) else {
            continue;
        };
        if matches!(node.data, NodeData::Group(_) | NodeData::Deck(_)) {
            for child in &board.nodes {
                if child.parent_id.as_deref() == Some(id.as_str())
                    && !expanded.iter().any(|seen| seen == &child.id)
                {
                    expanded.push(child.id.clone());
                }
            }
        }
    }
    expanded
}

fn reference_image_prompt(
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
) -> String {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let references: Vec<_> = board
        .edges
        .iter()
        .filter(|edge| edge.target == node_id)
        .filter_map(|edge| nodes_by_id.get(edge.source.as_str()))
        .filter_map(|node| match &node.data {
            NodeData::Image(image) => {
                let storage_name = image.storage_name.as_deref().unwrap_or_default();
                let description = image
                    .alt
                    .clone()
                    .filter(|alt| !alt.trim().is_empty())
                    .or_else(|| {
                        (!storage_name.is_empty() && !storage_name.starts_with("data:"))
                            .then(|| storage_name.to_owned())
                    })
                    .unwrap_or_else(|| "connected image".to_owned());
                Some(format!("- image reference: {description}"))
            }
            NodeData::Sketch(sketch) => Some(format!(
                "- sketch reference: {} strokes",
                sketch.strokes.len()
            )),
            _ => None,
        })
        .collect();
    if references.is_empty() {
        return String::new();
    }
    format!(
        "[Reference visuals]\n{}\nConnected reference context:",
        references.join("\n")
    )
}

const IMAGE_REFERENCE_MAX_COUNT: usize = 4;
const IMAGE_REFERENCE_TOTAL_MAX_BYTES: usize = 20 * 1024 * 1024;
const IMAGE_HTTP_BODY_CAP: usize = 48 * 1024 * 1024;
const IMAGE_DECODED_MAX_BYTES: usize = 24 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
struct ImageReference {
    mime_type: String,
    bytes: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImageReferencePlan {
    OpenAiEdits,
    GoogleInline,
    TextOnly,
}

#[derive(Debug)]
enum ImageRequestFailure {
    Unsupported,
    Failed(CoreError),
}

fn is_gpt_image_model(model: &str) -> bool {
    model.starts_with("gpt-image") || model == "chatgpt-image-latest"
}

fn reference_image_request_plan(provider: &ProviderConfig, model_id: &str) -> ImageReferencePlan {
    let model = model_id.to_ascii_lowercase();
    match provider.kind {
        ProviderKind::OpenAi if model == "dall-e-2" || is_gpt_image_model(&model) => {
            ImageReferencePlan::OpenAiEdits
        }
        ProviderKind::Google if model.starts_with("gemini") && model.contains("image") => {
            ImageReferencePlan::GoogleInline
        }
        _ => ImageReferencePlan::TextOnly,
    }
}

fn openai_edits_supported(
    model_id: &str,
    aspect_ratio: &str,
    references: &[ImageReference],
) -> bool {
    let model = model_id.to_ascii_lowercase();
    if references.is_empty() {
        return false;
    }
    if model == "dall-e-2" {
        return references.len() == 1
            && references[0].mime_type == "image/png"
            && image_size_for_ratio(aspect_ratio) == "1024x1024";
    }
    references.iter().all(|reference| {
        matches!(
            reference.mime_type.as_str(),
            "image/png" | "image/jpeg" | "image/webp"
        )
    })
}

async fn collect_connected_image_references(
    state: &AppState,
    board_id: &str,
    board: &branchspace_core::models::BoardDocument,
    node_id: &str,
) -> Vec<ImageReference> {
    let nodes_by_id: HashMap<&str, &branchspace_core::models::BoardNode> = board
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    let mut references = Vec::new();
    let mut total_bytes = 0usize;
    for edge in board.edges.iter().filter(|edge| edge.target == node_id) {
        if references.len() >= IMAGE_REFERENCE_MAX_COUNT {
            break;
        }
        let Some(node) = nodes_by_id.get(edge.source.as_str()) else {
            continue;
        };
        let NodeData::Image(image) = &node.data else {
            continue;
        };
        let storage_name = image.storage_name.as_deref().unwrap_or_default();
        if storage_name.is_empty() {
            continue;
        }
        let max_bytes = providers::provider_max_image_bytes(ProviderKind::OpenAi);
        if let Some((mime_type, bytes)) = data_url_bytes(storage_name) {
            if bytes.len() <= max_bytes
                && total_bytes + bytes.len() <= IMAGE_REFERENCE_TOTAL_MAX_BYTES
            {
                total_bytes += bytes.len();
                references.push(ImageReference { mime_type, bytes });
            }
            continue;
        }
        let Some(mime_type) = stored_image_mime(storage_name) else {
            continue;
        };
        match read_board_asset_bounded(state, board_id, "images", storage_name, max_bytes).await {
            AssetRead::Ok(bytes)
                if total_bytes + bytes.len() <= IMAGE_REFERENCE_TOTAL_MAX_BYTES =>
            {
                total_bytes += bytes.len();
                references.push(ImageReference { mime_type, bytes });
            }
            AssetRead::TooLarge | AssetRead::IoError => {}
            AssetRead::Ok(_) => {}
        }
    }
    references
}

fn image_size_for_ratio(aspect_ratio: &str) -> &'static str {
    match aspect_ratio {
        "16:9" | "3:2" | "4:3" => "1536x1024",
        "9:16" | "2:3" | "3:4" => "1024x1536",
        _ => "1024x1024",
    }
}

fn append_multipart_field(body: &mut Vec<u8>, boundary: &str, name: &str, value: &str) {
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"{name}\"\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(value.as_bytes());
    body.extend_from_slice(b"\r\n");
}

fn append_multipart_image(
    body: &mut Vec<u8>,
    boundary: &str,
    name: &str,
    filename: &str,
    mime_type: &str,
    bytes: &[u8],
) {
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!("Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n")
            .as_bytes(),
    );
    body.extend_from_slice(format!("Content-Type: {mime_type}\r\n\r\n").as_bytes());
    body.extend_from_slice(bytes);
    body.extend_from_slice(b"\r\n");
}

fn build_openai_edits_body(
    boundary: &str,
    model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    references: &[ImageReference],
) -> Vec<u8> {
    let mut body = Vec::new();
    append_multipart_field(&mut body, boundary, "model", model_id);
    append_multipart_field(&mut body, boundary, "prompt", prompt);
    append_multipart_field(
        &mut body,
        boundary,
        "size",
        image_size_for_ratio(aspect_ratio),
    );
    if model_id.eq_ignore_ascii_case("dall-e-2") {
        append_multipart_field(&mut body, boundary, "response_format", "b64_json");
    }
    for (index, reference) in references.iter().enumerate() {
        let extension = reference.mime_type.rsplit('/').next().unwrap_or("png");
        append_multipart_image(
            &mut body,
            boundary,
            "image[]",
            &format!("reference-{index}.{extension}"),
            &reference.mime_type,
            &reference.bytes,
        );
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn google_image_payload(value: &Value) -> Option<&str> {
    value
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)?
        .iter()
        .find_map(|part| {
            part.pointer("/inlineData/data")
                .or_else(|| part.pointer("/inline_data/data"))
                .and_then(Value::as_str)
        })
}

fn decode_reference_image_payload(value: &Value) -> Result<Vec<u8>, CoreError> {
    let encoded = [
        "/data/0/b64_json",
        "/images/0/b64_json",
        "/image/base64",
        "/predictions/0/bytesBase64Encoded",
    ]
    .iter()
    .find_map(|pointer| value.pointer(pointer).and_then(|item| item.as_str()))
    .or_else(|| google_image_payload(value));
    let Some(encoded) = encoded else {
        return Err(CoreError::ProviderError);
    };
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
        .map_err(|_| CoreError::ProviderError)?;
    if bytes.is_empty() || bytes.len() > IMAGE_DECODED_MAX_BYTES {
        return Err(CoreError::ProviderError);
    }
    Ok(bytes)
}

fn classify_image_status(status: u16, body: &str) -> ImageRequestFailure {
    let lowered = body.to_ascii_lowercase();
    let unsupported = matches!(status, 404 | 405 | 501)
        || (status == 400
            && (lowered.contains("not supported")
                || lowered.contains("unsupported")
                || lowered.contains("does not support")));
    if unsupported {
        ImageRequestFailure::Unsupported
    } else {
        ImageRequestFailure::Failed(CoreError::ProviderError)
    }
}

async fn openai_image_edits(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    references: &[ImageReference],
) -> Result<Vec<u8>, ImageRequestFailure> {
    let base = providers::provider_base_url(provider).map_err(ImageRequestFailure::Failed)?;
    let url = format!("{base}/images/edits");
    let boundary = format!("BranchSpace{}", uuid::Uuid::new_v4().simple());
    let body = build_openai_edits_body(&boundary, model_id, prompt, aspect_ratio, references);
    let client = providers::build_provider_client().map_err(ImageRequestFailure::Failed)?;
    let mut response = client
        .post(url)
        .header("authorization", format!("Bearer {secret}"))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?;
    let status = response.status();
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?
    {
        let room = IMAGE_HTTP_BODY_CAP.saturating_sub(buffer.len());
        if room == 0 {
            break;
        }
        let take = chunk.len().min(room);
        buffer.extend_from_slice(&chunk[..take]);
        if buffer.len() >= IMAGE_HTTP_BODY_CAP {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buffer).into_owned();
    if !status.is_success() {
        return Err(classify_image_status(status.as_u16(), &text));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?;
    decode_reference_image_payload(&value).map_err(ImageRequestFailure::Failed)
}

async fn google_inline_image(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    references: &[ImageReference],
) -> Result<Vec<u8>, ImageRequestFailure> {
    if !model_id
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    {
        return Err(ImageRequestFailure::Failed(CoreError::ProviderError));
    }
    let base = providers::provider_base_url(provider).map_err(ImageRequestFailure::Failed)?;
    let url = format!("{base}/v1beta/models/{model_id}:generateContent");
    let mut parts = vec![json!({"text": prompt})];
    for reference in references {
        parts.push(json!({
            "inlineData": {
                "mimeType": reference.mime_type,
                "data": base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    &reference.bytes,
                ),
            }
        }));
    }
    let body = json!({
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "responseModalities": ["TEXT", "IMAGE"],
            "imageConfig": {"aspectRatio": aspect_ratio},
        },
    });
    let client = providers::build_provider_client().map_err(ImageRequestFailure::Failed)?;
    let mut response = client
        .post(url)
        .header("x-goog-api-key", secret)
        .header("content-type", "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?;
    let status = response.status();
    let mut buffer: Vec<u8> = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?
    {
        let room = IMAGE_HTTP_BODY_CAP.saturating_sub(buffer.len());
        if room == 0 {
            break;
        }
        let take = chunk.len().min(room);
        buffer.extend_from_slice(&chunk[..take]);
        if buffer.len() >= IMAGE_HTTP_BODY_CAP {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buffer).into_owned();
    if !status.is_success() {
        return Err(classify_image_status(status.as_u16(), &text));
    }
    let value: Value = serde_json::from_str(&text)
        .map_err(|_| ImageRequestFailure::Failed(CoreError::ProviderError))?;
    decode_reference_image_payload(&value).map_err(ImageRequestFailure::Failed)
}

async fn generate_image_with_references(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
    references: &[ImageReference],
) -> Result<Vec<u8>, CoreError> {
    let fallback = || providers::generate_image(provider, secret, model_id, prompt, aspect_ratio);
    if references.is_empty() {
        return fallback().await;
    }
    match reference_image_request_plan(provider, model_id) {
        ImageReferencePlan::OpenAiEdits => {
            if !openai_edits_supported(model_id, aspect_ratio, references) {
                return fallback().await;
            }
            match openai_image_edits(provider, secret, model_id, prompt, aspect_ratio, references)
                .await
            {
                Ok(bytes) => Ok(bytes),
                Err(ImageRequestFailure::Unsupported) => fallback().await,
                Err(ImageRequestFailure::Failed(error)) => Err(error),
            }
        }
        ImageReferencePlan::GoogleInline => {
            match google_inline_image(provider, secret, model_id, prompt, aspect_ratio, references)
                .await
            {
                Ok(bytes) => Ok(bytes),
                Err(ImageRequestFailure::Unsupported) => fallback().await,
                Err(ImageRequestFailure::Failed(error)) => Err(error),
            }
        }
        ImageReferencePlan::TextOnly => fallback().await,
    }
}

fn message_text_parts(message: &ChatMessage) -> String {
    let mut text = String::new();
    for part in &message.parts {
        if let MessagePart::Text { text: part } = part {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(part);
        }
    }
    text
}

fn message_text(message: &ChatMessage) -> String {
    let mut text = String::new();
    for part in &message.parts {
        match part {
            MessagePart::Text { text: part } | MessagePart::Reasoning { text: part } => {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(part);
            }
            MessagePart::Tool { invocation } => {
                if !text.is_empty() {
                    text.push('\n');
                }
                text.push_str(&invocation.tool_name);
            }
            MessagePart::Image { alt, .. } => {
                if let Some(alt) = alt {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(alt);
                }
            }
        }
    }
    text
}

pub fn persona_text(
    config: &AppConfig,
    node: &ChatNodeData,
    request_persona_id: Option<&str>,
) -> Option<String> {
    let id = request_persona_id
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            node.extra
                .get("personaId")
                .and_then(|value| value.as_str())
                .filter(|id| !id.is_empty())
                .map(str::to_owned)
        })?;
    config
        .personas
        .iter()
        .find(|persona| persona.id == id)
        .map(|persona| persona.prompt.clone())
}

struct TurnCleanupGuard<'a> {
    state: &'a AppState,
    turn_id: String,
    armed: bool,
}

impl TurnCleanupGuard<'_> {
    fn arm<'a>(state: &'a AppState, turn_id: &str) -> TurnCleanupGuard<'a> {
        TurnCleanupGuard {
            state,
            turn_id: turn_id.to_owned(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TurnCleanupGuard<'_> {
    fn drop(&mut self) {
        self.state.approvals.cancel_turn(&self.turn_id);
        if self.armed {
            self.state.turns.remove(&self.turn_id);
            self.state.board_mcp.revoke_session(&self.turn_id);
        }
    }
}

pub async fn chat_stream(
    app: &AppHandle,
    state: &AppState,
    request: ChatStreamRequest,
    channel: Channel<StreamEvent>,
) -> Result<u32, CoreError> {
    branchspace_core::security::validate_entity_id(&request.board_id)?;
    branchspace_core::security::validate_entity_id(&request.node_id)?;
    let board = state.storage.load_board(&request.board_id).await?;
    state.forwarder.track(&request.board_id);
    let node = board
        .nodes
        .iter()
        .find(|node| node.id == request.node_id)
        .ok_or(CoreError::InvalidId)?;
    let NodeData::Chat(chat) = &node.data else {
        return Err(CoreError::InvalidId);
    };
    let turn_id = new_id();
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let notify = std::sync::Arc::new(Notify::new());
    state.turns.insert(
        turn_id.clone(),
        crate::state::TurnSlot {
            board_id: request.board_id.clone(),
            node_id: request.node_id.clone(),
            cancel: cancel_tx,
            notify: std::sync::Arc::clone(&notify),
        },
    );
    let mut cleanup = TurnCleanupGuard::arm(state, &turn_id);
    let mut watcher = cancel_rx.clone();
    let disabled_connectors: Vec<String> = chat
        .extra
        .get("disabledConnectors")
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let config = crate::state::load_public_config_for(state)?;
    let model = resolve_chat_model(chat, &request, &config);
    let mut files = HashMap::new();
    for context_node in &board.nodes {
        if let Ok(text) = state
            .storage
            .read_node_document_text(&board.id, &context_node.id)
        {
            files.insert(context_node.id.clone(), text);
        }
    }
    files.extend(crate::page_bridge::page_bodies(
        &board,
        state.storage.data_root(),
    ));
    let cli = cli_kind(&model.provider_id);
    let provider = provider_for_model(&config, &model.provider_id)?;
    let cli_source_ids = selected_attachment_node_ids(
        &board,
        &request.node_id,
        &request.text,
        request.context_mode,
    );
    let (cli_images, cli_extra_dirs, cli_skips, cli_pdf_notes) = if cli.is_some() {
        collect_cli_attachments(
            state,
            &board,
            &request.node_id,
            &cli_source_ids,
            request.context_mode,
            &files,
        )
        .await
    } else {
        (Vec::new(), Vec::new(), Vec::new(), Vec::new())
    };
    let collected_attachments = if cli.is_some() {
        let mut skipped = cli_attachment_skips(&board, &cli_source_ids).skipped;
        skipped.extend(cli_skips);
        CollectedAttachments {
            attachments: Vec::new(),
            skipped,
        }
    } else {
        let provider = provider.as_ref().ok_or(CoreError::ProviderError)?;
        collect_chat_attachments(
            state,
            &board,
            provider.kind,
            &model.model_id,
            &request.node_id,
            &selected_attachment_node_ids(
                &board,
                &request.node_id,
                &request.text,
                request.context_mode,
            ),
            request.context_mode,
        )
        .await
    };
    for (label, reason) in &collected_attachments.skipped {
        let _ = channel.send(StreamEvent::AttachmentSkipped {
            label: label.clone(),
            reason: reason.clone(),
        });
    }
    let attachments = collected_attachments.attachments;
    let mut messages = build_provider_messages_with_attachments(
        &board,
        &request.node_id,
        &request.text,
        request.context_mode,
        persona_text(&config, chat, request.persona_id.as_deref()).as_deref(),
        &files,
        request.tool_hints.as_ref(),
        &attachments,
    );
    if !cli_pdf_notes.is_empty() {
        if let Some(last) = messages.last_mut() {
            last.content.push_str("\n\n[Linked PDF files]\n");
            last.content.push_str(&cli_pdf_notes.join("\n"));
        }
    }
    let existing_assistant_id = chat
        .messages
        .last()
        .filter(|msg| msg.role == MessageRole::Assistant && msg.is_streaming)
        .map(|msg| msg.id.clone());
    let existing_user = chat
        .messages
        .iter()
        .rev()
        .find(|msg| msg.role == MessageRole::User && !msg.is_streaming);
    let user_already_staged =
        existing_user.is_some_and(|msg| message_text(msg).trim() == request.text.trim());
    let mut revision = request.base_revision;
    let parent_user_id = if user_already_staged {
        existing_user.map(|msg| msg.id.clone())
    } else {
        let user_message = ChatMessage {
            id: new_id(),
            role: MessageRole::User,
            parts: vec![MessagePart::Text {
                text: request.text.clone(),
            }],
            created_at: now_ms(),
            is_streaming: false,
            parent_message_id: None,
        };
        let uid = user_message.id.clone();
        revision = state
            .storage
            .patch_node_message_latest(
                &request.board_id,
                NodeMessagePatch {
                    node_id: request.node_id.clone(),
                    message: user_message,
                },
            )
            .await?;
        Some(uid)
    };
    let mut assistant = ChatMessage {
        id: existing_assistant_id.unwrap_or_else(new_id),
        role: MessageRole::Assistant,
        parts: Vec::new(),
        created_at: now_ms(),
        is_streaming: true,
        parent_message_id: parent_user_id,
    };
    let mut provider_finish = None;
    let result = if let Some(kind) = cli {
        run_cli_turn(
            state,
            &request,
            &model,
            &messages,
            cli_images,
            cli_extra_dirs,
            kind,
            &turn_id,
            cancel_rx,
            notify,
            chat.workspace_grant.as_ref(),
            &channel,
            &mut assistant,
            &mut revision,
            &mut watcher,
            &mut provider_finish,
        )
        .await
    } else {
        let provider = provider.as_ref().ok_or(CoreError::ProviderError)?;
        let secret = provider_secret(state, &provider.id)?;
        run_provider_turn(
            state,
            &request,
            provider,
            &secret,
            &model.model_id,
            &disabled_connectors,
            &messages,
            &turn_id,
            cancel_rx,
            notify,
            &channel,
            &mut assistant,
            &mut revision,
            &mut watcher,
            &mut provider_finish,
        )
        .await
    };
    assistant.is_streaming = false;
    let cancelled = *watcher.borrow();
    if cancelled && assistant.parts.is_empty() {
        assistant.parts.push(MessagePart::Text {
            text: "응답이 중지됨".to_owned(),
        });
    }
    state.approvals.cancel_turn(&turn_id);
    let committed = state
        .storage
        .commit_message_final_latest(&request.board_id, &request.node_id, assistant)
        .await;
    cleanup.disarm();
    state.turns.remove(&turn_id);
    state.board_mcp.revoke_session(&turn_id);
    if committed.is_ok() {
        state.sync.trigger_auto_push(
            app.clone(),
            Arc::clone(&state.storage),
            Arc::clone(&state.secrets),
            request.board_id.clone(),
        );
    }
    let committed_revision = match committed {
        Ok(revision) => revision,
        Err(error) => {
            let _ = channel.send(StreamEvent::Error {
                message: error.to_string(),
            });
            let _ = channel.send(StreamEvent::Done {
                finish_reason: Some("error".to_owned()),
            });
            return Err(error);
        }
    };
    let finish = terminal_finish_reason(cancelled, provider_finish.as_deref(), result.is_err());
    let _ = channel.send(StreamEvent::Done {
        finish_reason: Some(finish),
    });
    result?;
    Ok(committed_revision)
}

enum PumpEnd {
    Drained,
    ChannelClosed,
}

async fn await_cancelled_producer<T>(
    pump_res: Result<PumpEnd, CoreError>,
    cancel: impl FnOnce(),
    producer: tokio::task::JoinHandle<Result<T, CoreError>>,
) -> Result<Result<T, CoreError>, CoreError> {
    let cancel_first = match &pump_res {
        Err(_) | Ok(PumpEnd::ChannelClosed) => true,
        Ok(PumpEnd::Drained) => false,
    };
    if cancel_first {
        cancel();
    }
    let producer_res = producer.await;
    pump_res?;
    match producer_res {
        Ok(result) => Ok(result),
        Err(_) => Err(CoreError::ProcessError),
    }
}

const MAX_TOOL_ROUNDS: usize = 8;
const MAX_TOOL_CALLS_PER_TURN: usize = 24;
const MAX_TOOL_OUTPUT_BYTES: usize = 32 * 1024;
const TOOL_DENIED: &str = "Tool call denied by user";

struct McpSecretMaterial {
    env_json: String,
    header_json: String,
    secret_values: Vec<String>,
}

struct McpToolBinding {
    safe_name: String,
    server: McpServerConfig,
    original_name: String,
    env_json: String,
    def: ProviderToolDef,
}

struct McpTurnBindings {
    tools: Vec<McpToolBinding>,
    remotes: HashMap<String, RemoteMcp>,
    secret_values: Vec<String>,
}

struct ProviderToolTurn<'a> {
    provider: &'a ProviderConfig,
    secret: &'a str,
    model_id: &'a str,
    messages: &'a [ProviderMessage],
    bindings: &'a McpTurnBindings,
    approvals: &'a branchspace_core::approvals::ApprovalRegistry,
    pool: &'a StdioMcpPool,
    turn_id: &'a str,
    node_id: &'a str,
    board_id: &'a str,
}

#[allow(clippy::too_many_arguments)]
async fn run_provider_turn(
    state: &AppState,
    request: &ChatStreamRequest,
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    disabled_connectors: &[String],
    messages: &[ProviderMessage],
    turn_id: &str,
    cancel_rx: watch::Receiver<bool>,
    notify: std::sync::Arc<Notify>,
    channel: &Channel<StreamEvent>,
    assistant: &mut ChatMessage,
    revision: &mut u32,
    watcher: &mut watch::Receiver<bool>,
    provider_finish: &mut Option<String>,
) -> Result<(), CoreError> {
    let bindings = if request.chat_mode == ChatMode::Chat {
        empty_bindings()
    } else {
        discover_from_state(state, disabled_connectors).await
    };
    let (tx, rx) = mpsc::channel(64);
    let control = StreamControl {
        cancel: cancel_rx,
        notify,
        reasoning_effort: request.reasoning_effort,
    };
    let provider = provider.clone();
    let secret = secret.to_owned();
    let model_id = model_id.to_owned();
    let messages = messages.to_vec();
    let approvals = std::sync::Arc::clone(&state.approvals);
    let pool = std::sync::Arc::clone(&state.mcp_pool);
    let node_id = request.node_id.clone();
    let board_id = request.board_id.clone();
    let turn = turn_id.to_owned();
    let producer = tokio::spawn(async move {
        let turn_ctx = ProviderToolTurn {
            provider: &provider,
            secret: &secret,
            model_id: &model_id,
            messages: &messages,
            bindings: &bindings,
            approvals: approvals.as_ref(),
            pool: pool.as_ref(),
            turn_id: &turn,
            node_id: &node_id,
            board_id: &board_id,
        };
        drive_mcp_provider_turn(turn_ctx, tx, control).await
    });
    let pump_res = pump_events(
        state,
        request,
        rx,
        channel,
        assistant,
        revision,
        watcher,
        provider_finish,
    )
    .await;
    let produced =
        await_cancelled_producer(pump_res, || state.cancel_turn(turn_id), producer).await?;
    match produced {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = channel.send(StreamEvent::Error {
                message: error.to_string(),
            });
            Err(error)
        }
    }
}

async fn discover_from_state(state: &AppState, disabled_connectors: &[String]) -> McpTurnBindings {
    let servers = match state.storage.load_config() {
        Ok(mut config) => {
            config
                .mcp_servers
                .retain(|server| !disabled_connectors.iter().any(|id| id == &server.id));
            config.mcp_servers
        }
        Err(_) => return empty_bindings(),
    };
    discover_mcp_tools(&servers, state.mcp_pool.as_ref(), |server| {
        let env = secret_pairs(state, &mcp_env_account(&server.id));
        let headers = secret_pairs(state, &mcp_headers_account(&server.id));
        let mut secret_values = Vec::new();
        secret_values.extend(env.iter().map(|(_, value)| value.clone()));
        secret_values.extend(headers.iter().map(|(_, value)| value.clone()));
        McpSecretMaterial {
            env_json: pairs_json(&env),
            header_json: pairs_json(&headers),
            secret_values,
        }
    })
    .await
}

fn empty_bindings() -> McpTurnBindings {
    McpTurnBindings {
        tools: Vec::new(),
        remotes: HashMap::new(),
        secret_values: Vec::new(),
    }
}

async fn discover_mcp_tools(
    servers: &[McpServerConfig],
    pool: &StdioMcpPool,
    material: impl Fn(&McpServerConfig) -> McpSecretMaterial,
) -> McpTurnBindings {
    let mut prepared = Vec::new();
    for server in servers {
        if !server.enabled || mcp_client::validate_mcp_config(server).is_err() {
            continue;
        }
        let secrets = material(server);
        match server.transport {
            McpTransport::Stdio => {
                let listed = tokio::time::timeout(
                    mcp_client::MCP_CONNECT_TIMEOUT,
                    pool.list_tools(server, &secrets.env_json),
                )
                .await;
                let Ok(Ok(tools)) = listed else {
                    continue;
                };
                prepared.push((server.clone(), secrets, None, tools));
            }
            McpTransport::Http | McpTransport::Sse => {
                let connected = tokio::time::timeout(mcp_client::MCP_CONNECT_TIMEOUT, async {
                    let remote = mcp_client::connect_remote(server, &secrets.header_json).await?;
                    let tools =
                        tokio::time::timeout(mcp_client::MCP_CONNECT_TIMEOUT, remote.list_tools())
                            .await
                            .map_err(|_| CoreError::ProviderError)??;
                    Ok::<_, CoreError>((remote, tools))
                })
                .await;
                let Ok(Ok((remote, tools))) = connected else {
                    continue;
                };
                prepared.push((server.clone(), secrets, Some(remote), tools));
            }
        }
    }
    let pairs: Vec<(String, String)> = prepared
        .iter()
        .flat_map(|(server, _, _, tools)| {
            tools
                .iter()
                .map(|tool| (server.id.clone(), tool.name.clone()))
        })
        .collect();
    let names = providers::assign_mcp_tool_names(&pairs);
    let mut bindings = empty_bindings();
    let mut name_index = 0usize;
    for (server, secrets, remote, tools) in prepared {
        bindings
            .secret_values
            .extend(secrets.secret_values.iter().cloned());
        if let Some(remote) = remote {
            bindings.remotes.insert(server.id.clone(), remote);
        }
        for tool in tools {
            let Some(safe_name) = names.get(name_index).cloned() else {
                break;
            };
            name_index += 1;
            bindings.tools.push(McpToolBinding {
                safe_name: safe_name.clone(),
                server: server.clone(),
                original_name: tool.name,
                env_json: secrets.env_json.clone(),
                def: ProviderToolDef {
                    name: safe_name,
                    description: tool.description,
                    input_schema: tool.input_schema,
                },
            });
        }
    }
    bindings
}

async fn drive_mcp_provider_turn(
    turn: ProviderToolTurn<'_>,
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    if turn.bindings.tools.is_empty() {
        return providers::stream_chat(
            turn.provider,
            turn.secret,
            turn.model_id,
            turn.messages,
            events,
            control,
        )
        .await;
    }
    let defs: Vec<ProviderToolDef> = turn
        .bindings
        .tools
        .iter()
        .map(|tool| tool.def.clone())
        .collect();
    let mut items: Vec<ProviderChatItem> = turn
        .messages
        .iter()
        .map(|message| ProviderChatItem::Message {
            role: message.role.clone(),
            content: message.content.clone(),
            attachments: message.attachments.clone(),
        })
        .collect();
    let mut calls_used = 0usize;
    for round in 0..MAX_TOOL_ROUNDS {
        if cancelled(&control) {
            return Ok(());
        }
        let output = providers::stream_chat_with_tools(
            turn.provider,
            turn.secret,
            turn.model_id,
            &items,
            &defs,
            events.clone(),
            control.clone(),
            true,
            round,
        )
        .await?;
        if cancelled(&control) {
            return Ok(());
        }
        if output.tool_calls.is_empty() {
            return Ok(());
        }
        let mut results = Vec::new();
        for call in &output.tool_calls {
            if cancelled(&control) {
                return Ok(());
            }
            let executed = if calls_used >= MAX_TOOL_CALLS_PER_TURN {
                limit_result(call, &events).await
            } else {
                calls_used += 1;
                execute_tool_call(&turn, call, &events, &control).await
            };
            if executed.stop {
                return Ok(());
            }
            results.push(executed.item);
        }
        items.push(ProviderChatItem::AssistantCall {
            text: output.assistant_text,
            calls: output.tool_calls,
            thinking: output.thinking,
        });
        items.extend(results);
    }
    if !cancelled(&control) {
        let _ = events
            .send(StreamEvent::Done {
                finish_reason: Some("max_tool_rounds".to_owned()),
            })
            .await;
    }
    Ok(())
}

fn cancelled(control: &StreamControl) -> bool {
    *control.cancel.borrow()
}

async fn until_cancelled(control: &StreamControl) {
    if cancelled(control) {
        return;
    }
    let notified = control.notify.notified();
    tokio::pin!(notified);
    let mut cancel = control.cancel.clone();
    let mut watch_open = true;
    loop {
        tokio::select! {
            biased;
            _ = &mut notified => return,
            changed = cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *cancel.borrow() => return,
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *cancel.borrow() {
                            return;
                        }
                    }
                }
            }
        }
    }
}

struct ToolFollowUp {
    item: ProviderChatItem,
    stop: bool,
}

async fn execute_tool_call(
    turn: &ProviderToolTurn<'_>,
    call: &ProviderToolCall,
    events: &mpsc::Sender<StreamEvent>,
    control: &StreamControl,
) -> ToolFollowUp {
    let secrets = redact_list(turn);
    let binding = turn
        .bindings
        .tools
        .iter()
        .find(|tool| tool.safe_name == call.name);
    let Some(binding) = binding else {
        if !send_tool_start(events, call, &call.name).await {
            return stopped_follow_up(call);
        }
        return finish_follow_up(
            call,
            &json!({"error": "Unknown tool"}),
            true,
            false,
            events,
            &secrets,
        )
        .await;
    };
    let display = format!("{}/{}", binding.server.id, binding.original_name);
    if !send_tool_start(events, call, &display).await {
        return stopped_follow_up(call);
    }
    if cancelled(control) {
        return finish_follow_up(call, &denied_value(), true, true, events, &secrets).await;
    }
    let (approval, receiver) = turn.approvals.request_approval(
        turn.turn_id,
        &binding.server.id,
        &binding.original_name,
        call.arguments.clone(),
        Some(turn.node_id.to_owned()),
        Some(turn.board_id.to_owned()),
    );
    if events
        .send(StreamEvent::ApprovalRequest { approval })
        .await
        .is_err()
    {
        turn.approvals.cancel_turn(turn.turn_id);
        return stopped_follow_up(call);
    }
    let closed = events.closed();
    tokio::pin!(closed);
    let decision = tokio::select! {
        biased;
        _ = &mut closed => {
            turn.approvals.cancel_turn(turn.turn_id);
            return stopped_follow_up(call);
        }
        decision = wait_for_decision(receiver, control) => decision,
    };
    let accepted = matches!(
        decision,
        Some(ApprovalDecision::Accept | ApprovalDecision::AcceptForSession)
    );
    if cancelled(control) || !accepted {
        let stop = cancelled(control) || matches!(decision, None | Some(ApprovalDecision::Cancel));
        return finish_follow_up(call, &denied_value(), true, stop, events, &secrets).await;
    }
    if cancelled(control) {
        return finish_follow_up(call, &denied_value(), true, true, events, &secrets).await;
    }
    let invocation = async {
        match binding.server.transport {
            McpTransport::Stdio => {
                turn.pool
                    .call_tool(
                        &binding.server,
                        &binding.env_json,
                        &binding.original_name,
                        call.arguments.clone(),
                    )
                    .await
            }
            McpTransport::Http | McpTransport::Sse => {
                if let Some(remote) = turn.bindings.remotes.get(&binding.server.id) {
                    remote
                        .call_tool(&binding.original_name, call.arguments.clone())
                        .await
                } else {
                    Err(CoreError::ProviderError)
                }
            }
        }
    };
    tokio::pin!(invocation);
    let ran = tokio::select! {
        biased;
        _ = until_cancelled(control) => {
            return finish_follow_up(call, &denied_value(), true, true, events, &secrets).await;
        }
        result = &mut invocation => result,
    };
    match ran {
        Ok(value) => {
            let failed = value
                .get("isError")
                .and_then(|item| item.as_bool())
                .unwrap_or(false);
            finish_follow_up(call, &value, failed, false, events, &secrets).await
        }
        Err(_) => {
            finish_follow_up(
                call,
                &json!({"error": redact_text("Tool execution failed", &secrets)}),
                true,
                false,
                events,
                &secrets,
            )
            .await
        }
    }
}

async fn send_tool_start(
    events: &mpsc::Sender<StreamEvent>,
    call: &ProviderToolCall,
    display: &str,
) -> bool {
    events
        .send(StreamEvent::ToolCallStart {
            tool_call_id: call.id.clone(),
            tool_name: display.to_owned(),
            input: call.arguments.clone(),
        })
        .await
        .is_ok()
}

fn redact_list(turn: &ProviderToolTurn<'_>) -> Vec<String> {
    let mut secrets = turn.bindings.secret_values.clone();
    if !turn.secret.is_empty() {
        secrets.push(turn.secret.to_owned());
    }
    secrets
}

fn denied_value() -> Value {
    json!({"error": TOOL_DENIED})
}

async fn limit_result(call: &ProviderToolCall, events: &mpsc::Sender<StreamEvent>) -> ToolFollowUp {
    if !send_tool_start(events, call, &call.name).await {
        return stopped_follow_up(call);
    }
    finish_follow_up(
        call,
        &json!({"error": "Tool call limit reached"}),
        true,
        false,
        events,
        &[],
    )
    .await
}

fn stopped_follow_up(call: &ProviderToolCall) -> ToolFollowUp {
    ToolFollowUp {
        item: ProviderChatItem::ToolResult {
            id: call.id.clone(),
            name: call.name.clone(),
            content: serde_json::to_string(&denied_value()).unwrap_or_else(|_| "{}".to_owned()),
            is_error: true,
        },
        stop: true,
    }
}

async fn finish_follow_up(
    call: &ProviderToolCall,
    value: &Value,
    is_error: bool,
    stop: bool,
    events: &mpsc::Sender<StreamEvent>,
    secrets: &[String],
) -> ToolFollowUp {
    let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    let (output, content) = bounded_tool_output(value, &refs);
    if events
        .send(StreamEvent::ToolCallResult {
            tool_call_id: call.id.clone(),
            output,
        })
        .await
        .is_err()
    {
        return stopped_follow_up(call);
    }
    ToolFollowUp {
        item: ProviderChatItem::ToolResult {
            id: call.id.clone(),
            name: call.name.clone(),
            content,
            is_error,
        },
        stop,
    }
}

async fn wait_for_decision(
    receiver: oneshot::Receiver<ApprovalDecision>,
    control: &StreamControl,
) -> Option<ApprovalDecision> {
    let notified = control.notify.notified();
    tokio::pin!(notified);
    tokio::pin!(receiver);
    let mut cancel = control.cancel.clone();
    let mut watch_open = true;
    loop {
        if *cancel.borrow() {
            return None;
        }
        tokio::select! {
            biased;
            _ = &mut notified => return None,
            changed = cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *cancel.borrow() => return None,
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *cancel.borrow() {
                            return None;
                        }
                    }
                }
            }
            decision = &mut receiver => return decision.ok(),
        }
    }
}

fn bounded_tool_output(value: &Value, secrets: &[&str]) -> (Value, String) {
    let redacted = redact_json(value, secrets);
    let raw = serde_json::to_string(&redacted).unwrap_or_else(|_| "{}".to_owned());
    let bounded = truncate_tool_output(&raw);
    if bounded == raw {
        (redacted, raw)
    } else {
        (Value::String(bounded.clone()), bounded)
    }
}

fn redact_text(text: &str, secrets: &[String]) -> String {
    let refs: Vec<&str> = secrets.iter().map(String::as_str).collect();
    let kept = kept_secrets(&refs);
    branchspace_core::security::redact_secret(text, &kept)
}

fn kept_secrets<'a>(secrets: &[&'a str]) -> Vec<&'a str> {
    secrets
        .iter()
        .copied()
        .filter(|secret| secret.chars().count() >= 4)
        .collect()
}

fn redact_json(value: &Value, secrets: &[&str]) -> Value {
    let secrets = kept_secrets(secrets);
    match value {
        Value::String(text) => {
            Value::String(branchspace_core::security::redact_secret(text, &secrets))
        }
        Value::Array(items) => Value::Array(
            items
                .iter()
                .map(|item| redact_json(item, &secrets))
                .collect(),
        ),
        Value::Object(map) => {
            let mut next = serde_json::Map::new();
            for (key, item) in map {
                next.insert(key.clone(), redact_json(item, &secrets));
            }
            Value::Object(next)
        }
        other => other.clone(),
    }
}

fn truncate_tool_output(text: &str) -> String {
    const SUFFIX: &str = "\n...[truncated]";
    if text.len() <= MAX_TOOL_OUTPUT_BYTES {
        return text.to_owned();
    }
    let budget = MAX_TOOL_OUTPUT_BYTES.saturating_sub(SUFFIX.len());
    let mut end = budget.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = text[..end].to_owned();
    out.push_str(SUFFIX);
    out
}

fn pairs_json(pairs: &[(String, String)]) -> String {
    let map: serde_json::Map<String, Value> = pairs
        .iter()
        .map(|(key, value)| (key.clone(), Value::String(value.clone())))
        .collect();
    Value::Object(map).to_string()
}

#[allow(clippy::too_many_arguments)]
async fn run_cli_turn(
    state: &AppState,
    request: &ChatStreamRequest,
    model: &ModelConfig,
    messages: &[ProviderMessage],
    cli_attachments: Vec<CliAttachment>,
    cli_extra_dirs: Vec<PathBuf>,
    kind: CliAgentKind,
    turn_id: &str,
    cancel_rx: watch::Receiver<bool>,
    notify: std::sync::Arc<Notify>,
    workspace_grant: Option<&branchspace_core::models::FileGrantId>,
    channel: &Channel<StreamEvent>,
    assistant: &mut ChatMessage,
    revision: &mut u32,
    watcher: &mut watch::Receiver<bool>,
    provider_finish: &mut Option<String>,
) -> Result<(), CoreError> {
    let token = state.board_mcp.register_session(BoardSession {
        board_id: request.board_id.clone(),
        chat_node_id: request.node_id.clone(),
        turn_id: turn_id.to_owned(),
        chat_mode: request.chat_mode,
        allowed_tools: Vec::new(),
        subagent_depth: request.subagent_depth.unwrap_or(0).min(2),
        allow_permission_prompt: kind == CliAgentKind::ClaudeCode,
    });
    let board_mcp_url = format!("http://{}/mcp/board", state.board_mcp.addr());
    let workspace = resolve_workspace(
        &state.storage,
        &request.board_id,
        &request.node_id,
        workspace_grant,
    )?;
    let extra_mcp = prepared_mcp_servers(state);
    let prompt = messages
        .iter()
        .map(|message| format!("{}: {}", message.role, message.content))
        .collect::<Vec<_>>()
        .join("\n\n");
    let (tx, rx) = mpsc::channel(64);
    let run = CliRun {
        prompt,
        model_id: Some(model.model_id.clone()),
        board_mcp_url,
        board_mcp_token: token,
        turn_id: turn_id.to_owned(),
        events: tx,
        cancel: cancel_rx,
        cancel_notify: notify,
        binary: None,
        approvals: std::sync::Arc::clone(&state.approvals),
        mcp_config_dir: Some(state.storage.config_root().to_path_buf()),
        workspace_dir: Some(workspace),
        reaper: Some(state.reaper.clone()),
        board_id: Some(request.board_id.clone()),
        node_id: Some(request.node_id.clone()),
        extra_mcp,
        attachments: cli_attachments,
        extra_dirs: cli_extra_dirs,
        reader_only: false,
    };
    let cli_config = state.storage.load_config().ok();
    let claude_options = cli_config
        .as_ref()
        .and_then(|config| config.claude_code_options.clone());
    let codex_options = cli_config
        .as_ref()
        .and_then(|config| config.codex_options.clone());
    let producer = tokio::spawn(async move {
        match kind {
            CliAgentKind::ClaudeCode => match claude_options {
                Some(options) => run_claude_code_with_options(run, options).await,
                None => run_claude_code(run).await,
            },
            CliAgentKind::Codex => match codex_options {
                Some(options) => run_codex_app_server_with_options(run, options).await,
                None => run_codex_app_server(run).await,
            },
        }
    });
    let pump_res = pump_events(
        state,
        request,
        rx,
        channel,
        assistant,
        revision,
        watcher,
        provider_finish,
    )
    .await;
    let produced =
        await_cancelled_producer(pump_res, || state.cancel_turn(turn_id), producer).await?;
    match produced {
        Ok(()) => Ok(()),
        Err(error) => {
            let _ = channel.send(StreamEvent::Error {
                message: error.to_string(),
            });
            Err(error)
        }
    }
}

fn resolve_workspace(
    storage: &StorageManager,
    board_id: &str,
    node_id: &str,
    grant: Option<&branchspace_core::models::FileGrantId>,
) -> Result<std::path::PathBuf, CoreError> {
    storage.resolve_node_workspace(board_id, node_id, grant)
}

fn prepared_mcp_servers(state: &AppState) -> Vec<PreparedMcpServer> {
    let Ok(config) = state.storage.load_config() else {
        return Vec::new();
    };
    let mut prepared = Vec::new();
    for server in config
        .mcp_servers
        .into_iter()
        .filter(|server| server.enabled)
    {
        if branchspace_core::mcp_client::validate_mcp_config(&server).is_err() {
            continue;
        }
        prepared.push(PreparedMcpServer {
            id: server.id.clone(),
            transport: server.transport,
            command: server.command.clone(),
            args: server.args.clone(),
            url: server.url.clone(),
            env: secret_pairs(state, &mcp_env_account(&server.id)),
            headers: secret_pairs(state, &mcp_headers_account(&server.id)),
        });
    }
    prepared
}

fn secret_pairs(state: &AppState, account: &str) -> Vec<(String, String)> {
    let Ok(Some(secret)) = state.secrets.get(account) else {
        return Vec::new();
    };
    branchspace_core::mcp_client::parse_secret_map(secret.expose_secret()).unwrap_or_default()
}

pub async fn shutdown_mcp_pool(state: &AppState) {
    state.mcp_pool.shutdown_all().await;
}

#[allow(clippy::too_many_arguments)]
async fn pump_events(
    state: &AppState,
    request: &ChatStreamRequest,
    mut events: mpsc::Receiver<StreamEvent>,
    channel: &Channel<StreamEvent>,
    assistant: &mut ChatMessage,
    revision: &mut u32,
    watcher: &mut watch::Receiver<bool>,
    provider_finish: &mut Option<String>,
) -> Result<PumpEnd, CoreError> {
    let mut last_checkpoint = None;
    loop {
        tokio::select! {
            biased;
            changed = watcher.changed() => {
                if changed.is_err() || *watcher.borrow() {
                    break;
                }
            }
            event = events.recv() => {
                let Some(event) = event else { break; };
                if capture_provider_finish(provider_finish, &event) {
                    absorb(assistant, &event);
                    continue;
                }
                absorb(assistant, &event);
                if channel.send(event).is_err() {
                    return Ok(PumpEnd::ChannelClosed);
                }
                if checkpoint_due(last_checkpoint, Instant::now()) {
                    assistant.is_streaming = true;
                    let next = state.storage.patch_node_message_latest(
                        &request.board_id,
                        NodeMessagePatch {
                            node_id: request.node_id.clone(),
                            message: assistant.clone(),
                        },
                    ).await?;
                    *revision = next;
                    last_checkpoint = Some(Instant::now());
                }
            }
        }
    }
    Ok(PumpEnd::Drained)
}

fn capture_provider_finish(provider_finish: &mut Option<String>, event: &StreamEvent) -> bool {
    let StreamEvent::Done { finish_reason } = event else {
        return false;
    };
    if let Some(reason) = finish_reason
        .as_deref()
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
    {
        *provider_finish = Some(reason.to_owned());
    }
    true
}

fn terminal_finish_reason(cancelled: bool, provider_finish: Option<&str>, failed: bool) -> String {
    if cancelled {
        return "cancelled".to_owned();
    }
    if let Some(reason) = provider_finish
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
    {
        let normalized = reason.to_ascii_lowercase();
        return match normalized.as_str() {
            "stop" | "end_turn" | "completed" | "success" => "stop".to_owned(),
            _ => normalized,
        };
    }
    if failed {
        "error".to_owned()
    } else {
        "stop".to_owned()
    }
}

fn absorb(message: &mut ChatMessage, event: &StreamEvent) {
    match event {
        StreamEvent::TextDelta { text } => append_part(message, true, text),
        StreamEvent::ReasoningDelta { text } => append_part(message, false, text),
        StreamEvent::ToolCallStart {
            tool_call_id,
            tool_name,
            input,
        } => message.parts.push(MessagePart::Tool {
            invocation: ToolInvocationView {
                tool_call_id: tool_call_id.clone(),
                tool_name: tool_name.clone(),
                server_id: server_id_from_display(tool_name),
                input: input.clone(),
                output: None,
                status: ToolStatus::Running,
                input_sha256: None,
            },
        }),
        StreamEvent::Error {
            message: error_message,
        } => {
            append_part(message, true, &format!("오류: {error_message}"));
        }
        StreamEvent::ToolCallResult {
            tool_call_id,
            output,
        } => {
            for part in &mut message.parts {
                if let MessagePart::Tool { invocation } = part {
                    if invocation.tool_call_id == *tool_call_id {
                        invocation.status = if tool_output_failed(output) {
                            ToolStatus::Failed
                        } else {
                            ToolStatus::Succeeded
                        };
                        invocation.output = Some(output.clone());
                    }
                }
            }
        }
        _ => {}
    }
}

fn server_id_from_display(tool_name: &str) -> Option<String> {
    let (server, tool) = tool_name.split_once('/')?;
    if server.is_empty()
        || tool.is_empty()
        || !server
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        None
    } else {
        Some(server.to_owned())
    }
}

fn tool_output_failed(output: &Value) -> bool {
    output.get("error").is_some()
        || output.get("isError").and_then(|item| item.as_bool()) == Some(true)
}

fn append_part(message: &mut ChatMessage, text_part: bool, extra: &str) {
    let last_matches = match message.parts.last_mut() {
        Some(MessagePart::Text { text }) if text_part => Some(text),
        Some(MessagePart::Reasoning { text }) if !text_part => Some(text),
        _ => None,
    };
    if let Some(text) = last_matches {
        text.push_str(extra);
    } else if text_part {
        message.parts.push(MessagePart::Text {
            text: extra.to_owned(),
        });
    } else {
        message.parts.push(MessagePart::Reasoning {
            text: extra.to_owned(),
        });
    }
}

fn provider_secret(state: &AppState, provider_id: &str) -> Result<String, CoreError> {
    Ok(state
        .secrets
        .get(&provider_account(provider_id))?
        .map(|secret| secret.expose_secret().to_owned())
        .unwrap_or_default())
}

pub async fn edit_text_ai(
    state: &AppState,
    request: EditTextAiRequest,
    channel: Channel<StreamEvent>,
) -> Result<(), CoreError> {
    branchspace_core::security::validate_entity_id(&request.board_id)?;
    branchspace_core::security::validate_entity_id(&request.node_id)?;
    let board = state.storage.load_board(&request.board_id).await?;
    let node = board
        .nodes
        .iter()
        .find(|node| node.id == request.node_id)
        .ok_or(CoreError::InvalidId)?;
    let live_page = if matches!(node.data, NodeData::Page(_)) {
        crate::page_bridge::page_bodies(&board, state.storage.data_root()).remove(&node.id)
    } else {
        None
    };
    let node_excerpt = live_page.unwrap_or_else(|| node_excerpt(node));
    let config = crate::state::load_public_config_for(state)?;
    let model = config
        .default_chat_model
        .clone()
        .ok_or(CoreError::ProviderError)?;
    let provider = find_provider(&config, &model.provider_id)?;
    let secret = provider_secret(state, &provider.id)?;
    let instruction = match request.preset {
        Some(EditPreset::Shorten) => "Shorten the selection.",
        Some(EditPreset::Polish) => "Polish the selection.",
        Some(EditPreset::Refine) | None => "Revise the selection.",
    };
    let messages = vec![
        ProviderMessage {
            role: "system".to_owned(),
            content: format!(
                "{instruction}\nBoard {} node {}.\n{}\n{}",
                request.board_id, request.node_id, node_excerpt, request.instruction
            ),
            attachments: Vec::new(),
        },
        ProviderMessage {
            role: "user".to_owned(),
            content: request.selection,
            attachments: Vec::new(),
        },
    ];
    stream_to_channel(provider, &secret, &model.model_id, &messages, &channel).await?;
    let _ = channel.send(StreamEvent::Done {
        finish_reason: Some("stop".to_owned()),
    });
    Ok(())
}

pub async fn generate_title(
    state: &AppState,
    request: GenerateTitleRequest,
    channel: Channel<StreamEvent>,
) -> Result<u32, CoreError> {
    branchspace_core::security::validate_entity_id(&request.board_id)?;
    branchspace_core::security::validate_entity_id(&request.node_id)?;
    let config = crate::state::load_public_config_for(state)?;
    let model = resolve_title_model(
        state,
        &config,
        config.default_title_model.as_ref(),
        request.model.as_ref(),
    )
    .ok_or(CoreError::ProviderError)?;
    let provider = find_provider(&config, &model.provider_id)?;
    let secret = provider_secret(state, &provider.id)?;
    let messages = vec![ProviderMessage {
        role: "user".to_owned(),
        content: format!(
            "Write a short title with no punctuation for:\n{}",
            request.text
        ),
        attachments: Vec::new(),
    }];
    let (_text, _) =
        stream_to_channel(provider, &secret, &model.model_id, &messages, &channel).await?;
    let revision = state
        .storage
        .load_board(&request.board_id)
        .await
        .map(|document| document.revision)
        .unwrap_or(request.base_revision);
    let _ = channel.send(StreamEvent::Done {
        finish_reason: Some("stop".to_owned()),
    });
    Ok(revision)
}

pub async fn generate_image(
    state: &AppState,
    request: GenerateImageRequest,
    channel: Channel<StreamEvent>,
) -> Result<(), CoreError> {
    branchspace_core::security::validate_entity_id(&request.board_id)?;
    branchspace_core::security::validate_entity_id(&request.node_id)?;
    let (reference_prompt, references) = match state.storage.load_board(&request.board_id).await {
        Ok(document) => {
            let prompt = reference_image_prompt(&document, &request.node_id);
            let references = collect_connected_image_references(
                state,
                &request.board_id,
                &document,
                &request.node_id,
            )
            .await;
            (prompt, references)
        }
        Err(_) => (String::new(), Vec::new()),
    };
    let effective_prompt = if reference_prompt.is_empty() {
        request.prompt.clone()
    } else {
        format!("{}\n\n{}", request.prompt, reference_prompt)
    };
    let config = crate::state::load_public_config_for(state)?;
    let provider = find_provider(&config, &request.model.provider_id)?;
    let secret = provider_secret(state, &provider.id)?;
    let bytes = generate_image_with_references(
        &provider,
        &secret,
        &request.model.model_id,
        &effective_prompt,
        &request.aspect_ratio,
        &references,
    )
    .await?;
    let asset = state
        .storage
        .save_board_image_bytes(&request.board_id, &bytes, Some("png"))?;
    state.forwarder.track(&request.board_id);
    let mut saved = false;
    for _ in 0..4 {
        let mut document = state.storage.load_board(&request.board_id).await?;
        let revision = document.revision;
        if let Some(node) = document
            .nodes
            .iter_mut()
            .find(|node| node.id == request.node_id)
        {
            if let NodeData::Image(image) = &mut node.data {
                image.storage_name = Some(asset.storage_name.clone());
                image.generation = Some(ImageGenState {
                    prompt: request.prompt.clone(),
                    aspect_ratio: request.aspect_ratio.clone(),
                    status: ToolStatus::Succeeded,
                    provider_id: Some(provider.id.clone()),
                    model_id: Some(request.model.model_id.clone()),
                    storage_name: Some(asset.storage_name.clone()),
                });
            }
        }
        match state.storage.save_board(revision, document).await {
            Ok(_) => {
                saved = true;
                break;
            }
            Err(CoreError::RevisionConflict { .. }) => continue,
            Err(error) => return Err(error),
        }
    }
    if !saved {
        return Err(CoreError::RevisionConflict {
            expected: request.base_revision,
            actual: 0,
        });
    }
    let _ = state
        .storage
        .clear_processed_markdown(&request.board_id, &request.node_id);
    let _ = channel.send(StreamEvent::ImageGenerated {
        node_id: request.node_id,
        storage_name: asset.storage_name,
    });
    let _ = channel.send(StreamEvent::Done {
        finish_reason: Some("stop".to_owned()),
    });
    Ok(())
}

pub async fn transcribe_audio(
    state: &AppState,
    request: TranscribeAudioRequest,
    channel: Channel<StreamEvent>,
) -> Result<(), CoreError> {
    branchspace_core::security::validate_entity_id(&request.board_id)?;
    branchspace_core::security::validate_entity_id(&request.node_id)?;
    let config = crate::state::load_public_config_for(state)?;
    let provider = config
        .providers
        .iter()
        .find(|provider| {
            matches!(
                provider.kind,
                branchspace_core::models::ProviderKind::Groq
                    | branchspace_core::models::ProviderKind::OpenAi
            ) && provider.enabled
        })
        .cloned()
        .ok_or(CoreError::ProviderError)?;
    let secret = provider_secret(state, &provider.id)?;
    let (bytes, filename) = if let Some(grant) = &request.grant {
        let (bytes, name) = state.storage.read_file_grant_bytes(grant)?;
        (bytes, name)
    } else if let Some(encoded) = request.audio_base64.as_deref() {
        let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, encoded)
            .map_err(|_| CoreError::SerializationError)?;
        let filename = match request.mime_type.as_deref() {
            Some(mime) if mime.contains("wav") => "audio.wav",
            Some(mime) if mime.contains("mpeg") => "audio.mp3",
            _ => "audio.webm",
        };
        (bytes, filename.to_owned())
    } else {
        return Err(CoreError::InvalidId);
    };
    let text = providers::transcribe_audio(&provider, &secret, &bytes, &filename).await?;
    let _ = channel.send(StreamEvent::TextDelta { text });
    let _ = channel.send(StreamEvent::Done {
        finish_reason: Some("stop".to_owned()),
    });
    let _ = request.base_revision;
    Ok(())
}

fn node_excerpt(node: &branchspace_core::models::BoardNode) -> String {
    match &node.data {
        NodeData::Chat(chat) => chat
            .messages
            .iter()
            .rev()
            .find_map(|message| {
                let text = message_text(message);
                if text.is_empty() {
                    None
                } else {
                    Some(text)
                }
            })
            .unwrap_or_default(),
        NodeData::Note(note) => note.markdown.clone(),
        NodeData::Document(document) => document.text.clone().unwrap_or_default(),
        NodeData::Page(page) => page
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| page.page_id.clone()),
        _ => String::new(),
    }
}

fn provider_for_model(
    config: &AppConfig,
    provider_id: &str,
) -> Result<Option<ProviderConfig>, CoreError> {
    if cli_kind(provider_id).is_some() {
        return Ok(None);
    }
    config
        .providers
        .iter()
        .find(|provider| provider.id == provider_id)
        .cloned()
        .map(Some)
        .ok_or(CoreError::ProviderError)
}

fn provider_has_credential(state: &AppState, provider_id: &str) -> bool {
    state
        .secrets
        .get(&provider_account(provider_id))
        .ok()
        .flatten()
        .is_some_and(|secret| !secret.expose_secret().trim().is_empty())
}

fn resolve_title_model(
    state: &AppState,
    config: &AppConfig,
    default_title: Option<&ModelConfig>,
    requested: Option<&ModelConfig>,
) -> Option<ModelConfig> {
    for candidate in [default_title, requested].into_iter().flatten() {
        if find_provider(config, &candidate.provider_id).is_ok()
            && provider_has_credential(state, &candidate.provider_id)
        {
            return Some(candidate.clone());
        }
    }
    for provider in &config.providers {
        if provider.enabled && provider_has_credential(state, &provider.id) {
            if let Some(model_id) = providers::first_curated_model(provider.kind) {
                return Some(ModelConfig {
                    provider_id: provider.id.clone(),
                    model_id: model_id.to_owned(),
                    display_name: None,
                });
            }
        }
    }
    default_title.or(requested).cloned()
}

fn find_provider(config: &AppConfig, provider_id: &str) -> Result<ProviderConfig, CoreError> {
    config
        .providers
        .iter()
        .find(|provider| provider.id == provider_id)
        .cloned()
        .ok_or(CoreError::ProviderError)
}

async fn stream_to_channel(
    provider: ProviderConfig,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    channel: &Channel<StreamEvent>,
) -> Result<(String, ()), CoreError> {
    let (tx, mut rx) = mpsc::channel(32);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let control = StreamControl {
        cancel: cancel_rx,
        notify: std::sync::Arc::new(Notify::new()),
        reasoning_effort: None,
    };
    let secret_owned = secret.to_owned();
    let model_id = model_id.to_owned();
    let messages = messages.to_vec();
    let producer = tokio::spawn(async move {
        providers::stream_chat(&provider, &secret_owned, &model_id, &messages, tx, control).await
    });
    let mut text = String::new();
    while let Some(event) = rx.recv().await {
        if let StreamEvent::TextDelta { text: delta } = &event {
            text.push_str(delta);
        }
        if channel.send(event).is_err() {
            break;
        }
    }
    producer.await.map_err(|_| CoreError::ProcessError)??;
    Ok((text, ()))
}

pub fn checkpoint_due(last: Option<Instant>, now: Instant) -> bool {
    streaming_checkpoint_due(last, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    use branchspace_core::approvals::ApprovalRegistry;
    use branchspace_core::mcp_client::StdioMcpPool;
    use branchspace_core::models::{
        ApprovalDecision, BoardDocument, BoardEdge, BoardNode, ChatMessage, ContextMode,
        DocumentMeta, DocumentNodeData, ImageNodeData, McpServerConfig, McpTransport, MessagePart,
        MessageRole, NodePosition, NodeType, NoteNodeData, NoteSize, ProviderConfig, ProviderKind,
        ReasoningEffort, StreamEvent, ToolStatus, ViewMode, Viewport,
    };
    use branchspace_core::providers::{ProviderMessage, StreamControl};
    use serde_json::{json, Value};
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};
    use tokio::sync::{mpsc, watch, Notify};

    fn node(id: &str, data: NodeData) -> BoardNode {
        BoardNode {
            id: id.to_owned(),
            node_type: match &data {
                NodeData::Chat(_) => NodeType::Chat,
                NodeData::Note(_) => NodeType::Note,
                _ => NodeType::Note,
            },
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data,
        }
    }

    fn chat_node(id: &str) -> BoardNode {
        node(
            id,
            NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: ContextMode::Smart,
                messages: Vec::new(),
                is_streaming: false,
                title: None,
                provider_id: Some("anthropic".to_owned()),
                model_id: Some("claude-sonnet-4-5".to_owned()),
                reasoning_effort: None,
                branch_from_message_id: None,
                prior_mode: None,
                mode_switched: None,
                workspace_grant: None,
                extra: serde_json::Map::new(),
            }),
        )
    }

    fn chat_image_node(id: &str, mode: ContextMode, storage_name: &str) -> BoardNode {
        node(
            id,
            NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: mode,
                messages: vec![ChatMessage {
                    id: format!("{id}-m1"),
                    role: MessageRole::User,
                    parts: vec![MessagePart::Image {
                        storage_name: storage_name.to_owned(),
                        alt: Some(format!("{id} image")),
                    }],
                    created_at: 1,
                    is_streaming: false,
                    parent_message_id: None,
                }],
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
            }),
        )
    }

    fn note_node(id: &str, markdown: &str) -> BoardNode {
        node(
            id,
            NodeData::Note(NoteNodeData {
                font_size: None,
                markdown: markdown.to_owned(),
                size: NoteSize::Portrait,
                version: 1,
                extra: serde_json::Map::new(),
            }),
        )
    }

    fn board() -> BoardDocument {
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
            nodes: vec![
                note_node("note-a", "ancestor note"),
                note_node("note-c", "mentioned note"),
                chat_node("chat"),
            ],
            edges: vec![BoardEdge {
                id: "edge".to_owned(),
                source: "note-a".to_owned(),
                target: "chat".to_owned(),
                source_handle: None,
                target_handle: None,
                label: None,
            }],
        }
    }

    fn request() -> ChatStreamRequest {
        ChatStreamRequest {
            board_id: "board".to_owned(),
            node_id: "chat".to_owned(),
            text: "Hello [@Mention](node://note-c)".to_owned(),
            model: ModelConfig {
                provider_id: "openai".to_owned(),
                model_id: "gpt-5.1".to_owned(),
                display_name: None,
            },
            chat_mode: ChatMode::Chat,
            context_mode: ContextMode::Smart,
            base_revision: 1,
            reasoning_effort: Some(ReasoningEffort::Medium),
            persona_id: None,
            subagent_depth: None,
            tool_hints: None,
        }
    }

    struct InlineAssetReader;

    impl ChatAssetReader for &InlineAssetReader {
        async fn read_chat_asset(
            &self,
            _board_id: &str,
            _folder: &str,
            _storage_name: &str,
            _max_bytes: usize,
        ) -> AssetRead {
            AssetRead::Ok(b"asset".to_vec())
        }
    }

    struct InlineCliAssetReader;

    impl CliAssetReader for &InlineCliAssetReader {
        fn load_cli_image(
            &self,
            _board_id: &str,
            _folder: &str,
            storage_name: &str,
        ) -> impl Future<Output = Option<(Vec<u8>, String, PathBuf)>> + Send {
            let path = PathBuf::from(format!("/tmp/{storage_name}"));
            async move { Some((b"image".to_vec(), "image/png".to_owned(), path)) }
        }

        fn resolve_cli_asset_path(
            &self,
            _board_id: &str,
            _folder: &str,
            storage_name: &str,
        ) -> Option<PathBuf> {
            Some(PathBuf::from(format!("/tmp/{storage_name}")))
        }
    }

    #[test]
    fn isolated_cli_embedded_images_skip_ancestor_chats() {
        let document = BoardDocument {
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
            nodes: vec![
                chat_image_node("parent", ContextMode::Smart, "parent.png"),
                chat_image_node("target", ContextMode::Isolated, "target.png"),
            ],
            edges: vec![BoardEdge {
                id: "edge".to_owned(),
                source: "parent".to_owned(),
                target: "target".to_owned(),
                source_handle: None,
                target_handle: None,
                label: None,
            }],
        };
        let isolated = embedded_chat_image_sources(&document, "target", ContextMode::Isolated);
        assert_eq!(
            isolated,
            vec![("target.png".to_owned(), "target image".to_owned())]
        );
        let smart = embedded_chat_image_sources(&document, "target", ContextMode::Smart);
        assert_eq!(
            smart
                .iter()
                .map(|(storage_name, _)| storage_name.as_str())
                .collect::<Vec<_>>(),
            vec!["target.png", "parent.png"]
        );
    }

    #[tokio::test]
    async fn cli_pdf_note_survives_more_than_four_images() {
        let mut document = board();
        document.nodes.clear();
        for index in 0..6 {
            document.nodes.push(node(
                &format!("image-{index}"),
                NodeData::Image(ImageNodeData {
                    alt: Some(format!("Image {index}")),
                    storage_name: Some(format!("image-{index}.png")),
                    generation: None,
                    extra: serde_json::Map::new(),
                }),
            ));
        }
        document.nodes.push(node(
            "pdf-note",
            NodeData::Document(DocumentNodeData {
                font_size: None,
                meta: DocumentMeta {
                    display_name: "Brief.pdf".to_owned(),
                    mime: Some("application/pdf".to_owned()),
                    extension: Some("pdf".to_owned()),
                    storage_name: Some("brief.pdf".to_owned()),
                    byte_len: Some(5),
                },
                spreadsheet: None,
                text: None,
                extra: serde_json::Map::new(),
            }),
        ));
        let mut source_ids: Vec<String> = (0..6).map(|index| format!("image-{index}")).collect();
        source_ids.push("pdf-note".to_owned());
        let reader = InlineCliAssetReader;
        let (images, _dirs, skipped, pdf_notes) = collect_cli_attachments(
            &reader,
            &document,
            "chat",
            &source_ids,
            ContextMode::Smart,
            &HashMap::new(),
        )
        .await;
        assert_eq!(images.len(), CLI_ATTACHMENT_MAX_IMAGES);
        assert_eq!(pdf_notes.len(), 1);
        assert!(pdf_notes[0].contains("/tmp/brief.pdf"));
        assert_eq!(
            skipped
                .iter()
                .filter(|(_, reason)| reason.contains("over the 4-image CLI limit"))
                .count(),
            2
        );
    }

    #[tokio::test]
    async fn cli_linked_image_and_pdf_beat_full_embedded_image_chat() {
        let mut document = board();
        document.nodes.clear();
        let embedded_parts = (0..4)
            .map(|index| MessagePart::Image {
                storage_name: format!("embedded-{index}.png"),
                alt: Some(format!("embedded {index}")),
            })
            .collect::<Vec<_>>();
        document.nodes.push(node(
            "chat",
            NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: ContextMode::Smart,
                messages: vec![ChatMessage {
                    id: "chat-m1".to_owned(),
                    role: MessageRole::User,
                    parts: embedded_parts,
                    created_at: 1,
                    is_streaming: false,
                    parent_message_id: None,
                }],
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
            }),
        ));
        document.nodes.push(node(
            "linked-image",
            NodeData::Image(ImageNodeData {
                alt: Some("Linked".to_owned()),
                storage_name: Some("linked-new.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        document.nodes.push(node(
            "linked-pdf",
            NodeData::Document(DocumentNodeData {
                font_size: None,
                meta: DocumentMeta {
                    display_name: "Linked.pdf".to_owned(),
                    mime: Some("application/pdf".to_owned()),
                    extension: Some("pdf".to_owned()),
                    storage_name: Some("linked.pdf".to_owned()),
                    byte_len: Some(5),
                },
                spreadsheet: None,
                text: None,
                extra: serde_json::Map::new(),
            }),
        ));
        let reader = InlineCliAssetReader;
        let (images, _dirs, _skipped, pdf_notes) = collect_cli_attachments(
            &reader,
            &document,
            "chat",
            &["linked-image".to_owned(), "linked-pdf".to_owned()],
            ContextMode::Smart,
            &HashMap::new(),
        )
        .await;
        assert_eq!(images.len(), CLI_ATTACHMENT_MAX_IMAGES);
        assert!(
            images[0].local_path.ends_with("linked-new.png"),
            "newly linked image must be included before old embedded images"
        );
        assert_eq!(
            images
                .iter()
                .filter(|att| att.local_path.ends_with("linked-new.png"))
                .count(),
            1
        );
        assert_eq!(pdf_notes.len(), 1);
        assert!(pdf_notes[0].contains("linked.pdf"));
    }

    #[test]
    fn cli_attachment_skips_reports_connected_image_and_pdf_nodes() {
        let mut document = board();
        document.nodes.push(node(
            "image",
            NodeData::Image(ImageNodeData {
                alt: Some("Diagram".to_owned()),
                storage_name: Some("diagram.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        document.nodes.push(node(
            "pdf",
            NodeData::Document(DocumentNodeData {
                font_size: None,
                meta: DocumentMeta {
                    display_name: "Brief.pdf".to_owned(),
                    mime: Some("application/pdf".to_owned()),
                    extension: Some("pdf".to_owned()),
                    storage_name: Some("brief.pdf".to_owned()),
                    byte_len: Some(5),
                },
                spreadsheet: None,
                text: None,
                extra: serde_json::Map::new(),
            }),
        ));
        // Images/PDFs with stored files are now delivered via CliAttachment;
        // only empty-storage nodes are reported as skips.
        for provider_id in ["claude-code", "codex"] {
            assert!(cli_kind(provider_id).is_some());
            let skipped = cli_attachment_skips(&document, &["image".to_owned(), "pdf".to_owned()]);
            assert!(skipped.skipped.is_empty());
            assert!(skipped.attachments.is_empty());
        }
    }

    #[tokio::test]
    async fn collect_chat_attachments_reports_text_model_skips() {
        let reader = InlineAssetReader;
        let mut document = board();
        document.nodes.push(node(
            "image",
            NodeData::Image(ImageNodeData {
                alt: Some("Diagram".to_owned()),
                storage_name: Some("diagram.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        document.nodes.push(node(
            "pdf",
            NodeData::Document(DocumentNodeData {
                font_size: None,
                meta: DocumentMeta {
                    display_name: "Brief.pdf".to_owned(),
                    mime: Some("application/pdf".to_owned()),
                    extension: Some("pdf".to_owned()),
                    storage_name: Some("brief.pdf".to_owned()),
                    byte_len: Some(5),
                },
                spreadsheet: None,
                text: None,
                extra: serde_json::Map::new(),
            }),
        ));
        let collected = collect_chat_attachments(
            &reader,
            &document,
            ProviderKind::Groq,
            "llama-3.3-70b-versatile",
            "chat",
            &["image".to_owned(), "pdf".to_owned()],
            ContextMode::Smart,
        )
        .await;
        assert!(collected.attachments.is_empty());
        assert_eq!(
            collected.skipped,
            vec![
                (
                    "Diagram".to_owned(),
                    "Image not sent: llama-3.3-70b-versatile does not support image input."
                        .to_owned()
                ),
                (
                    "Brief.pdf".to_owned(),
                    "PDF binary not sent: llama-3.3-70b-versatile does not support native PDF attachments (extracted text context used if available).".to_owned()
                ),
            ]
        );
    }

    #[tokio::test]
    async fn collect_chat_attachments_records_vision_skips_for_text_only_models() {
        let reader = InlineAssetReader;
        let cases = [
            (ProviderKind::OpenAi, "o1-preview", false),
            (ProviderKind::Custom, "gemma3-1b", false),
            (
                ProviderKind::Groq,
                "meta-llama/llama-4-scout-17b-16e-instruct",
                true,
            ),
            (ProviderKind::Custom, "grok-4.7", true),
        ];
        for (kind, model_id, allow_image) in cases {
            let mut document = board();
            document.nodes.push(node(
                "image",
                NodeData::Image(ImageNodeData {
                    alt: Some("Diagram".to_owned()),
                    storage_name: Some("diagram.png".to_owned()),
                    generation: None,
                    extra: serde_json::Map::new(),
                }),
            ));
            let collected = collect_chat_attachments(
                &reader,
                &document,
                kind,
                model_id,
                "chat",
                &["image".to_owned()],
                ContextMode::Smart,
            )
            .await;
            let recorded: Vec<StreamEvent> = collected
                .skipped
                .iter()
                .map(|(label, reason)| StreamEvent::AttachmentSkipped {
                    label: label.clone(),
                    reason: reason.clone(),
                })
                .collect();
            if allow_image {
                assert!(
                    collected.attachments.len() == 1 && recorded.is_empty(),
                    "{model_id} should keep the image attachment"
                );
                continue;
            }
            assert!(collected.attachments.is_empty(), "{model_id}");
            assert_eq!(
                recorded,
                vec![StreamEvent::AttachmentSkipped {
                    label: "Diagram".to_owned(),
                    reason: format!("Image not sent: {model_id} does not support image input."),
                }]
            );
        }
    }

    struct FailingAssetReader;

    impl ChatAssetReader for &FailingAssetReader {
        async fn read_chat_asset(
            &self,
            _board_id: &str,
            _folder: &str,
            _storage_name: &str,
            _max_bytes: usize,
        ) -> AssetRead {
            AssetRead::IoError
        }
    }

    #[tokio::test]
    async fn collect_chat_attachments_reports_unsupported_and_unreadable_images() {
        let reader = FailingAssetReader;
        let mut document = board();
        document.nodes.push(node(
            "unknown-image",
            NodeData::Image(ImageNodeData {
                alt: Some("Unknown".to_owned()),
                storage_name: Some("diagram.heic".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        document.nodes.push(node(
            "unreadable-image",
            NodeData::Image(ImageNodeData {
                alt: Some("Unreadable".to_owned()),
                storage_name: Some("diagram.png".to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        let collected = collect_chat_attachments(
            &reader,
            &document,
            ProviderKind::OpenAi,
            "gpt-4o",
            "chat",
            &["unknown-image".to_owned(), "unreadable-image".to_owned()],
            ContextMode::Smart,
        )
        .await;
        assert!(collected.attachments.is_empty());
        assert_eq!(
            collected.skipped,
            vec![
                ("Unknown".to_owned(), "unsupported image format".to_owned()),
                (
                    "Unreadable".to_owned(),
                    "attachment file could not be read".to_owned()
                ),
            ]
        );
    }

    #[tokio::test]
    async fn linked_pdf_and_image_are_included_ahead_of_embedded_history() {
        let mut chat = chat_node("chat");
        if let NodeData::Chat(data) = &mut chat.data {
            data.messages = (0..4)
                .map(|index| ChatMessage {
                    id: format!("old-{index}"),
                    role: MessageRole::User,
                    parts: vec![MessagePart::Image {
                        storage_name: format!("old-{index}.png"),
                        alt: Some(format!("Old {index}")),
                    }],
                    created_at: 1,
                    is_streaming: false,
                    parent_message_id: None,
                })
                .collect();
        }
        let document = BoardDocument {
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
            nodes: vec![
                chat,
                node(
                    "linked-image",
                    NodeData::Image(ImageNodeData {
                        alt: Some("Linked image".to_owned()),
                        storage_name: Some("linked.png".to_owned()),
                        generation: None,
                        extra: serde_json::Map::new(),
                    }),
                ),
                node(
                    "linked-pdf",
                    NodeData::Document(DocumentNodeData {
                        font_size: None,
                        meta: DocumentMeta {
                            display_name: "Brief.pdf".to_owned(),
                            mime: Some("application/pdf".to_owned()),
                            extension: Some("pdf".to_owned()),
                            storage_name: Some("brief.pdf".to_owned()),
                            byte_len: Some(5),
                        },
                        spreadsheet: None,
                        text: None,
                        extra: serde_json::Map::new(),
                    }),
                ),
            ],
            edges: Vec::new(),
        };
        let reader = InlineAssetReader;
        let collected = collect_chat_attachments(
            &reader,
            &document,
            ProviderKind::OpenAi,
            "gpt-4o",
            "chat",
            &["linked-pdf".to_owned(), "linked-image".to_owned()],
            ContextMode::Smart,
        )
        .await;
        let labels: Vec<&str> = collected
            .attachments
            .iter()
            .map(|attachment| attachment.label.as_str())
            .collect();
        assert_eq!(labels, vec!["Brief.pdf", "Linked image", "Old 3", "Old 2"]);
        assert!(!labels.contains(&"Old 0"));
    }

    #[tokio::test]
    async fn chat_attachments_include_target_and_smart_ancestor_embedded_images() {
        let reader = InlineAssetReader;
        let document = BoardDocument {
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
            nodes: vec![
                chat_image_node("parent", ContextMode::Smart, "parent.png"),
                chat_image_node("target", ContextMode::Smart, "target.png"),
            ],
            edges: vec![BoardEdge {
                id: "edge".to_owned(),
                source: "parent".to_owned(),
                target: "target".to_owned(),
                source_handle: None,
                target_handle: None,
                label: None,
            }],
        };
        let smart = collect_chat_attachments(
            &reader,
            &document,
            ProviderKind::OpenAi,
            "gpt-4o",
            "target",
            &[],
            ContextMode::Smart,
        )
        .await;
        assert_eq!(smart.attachments.len(), 2);
        assert_eq!(smart.attachments[0].label, "target image");
        assert_eq!(smart.attachments[1].label, "parent image");
        let isolated = collect_chat_attachments(
            &reader,
            &document,
            ProviderKind::OpenAi,
            "gpt-4o",
            "target",
            &[],
            ContextMode::Isolated,
        )
        .await;
        assert_eq!(isolated.attachments.len(), 1);
        assert_eq!(isolated.attachments[0].label, "target image");
    }

    #[test]
    fn pump_preserves_length_and_max_tool_rounds_in_terminal_done() {
        for reason in ["length", "max_tokens", "max_tool_rounds"] {
            let mut captured = None;
            let incoming = StreamEvent::Done {
                finish_reason: Some(reason.to_owned()),
            };
            assert!(super::capture_provider_finish(&mut captured, &incoming));
            let emitted = StreamEvent::Done {
                finish_reason: Some(super::terminal_finish_reason(
                    false,
                    captured.as_deref(),
                    false,
                )),
            };
            assert!(matches!(
                emitted,
                StreamEvent::Done { finish_reason: Some(ref actual) } if actual == reason
            ));
            assert!(!matches!(
                emitted,
                StreamEvent::Done { finish_reason: Some(ref actual) } if actual == "stop"
            ));
        }
        let cancelled = StreamEvent::Done {
            finish_reason: Some(super::terminal_finish_reason(true, Some("length"), false)),
        };
        assert!(matches!(
            cancelled,
            StreamEvent::Done { finish_reason: Some(reason) } if reason == "cancelled"
        ));
    }

    #[test]
    fn reference_prompt_excludes_inline_image_data() {
        let data_url = "data:image/png;base64,AAECAw==";
        let mut document = board();
        document.edges.clear();
        document.nodes.push(node(
            "image",
            NodeData::Image(ImageNodeData {
                alt: None,
                storage_name: Some(data_url.to_owned()),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        ));
        document.edges.push(BoardEdge {
            id: "edge".to_owned(),
            source: "image".to_owned(),
            target: "chat".to_owned(),
            source_handle: None,
            target_handle: None,
            label: None,
        });
        let prompt = reference_image_prompt(&document, "chat");
        assert!(prompt.contains("connected image"));
        assert!(!prompt.contains("data:image/"));
        assert!(!prompt.contains("base64"));
    }

    #[test]
    fn image_reference_plan_matches_provider_capabilities() {
        let openai = ProviderConfig {
            id: "openai".to_owned(),
            kind: ProviderKind::OpenAi,
            display_name: "OpenAI".to_owned(),
            enabled: true,
            base_url: None,
            wire_protocol: None,
        };
        let google = ProviderConfig {
            id: "google".to_owned(),
            kind: ProviderKind::Google,
            display_name: "Google".to_owned(),
            enabled: true,
            base_url: None,
            wire_protocol: None,
        };
        assert_eq!(
            reference_image_request_plan(&openai, "gpt-image-1"),
            ImageReferencePlan::OpenAiEdits
        );
        assert_eq!(
            reference_image_request_plan(&openai, "chatgpt-image-latest"),
            ImageReferencePlan::OpenAiEdits
        );
        assert_eq!(
            reference_image_request_plan(&openai, "dall-e-3"),
            ImageReferencePlan::TextOnly
        );
        assert_eq!(
            reference_image_request_plan(&google, "gemini-2.5-flash-image"),
            ImageReferencePlan::GoogleInline
        );
        assert_eq!(
            reference_image_request_plan(&google, "imagen-4.0-generate-001"),
            ImageReferencePlan::TextOnly
        );
    }

    #[test]
    fn openai_edits_body_carries_real_image_bytes() {
        let reference = ImageReference {
            mime_type: "image/png".to_owned(),
            bytes: vec![0x89, b'P', b'N', b'G', 1, 2, 3],
        };
        let body = build_openai_edits_body(
            "boundary",
            "gpt-image-1",
            "make it blue",
            "1:1",
            &[reference],
        );
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("name=\"image[]\"; filename=\"reference-0.png\""));
        assert!(text.contains("Content-Type: image/png"));
        assert!(body
            .windows(7)
            .any(|window| window == [0x89, b'P', b'N', b'G', 1, 2, 3]));
        assert!(!text.contains("data:image/"));
        assert!(!text.contains("response_format"));
    }

    #[test]
    fn dall_e_2_edits_are_text_only_without_one_square_png() {
        let png = ImageReference {
            mime_type: "image/png".to_owned(),
            bytes: vec![0x89, b'P', b'N', b'G'],
        };
        let gif = ImageReference {
            mime_type: "image/gif".to_owned(),
            bytes: vec![b'G', b'I', b'F'],
        };
        assert!(openai_edits_supported(
            "dall-e-2",
            "1:1",
            std::slice::from_ref(&png)
        ));
        assert!(!openai_edits_supported(
            "dall-e-2",
            "16:9",
            std::slice::from_ref(&png)
        ));
        assert!(!openai_edits_supported(
            "dall-e-2",
            "1:1",
            &[png.clone(), png.clone()]
        ));
        assert!(!openai_edits_supported("dall-e-2", "1:1", &[gif]));
    }

    #[test]
    fn google_image_payload_reads_parts_after_text() {
        let payload = json!({
            "candidates": [{
                "content": {
                    "parts": [
                        {"text": "here is the image"},
                        {"inlineData": {"mimeType": "image/png", "data": "aGVsbG8="}}
                    ]
                }
            }]
        });
        assert_eq!(
            decode_reference_image_payload(&payload).unwrap(),
            b"hello".to_vec()
        );
    }

    #[test]
    fn dag_context_includes_ancestors_mentions_and_persona() {
        let document = board();
        let smart = build_provider_messages(
            &document,
            "chat",
            "Hello [@Mention](node://note-c)",
            ContextMode::Smart,
            Some("Be concise."),
            &HashMap::new(),
            None,
        );
        let system = &smart[0].content;
        assert!(system.contains("Be concise."));
        assert!(system.contains("note-a"));
        assert!(system.contains("note-c"));
        assert!(system.contains("ancestor note"));
        let isolated = build_provider_messages(
            &document,
            "chat",
            "Hello [@Mention](node://note-c)",
            ContextMode::Isolated,
            None,
            &HashMap::new(),
            None,
        );
        let isolated_system = &isolated[0].content;
        assert!(!isolated_system.contains("note-a"));
        assert!(isolated_system.contains("note-c"));
    }

    fn chain_chat(id: &str, mode: ContextMode, title: &str, body: &str) -> BoardNode {
        node(
            id,
            NodeData::Chat(ChatNodeData {
                font_size: None,
                chat_mode: ChatMode::Chat,
                context_mode: mode,
                messages: vec![ChatMessage {
                    id: format!("{id}-m1"),
                    role: MessageRole::User,
                    parts: vec![MessagePart::Text {
                        text: body.to_owned(),
                    }],
                    created_at: 1,
                    is_streaming: false,
                    parent_message_id: None,
                }],
                is_streaming: false,
                title: Some(title.to_owned()),
                provider_id: None,
                model_id: None,
                reasoning_effort: None,
                branch_from_message_id: None,
                prior_mode: None,
                mode_switched: None,
                workspace_grant: None,
                extra: serde_json::Map::new(),
            }),
        )
    }

    fn chain_edge(id: &str, source: &str, target: &str) -> BoardEdge {
        BoardEdge {
            id: id.to_owned(),
            source: source.to_owned(),
            target: target.to_owned(),
            source_handle: None,
            target_handle: None,
            label: None,
        }
    }

    fn chain_board(b_mode: ContextMode) -> BoardDocument {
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
            nodes: vec![
                chain_chat("a", ContextMode::Smart, "Alpha", "alpha-body"),
                chain_chat("b", b_mode, "Beta", "beta-body"),
                chain_chat("c", ContextMode::Smart, "Gamma", "gamma-body"),
            ],
            edges: vec![chain_edge("e1", "a", "b"), chain_edge("e2", "b", "c")],
        }
    }

    #[test]
    fn multi_hop_chat_history_propagates_in_order() {
        let document = chain_board(ContextMode::Smart);
        assert_eq!(
            ancestor_ids(&document, "c"),
            vec!["a".to_owned(), "b".to_owned()]
        );
        let hops: HashMap<String, usize> = ancestor_hops(&document, "c").into_iter().collect();
        assert_eq!(hops.get("a"), Some(&2));
        assert_eq!(hops.get("b"), Some(&1));
        let messages = build_provider_messages(
            &document,
            "c",
            "go",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        let system = &messages[0].content;
        assert!(system.contains("alpha-body"));
        assert!(system.contains("beta-body"));
        let pos_a = system.find("alpha-body").unwrap();
        let pos_b = system.find("beta-body").unwrap();
        assert!(pos_a < pos_b);
        assert!(system.contains("hop=\"1\""));
        assert!(system.contains("hop=\"2\""));
    }

    #[test]
    fn isolated_boundary_stops_grandparent_but_keeps_isolated_node() {
        let document = chain_board(ContextMode::Isolated);
        assert_eq!(ancestor_ids(&document, "c"), vec!["b".to_owned()]);
        let messages = build_provider_messages(
            &document,
            "c",
            "go",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        let system = &messages[0].content;
        assert!(system.contains("beta-body"));
        assert!(!system.contains("alpha-body"));
    }

    #[test]
    fn branch_dedup_excludes_direct_parent_chat_but_keeps_ancestors_and_files() {
        let mut document = BoardDocument {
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
            nodes: vec![
                chain_chat("g", ContextMode::Smart, "Grand", "grand-body"),
                chain_chat("p", ContextMode::Smart, "Parent", "parent-body-copied"),
                chain_chat("q", ContextMode::Smart, "Other parent", "other-parent-body"),
                note_node("pdf-note", "pdf extracted text here"),
            ],
            edges: vec![chain_edge("e1", "g", "p")],
        };
        let mut child = chain_chat("c", ContextMode::Smart, "Child", "child-body");
        if let NodeData::Chat(chat) = &mut child.data {
            chat.branch_from_message_id = Some("p-m1".to_owned());
            // A real branch copies the branch point into its own history.
            chat.messages.insert(
                0,
                ChatMessage {
                    id: "p-m1".to_owned(),
                    role: MessageRole::User,
                    parts: vec![MessagePart::Text {
                        text: "parent-body-copied".to_owned(),
                    }],
                    created_at: 1,
                    is_streaming: false,
                    parent_message_id: None,
                },
            );
        }
        document.nodes.push(child);
        document.nodes.push(note_node("side", "sidecar note"));
        document.edges.push(chain_edge("e2", "p", "c"));
        document.edges.push(chain_edge("e3", "side", "c"));
        document.edges.push(chain_edge("e4", "pdf-note", "c"));
        document.edges.push(chain_edge("e5", "q", "c"));
        let messages = build_provider_messages(
            &document,
            "c",
            "go",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        let system = &messages[0].content;
        assert!(
            !system.contains("parent-body-copied"),
            "direct parent chat must be deduped"
        );
        assert!(
            system.contains("other-parent-body"),
            "linked non-branch parent chat must stay"
        );
        assert!(system.contains("grand-body"), "2-hop ancestor must stay");
        assert!(
            system.contains("sidecar note"),
            "non-chat linked node must stay"
        );
        assert!(system.contains("pdf extracted text here") || system.contains("pdf-note"));

        let mentioned = build_provider_messages(
            &document,
            "c",
            "go [@Parent](node://p)",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        assert!(
            mentioned[0].content.contains("parent-body-copied"),
            "explicitly mentioned parent must never be branch-deduped"
        );
    }

    #[test]
    fn preset_branch_child_without_copied_messages_keeps_parent_context() {
        let document = BoardDocument {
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
            nodes: vec![
                chain_chat(
                    "p",
                    ContextMode::Smart,
                    "Advisor parent",
                    "advisor-parent-body",
                ),
                node(
                    "preset",
                    NodeData::Chat(ChatNodeData {
                        font_size: None,
                        chat_mode: ChatMode::Chat,
                        context_mode: ContextMode::Smart,
                        messages: vec![ChatMessage {
                            id: "preset-m1".to_owned(),
                            role: MessageRole::User,
                            parts: vec![MessagePart::Text {
                                text: "preset prompt".to_owned(),
                            }],
                            created_at: 1,
                            is_streaming: false,
                            parent_message_id: None,
                        }],
                        is_streaming: false,
                        title: Some("Advisor".to_owned()),
                        provider_id: None,
                        model_id: None,
                        reasoning_effort: None,
                        branch_from_message_id: Some("p-m1".to_owned()),
                        prior_mode: None,
                        mode_switched: None,
                        workspace_grant: None,
                        extra: serde_json::Map::new(),
                    }),
                ),
            ],
            edges: vec![chain_edge("edge", "p", "preset")],
        };
        let messages = build_provider_messages(
            &document,
            "preset",
            "advise me",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        assert!(
            messages[0].content.contains("advisor-parent-body"),
            "preset child that did not copy messages must still receive parent context"
        );
    }

    #[test]
    fn tool_hints_inject_preferences_into_the_system_prompt() {
        let document = board();
        let hints = ChatToolHints {
            web_search: true,
            image_gen: true,
            code_exec: true,
        };
        let messages = build_provider_messages(
            &document,
            "chat",
            "What changed today?",
            ContextMode::Isolated,
            None,
            &HashMap::new(),
            Some(&hints),
        );
        let system = &messages[0].content;
        assert!(system.contains("[Active Tool Preferences]"));
        assert!(system.contains("web_search"));
        assert!(system.contains("image_gen"));
        assert!(system.contains("code_exec"));
        let prompt = messages
            .iter()
            .map(|message| format!("{}: {}", message.role, message.content))
            .collect::<Vec<_>>()
            .join("\n\n");
        assert!(prompt.contains("[Active Tool Preferences]"));
        assert!(prompt.contains("time-sensitive"));
        let quiet = build_provider_messages(
            &document,
            "chat",
            "What changed today?",
            ContextMode::Isolated,
            None,
            &HashMap::new(),
            Some(&ChatToolHints::default()),
        );
        assert!(!quiet[0].content.contains("[Active Tool Preferences]"));
    }

    #[test]
    fn resolve_model_prefers_node_then_request() {
        let document = board();
        let NodeData::Chat(chat) = &document.nodes[2].data else {
            panic!("chat");
        };
        let config = AppConfig {
            theme: branchspace_core::models::ThemeMode::System,
            navigation: branchspace_core::models::NavigationSettings {
                gesture_preset: branchspace_core::models::GesturePreset::Trackpad,
                pinch_zoom_sensitivity: 8,
            },
            edge_style: branchspace_core::models::EdgeStyle::Default,
            ui_sounds: false,
            record_history: true,
            global_shortcut: "Alt+/".to_owned(),
            providers: Vec::new(),
            provider_summaries: Vec::new(),
            personas: Vec::new(),
            mcp_servers: Vec::new(),
            skills: Vec::new(),
            cli_agents: Vec::new(),
            default_chat_model: Some(ModelConfig {
                provider_id: "google".to_owned(),
                model_id: "gemini-2.5-flash".to_owned(),
                display_name: None,
            }),
            default_title_model: None,
            default_orchestrator_model: None,
            claude_code_options: None,
            codex_options: None,
        };
        let resolved = resolve_chat_model(chat, &request(), &config);
        assert_eq!(resolved.provider_id, "anthropic");
        assert_eq!(resolved.model_id, "claude-sonnet-4-5");
        let mut unpinned = chat.clone();
        unpinned.provider_id = None;
        unpinned.model_id = None;
        let resolved = resolve_chat_model(&unpinned, &request(), &config);
        assert_eq!(resolved.provider_id, "openai");
    }

    #[test]
    fn cli_providers_do_not_require_a_configured_provider() {
        let config = AppConfig {
            theme: branchspace_core::models::ThemeMode::System,
            navigation: branchspace_core::models::NavigationSettings {
                gesture_preset: branchspace_core::models::GesturePreset::Trackpad,
                pinch_zoom_sensitivity: 8,
            },
            edge_style: branchspace_core::models::EdgeStyle::Default,
            ui_sounds: false,
            record_history: true,
            global_shortcut: "Alt+/".to_owned(),
            providers: Vec::new(),
            provider_summaries: Vec::new(),
            personas: Vec::new(),
            mcp_servers: Vec::new(),
            skills: Vec::new(),
            cli_agents: Vec::new(),
            default_chat_model: None,
            default_title_model: None,
            default_orchestrator_model: None,
            claude_code_options: None,
            codex_options: None,
        };
        assert!(provider_for_model(&config, "claude-code")
            .unwrap()
            .is_none());
        assert!(provider_for_model(&config, "codex").unwrap().is_none());
        assert!(matches!(
            provider_for_model(&config, "anthropic"),
            Err(CoreError::ProviderError)
        ));
    }

    #[test]
    fn checkpoints_are_due_every_two_seconds() {
        let now = Instant::now();
        assert!(checkpoint_due(None, now));
        assert!(!checkpoint_due(Some(now), now));
        let earlier = now.checked_sub(Duration::from_secs(2)).unwrap_or(now);
        assert!(checkpoint_due(Some(earlier), Instant::now()));
    }

    #[test]
    fn active_turn_cancel_orders_approvals_before_signal_and_revoke() {
        let approvals = ApprovalRegistry::new();
        let (_request, _receiver) = approvals.request_approval(
            "turn-1",
            "branchspace_board",
            "board_patch_note",
            json!({ "markdown": "x" }),
            Some("node".to_owned()),
            Some("board".to_owned()),
        );
        assert_eq!(approvals.list_pending().len(), 1);
        let order = std::cell::RefCell::new(Vec::new());
        crate::state::ordered_cancel(
            &approvals,
            "turn-1",
            || {
                assert!(approvals.list_pending().is_empty());
                order.borrow_mut().push("signal");
            },
            || order.borrow_mut().push("revoke"),
        );
        assert_eq!(order.borrow().as_slice(), ["signal", "revoke"]);
    }

    #[tokio::test]
    async fn pump_error_cancels_turn_and_awaits_producer() {
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
        let producer = tokio::spawn(async move {
            gate_rx.await.map_err(|_| CoreError::ProcessError)?;
            Ok::<(), CoreError>(())
        });
        let flag = std::sync::Arc::clone(&cancelled);
        let task = tokio::spawn(async move {
            super::await_cancelled_producer(
                Err(CoreError::IoError),
                move || {
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = gate_tx.send(());
                },
                producer,
            )
            .await
        });
        let result = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("producer was awaited")
            .expect("join");
        assert!(matches!(result, Err(CoreError::IoError)));
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[tokio::test]
    async fn channel_close_cancels_before_the_producer_is_awaited() {
        let cancelled = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (gate_tx, gate_rx) = tokio::sync::oneshot::channel::<()>();
        let producer = tokio::spawn(async move {
            gate_rx.await.map_err(|_| CoreError::ProcessError)?;
            Ok::<(), CoreError>(())
        });
        let flag = std::sync::Arc::clone(&cancelled);
        let task = tokio::spawn(async move {
            super::await_cancelled_producer(
                Ok(super::PumpEnd::ChannelClosed),
                move || {
                    flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    let _ = gate_tx.send(());
                },
                producer,
            )
            .await
        });
        let result = tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("channel close did not hang")
            .expect("join");
        assert!(result.is_ok());
        assert!(cancelled.load(std::sync::atomic::Ordering::SeqCst));
    }

    #[test]
    fn answer_text_after_a_tool_stays_below_distinct_round_chips() {
        let mut message = ChatMessage {
            id: "m".into(),
            role: MessageRole::Assistant,
            parts: Vec::new(),
            created_at: 1,
            is_streaming: true,
            parent_message_id: None,
        };
        absorb(
            &mut message,
            &StreamEvent::TextDelta {
                text: "Before".into(),
            },
        );
        for (id, output) in [("gemini_call_r1_0", "one"), ("gemini_call_r2_0", "two")] {
            absorb(
                &mut message,
                &StreamEvent::ToolCallStart {
                    tool_call_id: id.into(),
                    tool_name: "echo/ping".into(),
                    input: json!({}),
                },
            );
            absorb(
                &mut message,
                &StreamEvent::ToolCallResult {
                    tool_call_id: id.into(),
                    output: json!({"text": output}),
                },
            );
        }
        absorb(
            &mut message,
            &StreamEvent::TextDelta {
                text: "After".into(),
            },
        );
        assert!(matches!(&message.parts[0], MessagePart::Text { text } if text == "Before"));
        let MessagePart::Tool { invocation } = &message.parts[1] else {
            panic!("round 1 chip");
        };
        assert_eq!(invocation.tool_call_id, "gemini_call_r1_0");
        assert_eq!(
            invocation
                .output
                .as_ref()
                .and_then(|value| value.get("text")),
            Some(&json!("one"))
        );
        let MessagePart::Tool { invocation } = &message.parts[2] else {
            panic!("round 2 chip");
        };
        assert_eq!(invocation.tool_call_id, "gemini_call_r2_0");
        assert_eq!(
            invocation
                .output
                .as_ref()
                .and_then(|value| value.get("text")),
            Some(&json!("two"))
        );
        assert!(matches!(&message.parts[3], MessagePart::Text { text } if text == "After"));
        let redacted = super::redact_json(
            &json!({"DEBUG": "1", "note": "token secret-value"}),
            &["1", "secret-value"],
        );
        assert_eq!(redacted["DEBUG"], json!("1"));
        assert_eq!(
            redacted.get("DEBUG").and_then(|value| value.as_str()),
            Some("1")
        );
        assert_eq!(redacted["note"], json!("token [REDACTED]"));
    }

    #[tokio::test]
    async fn dropping_the_event_receiver_cancels_a_pending_approval() {
        let dir = std::env::temp_dir().join(format!("branchspace-drop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("dir");
        let server = McpServerConfig {
            id: "echo".into(),
            name: "echo".into(),
            transport: McpTransport::Stdio,
            enabled: true,
            args: vec!["-e".into(), mcp_rpc_node_script()],
            command: Some("node".into()),
            url: None,
        };
        let pool = StdioMcpPool::new();
        let bindings = super::discover_mcp_tools(std::slice::from_ref(&server), &pool, |_| {
            super::McpSecretMaterial {
                env_json: "{}".into(),
                header_json: "{}".into(),
                secret_values: Vec::new(),
            }
        })
        .await;
        assert_eq!(bindings.tools.len(), 1);
        let safe = bindings.tools[0].safe_name.clone();
        let queue = Arc::new(Mutex::new(VecDeque::from([tool_sse(
            ProviderKind::OpenAi,
            &safe,
        )])));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let port = serve_sse(queue, bodies).await;
        let provider =
            provider_config(ProviderKind::OpenAi, &format!("http://127.0.0.1:{port}/v1"));
        let messages = vec![ProviderMessage {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let approvals = ApprovalRegistry::new();
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let control = StreamControl {
            cancel: cancel_rx,
            notify: Arc::new(Notify::new()),
            reasoning_effort: None,
        };
        let (tx, rx) = mpsc::channel(8);
        let turn = super::ProviderToolTurn {
            provider: &provider,
            secret: "sk-test",
            model_id: "gpt-4o",
            messages: &messages,
            bindings: &bindings,
            approvals: &approvals,
            pool: &pool,
            turn_id: "turn",
            node_id: "node",
            board_id: "board",
        };
        let drive = super::drive_mcp_provider_turn(turn, tx, control);
        tokio::pin!(drive);
        let pending = async {
            loop {
                if !approvals.list_pending().is_empty() {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::select! {
            result = &mut drive => result.expect("drive finished before approval"),
            _ = pending => {
                drop(rx);
                tokio::time::timeout(Duration::from_secs(2), &mut drive)
                    .await
                    .expect("dropped receiver hung")
                    .expect("drive");
            }
        }
        assert!(approvals.list_pending().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn tool_events_keep_server_id_and_failed_outputs_stay_safe() {
        let mut message = ChatMessage {
            id: "m".into(),
            role: MessageRole::Assistant,
            parts: Vec::new(),
            created_at: 1,
            is_streaming: true,
            parent_message_id: None,
        };
        absorb(
            &mut message,
            &StreamEvent::ToolCallStart {
                tool_call_id: "call_1".into(),
                tool_name: "echo/ping".into(),
                input: json!({"q": 1}),
            },
        );
        let MessagePart::Tool { invocation } = &message.parts[0] else {
            panic!("tool part");
        };
        assert_eq!(invocation.server_id.as_deref(), Some("echo"));
        assert_eq!(invocation.status, ToolStatus::Running);
        absorb(
            &mut message,
            &StreamEvent::ToolCallResult {
                tool_call_id: "call_1".into(),
                output: json!({"error": "Tool call denied by user"}),
            },
        );
        let MessagePart::Tool { invocation } = &message.parts[0] else {
            panic!("tool part");
        };
        assert_eq!(invocation.server_id.as_deref(), Some("echo"));
        assert_eq!(invocation.status, ToolStatus::Failed);
        absorb(
            &mut message,
            &StreamEvent::ToolCallResult {
                tool_call_id: "missing".into(),
                output: Value::Null,
            },
        );
        assert_eq!(message.parts.len(), 1);
        let huge = "é".repeat(20_000);
        let truncated = super::truncate_tool_output(&huge);
        assert!(truncated.len() <= super::MAX_TOOL_OUTPUT_BYTES);
        assert!(truncated.ends_with("\n...[truncated]"));
        assert!(truncated.is_char_boundary(truncated.len()));
    }

    #[tokio::test]
    async fn provider_turn_runs_stdio_tool_after_approval() {
        let outcome = run_scripted_turn(TurnCase::Accept, ProviderKind::OpenAi).await;
        assert!(outcome.events.iter().any(|event| matches!(
            event,
            StreamEvent::ToolCallStart { tool_name, .. } if tool_name == "echo/ping"
        )));
        assert!(outcome
            .events
            .iter()
            .any(|event| matches!(event, StreamEvent::ApprovalRequest { .. })));
        assert!(outcome.events.iter().any(|event| {
            matches!(event, StreamEvent::ToolCallResult { output, .. } if !output.to_string().contains("mcp-env-secret-value"))
        }));
        assert!(outcome.events.iter().any(
            |event| matches!(event, StreamEvent::TextDelta { text } if text == "Final answer")
        ));
        assert_eq!(
            outcome
                .events
                .iter()
                .filter(|event| matches!(event, StreamEvent::Done { .. }))
                .count(),
            1
        );
        assert!(outcome.bodies[1].contains("[REDACTED]"));
        assert!(!outcome.bodies[1].contains("mcp-env-secret-value"));
        assert!(outcome.log.contains("tools/call"));
        assert!(outcome.bodies[0].contains("\"tools\""));
    }

    #[tokio::test]
    async fn anthropic_and_google_turns_execute_approved_tools() {
        let anthropic = run_scripted_turn(TurnCase::Accept, ProviderKind::Anthropic).await;
        assert!(anthropic.bodies[1].contains("tool_result"));
        assert!(anthropic.bodies[1].contains("[REDACTED]"));
        assert!(anthropic.log.contains("tools/call"));
        assert!(anthropic.events.iter().any(
            |event| matches!(event, StreamEvent::TextDelta { text } if text == "Final answer")
        ));
        let google = run_scripted_turn(TurnCase::Accept, ProviderKind::Google).await;
        assert!(google.bodies[1].contains("functionResponse"));
        assert!(google.bodies[1].contains("[REDACTED]"));
        assert_eq!(
            google
                .events
                .iter()
                .filter(|event| matches!(event, StreamEvent::Done { .. }))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn denied_tool_is_not_executed_and_model_finishes() {
        let outcome = run_scripted_turn(TurnCase::Deny, ProviderKind::OpenAi).await;
        assert!(!outcome.log.contains("tools/call"));
        assert!(outcome.bodies[1].contains("Tool call denied by user"));
        assert!(outcome.events.iter().any(
            |event| matches!(event, StreamEvent::TextDelta { text } if text == "Final answer")
        ));
    }

    #[tokio::test]
    async fn cancel_during_approval_returns_without_tool_execution() {
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            run_scripted_turn(TurnCase::CancelApproval, ProviderKind::OpenAi),
        )
        .await
        .expect("cancel did not hang");
        assert!(!outcome.log.contains("tools/call"));
        assert!(outcome.bodies.len() <= 1);
    }

    #[tokio::test]
    async fn cancel_between_rounds_stops_before_the_next_request() {
        let outcome = tokio::time::timeout(
            Duration::from_secs(5),
            run_scripted_turn(TurnCase::CancelAfterTool, ProviderKind::OpenAi),
        )
        .await
        .expect("between-round cancel did not hang");
        assert_eq!(outcome.bodies.len(), 1);
        assert!(outcome.log.contains("tools/call"));
    }

    #[tokio::test]
    async fn tool_round_cap_stops_a_loop() {
        let outcome = tokio::time::timeout(
            Duration::from_secs(8),
            run_scripted_turn(TurnCase::AlwaysTools, ProviderKind::OpenAi),
        )
        .await
        .expect("round cap did not hang");
        assert_eq!(outcome.bodies.len(), super::MAX_TOOL_ROUNDS);
        assert_eq!(
            outcome
                .events
                .iter()
                .filter(|event| matches!(event, StreamEvent::Done { finish_reason: Some(reason) } if reason == "max_tool_rounds"))
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn unreachable_mcp_falls_back_to_plain_chat() {
        let queue = Arc::new(Mutex::new(VecDeque::from([plain_sse(
            ProviderKind::OpenAi,
        )])));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let port = serve_sse(queue, bodies.clone()).await;
        let pool = StdioMcpPool::new();
        let broken = McpServerConfig {
            id: "down".into(),
            name: "down".into(),
            transport: McpTransport::Stdio,
            enabled: true,
            args: Vec::new(),
            command: Some("/bin/false".into()),
            url: None,
        };
        let disabled = McpServerConfig {
            id: "off".into(),
            name: "off".into(),
            transport: McpTransport::Stdio,
            enabled: false,
            args: vec!["-c".into(), "true".into()],
            command: Some("/bin/bash".into()),
            url: None,
        };
        let bindings =
            super::discover_mcp_tools(&[broken, disabled], &pool, |_| super::McpSecretMaterial {
                env_json: "{}".into(),
                header_json: "{}".into(),
                secret_values: Vec::new(),
            })
            .await;
        assert!(bindings.tools.is_empty());
        let (tx, rx) = mpsc::channel(16);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let control = StreamControl {
            cancel: cancel_rx,
            notify: Arc::new(Notify::new()),
            reasoning_effort: None,
        };
        let provider =
            provider_config(ProviderKind::OpenAi, &format!("http://127.0.0.1:{port}/v1"));
        let messages = vec![ProviderMessage {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let approvals = ApprovalRegistry::new();
        let turn = super::ProviderToolTurn {
            provider: &provider,
            secret: "sk-test",
            model_id: "gpt-4o",
            messages: &messages,
            bindings: &bindings,
            approvals: &approvals,
            pool: &pool,
            turn_id: "turn",
            node_id: "node",
            board_id: "board",
        };
        super::drive_mcp_provider_turn(turn, tx, control)
            .await
            .expect("plain turn");
        let mut events = Vec::new();
        let mut rx = rx;
        while let Some(event) = rx.recv().await {
            events.push(event);
        }
        assert!(events.iter().any(
            |event| matches!(event, StreamEvent::TextDelta { text } if text == "Final answer")
        ));
        let saved = bodies.lock().expect("bodies");
        assert!(!saved[0].contains("\"tools\""));
    }

    #[derive(Clone, Copy)]
    enum TurnCase {
        Accept,
        Deny,
        CancelApproval,
        CancelAfterTool,
        AlwaysTools,
    }

    struct TurnOutcome {
        events: Vec<StreamEvent>,
        bodies: Vec<String>,
        log: String,
    }

    async fn run_scripted_turn(case: TurnCase, kind: ProviderKind) -> TurnOutcome {
        let dir = std::env::temp_dir().join(format!("branchspace-mcp-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).expect("dir");
        let log_path = dir.join("mcp.log");
        let hold_path = dir.join("hold");
        if matches!(case, TurnCase::CancelAfterTool) {
            std::fs::write(&hold_path, b"1").expect("hold");
        }
        let mut env = serde_json::Map::new();
        env.insert(
            "MCP_LOG".into(),
            Value::String(log_path.to_string_lossy().to_string()),
        );
        env.insert(
            "MCP_TEST_SECRET".into(),
            Value::String("mcp-env-secret-value".into()),
        );
        if matches!(case, TurnCase::CancelAfterTool) {
            env.insert(
                "MCP_HOLD".into(),
                Value::String(hold_path.to_string_lossy().to_string()),
            );
        }
        let server = McpServerConfig {
            id: "echo".into(),
            name: "echo".into(),
            transport: McpTransport::Stdio,
            enabled: true,
            args: vec!["-e".into(), mcp_rpc_node_script()],
            command: Some("node".into()),
            url: None,
        };
        let pool = StdioMcpPool::new();
        let env_json = Value::Object(env).to_string();
        let bindings = super::discover_mcp_tools(std::slice::from_ref(&server), &pool, |_| {
            super::McpSecretMaterial {
                env_json: env_json.clone(),
                header_json: "{}".into(),
                secret_values: vec!["mcp-env-secret-value".into()],
            }
        })
        .await;
        assert_eq!(bindings.tools.len(), 1);
        let safe = bindings.tools[0].safe_name.clone();
        let tool_payload = tool_sse(kind, &safe);
        let final_payload = plain_sse(kind);
        let queued = match case {
            TurnCase::AlwaysTools => vec![tool_payload; super::MAX_TOOL_ROUNDS + 1],
            _ => vec![tool_payload, final_payload],
        };
        let queue = Arc::new(Mutex::new(VecDeque::from(queued)));
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let port = serve_sse(queue, bodies.clone()).await;
        let base = match kind {
            ProviderKind::Anthropic | ProviderKind::Google => format!("http://127.0.0.1:{port}"),
            _ => format!("http://127.0.0.1:{port}/v1"),
        };
        let provider = provider_config(kind, &base);
        let messages = vec![ProviderMessage {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let approvals = ApprovalRegistry::new();
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let notify = Arc::new(Notify::new());
        let control = StreamControl {
            cancel: cancel_rx,
            notify: Arc::clone(&notify),
            reasoning_effort: None,
        };
        let (tx, rx) = mpsc::channel(64);
        let collector = tokio::spawn(async move {
            let mut events = Vec::new();
            let mut rx = rx;
            while let Some(event) = rx.recv().await {
                events.push(event);
            }
            events
        });
        let turn = super::ProviderToolTurn {
            provider: &provider,
            secret: "sk-provider-secret-value",
            model_id: "model",
            messages: &messages,
            bindings: &bindings,
            approvals: &approvals,
            pool: &pool,
            turn_id: "turn",
            node_id: "node",
            board_id: "board",
        };
        let drive = super::drive_mcp_provider_turn(turn, tx, control);
        tokio::pin!(drive);
        let decision = match case {
            TurnCase::Deny => ApprovalDecision::Decline,
            _ => ApprovalDecision::Accept,
        };
        tokio::select! {
            result = &mut drive => result.expect("drive"),
            _ = watch_case(&approvals, decision, &cancel_tx, &notify, &hold_path, &log_path, &case) => {
                drive.await.expect("drive")
            }
        };
        let events = collector.await.expect("events");
        let saved = bodies.lock().expect("bodies").clone();
        let log = std::fs::read_to_string(&log_path).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        TurnOutcome {
            events,
            bodies: saved,
            log,
        }
    }

    async fn watch_case(
        approvals: &ApprovalRegistry,
        decision: ApprovalDecision,
        cancel_tx: &watch::Sender<bool>,
        notify: &Arc<Notify>,
        hold_path: &std::path::Path,
        log_path: &std::path::Path,
        case: &TurnCase,
    ) {
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            if Instant::now() > deadline {
                return;
            }
            match case {
                TurnCase::CancelApproval => {
                    if !approvals.list_pending().is_empty() {
                        let _ = cancel_tx.send(true);
                        notify.notify_waiters();
                        return;
                    }
                }
                TurnCase::CancelAfterTool => {
                    for entry in approvals.list_pending() {
                        let _ = approvals.resolve(
                            &entry.request.approval_id,
                            ApprovalDecision::Accept,
                            &entry.request.input_sha256,
                        );
                    }
                    if std::fs::read_to_string(log_path)
                        .unwrap_or_default()
                        .contains("tools/call")
                    {
                        let _ = cancel_tx.send(true);
                        notify.notify_waiters();
                        let _ = std::fs::remove_file(hold_path);
                        return;
                    }
                }
                TurnCase::AlwaysTools | TurnCase::Accept | TurnCase::Deny => {
                    for entry in approvals.list_pending() {
                        let _ = approvals.resolve(
                            &entry.request.approval_id,
                            decision,
                            &entry.request.input_sha256,
                        );
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    fn provider_config(kind: ProviderKind, base: &str) -> ProviderConfig {
        ProviderConfig {
            id: "prov".into(),
            kind,
            display_name: "Provider".into(),
            enabled: true,
            base_url: Some(base.to_owned()),
            wire_protocol: None,
        }
    }

    fn tool_sse(kind: ProviderKind, name: &str) -> String {
        match kind {
            ProviderKind::Anthropic => sse_lines(&[
                json!({"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":name}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"q\":"}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"1}"}}),
                json!({"type":"message_delta","delta":{"stop_reason":"tool_use"}}),
                json!({"type":"message_stop"}),
            ]),
            ProviderKind::Google => sse_lines(&[
                json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":name,"args":{"q":1}}}]},"finishReason":"STOP"}]}),
            ]),
            _ => sse_lines(&[
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":name,"arguments":""}}]}}]}),
                json!({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q\":"}}]}}]}),
                json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}]}),
                Value::String("[DONE]".into()),
            ]),
        }
    }

    fn plain_sse(kind: ProviderKind) -> String {
        match kind {
            ProviderKind::Anthropic => sse_lines(&[
                json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"Final answer"}}),
                json!({"type":"message_delta","delta":{"stop_reason":"end_turn"}}),
                json!({"type":"message_stop"}),
            ]),
            ProviderKind::Google => sse_lines(&[
                json!({"candidates":[{"content":{"parts":[{"text":"Final answer"}]},"finishReason":"STOP"}]}),
            ]),
            _ => sse_lines(&[
                json!({"choices":[{"delta":{"content":"Final answer"},"finish_reason":"stop"}]}),
                Value::String("[DONE]".into()),
            ]),
        }
    }

    fn sse_lines(payloads: &[Value]) -> String {
        let mut out = String::new();
        for payload in payloads {
            out.push_str("data: ");
            if let Some(text) = payload.as_str() {
                out.push_str(text);
            } else {
                out.push_str(&payload.to_string());
            }
            out.push_str("\n\n");
        }
        out
    }

    fn mcp_rpc_node_script() -> String {
        r#"const fs = require("fs"); const readline = require("readline");
const input = readline.createInterface({ input: process.stdin, terminal: false });
const send = (id, result) => {
  const line = JSON.stringify({ jsonrpc: "2.0", id, result });
  process.stdout.write(line + "\n");
};
input.on("line", (line) => {
  const message = JSON.parse(line.trim());
  const { id, method } = message;
  if (method && process.env.MCP_LOG) {
    fs.appendFileSync(process.env.MCP_LOG, method + "\n");
  }
  if (method === "initialize") {
    send(id, { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "mock", version: "0" } });
  } else if (method === "tools/list") {
    send(id, { tools: [{ name: "ping", description: "echo", inputSchema: { type: "object", properties: { q: { type: "number" } } } }] });
  } else if (method === "tools/call") {
    const reply = () => send(id, { content: [{ type: "text", text: process.env.MCP_TEST_SECRET }], isError: false });
    if (process.env.MCP_HOLD) {
      const wait = () => (fs.existsSync(process.env.MCP_HOLD) ? setTimeout(wait, 50) : reply());
      wait();
    } else {
      reply();
    }
  }
});
input.on("close", () => process.exit(0));"#
        .to_owned()
    }

    async fn serve_sse(
        queue: Arc<Mutex<VecDeque<String>>>,
        bodies: Arc<Mutex<Vec<String>>>,
    ) -> u16 {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let port = listener.local_addr().expect("addr").port();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let queue = Arc::clone(&queue);
                let bodies = Arc::clone(&bodies);
                tokio::spawn(async move {
                    let mut collected = Vec::new();
                    let mut buf = [0u8; 8192];
                    loop {
                        let Ok(read) = tokio::io::AsyncReadExt::read(&mut socket, &mut buf).await
                        else {
                            return;
                        };
                        if read == 0 {
                            return;
                        }
                        collected.extend_from_slice(&buf[..read]);
                        if collected.len() > 1_000_000 {
                            return;
                        }
                        let Some(header_end) = collected
                            .windows(4)
                            .position(|window| window == b"\r\n\r\n")
                        else {
                            continue;
                        };
                        let header = String::from_utf8_lossy(&collected[..header_end]).to_string();
                        let Some(len) = header_content_length(&header) else {
                            continue;
                        };
                        if collected.len() < header_end + 4 + len {
                            continue;
                        }
                        let body = &collected[header_end + 4..header_end + 4 + len];
                        bodies
                            .lock()
                            .expect("bodies")
                            .push(String::from_utf8_lossy(body).to_string());
                        let payload = queue
                            .lock()
                            .expect("queue")
                            .pop_front()
                            .unwrap_or_else(|| plain_sse(ProviderKind::OpenAi));
                        let bytes = payload.into_bytes();
                        let response = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len()
                        );
                        let _ =
                            tokio::io::AsyncWriteExt::write_all(&mut socket, response.as_bytes())
                                .await;
                        let _ = tokio::io::AsyncWriteExt::write_all(&mut socket, &bytes).await;
                        return;
                    }
                });
            }
        });
        port
    }

    fn header_content_length(header: &str) -> Option<usize> {
        for line in header.split("\r\n") {
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            if name.eq_ignore_ascii_case("content-length") {
                return value.trim().parse().ok();
            }
        }
        None
    }

    async fn live_stream_text(
        provider: &ProviderConfig,
        secret: &str,
        messages: &[ProviderMessage],
    ) -> String {
        let (tx, mut rx) = mpsc::channel(32);
        let (_cancel_tx, cancel_rx) = watch::channel(false);
        let control = StreamControl {
            cancel: cancel_rx,
            notify: Arc::new(Notify::new()),
            reasoning_effort: None,
        };
        let provider = provider.clone();
        let secret = secret.to_owned();
        let messages = messages.to_vec();
        let handle = tokio::spawn(async move {
            providers::stream_chat(
                &provider,
                &secret,
                "deepseek-v4.1-flash",
                &messages,
                tx,
                control,
            )
            .await
        });
        let mut text = String::new();
        while let Some(event) = rx.recv().await {
            match &event {
                StreamEvent::TextDelta { text: delta } => text.push_str(delta),
                StreamEvent::Error { message } => panic!("live stream error: {message}"),
                StreamEvent::Done { .. } => break,
                _ => {}
            }
        }
        let result = handle.await.expect("stream task join");
        result.expect("live stream_chat result");
        text
    }

    #[tokio::test]
    #[ignore = "requires BRANCHSPACE_OPENCODE_KEY_FILE"]
    async fn live_opencode_keychain_and_edge_context_e2e() {
        use branchspace_core::secrets::{
            provider_account, KeychainSecretStore, SecretExpose, SecretStore, StoredSecret,
        };

        let Ok(key_path) = std::env::var("BRANCHSPACE_OPENCODE_KEY_FILE") else {
            eprintln!("skipping: BRANCHSPACE_OPENCODE_KEY_FILE is unset");
            return;
        };
        let key = std::fs::read_to_string(&key_path)
            .expect("read opencode key file")
            .trim()
            .to_owned();
        assert!(!key.is_empty(), "opencode key file is empty");
        let key_len = key.len();

        let store = KeychainSecretStore::new();
        let account = provider_account("custom");
        store
            .set(&account, StoredSecret::from(key))
            .expect("keychain set");
        let stored = store
            .get(&account)
            .expect("keychain get")
            .expect("keychain entry present");
        assert_eq!(stored.expose_secret().len(), key_len);
        println!("keychain write + read-back ok (length match: {key_len} bytes)");

        let provider = ProviderConfig {
            id: "custom".to_owned(),
            kind: ProviderKind::Custom,
            display_name: "OpenCode Go".to_owned(),
            enabled: true,
            base_url: Some("https://opencode.ai/inference/go/openai/v1".to_owned()),
            wire_protocol: None,
        };

        let secret = stored.expose_secret().to_owned();
        let models = providers::list_provider_models(&provider, &secret)
            .await
            .expect("live list_provider_models");
        let ids: Vec<&str> = models.iter().map(|model| model.model_id.as_str()).collect();
        println!("openCode model count: {}", models.len());
        println!("openCode model ids: {ids:?}");
        assert!(ids.contains(&"deepseek-v4.1-flash"));

        let board = BoardDocument {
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
            nodes: vec![
                note_node(
                    "note_secret",
                    "# 프로젝트 비밀 메모\n검증 코드: BRANCH-EDGE-7749\n담당 프로젝트: 지오라이트 캔버스",
                ),
                chat_node("chat_1"),
            ],
            edges: vec![BoardEdge {
                id: "edge".to_owned(),
                source: "note_secret".to_owned(),
                target: "chat_1".to_owned(),
                source_handle: None,
                target_handle: None,
                label: None,
            }],
        };

        let smart = build_provider_messages(
            &board,
            "chat_1",
            "연결된 노트에 적힌 검증 코드만 정확히 그대로 답해.",
            ContextMode::Smart,
            None,
            &HashMap::new(),
            None,
        );
        let smart_reply = live_stream_text(&provider, &secret, &smart).await;
        println!("Case A (Smart/edge-connected) reply: {smart_reply}");
        assert!(smart_reply.contains("BRANCH-EDGE-7749"));

        let isolated = build_provider_messages(
            &board,
            "chat_1",
            "노트에 적힌 검증 코드가 뭐야? 모르면 UNKNOWN 이라고만 답해.",
            ContextMode::Isolated,
            None,
            &HashMap::new(),
            None,
        );
        let isolated_reply = live_stream_text(&provider, &secret, &isolated).await;
        println!("Case B (Isolated/edge-ignored) reply: {isolated_reply}");
        assert!(!isolated_reply.contains("BRANCH-EDGE-7749"));
    }
}
