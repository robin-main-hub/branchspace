use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

use branchspace_core::cli_agents;
use branchspace_core::error::{CoreError, CoreErrorPayload};
use branchspace_core::extractors::{self, WebpageExtract};
use branchspace_core::models::{
    AppConfig, ApprovalDecision, BoardDocument, BoardEdge, BoardNode, BridgeResult,
    ChatStreamRequest, DeckNodeData, DocumentNodeData, EditTextAiRequest, FileGrantId,
    GenerateImageRequest, HistoryEntry, ImageNodeData, LocalRelayStatus, LocalSkillInfo,
    McpServerConfig, MediaPostNodeData, ModelConfig, NodeData, NodePosition, NodeType,
    NoteNodeData, NoteSize, PersonaPrompt, ProviderConfig, ProviderKind, ProviderSummary,
    RemoteSyncList, ShareAssetAudit, ShareChoices, ShareExportResult, SharePrepared,
    SharePublished, ShareStatus, SyncConfig, SyncMode, SyncResult, SyncStatusSnapshot,
};
use branchspace_core::providers;
use branchspace_core::secrets::{
    mcp_env_account, mcp_headers_account, provider_account, SecretStore,
};
use branchspace_core::security::validate_entity_id;
use branchspace_core::share::{self, PortableSharePackage};
use branchspace_core::storage::{ProcessedReaderMetadata, StorageManager};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};
use url::Url;

use crate::state::{
    self, display_name, mime_for_name, store_public_config, GrantMeta, QuickWindowMode,
    QuickWindowState, QUICK_CAPTURES,
};
use crate::streaming::{self, GenerateTitleRequest, TranscribeAudioRequest};
use crate::sync_runtime::{
    apply_sync_config_update, clear_relay_token, hydrate_sync_config, load_relay_token,
    track_synced, write_private_file, EXPORT_READ_LIMIT,
};

static PICKER_OPEN: AtomicBool = AtomicBool::new(false);

struct PickerGuard;

impl Drop for PickerGuard {
    fn drop(&mut self) {
        PICKER_OPEN.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppPaths {
    pub data_dir: String,
    pub config_dir: String,
    pub workspaces_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BoardSummary {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoardSearchHit {
    pub board_id: String,
    pub board_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub node_id: String,
    pub node_type: NodeType,
    pub label: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileGrantDto {
    pub grant: FileGrantId,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ActiveTurnDto {
    pub turn_id: String,
    pub board_id: String,
    pub node_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickSaveResult {
    pub board_id: String,
    pub node_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QuickOpenPayload {
    pub board_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub provider_id: String,
    pub model_id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ModelGroupKind {
    OpenAi,
    Anthropic,
    Google,
    XAi,
    OpenRouter,
    DeepSeek,
    Groq,
    Perplexity,
    Fal,
    Ollama,
    Custom,
    ClaudeCode,
    Codex,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelGroup {
    pub id: String,
    pub label: String,
    pub kind: ModelGroupKind,
    pub models: Vec<CatalogModel>,
}

fn fail<T>(error: CoreError) -> Result<T, CoreErrorPayload> {
    Err(error.payload())
}

fn ok<T>(result: Result<T, CoreError>) -> Result<T, CoreErrorPayload> {
    result.map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) fn app_ping() -> Result<&'static str, CoreErrorPayload> {
    Ok("pong")
}

#[tauri::command]
pub(crate) fn get_app_paths(
    state: State<'_, state::AppState>,
) -> Result<AppPaths, CoreErrorPayload> {
    Ok(AppPaths {
        data_dir: state.storage.data_root().to_string_lossy().into_owned(),
        config_dir: state.storage.config_root().to_string_lossy().into_owned(),
        workspaces_dir: state
            .storage
            .workspaces_root()
            .to_string_lossy()
            .into_owned(),
    })
}

#[tauri::command]
pub(crate) fn board_list(
    state: State<'_, state::AppState>,
) -> Result<Vec<BoardSummary>, CoreErrorPayload> {
    ok(board_list_inner(&state))
}

fn board_list_inner(state: &state::AppState) -> Result<Vec<BoardSummary>, CoreError> {
    let mut summaries: Vec<BoardSummary> = state
        .storage
        .list_boards()?
        .into_iter()
        .map(|board| BoardSummary {
            id: board.id,
            name: board.name,
            folder: board.folder,
            created_at: board.created_at,
            updated_at: board.updated_at,
        })
        .collect();
    summaries.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then(left.id.cmp(&right.id))
    });
    Ok(summaries)
}

#[tauri::command]
pub(crate) async fn board_load(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<BoardDocument, CoreErrorPayload> {
    let mut document = state
        .storage
        .load_board(&board_id)
        .await
        .map_err(|error| error.payload())?;
    sanitize_stalled_streaming(&state, &mut document);
    state.forwarder.track(&board_id);
    Ok(document)
}

fn sanitize_stalled_streaming(state: &state::AppState, document: &mut BoardDocument) {
    let active: HashSet<(String, String)> = state
        .turns
        .list()
        .into_iter()
        .map(|(_, board_id, node_id)| (board_id, node_id))
        .collect();
    let board_id = document.id.clone();
    for node in &mut document.nodes {
        if let NodeData::Chat(chat) = &mut node.data {
            if chat.is_streaming && !active.contains(&(board_id.clone(), node.id.clone())) {
                chat.is_streaming = false;
            }
        }
    }
}

#[tauri::command]
pub(crate) async fn board_create(
    state: State<'_, state::AppState>,
    name: String,
    folder: Option<String>,
) -> Result<BoardDocument, CoreErrorPayload> {
    let folder = folder.as_deref().filter(|value| !value.trim().is_empty());
    let document = state
        .storage
        .create_board(&name, folder)
        .map_err(|error| error.payload())?;
    state.forwarder.track(&document.id);
    Ok(document)
}

#[tauri::command]
pub(crate) async fn board_rename(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    name: String,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    let document = state
        .storage
        .rename_board(&board_id, &name, base_revision)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&board_id);
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(document)
}

#[tauri::command]
pub(crate) async fn board_duplicate(
    state: State<'_, state::AppState>,
    board_id: String,
    name: Option<String>,
) -> Result<BoardDocument, CoreErrorPayload> {
    let document = state
        .storage
        .duplicate_board(&board_id)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&document.id);
    if let Some(name) = name.filter(|value| !value.trim().is_empty()) {
        let renamed = state
            .storage
            .rename_board(&document.id, &name, document.revision)
            .await
            .map_err(|error| error.payload())?;
        return Ok(renamed);
    }
    Ok(document)
}

#[tauri::command]
pub(crate) async fn board_move(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    folder: Option<String>,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    let folder = folder.as_deref().filter(|value| !value.trim().is_empty());
    let document = state
        .storage
        .move_board(&board_id, folder, base_revision)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&board_id);
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(document)
}

#[tauri::command]
pub(crate) async fn board_delete(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<(), CoreErrorPayload> {
    state.forwarder.untrack(&board_id);
    ok(state.storage.delete_board(&board_id).await)?;
    state
        .sync
        .handle_local_board_deleted(&state.storage, state.secrets.as_ref(), &board_id)
        .await;
    Ok(())
}

#[tauri::command]
pub(crate) async fn board_save(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    base_revision: u32,
    document: BoardDocument,
) -> Result<BoardDocument, CoreErrorPayload> {
    if document.id != board_id {
        return fail(CoreError::InvalidId);
    }
    let saved = state
        .storage
        .save_board(base_revision, document)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&board_id);
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(saved)
}

#[tauri::command]
pub(crate) fn board_search(
    state: State<'_, state::AppState>,
    query: String,
) -> Result<Vec<BoardSearchHit>, CoreErrorPayload> {
    ok(search_boards(&state, &query))
}

fn search_boards(state: &state::AppState, query: &str) -> Result<Vec<BoardSearchHit>, CoreError> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    for board in state.storage.list_boards()? {
        for node in &board.nodes {
            let label = node_label(node);
            let snippet = node_snippet(node);
            let mut haystack = format!("{} {}", board.name, label);
            if let Some(folder) = &board.folder {
                haystack.push(' ');
                haystack.push_str(folder);
            }
            haystack.push(' ');
            haystack.push_str(&node_search_text(node));
            if !haystack.to_lowercase().contains(&needle) {
                continue;
            }
            hits.push(BoardSearchHit {
                board_id: board.id.clone(),
                board_name: board.name.clone(),
                folder: board.folder.clone(),
                node_id: node.id.clone(),
                node_type: node.node_type,
                label,
                snippet,
            });
            if hits.len() >= 40 {
                return Ok(hits);
            }
        }
    }
    Ok(hits)
}

fn node_label(node: &BoardNode) -> String {
    match &node.data {
        NodeData::Chat(chat) => chat
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| "Chat".to_owned()),
        NodeData::Note(note) => note
            .markdown
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(|line| line.trim_start_matches('#').trim().to_owned())
            .filter(|line| !line.is_empty())
            .unwrap_or_else(|| "Note".to_owned()),
        NodeData::Document(document) => document.meta.display_name.clone(),
        NodeData::Webpage(page) => page
            .title
            .clone()
            .or_else(|| Some(page.url.clone()))
            .unwrap_or_else(|| "Web".to_owned()),
        NodeData::MediaPost(post) => post.title.clone().unwrap_or_else(|| post.url.clone()),
        NodeData::Image(image) => image.alt.clone().unwrap_or_else(|| "Image".to_owned()),
        NodeData::Sketch(_) => "Sketch".to_owned(),
        NodeData::Group(group) => group.title.clone(),
        NodeData::Deck(deck) => deck.title.clone(),
        NodeData::Page(page) => page
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| page.page_id.clone()),
    }
}

fn node_snippet(node: &BoardNode) -> String {
    let flat = collapse_whitespace(&node_search_text(node));
    if flat.chars().count() > 140 {
        let truncated: String = flat.chars().take(137).collect();
        format!("{truncated}...")
    } else {
        flat
    }
}

fn collapse_whitespace(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn node_search_text(node: &BoardNode) -> String {
    match &node.data {
        NodeData::Chat(chat) => chat
            .messages
            .iter()
            .flat_map(|message| message.parts.iter())
            .filter_map(|part| match part {
                branchspace_core::models::MessagePart::Text { text } => Some(text.as_str()),
                branchspace_core::models::MessagePart::Reasoning { text } => Some(text.as_str()),
                branchspace_core::models::MessagePart::Tool { invocation } => {
                    Some(invocation.tool_name.as_str())
                }
                branchspace_core::models::MessagePart::Image { alt, .. } => alt.as_deref(),
            })
            .collect::<Vec<_>>()
            .join(" "),
        NodeData::Note(note) => note.markdown.clone(),
        NodeData::Document(document) => [
            document.text.clone(),
            Some(document.meta.display_name.clone()),
            document.meta.storage_name.clone(),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" "),
        NodeData::Webpage(page) => [
            page.title.clone(),
            Some(page.url.clone()),
            page.excerpt.clone(),
            page.markdown.clone(),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" "),
        NodeData::MediaPost(post) => [
            post.transcript.clone(),
            post.title.clone(),
            Some(post.url.clone()),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" "),
        NodeData::Image(image) => [
            image.alt.clone(),
            image
                .generation
                .as_ref()
                .map(|generation| generation.prompt.clone()),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join(" "),
        NodeData::Sketch(_) => String::new(),
        NodeData::Group(group) => group.title.clone(),
        NodeData::Deck(deck) => deck.title.clone(),
        NodeData::Page(page) => page
            .title
            .clone()
            .filter(|title| !title.trim().is_empty())
            .unwrap_or_else(|| page.page_id.clone()),
    }
}

#[tauri::command]
pub(crate) fn board_history(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<Vec<HistoryEntry>, CoreErrorPayload> {
    ok(state.storage.read_history(&board_id))
}

#[tauri::command]
pub(crate) fn folder_list(
    state: State<'_, state::AppState>,
) -> Result<Vec<String>, CoreErrorPayload> {
    ok(state.storage.list_folders())
}

#[tauri::command]
pub(crate) fn folder_create(
    state: State<'_, state::AppState>,
    name: String,
) -> Result<String, CoreErrorPayload> {
    let normalized = branchspace_core::security::validate_path_component(&name)
        .map_err(|error| error.payload())?;
    state
        .storage
        .create_folder(&normalized)
        .map_err(|error| error.payload())?;
    Ok(normalized)
}

#[tauri::command]
pub(crate) async fn folder_rename(
    state: State<'_, state::AppState>,
    name: String,
    next_name: String,
) -> Result<(), CoreErrorPayload> {
    ok(state.storage.rename_folder(&name, &next_name).await)?;
    if let Ok(mut config) = state.storage.load_sync_config() {
        let mut changed = false;
        for folder in &mut config.synced_folders {
            if folder.eq_ignore_ascii_case(&name) {
                *folder = next_name.clone();
                changed = true;
            }
        }
        if changed {
            let _ = state.storage.save_sync_config(&config);
        }
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn folder_delete(
    state: State<'_, state::AppState>,
    name: String,
) -> Result<(), CoreErrorPayload> {
    ok(state.storage.delete_folder(&name).await)
}

#[tauri::command]
pub(crate) fn config_get(state: State<'_, state::AppState>) -> Result<AppConfig, CoreErrorPayload> {
    ok(crate::state::load_public_config_for(&state))
}

#[tauri::command]
pub(crate) fn config_update(
    app: AppHandle,
    state: State<'_, state::AppState>,
    config: AppConfig,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(update_config(&app, &state, config))
}

fn update_config(
    app: &AppHandle,
    state: &state::AppState,
    config: AppConfig,
) -> Result<AppConfig, CoreError> {
    let existing = state.storage.load_config()?;
    if !config.global_shortcut.trim().is_empty() {
        parse_shortcut(&config.global_shortcut)?;
    }
    state::enforce_provider_lock(
        &existing.providers,
        &config.providers,
        state.secrets.as_ref(),
    )?;
    let previous = existing.global_shortcut;
    install_shortcut(app, &config.global_shortcut)?;
    match crate::state::store_public_config_for(state, config) {
        Ok(saved) => Ok(saved),
        Err(error) => {
            let _ = install_shortcut(app, &previous);
            Err(error)
        }
    }
}

#[tauri::command]
pub(crate) fn provider_upsert(
    state: State<'_, state::AppState>,
    provider: ProviderConfig,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(upsert_provider(
        &state.storage,
        state.secrets.as_ref(),
        provider,
    ))
}

fn upsert_provider(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    provider: ProviderConfig,
) -> Result<AppConfig, CoreError> {
    let mut config = storage.load_config()?;
    state::enforce_provider_lock(&config.providers, std::slice::from_ref(&provider), secrets)?;
    if let Some(existing) = config
        .providers
        .iter_mut()
        .find(|item| item.id == provider.id)
    {
        *existing = provider;
    } else {
        config.providers.push(provider);
    }
    store_public_config(storage, secrets, config)
}

#[tauri::command]
pub(crate) fn provider_delete(
    state: State<'_, state::AppState>,
    provider_id: String,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(delete_provider(&state, &provider_id))
}

fn delete_provider(state: &state::AppState, provider_id: &str) -> Result<AppConfig, CoreError> {
    state.secrets.delete(&provider_account(provider_id))?;
    let mut config = state.storage.load_config()?;
    config
        .providers
        .retain(|provider| provider.id != provider_id);
    for model in [
        &mut config.default_chat_model,
        &mut config.default_title_model,
        &mut config.default_orchestrator_model,
    ] {
        if model
            .as_ref()
            .is_some_and(|model| model.provider_id == provider_id)
        {
            *model = None;
        }
    }
    crate::state::store_public_config_for(state, config)
}

#[tauri::command]
pub(crate) fn provider_set_credential(
    state: State<'_, state::AppState>,
    provider_id: String,
    secret: String,
) -> Result<ProviderSummary, CoreErrorPayload> {
    ok(set_credential(&state, &provider_id, &secret))
}

#[tauri::command]
pub(crate) fn provider_clear_credential(
    state: State<'_, state::AppState>,
    provider_id: String,
) -> Result<ProviderSummary, CoreErrorPayload> {
    ok(set_credential(&state, &provider_id, ""))
}

fn set_credential(
    state: &state::AppState,
    provider_id: &str,
    secret: &str,
) -> Result<ProviderSummary, CoreError> {
    let config = state.storage.load_config()?;
    let provider = config
        .providers
        .iter()
        .find(|provider| provider.id == provider_id)
        .cloned()
        .ok_or(CoreError::InvalidId)?;
    let account = provider_account(provider_id);
    if secret.trim().is_empty() {
        state.secrets.delete(&account)?;
    } else {
        state
            .secrets
            .set(&account, SecretString::from(secret.to_owned()))?;
    }
    let summary = state::provider_summary(&provider, state.secrets.as_ref())?;
    let _ = crate::state::store_public_config_for(state, config)?;
    Ok(summary)
}

#[tauri::command]
pub(crate) fn models_list(
    state: State<'_, state::AppState>,
) -> Result<Vec<ModelGroup>, CoreErrorPayload> {
    ok(list_models(&state))
}

fn list_models(state: &state::AppState) -> Result<Vec<ModelGroup>, CoreError> {
    let config = crate::state::load_public_config_for(state)?;
    let mut groups = config
        .providers
        .iter()
        .map(static_group)
        .collect::<Vec<_>>();
    if let Some(default_model) = &config.default_chat_model {
        if let Some(group) = groups
            .iter_mut()
            .find(|group| group.id == default_model.provider_id)
        {
            let custom = config.providers.iter().any(|provider| {
                provider.id == default_model.provider_id && provider.kind == ProviderKind::Custom
            });
            if custom
                && !group
                    .models
                    .iter()
                    .any(|model| model.model_id == default_model.model_id)
            {
                group.models.insert(
                    0,
                    CatalogModel {
                        provider_id: default_model.provider_id.clone(),
                        model_id: default_model.model_id.clone(),
                        display_name: default_model
                            .display_name
                            .clone()
                            .unwrap_or_else(|| default_model.model_id.clone()),
                    },
                );
            }
        }
    }
    groups.extend(cli_groups());
    Ok(groups)
}

#[tauri::command]
pub(crate) async fn models_refresh(
    state: State<'_, state::AppState>,
    provider_id: Option<String>,
) -> Result<Vec<ModelGroup>, CoreErrorPayload> {
    refresh_models(&state, provider_id.as_deref())
        .await
        .map_err(|error| error.payload())
}

async fn refresh_models(
    state: &state::AppState,
    provider_id: Option<&str>,
) -> Result<Vec<ModelGroup>, CoreError> {
    let config = crate::state::load_public_config_for(state)?;
    let mut groups = Vec::new();
    for provider in &config.providers {
        if provider_id.is_some_and(|id| id != provider.id && !matches!(id, "claude-code" | "codex"))
        {
            continue;
        }
        if matches!(provider_id, Some("claude-code" | "codex")) {
            continue;
        }
        let secret = state
            .secrets
            .get(&provider_account(&provider.id))?
            .map(|value| value.expose_secret().to_owned())
            .unwrap_or_default();
        let local = matches!(provider.kind, ProviderKind::Ollama | ProviderKind::Custom);
        let has_base_url = provider
            .base_url
            .as_deref()
            .is_some_and(|url| !url.trim().is_empty());
        if (!local && secret.trim().is_empty())
            || (local && !has_base_url && secret.trim().is_empty())
        {
            groups.push(static_group(provider));
            continue;
        }
        let models = providers::list_provider_models(provider, &secret)
            .await
            .unwrap_or_default();
        groups.push(group_from_live(provider, models));
    }
    if matches!(provider_id, None | Some("codex")) {
        // Refresh live Codex models in the background of a manual refresh;
        // a 4s RPC failure simply keeps the cached/fallback list.
        let codex_cli_path = config
            .codex_options
            .as_ref()
            .and_then(|options| options.cli_path.as_deref());
        let live = refresh_codex_live_models(codex_cli_path).await;
        let _ = live;
    }
    match provider_id {
        None => groups.extend(cli_groups()),
        Some("claude-code") => {
            groups.extend(
                cli_groups()
                    .into_iter()
                    .filter(|group| group.id == "claude-code"),
            );
        }
        Some("codex") => {
            groups.extend(cli_groups().into_iter().filter(|group| group.id == "codex"));
        }
        Some(_) => {}
    }
    Ok(groups)
}

fn static_group(provider: &ProviderConfig) -> ModelGroup {
    let models = catalog_for(provider.kind)
        .iter()
        .map(|(model_id, display_name)| CatalogModel {
            provider_id: provider.id.clone(),
            model_id: (*model_id).to_owned(),
            display_name: (*display_name).to_owned(),
        })
        .collect();
    ModelGroup {
        id: provider.id.clone(),
        label: provider.display_name.clone(),
        kind: kind_of(provider.kind),
        models,
    }
}

fn group_from_live(provider: &ProviderConfig, models: Vec<ModelConfig>) -> ModelGroup {
    let models = if models.is_empty() {
        static_group(provider).models
    } else {
        models
            .into_iter()
            .map(|model| CatalogModel {
                provider_id: provider.id.clone(),
                model_id: model.model_id.clone(),
                display_name: model.display_name.unwrap_or(model.model_id),
            })
            .collect()
    };
    ModelGroup {
        id: provider.id.clone(),
        label: provider.display_name.clone(),
        kind: kind_of(provider.kind),
        models,
    }
}

fn kind_of(kind: ProviderKind) -> ModelGroupKind {
    match kind {
        ProviderKind::OpenAi => ModelGroupKind::OpenAi,
        ProviderKind::Anthropic => ModelGroupKind::Anthropic,
        ProviderKind::Google => ModelGroupKind::Google,
        ProviderKind::XAi => ModelGroupKind::XAi,
        ProviderKind::OpenRouter => ModelGroupKind::OpenRouter,
        ProviderKind::DeepSeek => ModelGroupKind::DeepSeek,
        ProviderKind::Groq => ModelGroupKind::Groq,
        ProviderKind::Perplexity => ModelGroupKind::Perplexity,
        ProviderKind::Fal => ModelGroupKind::Fal,
        ProviderKind::Ollama => ModelGroupKind::Ollama,
        ProviderKind::Custom => ModelGroupKind::Custom,
    }
}

fn catalog_for(kind: ProviderKind) -> &'static [(&'static str, &'static str)] {
    match kind {
        ProviderKind::Anthropic => &[
            ("claude-opus-5-5", "Claude Opus 5.5"),
            ("claude-sonnet-5-5", "Claude Sonnet 5.5"),
            ("claude-fable-5-2", "Claude Fable 5.2"),
        ],
        ProviderKind::OpenAi => &[
            ("gpt-6.2-sol", "GPT-6.2 Sol"),
            ("gpt-6.2-astra", "GPT-6.2 Astra"),
            ("gpt-6.1-terra", "GPT-6.1 Terra"),
            ("gpt-6-luna", "GPT-6 Luna"),
        ],
        ProviderKind::Google => &[
            ("gemini-3.5-pro", "Gemini 3.5 Pro"),
            ("gemini-3.5-flash", "Gemini 3.5 Flash"),
        ],
        ProviderKind::XAi => &[("grok-4.7", "Grok 4.7")],
        ProviderKind::DeepSeek => &[
            ("deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
            ("deepseek-reasoner", "DeepSeek Reasoner"),
        ],
        ProviderKind::Groq => &[
            ("llama-3.3-70b-versatile", "Llama 3.3 70B"),
            (
                "meta-llama/llama-4-scout-17b-16e-instruct",
                "Llama 4 Scout Vision",
            ),
            ("whisper-large-v3", "Whisper Large v3"),
        ],
        ProviderKind::OpenRouter => &[
            ("anthropic/claude-opus-5-5", "Claude Opus 5.5"),
            ("openai/gpt-6.2-astra", "GPT-6.2 Astra"),
            ("deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"),
        ],
        ProviderKind::Perplexity => &[("sonar", "Sonar"), ("sonar-pro", "Sonar Pro")],
        ProviderKind::Fal => &[
            ("fal-ai/flux/dev", "FLUX.1 dev"),
            ("fal-ai/flux/schnell", "FLUX.1 schnell"),
        ],
        ProviderKind::Ollama => &[("llama3.2", "Llama 3.2"), ("qwen2.5", "Qwen 2.5")],
        ProviderKind::Custom => &[("custom-default", "Custom model")],
    }
}

fn cli_groups() -> Vec<ModelGroup> {
    let claude_models = vec![
        catalog("claude-code", "claude-opus-5-5", "Claude Opus 5.5"),
        catalog("claude-code", "claude-sonnet-5-5", "Claude Sonnet 5.5"),
        catalog("claude-code", "claude-fable-5-2", "Claude Fable 5.2"),
    ];
    let codex_models = codex_models()
        .into_iter()
        .map(|(model_id, display_name)| catalog("codex", &model_id, &display_name))
        .collect::<Vec<_>>();
    vec![
        ModelGroup {
            id: "claude-code".to_owned(),
            label: "Claude Code".to_owned(),
            kind: ModelGroupKind::ClaudeCode,
            models: claude_models,
        },
        ModelGroup {
            id: "codex".to_owned(),
            label: "Codex".to_owned(),
            kind: ModelGroupKind::Codex,
            models: codex_models,
        },
    ]
}

#[derive(Debug, Clone)]
struct CodexLiveEntry {
    models: Vec<(String, String)>,
    stored_at: std::time::Instant,
}

static CODEX_LIVE_CACHE: std::sync::OnceLock<std::sync::Mutex<Option<CodexLiveEntry>>> =
    std::sync::OnceLock::new();

const CODEX_LIVE_TTL: std::time::Duration = std::time::Duration::from_secs(300);

pub fn codex_live_models_cached() -> Option<Vec<(String, String)>> {
    CODEX_LIVE_CACHE
        .get()
        .and_then(|guard| guard.lock().ok())
        .and_then(|entry| fresh_codex_live_entry(entry.as_ref(), std::time::Instant::now()))
}

fn last_codex_live_models() -> Option<Vec<(String, String)>> {
    CODEX_LIVE_CACHE
        .get()
        .and_then(|guard| guard.lock().ok())
        .and_then(|entry| entry.as_ref().map(|entry| entry.models.clone()))
}

pub fn store_codex_live_models(models: Vec<(String, String)>) {
    let cache = CODEX_LIVE_CACHE.get_or_init(|| std::sync::Mutex::new(None));
    if let Ok(mut entry) = cache.lock() {
        *entry = Some(CodexLiveEntry {
            models,
            stored_at: std::time::Instant::now(),
        });
    }
}

fn fresh_codex_live_entry(
    entry: Option<&CodexLiveEntry>,
    now: std::time::Instant,
) -> Option<Vec<(String, String)>> {
    entry.and_then(|entry| {
        (now.saturating_duration_since(entry.stored_at) < CODEX_LIVE_TTL)
            .then(|| entry.models.clone())
    })
}

/// Query the local `codex app-server` `model/list` RPC with a short timeout
/// and cache the account-allowed models in memory. Falls back to the
/// built-in list when the RPC is unreachable.
pub async fn refresh_codex_live_models(cli_path: Option<&str>) -> Vec<(String, String)> {
    let binary = branchspace_core::cli_agents::resolve_agent_binary(None, cli_path, "codex").ok();
    let fetched = match binary {
        Some(program) => branchspace_core::cli_agents::fetch_codex_live_models(
            Some(program.as_path()),
            std::time::Duration::from_secs(4),
        )
        .await
        .ok(),
        None => None,
    };
    match fetched {
        Some(models) if !models.is_empty() => {
            store_codex_live_models(models.clone());
            models
        }
        _ => last_codex_live_models().unwrap_or_else(codex_models),
    }
}

fn codex_models() -> Vec<(String, String)> {
    if let Some(live) = codex_live_models_cached() {
        return live;
    }
    codex_cache_paths()
        .into_iter()
        .find_map(|path| {
            std::fs::read_to_string(path)
                .ok()
                .map(|contents| parse_codex_models_cache(&contents))
                .filter(|models| !models.is_empty())
        })
        .unwrap_or_else(branchspace_core::cli_agents::codex_fallback_models)
}

fn codex_cache_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = std::env::var_os("CODEX_HOME") {
        paths.push(PathBuf::from(home).join("models_cache.json"));
    }
    if let Some(home) = std::env::var_os("HOME") {
        paths.push(PathBuf::from(home).join(".codex").join("models_cache.json"));
    }
    paths
}

const CODEX_FAMILY_ORDER: &[&str] = &["sol", "astra", "terra", "luna"];

fn parse_codex_slug(slug: &str) -> Option<(String, String, Vec<u64>)> {
    let rest = slug.strip_prefix("gpt-")?;
    let (version_part, family_part) = rest.rsplit_once('-')?;
    if family_part.is_empty()
        || !family_part
            .chars()
            .all(|character| character.is_ascii_lowercase())
    {
        return None;
    }
    if version_part.is_empty() {
        return None;
    }
    let version = version_part
        .split('.')
        .map(|part| part.parse::<u64>().ok())
        .collect::<Option<Vec<_>>>()?;
    if version.is_empty() {
        return None;
    }
    Some((family_part.to_owned(), version_part.to_owned(), version))
}

fn codex_display_name(version_part: &str, family: &str) -> String {
    let mut chars = family.chars();
    let capitalized = match chars.next() {
        Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
        None => String::new(),
    };
    format!("GPT-{version_part} {capitalized}")
}

fn parse_codex_models_cache(contents: &str) -> Vec<(String, String)> {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(contents) else {
        return Vec::new();
    };
    let Some(items) = value.get("models").and_then(|models| models.as_array()) else {
        return Vec::new();
    };
    let mut best: std::collections::HashMap<String, (Vec<u64>, String, String)> =
        std::collections::HashMap::new();
    for item in items {
        let Some(slug) = item.get("slug").and_then(|slug| slug.as_str()) else {
            continue;
        };
        let slug = slug.trim().to_owned();
        if slug.is_empty() || slug == "codex-auto-review" {
            continue;
        }
        let Some((family, version_part, version)) = parse_codex_slug(&slug) else {
            continue;
        };
        let replace = match best.get(&family) {
            Some((current, _, _)) => version > *current,
            None => true,
        };
        if replace {
            best.insert(family, (version, version_part, slug));
        }
    }
    let mut families: Vec<String> = best.keys().cloned().collect();
    families.sort_by_key(|family| {
        CODEX_FAMILY_ORDER
            .iter()
            .position(|known| known == family)
            .unwrap_or(
                CODEX_FAMILY_ORDER.len()
                    + family
                        .bytes()
                        .fold(0usize, |a, b| a.wrapping_add(b as usize)),
            )
    });
    families
        .into_iter()
        .filter_map(|family| {
            let (_, version_part, slug) = best.remove(&family)?;
            Some((slug, codex_display_name(&version_part, &family)))
        })
        .collect()
}

fn catalog(provider_id: &str, model_id: &str, display_name: &str) -> CatalogModel {
    CatalogModel {
        provider_id: provider_id.to_owned(),
        model_id: model_id.to_owned(),
        display_name: display_name.to_owned(),
    }
}

#[tauri::command]
pub(crate) fn persona_upsert(
    state: State<'_, state::AppState>,
    persona: PersonaPrompt,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(upsert_persona(&state, persona))
}

fn upsert_persona(state: &state::AppState, persona: PersonaPrompt) -> Result<AppConfig, CoreError> {
    let mut config = state.storage.load_config()?;
    if let Some(existing) = config
        .personas
        .iter_mut()
        .find(|item| item.id == persona.id)
    {
        *existing = persona;
    } else {
        config.personas.push(persona);
    }
    crate::state::store_public_config_for(state, config)
}

#[tauri::command]
pub(crate) fn persona_delete(
    state: State<'_, state::AppState>,
    persona_id: String,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(delete_persona(&state, &persona_id))
}

fn delete_persona(state: &state::AppState, persona_id: &str) -> Result<AppConfig, CoreError> {
    let mut config = state.storage.load_config()?;
    config.personas.retain(|persona| persona.id != persona_id);
    crate::state::store_public_config_for(state, config)
}

#[tauri::command]
pub(crate) fn skills_refresh(
    state: State<'_, state::AppState>,
) -> Result<Vec<LocalSkillInfo>, CoreErrorPayload> {
    Ok(state.storage.list_local_skills())
}

#[tauri::command]
pub(crate) fn cli_refresh(
    state: State<'_, state::AppState>,
) -> Result<Vec<branchspace_core::models::CliAgentStatus>, CoreErrorPayload> {
    let config = state
        .storage
        .load_config()
        .map_err(|error| error.payload())?;
    let claude_path = config
        .claude_code_options
        .as_ref()
        .and_then(|options| options.cli_path.as_deref());
    let codex_path = config
        .codex_options
        .as_ref()
        .and_then(|options| options.cli_path.as_deref());
    Ok(state
        .cli_agents
        .refresh_with_overrides(claude_path, codex_path))
}

#[tauri::command]
pub(crate) async fn cli_login(
    state: State<'_, state::AppState>,
    agent: branchspace_core::models::CliAgentKind,
) -> Result<Vec<branchspace_core::models::CliAgentStatus>, CoreErrorPayload> {
    cli_login_for(&state, agent)
        .await
        .map_err(|error| error.payload())
}

async fn cli_login_for(
    state: &state::AppState,
    agent: branchspace_core::models::CliAgentKind,
) -> Result<Vec<branchspace_core::models::CliAgentStatus>, CoreError> {
    let config = state.storage.load_config()?;
    let override_path = match agent {
        branchspace_core::models::CliAgentKind::ClaudeCode => config
            .claude_code_options
            .as_ref()
            .and_then(|options| options.cli_path.clone()),
        branchspace_core::models::CliAgentKind::Codex => config
            .codex_options
            .as_ref()
            .and_then(|options| options.cli_path.clone()),
    };
    branchspace_core::cli_agents::run_cli_oauth_login(agent, override_path.as_deref()).await?;
    let claude_path = config
        .claude_code_options
        .as_ref()
        .and_then(|options| options.cli_path.as_deref());
    let codex_path = config
        .codex_options
        .as_ref()
        .and_then(|options| options.cli_path.as_deref());
    Ok(state
        .cli_agents
        .refresh_with_overrides(claude_path, codex_path))
}

#[tauri::command]
pub(crate) fn mcp_upsert(
    state: State<'_, state::AppState>,
    server: McpServerConfig,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(upsert_mcp(&state, server))
}

fn upsert_mcp(state: &state::AppState, server: McpServerConfig) -> Result<AppConfig, CoreError> {
    branchspace_core::mcp_client::validate_mcp_config(&server)?;
    let mut config = state.storage.load_config()?;
    if let Some(existing) = config
        .mcp_servers
        .iter_mut()
        .find(|item| item.id == server.id)
    {
        *existing = server;
    } else {
        config.mcp_servers.push(server);
    }
    crate::state::store_public_config_for(state, config)
}

#[tauri::command]
pub(crate) fn mcp_delete(
    state: State<'_, state::AppState>,
    server_id: String,
) -> Result<AppConfig, CoreErrorPayload> {
    ok(delete_mcp(&state, &server_id))
}

fn delete_mcp(state: &state::AppState, server_id: &str) -> Result<AppConfig, CoreError> {
    state.secrets.delete(&mcp_env_account(server_id))?;
    state.secrets.delete(&mcp_headers_account(server_id))?;
    let mut config = state.storage.load_config()?;
    config.mcp_servers.retain(|server| server.id != server_id);
    crate::state::store_public_config_for(state, config)
}

#[tauri::command]
pub(crate) fn mcp_set_secret(
    state: State<'_, state::AppState>,
    server_id: String,
    kind: String,
    secret: String,
) -> Result<(), CoreErrorPayload> {
    ok(set_mcp_secret(&state, &server_id, &kind, &secret))
}

fn set_mcp_secret(
    state: &state::AppState,
    server_id: &str,
    kind: &str,
    secret: &str,
) -> Result<(), CoreError> {
    let config = state.storage.load_config()?;
    if !config
        .mcp_servers
        .iter()
        .any(|server| server.id == server_id)
    {
        return Err(CoreError::InvalidId);
    }
    let account = match kind {
        "env" => mcp_env_account(server_id),
        "headers" => mcp_headers_account(server_id),
        _ => return Err(CoreError::InvalidId),
    };
    if secret.trim().is_empty() {
        state.secrets.delete(&account)
    } else {
        state
            .secrets
            .set(&account, SecretString::from(secret.to_owned()))
    }
}

#[tauri::command]
pub(crate) async fn pick_files(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<Vec<FileGrantDto>, CoreErrorPayload> {
    if PICKER_OPEN
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(Vec::new());
    }
    let _picker_guard = PickerGuard;
    let paths = pick_paths(&app, true)
        .await
        .map_err(|error| error.payload())?;
    ok(issue_paths(&state, paths, false))
}

#[tauri::command]
pub(crate) async fn pick_directory(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<Option<FileGrantDto>, CoreErrorPayload> {
    if PICKER_OPEN
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Ok(None);
    }
    let _picker_guard = PickerGuard;
    let paths = pick_paths(&app, false)
        .await
        .map_err(|error| error.payload())?;
    let Some(path) = paths.into_iter().next() else {
        return Ok(None);
    };
    let mut issued = issue_paths(&state, vec![path], true).map_err(|error| error.payload())?;
    Ok(Some(
        issued.pop().ok_or_else(|| CoreError::IoError.payload())?,
    ))
}

pub(crate) fn issue_paths_from_drop(
    state: &state::AppState,
    paths: Vec<PathBuf>,
) -> Result<Vec<FileGrantDto>, CoreError> {
    let mut grants = Vec::new();
    for path in paths {
        let meta = std::fs::symlink_metadata(&path).map_err(|_| CoreError::PathViolation)?;
        if meta.file_type().is_symlink() {
            return Err(CoreError::PathViolation);
        }
        let directory = meta.is_dir();
        grants.extend(issue_paths(state, vec![path], directory)?);
    }
    Ok(grants)
}

async fn pick_paths(app: &AppHandle, many: bool) -> Result<Vec<PathBuf>, CoreError> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    if many {
        app.dialog().file().pick_files(move |picked| {
            let _ = sender.send(picked);
        });
    } else {
        app.dialog().file().pick_folder(move |picked| {
            let _ = sender.send(picked.map(|path| vec![path]));
        });
    }
    let picked = receiver.await.map_err(|_| CoreError::IoError)?;
    let Some(files) = picked else {
        return Ok(Vec::new());
    };
    let mut paths = Vec::new();
    for file in files {
        paths.push(file.into_path().map_err(|_| CoreError::PathViolation)?);
    }
    Ok(paths)
}

fn issue_paths(
    state: &state::AppState,
    paths: Vec<PathBuf>,
    directory: bool,
) -> Result<Vec<FileGrantDto>, CoreError> {
    let mut grants = Vec::new();
    for path in paths {
        let name = display_name(&path);
        let mime = mime_for_name(&name);
        let grant = if directory {
            state.storage.issue_directory_grant(&path)?
        } else {
            state.storage.issue_file_grant(&path)?
        };
        state.remember_grant(
            &grant.0,
            GrantMeta {
                display_name: name.clone(),
                mime: mime.clone(),
                kind: if directory { "directory" } else { "file" },
            },
        );
        grants.push(FileGrantDto {
            grant,
            display_name: name,
            mime,
            kind: if directory { "directory" } else { "file" }.to_owned(),
        });
    }
    Ok(grants)
}

#[tauri::command]
pub(crate) async fn import_node_files(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    grant_ids: Vec<FileGrantId>,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    let document = import_files(&state, &board_id, &node_id, &grant_ids, base_revision)
        .await
        .map_err(|error| error.payload())?;
    maybe_kick_pdf_os_ocr(&state, &board_id, &node_id, &document);
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(document)
}

/// Fire-and-forget OS OCR for freshly imported PDFs with no extracted text.
/// Never blocks the import; a timeout bounds the background run and failures
/// are silently dropped (the reader command remains available on demand).
fn maybe_kick_pdf_os_ocr(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
    document: &BoardDocument,
) {
    let node = document.nodes.iter().find(|node| node.id == node_id);
    let Some(node) = node else {
        return;
    };
    let NodeData::Document(document_node) = &node.data else {
        return;
    };
    if document_node
        .text
        .as_deref()
        .is_some_and(|text| !text.trim().is_empty())
    {
        return;
    }
    if state
        .storage
        .read_node_document_text(board_id, node_id)
        .is_ok_and(|cached| !cached.trim().is_empty())
    {
        return;
    }
    let is_pdf = document_node
        .meta
        .extension
        .as_deref()
        .map(|extension| extension.trim_start_matches('.'))
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
        || document_node
            .meta
            .mime
            .as_deref()
            .is_some_and(|mime| mime.to_ascii_lowercase().contains("pdf"));
    if !is_pdf {
        return;
    }
    let storage_name = match document_node.meta.storage_name.clone() {
        Some(name) if !name.is_empty() => name,
        _ => return,
    };
    let storage = Arc::clone(&state.storage);
    let board_id = board_id.to_owned();
    let node_id = node_id.to_owned();
    tauri::async_runtime::spawn(async move {
        let path = match storage.resolve_board_asset_path(&board_id, "files", &storage_name) {
            Ok(path) => path,
            Err(_) => return,
        };
        let Ok(text) = crate::ocr::extract_with_os_ocr(&path, true).await else {
            return;
        };
        if text.trim().is_empty() {
            return;
        }
        let Ok(current) = storage.load_board(&board_id).await else {
            return;
        };
        let Some(node) = current.nodes.iter().find(|node| node.id == node_id) else {
            return;
        };
        let NodeData::Document(document) = &node.data else {
            return;
        };
        if document.meta.storage_name.as_deref() != Some(storage_name.as_str())
            || storage
                .read_node_document_text(&board_id, &node_id)
                .is_ok_and(|cached| !cached.trim().is_empty())
        {
            return;
        }
        if storage
            .save_processed_markdown(&board_id, &node_id, &text)
            .is_err()
        {
            return;
        }
        let _ = storage.save_processed_reader_metadata(
            &board_id,
            &node_id,
            &ProcessedReaderMetadata {
                storage_name,
                reader_mode: "os-ocr".to_owned(),
                provider_id: None,
                model_id: None,
            },
        );
    });
}

async fn import_files(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
    grant_ids: &[FileGrantId],
    base_revision: u32,
) -> Result<BoardDocument, CoreError> {
    validate_entity_id(board_id)?;
    validate_entity_id(node_id)?;
    let mut document = state.storage.load_board(board_id).await?;
    let mut markdown_plan = None;
    let node = document
        .nodes
        .iter_mut()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    match &mut node.data {
        NodeData::Image(image) => {
            import_image(state, board_id, grant_ids, image)?;
            markdown_plan = Some(ProcessedMarkdown::Remove);
        }
        NodeData::Document(document_node) => {
            let grant = grant_ids.first().ok_or(CoreError::InvalidId)?;
            let meta = state.take_grant_meta(&grant.0);
            let plan = import_document(
                &state.storage,
                board_id,
                node_id,
                grant_ids,
                meta,
                document_node,
            )?;
            markdown_plan = Some(plan);
        }
        NodeData::Chat(chat) => {
            let grant = grant_ids.first().cloned().ok_or(CoreError::InvalidId)?;
            state
                .storage
                .bind_node_workspace(board_id, node_id, &grant)?;
            chat.workspace_grant = Some(grant);
        }
        _ => return Err(CoreError::InvalidId),
    }
    state.forwarder.track(board_id);
    let saved = state.storage.save_board(base_revision, document).await?;
    if let Some(plan) = markdown_plan {
        apply_processed_markdown(&state.storage, board_id, node_id, plan)?;
    }
    Ok(saved)
}

enum ProcessedMarkdown {
    Write(String),
    Remove,
}

fn apply_processed_markdown(
    storage: &StorageManager,
    board_id: &str,
    node_id: &str,
    plan: ProcessedMarkdown,
) -> Result<(), CoreError> {
    match plan {
        ProcessedMarkdown::Write(text) => storage.save_processed_markdown(board_id, node_id, &text),
        ProcessedMarkdown::Remove => storage.clear_processed_markdown(board_id, node_id),
    }
}

fn import_image(
    state: &state::AppState,
    board_id: &str,
    grant_ids: &[FileGrantId],
    image: &mut ImageNodeData,
) -> Result<(), CoreError> {
    let grant = grant_ids.first().ok_or(CoreError::InvalidId)?;
    let meta = state.take_grant_meta(&grant.0);
    if meta.kind == "directory" {
        return Err(CoreError::PathViolation);
    }
    let asset = state.storage.import_image_grant(board_id, grant)?;
    image.alt = Some(meta.display_name);
    image.storage_name = Some(asset.storage_name);
    Ok(())
}

fn import_document(
    storage: &StorageManager,
    board_id: &str,
    _node_id: &str,
    grant_ids: &[FileGrantId],
    meta: GrantMeta,
    document: &mut DocumentNodeData,
) -> Result<ProcessedMarkdown, CoreError> {
    let grant = grant_ids.first().ok_or(CoreError::InvalidId)?;
    if meta.kind == "directory" {
        return Err(CoreError::PathViolation);
    }
    let asset = storage.import_document_grant(board_id, grant)?;
    let rel = PathBuf::from("boards")
        .join(board_id)
        .join("files")
        .join(&asset.storage_name);
    let bytes = storage.read_data_bytes(&rel)?;
    document.meta.display_name = meta.display_name;
    document.meta.mime = meta.mime.or(Some(asset.mime.clone()));
    document.meta.storage_name = Some(asset.storage_name.clone());
    document.meta.byte_len = Some(asset.byte_len);
    document.meta.extension = std::path::Path::new(&asset.storage_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_owned);
    document.spreadsheet = None;
    let text = extracted_text(&bytes, &asset.mime, &asset.storage_name);
    document.text = text.clone();
    if let Some(text) = text {
        Ok(ProcessedMarkdown::Write(text))
    } else {
        Ok(ProcessedMarkdown::Remove)
    }
}

fn extracted_text(bytes: &[u8], mime: &str, storage_name: &str) -> Option<String> {
    let lower = storage_name.to_ascii_lowercase();
    if lower.ends_with(".docx") || mime.contains("wordprocessingml") {
        return extractors::extract_docx_text(bytes).ok();
    }
    if lower.ends_with(".epub") || mime.contains("epub") {
        return extractors::extract_epub_text(bytes).ok();
    }
    if lower.ends_with(".pdf") || mime == "application/pdf" || mime.contains("application/pdf") {
        return None;
    }
    if is_binary_payload(mime, &lower) {
        return None;
    }
    if mime.starts_with("text/")
        || mime.contains("json")
        || mime.contains("xml")
        || mime.contains("javascript")
        || is_text_extension(&lower)
        || (std::str::from_utf8(bytes).is_ok() && !bytes.contains(&0))
    {
        if bytes.contains(&0) {
            return None;
        }
        return std::str::from_utf8(bytes).ok().map(str::to_owned);
    }
    None
}

fn is_binary_payload(mime: &str, lower: &str) -> bool {
    mime.starts_with("image/")
        || mime.starts_with("audio/")
        || mime.starts_with("video/")
        || mime.contains("officedocument")
        || [
            ".png", ".jpg", ".jpeg", ".gif", ".webp", ".zip", ".gz", ".wasm", ".bin", ".ico",
            ".woff", ".woff2", ".mp3", ".mp4", ".wav", ".webm", ".doc", ".xls", ".xlsx", ".ppt",
            ".pptx",
        ]
        .iter()
        .any(|ext| lower.ends_with(ext))
}

fn is_text_extension(lower: &str) -> bool {
    [
        ".txt", ".md", ".csv", ".tsv", ".json", ".xml", ".html", ".htm", ".css", ".js", ".ts",
        ".tsx", ".jsx", ".rs", ".py", ".toml", ".yaml", ".yml", ".svg",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

fn image_extension(bytes: &[u8]) -> &'static str {
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "jpg"
    } else if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        "png"
    } else if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WEBP" {
        "webp"
    } else {
        "jpg"
    }
}

#[tauri::command]
pub(crate) async fn web_scrape(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    url: String,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    let document = scrape_into(&state, &board_id, &node_id, &url, base_revision)
        .await
        .map_err(|error| error.payload())?;
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(document)
}

async fn scrape_into(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
    url: &str,
    base_revision: u32,
) -> Result<BoardDocument, CoreError> {
    validate_external_url(url)?;
    let page: WebpageExtract = extractors::scrape_webpage(url).await?;
    let mut document = state.storage.load_board(board_id).await?;
    let node = document
        .nodes
        .iter_mut()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    match &mut node.data {
        NodeData::Webpage(data) => {
            data.url = page.final_url;
            data.title = page.title;
            data.excerpt = page.excerpt;
            data.markdown = Some(page.markdown);
        }
        _ => return Err(CoreError::InvalidId),
    }
    state.forwarder.track(board_id);
    state.storage.save_board(base_revision, document).await
}

#[tauri::command]
pub(crate) async fn media_post_resolve(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    url: String,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    let document = resolve_media(&state, &board_id, &node_id, &url, base_revision)
        .await
        .map_err(|error| error.payload())?;
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(document)
}

#[tauri::command]
pub(crate) async fn media_extract_stills(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    base_revision: u32,
) -> Result<BoardDocument, CoreErrorPayload> {
    validate_entity_id(&board_id).map_err(|error| error.payload())?;
    validate_entity_id(&node_id).map_err(|error| error.payload())?;
    let mut document = state
        .storage
        .load_board(&board_id)
        .await
        .map_err(|error| error.payload())?;
    let media = document
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)
        .map_err(|error| error.payload())?;
    let (media_title, media_url) = match &media.data {
        NodeData::MediaPost(data) => (
            data.title.clone().unwrap_or_else(|| String::from("Media")),
            data.url.clone(),
        ),
        _ => return Err(CoreError::InvalidId.payload()),
    };
    let stills = extractors::fetch_media_stills(&media_url)
        .await
        .map_err(|error| error.payload())?;
    if stills.is_empty() {
        let mut error = CoreError::IoError.payload();
        error.message = "No video stills could be extracted for this post".to_string();
        return Err(error);
    }
    let media_position = document
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .map(|node| node.position.clone())
        .unwrap_or(NodePosition { x: 0.0, y: 0.0 });
    let deck_id = state::new_id();
    let mut image_ids = Vec::with_capacity(stills.len());
    let mut image_nodes = Vec::with_capacity(stills.len());
    for (index, bytes) in stills.into_iter().enumerate() {
        let asset = state
            .storage
            .save_board_image_bytes(&board_id, &bytes, Some(image_extension(&bytes)))
            .map_err(|error| error.payload())?;
        let image_id = state::new_id();
        image_ids.push(image_id.clone());
        image_nodes.push(BoardNode {
            id: image_id,
            node_type: NodeType::Image,
            position: NodePosition {
                x: 16.0 + index as f64 * 20.0,
                y: 16.0 + index as f64 * 20.0,
            },
            width: Some(420.0),
            height: Some(240.0),
            parent_id: Some(deck_id.clone()),
            style: None,
            data: NodeData::Image(ImageNodeData {
                alt: Some(format!("{} still {}", media_title, index + 1)),
                storage_name: Some(asset.storage_name),
                generation: None,
                extra: serde_json::Map::new(),
            }),
        });
    }
    let deck_node = BoardNode {
        id: deck_id.clone(),
        node_type: NodeType::Deck,
        position: NodePosition {
            x: media_position.x + 480.0,
            y: media_position.y + 300.0,
        },
        width: Some(480.0),
        height: Some(320.0),
        parent_id: None,
        style: None,
        data: NodeData::Deck(DeckNodeData {
            title: format!("{} stills", media_title),
            member_order: image_ids,
            expanded: false,
            extra: serde_json::Map::new(),
        }),
    };
    document.nodes.push(deck_node);
    document.nodes.extend(image_nodes);
    document.edges.push(BoardEdge {
        id: state::new_id(),
        source: node_id,
        target: deck_id,
        source_handle: None,
        target_handle: None,
        label: None,
    });
    state.forwarder.track(&board_id);
    let saved = state
        .storage
        .save_board(base_revision, document)
        .await
        .map_err(|error| error.payload())?;
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        board_id,
    );
    Ok(saved)
}

async fn resolve_media(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
    url: &str,
    base_revision: u32,
) -> Result<BoardDocument, CoreError> {
    validate_external_url(url)?;
    let resolved = extractors::resolve_media_post(url).await?;
    let thumbnail = if let Some(thumbnail_url) = resolved.thumbnail_url.as_deref() {
        match extractors::fetch_thumbnail_bytes(thumbnail_url).await {
            Ok(bytes) => state
                .storage
                .save_board_image_bytes(board_id, &bytes, Some(image_extension(&bytes)))
                .ok()
                .map(|asset| asset.storage_name),
            Err(_) => None,
        }
    } else {
        None
    };
    let mut document = state.storage.load_board(board_id).await?;
    let node = document
        .nodes
        .iter_mut()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    match &mut node.data {
        NodeData::MediaPost(data) => {
            data.platform = resolved.platform;
            data.url = resolved.canonical_url;
            data.title = resolved.title;
            data.transcript = resolved.transcript;
            data.transcript_status = Some(resolved.transcript_status);
            data.transcript_language = resolved.transcript_language;
            data.transcript_error = resolved.transcript_error;
            data.thumbnail_storage_name = thumbnail;
        }
        _ => return Err(CoreError::InvalidId),
    }
    state.forwarder.track(board_id);
    state.storage.save_board(base_revision, document).await
}

pub fn validate_external_url(url: &str) -> Result<Url, CoreError> {
    let parsed = Url::parse(url).map_err(|_| CoreError::PathViolation)?;
    match parsed.scheme() {
        "https" | "http" | "mailto" => Ok(parsed),
        _ => Err(CoreError::PathViolation),
    }
}

#[tauri::command]
pub(crate) async fn open_external_url(url: String) -> Result<(), CoreErrorPayload> {
    let parsed = validate_external_url(&url).map_err(|error| error.payload())?;
    spawn_open(&[String::from("--"), parsed.as_str().to_owned()])
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn reveal_node_file(
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
) -> Result<(), CoreErrorPayload> {
    let path = node_asset_path(&state, &board_id, &node_id)
        .await
        .map_err(|error| error.payload())?;
    spawn_open(&[
        "-R".to_owned(),
        "--".to_owned(),
        path.to_string_lossy().into_owned(),
    ])
    .await
    .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn open_node_file(
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
) -> Result<(), CoreErrorPayload> {
    let path = node_asset_path(&state, &board_id, &node_id)
        .await
        .map_err(|error| error.payload())?;
    spawn_open_path(path).await.map_err(|error| error.payload())
}

async fn spawn_open_path(path: PathBuf) -> Result<(), CoreError> {
    tauri::async_runtime::spawn_blocking(move || open_path_owned(&path))
        .await
        .map_err(|_| CoreError::ProcessError)?
}

#[cfg(target_os = "macos")]
fn open_path_owned(path: &Path) -> Result<(), CoreError> {
    let status = std::process::Command::new("open")
        .arg(path)
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

#[cfg(target_os = "windows")]
fn open_path_owned(path: &Path) -> Result<(), CoreError> {
    let status = std::process::Command::new("cmd")
        .args(["/C", "start", ""])
        .arg(path)
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn open_path_owned(path: &Path) -> Result<(), CoreError> {
    let status = std::process::Command::new("xdg-open")
        .arg(path)
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

async fn node_asset_path(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
) -> Result<PathBuf, CoreError> {
    validate_entity_id(board_id)?;
    validate_entity_id(node_id)?;
    let document = state.storage.load_board(board_id).await?;
    let node = document
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    let (folder, storage_name) = match &node.data {
        NodeData::Image(ImageNodeData {
            storage_name: Some(name),
            ..
        }) => ("images", name.as_str()),
        NodeData::Document(DocumentNodeData { meta, .. }) => (
            "files",
            meta.storage_name.as_deref().ok_or(CoreError::InvalidId)?,
        ),
        NodeData::Sketch(sketch) => (
            "images",
            sketch.storage_name.as_deref().ok_or(CoreError::InvalidId)?,
        ),
        NodeData::MediaPost(MediaPostNodeData {
            thumbnail_storage_name: Some(name),
            ..
        }) => ("images", name.as_str()),
        _ => return Err(CoreError::InvalidId),
    };
    state
        .storage
        .resolve_board_asset_path(board_id, folder, storage_name)
}

async fn spawn_open(args: &[String]) -> Result<(), CoreError> {
    let owned = args.to_vec();
    tauri::async_runtime::spawn_blocking(move || open_owned(&owned))
        .await
        .map_err(|_| CoreError::ProcessError)?
}

#[cfg(target_os = "macos")]
fn open_owned(owned: &[String]) -> Result<(), CoreError> {
    let status = std::process::Command::new("open")
        .args(owned)
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

#[cfg(target_os = "windows")]
fn open_owned(owned: &[String]) -> Result<(), CoreError> {
    use std::os::windows::process::CommandExt;
    if owned.len() == 2 && owned[0] == "-R" {
        let mut command = std::process::Command::new("explorer.exe");
        command.raw_arg(format!("/select,\"{}\"", owned[1]));
        return if command.spawn().is_ok() {
            Ok(())
        } else {
            Err(CoreError::ProcessError)
        };
    }
    if owned.first().map(String::as_str) == Some("-R") {
        let path = owned
            .iter()
            .rev()
            .find(|arg| arg.as_str() != "-R" && arg.as_str() != "--")
            .ok_or(CoreError::ProcessError)?;
        let mut command = std::process::Command::new("explorer.exe");
        command.raw_arg(format!("/select,\"{path}\""));
        return if command.spawn().is_ok() {
            Ok(())
        } else {
            Err(CoreError::ProcessError)
        };
    }
    let target = owned
        .iter()
        .rev()
        .find(|arg| arg.as_str() != "--")
        .ok_or(CoreError::ProcessError)?;
    let status = std::process::Command::new("rundll32.exe")
        .args(["url.dll,FileProtocolHandler", target])
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn open_owned(owned: &[String]) -> Result<(), CoreError> {
    let target = owned
        .iter()
        .rev()
        .find(|arg| arg.as_str() != "--" && arg.as_str() != "-R")
        .ok_or(CoreError::ProcessError)?;
    let status = std::process::Command::new("xdg-open")
        .arg(target)
        .status()
        .map_err(|_| CoreError::ProcessError)?;
    if status.success() {
        Ok(())
    } else {
        Err(CoreError::ProcessError)
    }
}

#[tauri::command]
pub(crate) fn approvals_list_pending(
    state: State<'_, state::AppState>,
) -> Result<Vec<state::PendingApprovalBody>, CoreErrorPayload> {
    Ok(state::approval_views(&state.approvals))
}

#[tauri::command]
pub(crate) fn approvals_resolve(
    state: State<'_, state::AppState>,
    approval_id: String,
    decision: ApprovalDecision,
    input_sha256: String,
) -> Result<(), CoreErrorPayload> {
    ok(state
        .approvals
        .resolve(&approval_id, decision, &input_sha256))
}

#[tauri::command]
pub(crate) fn turns_list_active(
    state: State<'_, state::AppState>,
) -> Result<Vec<ActiveTurnDto>, CoreErrorPayload> {
    Ok(state
        .turns
        .list()
        .into_iter()
        .map(|(turn_id, board_id, node_id)| ActiveTurnDto {
            turn_id,
            board_id,
            node_id,
        })
        .collect())
}

#[tauri::command]
pub(crate) async fn chat_stream(
    app: AppHandle,
    state: State<'_, state::AppState>,
    request: ChatStreamRequest,
    channel: Channel<branchspace_core::models::StreamEvent>,
) -> Result<u32, CoreErrorPayload> {
    streaming::chat_stream(&app, &state, request, channel)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) fn chat_cancel(
    state: State<'_, state::AppState>,
    turn_id: String,
) -> Result<(), CoreErrorPayload> {
    state.cancel_turn(&turn_id);
    Ok(())
}

#[tauri::command]
pub(crate) async fn edit_text_ai(
    state: State<'_, state::AppState>,
    request: EditTextAiRequest,
    channel: Channel<branchspace_core::models::StreamEvent>,
) -> Result<(), CoreErrorPayload> {
    streaming::edit_text_ai(&state, request, channel)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn generate_image(
    state: State<'_, state::AppState>,
    request: GenerateImageRequest,
    channel: Channel<branchspace_core::models::StreamEvent>,
) -> Result<(), CoreErrorPayload> {
    streaming::generate_image(&state, request, channel)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn generate_title(
    state: State<'_, state::AppState>,
    request: GenerateTitleRequest,
    channel: Channel<branchspace_core::models::StreamEvent>,
) -> Result<(), CoreErrorPayload> {
    streaming::generate_title(&state, request, channel)
        .await
        .map(|_| ())
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn transcribe_audio(
    state: State<'_, state::AppState>,
    request: TranscribeAudioRequest,
    channel: Channel<branchspace_core::models::StreamEvent>,
) -> Result<(), CoreErrorPayload> {
    streaming::transcribe_audio(&state, request, channel)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) fn bridge_respond(
    state: State<'_, state::AppState>,
    result: BridgeResult,
) -> Result<(), CoreErrorPayload> {
    ok(state.bridge.respond(result))
}

#[tauri::command]
pub(crate) fn quick_window_show(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<QuickWindowState, CoreErrorPayload> {
    ok(show_quick(&app, &state, true))
}

#[tauri::command]
pub(crate) fn quick_window_hide(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<QuickWindowState, CoreErrorPayload> {
    ok(show_quick(&app, &state, false))
}

#[tauri::command]
pub(crate) fn quick_window_toggle(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<QuickWindowState, CoreErrorPayload> {
    let visible = state.quick_snapshot().visible;
    ok(show_quick(&app, &state, !visible))
}

#[tauri::command]
pub(crate) fn quick_window_set_mode(
    app: AppHandle,
    state: State<'_, state::AppState>,
    mode: QuickWindowMode,
) -> Result<QuickWindowState, CoreErrorPayload> {
    ok(set_quick_mode(&app, &state, mode))
}

fn set_quick_mode(
    app: &AppHandle,
    state: &state::AppState,
    mode: QuickWindowMode,
) -> Result<QuickWindowState, CoreError> {
    show_quick(app, state, true)?;
    Ok(state.update_quick(|quick| quick.mode = mode))
}

fn show_quick(
    app: &AppHandle,
    state: &state::AppState,
    visible: bool,
) -> Result<QuickWindowState, CoreError> {
    let window = app
        .get_webview_window("quick-window")
        .ok_or(CoreError::IoError)?;
    if visible {
        window.show().map_err(|_| CoreError::IoError)?;
        let _ = window.set_focus();
    } else {
        window.hide().map_err(|_| CoreError::IoError)?;
    }
    Ok(state.update_quick(|quick| quick.visible = visible))
}

#[tauri::command]
pub(crate) async fn quick_save_note(
    app: AppHandle,
    state: State<'_, state::AppState>,
    text: String,
) -> Result<QuickSaveResult, CoreErrorPayload> {
    let saved = save_quick_note(&state, &text)
        .await
        .map_err(|error| error.payload())?;
    state.sync.trigger_auto_push(
        app,
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        saved.board_id.clone(),
    );
    Ok(saved)
}

async fn save_quick_note(
    state: &state::AppState,
    text: &str,
) -> Result<QuickSaveResult, CoreError> {
    let existing = state
        .storage
        .list_boards()?
        .into_iter()
        .find(|board| board.name == QUICK_CAPTURES);
    let mut document = if let Some(found) = existing {
        state.storage.load_board(&found.id).await?
    } else {
        let created = state.storage.create_board(QUICK_CAPTURES, None)?;
        state.forwarder.track(&created.id);
        created
    };
    let node_id = state::new_id();
    let index = document.nodes.len();
    document.nodes.push(BoardNode {
        id: node_id.clone(),
        node_type: NodeType::Note,
        position: NodePosition {
            x: 120.0 + index as f64 * 24.0,
            y: 120.0,
        },
        width: Some(340.0),
        height: Some(460.0),
        parent_id: None,
        style: None,
        data: NodeData::Note(NoteNodeData {
            font_size: None,
            markdown: text.to_owned(),
            size: NoteSize::Portrait,
            version: 1,
            extra: serde_json::Map::new(),
        }),
    });
    let revision = document.revision;
    let board_id = document.id.clone();
    state.forwarder.track(&board_id);
    let saved = state.storage.save_board(revision, document).await?;
    Ok(QuickSaveResult {
        board_id: saved.id,
        node_id,
    })
}

#[tauri::command]
pub(crate) fn quick_open_board(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: Option<String>,
) -> Result<(), CoreErrorPayload> {
    ok(open_board(&app, &state, &board_id, node_id))
}

fn open_board(
    app: &AppHandle,
    state: &state::AppState,
    board_id: &str,
    node_id: Option<String>,
) -> Result<(), CoreError> {
    validate_entity_id(board_id)?;
    if let Some(node_id) = node_id.as_deref() {
        validate_entity_id(node_id)?;
    }
    let window = app.get_webview_window("main").ok_or(CoreError::IoError)?;
    window.show().map_err(|_| CoreError::IoError)?;
    let _ = window.unminimize();
    let _ = window.set_focus();
    app.emit_to(
        "main",
        "quick://open",
        QuickOpenPayload {
            board_id: board_id.to_owned(),
            node_id,
        },
    )
    .map_err(|_| CoreError::IoError)?;
    let _ = show_quick(app, state, false);
    Ok(())
}

pub fn install_shortcut(app: &AppHandle, next: &str) -> Result<(), CoreError> {
    let app_state = app.state::<state::AppState>();
    let mut current = state::lock(&app_state.shortcut);
    if *current == next {
        return Ok(());
    }
    if next.trim().is_empty() {
        if !current.is_empty() {
            let previous =
                Shortcut::from_str(current.as_str()).map_err(|_| CoreError::ProcessError)?;
            app.global_shortcut()
                .unregister(previous)
                .map_err(|_| CoreError::ProcessError)?;
        }
        current.clear();
        return Ok(());
    }
    let parsed = parse_shortcut(next)?;
    let previous = if current.is_empty() {
        None
    } else {
        Shortcut::from_str(current.as_str()).ok()
    };
    if previous.as_ref() == Some(&parsed) {
        *current = next.to_owned();
        return Ok(());
    }
    app.global_shortcut()
        .on_shortcut(parsed, |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                if let Some(state) = app.try_state::<state::AppState>() {
                    let visible = state.quick_snapshot().visible;
                    let _ = show_quick(app, &state, !visible);
                }
            }
        })
        .map_err(|_| CoreError::ProcessError)?;
    if let Some(previous) = previous.filter(|previous| previous != &parsed) {
        let _ = app.global_shortcut().unregister(previous);
    }
    *current = next.to_owned();
    Ok(())
}

#[tauri::command]
pub(crate) fn sync_get_config(
    state: State<'_, state::AppState>,
) -> Result<SyncConfig, CoreErrorPayload> {
    ok(hydrate_sync_config(&state.storage, state.secrets.as_ref()))
}

#[tauri::command]
pub(crate) fn sync_update_config(
    app: AppHandle,
    state: State<'_, state::AppState>,
    config: SyncConfig,
) -> Result<SyncConfig, CoreErrorPayload> {
    let running = state.sync.local_urls();
    let saved = apply_sync_config_update(
        &state.storage,
        state.secrets.as_ref(),
        config,
        running.as_ref(),
    )
    .map_err(|error| error.payload())?;
    state.sync.restart_sse_watcher(
        app.clone(),
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        Arc::clone(&state.forwarder),
    );
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(saved)
}

#[tauri::command]
pub(crate) fn sync_set_token(
    app: AppHandle,
    state: State<'_, state::AppState>,
    token: String,
) -> Result<(), CoreErrorPayload> {
    let restart = state
        .sync
        .prepare_shared_token(state.secrets.as_ref(), &token)
        .map_err(|error| error.payload())?;
    if let Some((port, allow_lan)) = restart {
        tauri::async_runtime::block_on(state.sync.start_local_relay(
            &state.storage,
            state.secrets.as_ref(),
            Some(port),
            Some(allow_lan),
        ))
        .map_err(|error| error.payload())?;
    }
    state.sync.restart_sse_watcher(
        app.clone(),
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        Arc::clone(&state.forwarder),
    );
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(())
}

#[tauri::command]
pub(crate) fn sync_clear_token(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<(), CoreErrorPayload> {
    clear_relay_token(state.secrets.as_ref()).map_err(|error| error.payload())?;
    state.sync.restart_sse_watcher(
        app.clone(),
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        Arc::clone(&state.forwarder),
    );
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(())
}

#[tauri::command]
pub(crate) async fn sync_pick_folder(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<Option<SyncConfig>, CoreErrorPayload> {
    let paths = pick_paths(&app, false)
        .await
        .map_err(|error| error.payload())?;
    let Some(path) = paths.into_iter().next() else {
        return Ok(None);
    };
    let name = state
        .storage
        .bind_sync_folder(&path)
        .map_err(|error| error.payload())?;
    let mut cfg = state
        .storage
        .load_sync_config()
        .map_err(|error| error.payload())?;
    cfg.folder_display_name = Some(name);
    cfg.has_folder_target = true;
    if cfg.mode == SyncMode::Off {
        cfg.mode = SyncMode::Folder;
    }
    state
        .storage
        .save_sync_config(&cfg)
        .map_err(|error| error.payload())?;
    state.sync.restart_sse_watcher(
        app.clone(),
        Arc::clone(&state.storage),
        Arc::clone(&state.secrets),
        Arc::clone(&state.forwarder),
    );
    let hydrated = hydrate_sync_config(&state.storage, state.secrets.as_ref())
        .map_err(|error| error.payload())?;
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(Some(hydrated))
}

#[tauri::command]
pub(crate) async fn sync_start_local_relay(
    app: AppHandle,
    state: State<'_, state::AppState>,
    port: Option<u16>,
    allow_lan: Option<bool>,
) -> Result<LocalRelayStatus, CoreErrorPayload> {
    let status = state
        .sync
        .start_local_relay(&state.storage, state.secrets.as_ref(), port, allow_lan)
        .await
        .map_err(|error| error.payload())?;
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(status)
}

#[tauri::command]
pub(crate) fn sync_stop_local_relay(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<LocalRelayStatus, CoreErrorPayload> {
    let status = state.sync.stop_local_relay(state.secrets.as_ref());
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(status)
}

#[tauri::command]
pub(crate) async fn sync_test_connection(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<SyncStatusSnapshot, CoreErrorPayload> {
    match state
        .sync
        .test_connection(&state.storage, state.secrets.as_ref())
        .await
    {
        Ok(snapshot) => {
            let _ = app.emit("sync://status", &snapshot);
            Ok(snapshot)
        }
        Err(error) => {
            state
                .sync
                .emit_status(&app, &state.storage, state.secrets.as_ref());
            Err(error.payload())
        }
    }
}

#[tauri::command]
pub(crate) fn sync_status(
    state: State<'_, state::AppState>,
) -> Result<SyncStatusSnapshot, CoreErrorPayload> {
    ok(state.sync.snapshot(&state.storage, state.secrets.as_ref()))
}

#[tauri::command]
pub(crate) async fn sync_list_remote(
    state: State<'_, state::AppState>,
) -> Result<RemoteSyncList, CoreErrorPayload> {
    state
        .sync
        .list_remote(&state.storage, state.secrets.as_ref())
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn sync_board_enable(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<SyncResult, CoreErrorPayload> {
    validate_entity_id(&board_id).map_err(|error| error.payload())?;
    remember_synced_board(&state, &board_id).map_err(|error| error.payload())?;
    let result = state
        .sync
        .push_tracked(&state.storage, state.secrets.as_ref(), &board_id)
        .await
        .map_err(|error| error.payload())?;
    track_synced(&state.forwarder, &result);
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(result)
}

#[tauri::command]
pub(crate) async fn sync_board_disable(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    remove_remote: Option<bool>,
) -> Result<SyncConfig, CoreErrorPayload> {
    validate_entity_id(&board_id).map_err(|error| error.payload())?;
    if remove_remote == Some(true) {
        state
            .sync
            .remove_remote_board(&state.storage, state.secrets.as_ref(), &board_id)
            .await
            .map_err(|error| error.payload())?;
    }
    let mut cfg = state
        .storage
        .load_sync_config()
        .map_err(|error| error.payload())?;
    cfg.synced_board_ids.retain(|id| id != &board_id);
    state
        .storage
        .save_sync_config(&cfg)
        .map_err(|error| error.payload())?;
    let hydrated = hydrate_sync_config(&state.storage, state.secrets.as_ref())
        .map_err(|error| error.payload())?;
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(hydrated)
}

#[tauri::command]
pub(crate) async fn sync_board_push(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<SyncResult, CoreErrorPayload> {
    let result = state
        .sync
        .push_tracked(&state.storage, state.secrets.as_ref(), &board_id)
        .await
        .map_err(|error| error.payload())?;
    track_synced(&state.forwarder, &result);
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(result)
}

#[tauri::command]
pub(crate) async fn sync_board_pull(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<SyncResult, CoreErrorPayload> {
    validate_entity_id(&board_id).map_err(|error| error.payload())?;
    remember_synced_board(&state, &board_id).map_err(|error| error.payload())?;
    let result = state
        .sync
        .pull_tracked(&state.storage, state.secrets.as_ref(), &board_id)
        .await
        .map_err(|error| error.payload())?;
    track_synced(&state.forwarder, &result);
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(result)
}

#[tauri::command]
pub(crate) async fn sync_now(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<Vec<SyncResult>, CoreErrorPayload> {
    let results = state
        .sync
        .sync_all_tracked(&state.storage, state.secrets.as_ref())
        .await
        .map_err(|error| error.payload())?;
    for result in &results {
        track_synced(&state.forwarder, result);
    }
    state
        .sync
        .emit_status(&app, &state.storage, state.secrets.as_ref());
    Ok(results)
}

#[tauri::command]
pub(crate) async fn share_prepare(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<SharePrepared, CoreErrorPayload> {
    let page_bodies = share_page_bodies(&state, &board_id)
        .await
        .map_err(|error| error.payload())?;
    share::prepare_share_with_pages(&state.storage, &board_id, &page_bodies)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn share_publish(
    state: State<'_, state::AppState>,
    board_id: String,
    choices: ShareChoices,
) -> Result<SharePublished, CoreErrorPayload> {
    let (cfg, token) = share_relay(&state).map_err(|error| error.payload())?;
    let page_bodies = share_page_bodies(&state, &board_id)
        .await
        .map_err(|error| error.payload())?;
    share::publish_share_to_relay_with_pages(
        &state.storage,
        &cfg,
        &token,
        &board_id,
        &choices,
        &page_bodies,
    )
    .await
    .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn share_unpublish(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<ShareStatus, CoreErrorPayload> {
    let (cfg, token) = share_relay(&state).map_err(|error| error.payload())?;
    share::unpublish_share_on_relay(&state.storage, &cfg, &token, &board_id)
        .await
        .map_err(|error| error.payload())?;
    ok(share::get_share_status(&state.storage, &board_id))
}

#[tauri::command]
pub(crate) fn share_status(
    state: State<'_, state::AppState>,
    board_id: String,
) -> Result<ShareStatus, CoreErrorPayload> {
    ok(share::get_share_status(&state.storage, &board_id))
}

#[tauri::command]
pub(crate) async fn share_export_html(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    choices: ShareChoices,
) -> Result<Option<ShareExportResult>, CoreErrorPayload> {
    let page_bodies = share_page_bodies(&state, &board_id)
        .await
        .map_err(|error| error.payload())?;
    let (package, audit) =
        share::build_portable_package_with_pages(&state.storage, &board_id, &choices, &page_bodies)
            .await
            .map_err(|error| error.payload())?;
    let html = share::render_share_html(&package.bundle, Some(&package.inline_assets), None);
    let bytes = html.into_bytes();
    let stem = package
        .bundle
        .slug
        .filter(|slug| !slug.is_empty())
        .unwrap_or_else(|| safe_export_stem(&package.bundle.title));
    save_export(
        &app,
        &format!("{stem}.html"),
        "HTML",
        &["html"],
        &bytes,
        audit,
    )
    .await
}

#[tauri::command]
pub(crate) async fn share_export_bundle(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    choices: ShareChoices,
) -> Result<Option<ShareExportResult>, CoreErrorPayload> {
    let page_bodies = share_page_bodies(&state, &board_id)
        .await
        .map_err(|error| error.payload())?;
    let (bytes, exported) =
        share::export_portable_with_pages(&state.storage, &board_id, &choices, &page_bodies)
            .await
            .map_err(|error| error.payload())?;
    save_export(
        &app,
        &exported.file_name,
        "BranchSpace",
        &["branchspace"],
        &bytes,
        exported.audit,
    )
    .await
}

#[tauri::command]
pub(crate) async fn share_export_json_canvas(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    choices: ShareChoices,
) -> Result<Option<ShareExportResult>, CoreErrorPayload> {
    let mut board = state
        .storage
        .load_board(&board_id)
        .await
        .map_err(|error| error.payload())?;
    if !choices.hidden_node_ids.is_empty() {
        let mut hidden: std::collections::HashSet<&str> =
            choices.hidden_node_ids.iter().map(String::as_str).collect();
        loop {
            let before = hidden.len();
            let more: Vec<&str> = board
                .nodes
                .iter()
                .filter(|node| {
                    node.parent_id
                        .as_deref()
                        .is_some_and(|parent| hidden.contains(parent))
                })
                .map(|node| node.id.as_str())
                .collect();
            hidden.extend(more);
            if hidden.len() == before {
                break;
            }
        }
        let hidden_owned: std::collections::HashSet<String> =
            hidden.into_iter().map(str::to_owned).collect();
        board
            .nodes
            .retain(|node| !hidden_owned.contains(node.id.as_str()));
        board.edges.retain(|edge| {
            !hidden_owned.contains(edge.source.as_str())
                && !hidden_owned.contains(edge.target.as_str())
        });
    }
    let (json, redacted_secrets) = branchspace_core::json_canvas::export_json_canvas_json(&board)
        .map_err(|error| error.payload())?;
    let title = choices.title.trim();
    let stem = if title.is_empty() {
        safe_export_stem(&board.name)
    } else {
        safe_export_stem(title)
    };
    save_export(
        &app,
        &format!("{stem}.canvas"),
        "JSON Canvas",
        &["canvas"],
        json.as_bytes(),
        ShareAssetAudit {
            redacted_secrets,
            ..ShareAssetAudit::default()
        },
    )
    .await
}

#[tauri::command]
pub(crate) async fn share_import_json_canvas(
    state: State<'_, state::AppState>,
    raw_json: String,
    board_name: String,
) -> Result<BoardDocument, CoreErrorPayload> {
    let mut imported = branchspace_core::json_canvas::import_json_canvas(&raw_json, &board_name)
        .map_err(|error| error.payload())?;
    let created = state
        .storage
        .create_board(&imported.name, None)
        .map_err(|error| error.payload())?;
    imported.id = created.id;
    imported.revision = created.revision;
    imported.created_at = created.created_at;
    state
        .storage
        .save_board(created.revision, imported)
        .await
        .map_err(|error| error.payload())
}

#[tauri::command]
pub(crate) async fn share_remix_from_url(
    state: State<'_, state::AppState>,
    url: String,
) -> Result<BoardDocument, CoreErrorPayload> {
    let cfg = state
        .storage
        .load_sync_config()
        .map_err(|error| error.payload())?;
    let document = share::fetch_remix_from_url(&state.storage, &cfg, &url)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&document.id);
    Ok(document)
}

#[tauri::command]
pub(crate) async fn share_remix_from_file(
    app: AppHandle,
    state: State<'_, state::AppState>,
) -> Result<Option<BoardDocument>, CoreErrorPayload> {
    let Some(path) = pick_remix_file(&app)
        .await
        .map_err(|error| error.payload())?
    else {
        return Ok(None);
    };
    let bytes = read_capped_file(&path, EXPORT_READ_LIMIT).map_err(|error| error.payload())?;
    let package: PortableSharePackage =
        serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError.payload())?;
    let document = share::import_remix_package(&state.storage, package)
        .await
        .map_err(|error| error.payload())?;
    state.forwarder.track(&document.id);
    Ok(Some(document))
}

fn remember_synced_board(state: &state::AppState, board_id: &str) -> Result<(), CoreError> {
    let mut cfg = state.storage.load_sync_config()?;
    if !cfg.synced_board_ids.iter().any(|id| id == board_id) {
        cfg.synced_board_ids.push(board_id.to_owned());
    }
    state.storage.save_sync_config(&cfg)
}

async fn share_page_bodies(
    state: &state::AppState,
    board_id: &str,
) -> Result<std::collections::HashMap<String, String>, CoreError> {
    let board = state.storage.load_board(board_id).await?;
    Ok(crate::page_bridge::page_bodies(
        &board,
        state.storage.data_root(),
    ))
}

fn share_relay(state: &state::AppState) -> Result<(SyncConfig, String), CoreError> {
    let mut cfg = state.storage.load_sync_config()?;
    if cfg
        .relay_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .is_none()
    {
        cfg.relay_url = state.sync.running_local_url();
    }
    if cfg
        .relay_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .is_none()
    {
        return Err(CoreError::BridgeUnavailable);
    }
    let token = load_relay_token(state.secrets.as_ref())?;
    Ok((cfg, token))
}

fn text_export_payload(extension: &str, body: String) -> (Vec<u8>, u32) {
    if extension.eq_ignore_ascii_case("md") || extension.eq_ignore_ascii_case("markdown") {
        let (redacted, count) = branchspace_core::share::redact_export_secrets(&body);
        return (redacted.into_bytes(), count);
    }
    let mut bytes = body.into_bytes();
    if extension.eq_ignore_ascii_case("csv") && !bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let mut with_bom = Vec::with_capacity(bytes.len() + 3);
        with_bom.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
        with_bom.extend_from_slice(&bytes);
        bytes = with_bom;
    }
    (bytes, 0)
}

#[tauri::command]
pub(crate) async fn save_text_export(
    app: AppHandle,
    suggested_name: String,
    mime: String,
    body: String,
) -> Result<Option<ShareExportResult>, CoreErrorPayload> {
    let extension = Path::new(&suggested_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_owned)
        .or_else(|| extension_for_mime(&mime).map(str::to_owned))
        .unwrap_or_else(|| "txt".to_owned());
    let file_name = if Path::new(&suggested_name).extension().is_some() {
        suggested_name.clone()
    } else {
        format!("{suggested_name}.{extension}")
    };
    let Some(path) = save_dialog(&app, &file_name, "Export", &[extension.as_str()])
        .await
        .map_err(|error| error.payload())?
    else {
        return Ok(None);
    };
    let (bytes, redacted_secrets) = text_export_payload(&extension, body);
    write_private_file(&path, &bytes).map_err(|error| error.payload())?;
    let saved_name = file_basename(&path).map_err(|error| error.payload())?;
    Ok(Some(ShareExportResult {
        file_name: saved_name,
        byte_len: bytes.len(),
        audit: ShareAssetAudit {
            redacted_secrets,
            ..ShareAssetAudit::default()
        },
    }))
}

#[tauri::command]
pub(crate) async fn export_node_asset(
    app: AppHandle,
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    suggested_name: Option<String>,
) -> Result<Option<String>, CoreErrorPayload> {
    let board = state
        .storage
        .load_board(&board_id)
        .await
        .map_err(|error| error.payload())?;
    let node = board
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or_else(|| CoreError::InvalidId.payload())?;
    let (bytes, default_name) = match node_asset_path(&state, &board_id, &node_id).await {
        Ok(path) => {
            let bytes = std::fs::read(&path).map_err(|_| CoreError::IoError.payload())?;
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("asset")
                .to_owned();
            (bytes, name)
        }
        Err(_) => {
            let value = serde_json::to_value(&node.data)
                .map_err(|_| CoreError::SerializationError.payload())?;
            let decoded = find_data_uri(&value)
                .and_then(decode_data_uri)
                .ok_or_else(|| CoreError::InvalidId.payload())?;
            let name = format!(
                "asset.{}",
                decoded.extension.unwrap_or_else(|| "bin".to_owned())
            );
            (decoded.bytes, name)
        }
    };
    let file_name = suggested_name
        .filter(|name| !name.trim().is_empty())
        .unwrap_or(default_name);
    let extension = Path::new(&file_name)
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("bin");
    let Some(path) = save_dialog(&app, &file_name, "Asset", &[extension])
        .await
        .map_err(|error| error.payload())?
    else {
        return Ok(None);
    };
    write_private_file(&path, &bytes).map_err(|error| error.payload())?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

fn extension_for_mime(mime: &str) -> Option<&'static str> {
    match mime.trim().to_ascii_lowercase().as_str() {
        "text/csv" => Some("csv"),
        "text/plain" => Some("txt"),
        "text/markdown" => Some("md"),
        "application/json" => Some("json"),
        "text/html" => Some("html"),
        _ => None,
    }
}

fn find_data_uri(value: &serde_json::Value) -> Option<&str> {
    match value {
        serde_json::Value::String(text) if text.starts_with("data:") => Some(text),
        serde_json::Value::Array(items) => items.iter().find_map(find_data_uri),
        serde_json::Value::Object(map) => map.values().find_map(find_data_uri),
        _ => None,
    }
}

struct DecodedDataUri {
    bytes: Vec<u8>,
    extension: Option<String>,
}

fn decode_data_uri(uri: &str) -> Option<DecodedDataUri> {
    let (header, data) = uri.strip_prefix("data:")?.split_once(',')?;
    if !header.ends_with(";base64") {
        return None;
    }
    let mime = header.trim_end_matches(";base64");
    let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, data).ok()?;
    let extension = match mime {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        "image/svg+xml" => Some("svg"),
        "application/pdf" => Some("pdf"),
        _ => None,
    }
    .map(str::to_owned);
    Some(DecodedDataUri { bytes, extension })
}

async fn save_export(
    app: &AppHandle,
    file_name: &str,
    filter_name: &str,
    extensions: &[&str],
    bytes: &[u8],
    audit: branchspace_core::models::ShareAssetAudit,
) -> Result<Option<ShareExportResult>, CoreErrorPayload> {
    let Some(path) = save_dialog(app, file_name, filter_name, extensions)
        .await
        .map_err(|error| error.payload())?
    else {
        return Ok(None);
    };
    write_private_file(&path, bytes).map_err(|error| error.payload())?;
    let saved_name = file_basename(&path).map_err(|error| error.payload())?;
    Ok(Some(ShareExportResult {
        file_name: saved_name,
        byte_len: bytes.len(),
        audit,
    }))
}

async fn save_dialog(
    app: &AppHandle,
    file_name: &str,
    filter_name: &str,
    extensions: &[&str],
) -> Result<Option<PathBuf>, CoreError> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(file_name)
        .add_filter(filter_name, extensions)
        .save_file(move |picked| {
            let _ = sender.send(picked);
        });
    let picked = receiver.await.map_err(|_| CoreError::IoError)?;
    match picked {
        None => Ok(None),
        Some(file) => Ok(Some(
            file.into_path().map_err(|_| CoreError::PathViolation)?,
        )),
    }
}

async fn pick_remix_file(app: &AppHandle) -> Result<Option<PathBuf>, CoreError> {
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("BranchSpace", &["branchspace", "json"])
        .pick_file(move |picked| {
            let _ = sender.send(picked);
        });
    let picked = receiver.await.map_err(|_| CoreError::IoError)?;
    match picked {
        None => Ok(None),
        Some(file) => Ok(Some(
            file.into_path().map_err(|_| CoreError::PathViolation)?,
        )),
    }
}

fn read_capped_file(path: &Path, max: usize) -> Result<Vec<u8>, CoreError> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| CoreError::PathViolation)?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(CoreError::PathViolation);
    }
    if meta.len() > max as u64 {
        return Err(CoreError::IoError);
    }
    let bytes = std::fs::read(path).map_err(|_| CoreError::IoError)?;
    if bytes.len() > max {
        return Err(CoreError::IoError);
    }
    Ok(bytes)
}

fn file_basename(path: &Path) -> Result<String, CoreError> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(CoreError::PathViolation)?;
    if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains('\0') {
        return Err(CoreError::PathViolation);
    }
    Ok(name.to_owned())
}

fn safe_export_stem(title: &str) -> String {
    let mut out = String::new();
    for ch in title.chars() {
        if ch == '/' || ch == '\\' || ch == ':' || ch == '\0' || ch.is_control() {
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

pub fn parse_shortcut(raw: &str) -> Result<Shortcut, CoreError> {
    Shortcut::from_str(raw).map_err(|_| CoreError::InvalidId)
}

pub(crate) fn startup_shortcut_target(shortcut: &str) -> Option<&str> {
    if shortcut.trim().is_empty() {
        None
    } else if parse_shortcut(shortcut).is_err() {
        Some("Alt+/")
    } else {
        Some(shortcut)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeReaderResult {
    pub text: String,
    pub byte_len: usize,
    pub reader_label: String,
    pub cached: bool,
}

const READER_IMAGE_MAX_BYTES: usize = 3_750_000;
const READER_PDF_MAX_BYTES: usize = 12 * 1024 * 1024;

fn reader_extraction_prompt(display_name: &str, is_pdf: bool) -> String {
    let kind = if is_pdf { "PDF document" } else { "image" };
    format!(
        "Extract all text, tables, numbers, and key visual/structural details from this {kind} ('{display_name}') in clean Korean/original-language Markdown so downstream AI agents can read it accurately without re-parsing the file. Preserve reading order and table structure."
    )
}

#[tauri::command]
pub(crate) async fn node_extract_with_reader(
    state: State<'_, state::AppState>,
    board_id: String,
    node_id: String,
    reader_mode: String,
    provider_id: Option<String>,
    model_id: Option<String>,
    force: Option<bool>,
) -> Result<NodeReaderResult, CoreErrorPayload> {
    ok(extract_with_reader(
        &state,
        &board_id,
        &node_id,
        &reader_mode,
        provider_id.as_deref(),
        model_id.as_deref(),
        force.unwrap_or(false),
    )
    .await)
}

async fn extract_with_reader(
    state: &state::AppState,
    board_id: &str,
    node_id: &str,
    reader_mode: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
    force: bool,
) -> Result<NodeReaderResult, CoreError> {
    validate_entity_id(board_id)?;
    validate_entity_id(node_id)?;
    let reader_mode = match reader_mode {
        "os-ocr" => "os-ocr",
        "ai" => "ai",
        _ => return Err(CoreError::InvalidId),
    };
    let requested_provider_id = (reader_mode == "ai").then_some(provider_id).flatten();
    let requested_model_id = (reader_mode == "ai").then_some(model_id).flatten();
    if reader_mode == "ai" && (requested_provider_id.is_none() || requested_model_id.is_none()) {
        return Err(CoreError::ProviderError);
    }
    let board = state.storage.load_board(board_id).await?;
    let node = board
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .ok_or(CoreError::InvalidId)?;
    let (folder, storage_name, display_name, is_pdf, mime) = match &node.data {
        NodeData::Document(document) => {
            let storage_name = document
                .meta
                .storage_name
                .clone()
                .filter(|name| !name.is_empty())
                .ok_or(CoreError::InvalidId)?;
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
            (
                "files",
                storage_name,
                document.meta.display_name.clone(),
                is_pdf,
                document
                    .meta
                    .mime
                    .clone()
                    .unwrap_or_else(|| "application/pdf".to_owned()),
            )
        }
        NodeData::Image(image) => {
            let storage_name = image
                .storage_name
                .clone()
                .filter(|name| !name.is_empty() && !name.starts_with("data:"))
                .ok_or(CoreError::InvalidId)?;
            let mime = storage_name
                .rsplit('.')
                .next()
                .map(str::to_ascii_lowercase)
                .and_then(|ext| match ext.as_str() {
                    "png" => Some("image/png".to_owned()),
                    "jpg" | "jpeg" => Some("image/jpeg".to_owned()),
                    "gif" => Some("image/gif".to_owned()),
                    "webp" => Some("image/webp".to_owned()),
                    _ => None,
                })
                .ok_or(CoreError::InvalidId)?;
            (
                "images",
                storage_name,
                image.alt.clone().unwrap_or_else(|| "image".to_owned()),
                false,
                mime,
            )
        }
        _ => return Err(CoreError::InvalidId),
    };
    let metadata_matches = !force
        && state
            .storage
            .read_processed_reader_metadata(board_id, node_id)
            .ok()
            .flatten()
            .is_some_and(|metadata| {
                reader_metadata_matches(
                    &metadata,
                    &storage_name,
                    reader_mode,
                    requested_provider_id,
                    requested_model_id,
                )
            });
    if metadata_matches {
        if let Ok(cached) = state.storage.read_node_document_text(board_id, node_id) {
            if !cached.trim().is_empty() {
                return Ok(NodeReaderResult {
                    byte_len: cached.len(),
                    text: cached,
                    reader_label: "cache".to_owned(),
                    cached: true,
                });
            }
        }
    }
    if reader_mode == "os-ocr" && !is_pdf {
        if let NodeData::Document(document) = &node.data {
            let native = state
                .storage
                .read_node_document_text(board_id, node_id)
                .ok()
                .filter(|text| !text.trim().is_empty())
                .or_else(|| document.text.clone().filter(|text| !text.trim().is_empty()))
                .ok_or(CoreError::InvalidId)?;
            return Ok(NodeReaderResult {
                byte_len: native.len(),
                text: native,
                reader_label: "native".to_owned(),
                cached: true,
            });
        }
    }
    let asset_path = state
        .storage
        .resolve_board_asset_path(board_id, folder, &storage_name)?;
    let (reader_label, text) = match reader_mode {
        "os-ocr" => (
            "os-ocr".to_owned(),
            crate::ocr::extract_with_os_ocr(&asset_path, is_pdf).await?,
        ),
        "ai" => {
            let provider_id = requested_provider_id.ok_or(CoreError::ProviderError)?;
            let model_id = requested_model_id.ok_or(CoreError::ProviderError)?;
            let prompt = reader_extraction_prompt(&display_name, is_pdf);
            let text = run_reader_ai(
                state,
                ReaderAiInput {
                    board_id,
                    node_id,
                    asset_path: &asset_path,
                    display_name: &display_name,
                    mime: &mime,
                    is_pdf,
                    provider_id,
                    model_id,
                    prompt: &prompt,
                },
            )
            .await?;
            (format!("ai:{provider_id}/{model_id}"), text)
        }
        _ => return Err(CoreError::InvalidId),
    };
    if text.trim().is_empty() {
        return Err(CoreError::ProcessError);
    }
    // The board may have changed while extraction was running. Never write
    // stale markdown/metadata for a deleted node or a replaced asset.
    let current = state.storage.load_board(board_id).await?;
    let current_storage = current
        .nodes
        .iter()
        .find(|node| node.id == node_id)
        .and_then(|node| match &node.data {
            NodeData::Document(document) => document.meta.storage_name.as_deref(),
            NodeData::Image(image) => image.storage_name.as_deref(),
            _ => None,
        });
    if current_storage != Some(storage_name.as_str()) {
        return Err(CoreError::InvalidId);
    }
    if reader_mode == "os-ocr" && !force {
        if let Ok(Some(metadata)) = state
            .storage
            .read_processed_reader_metadata(board_id, node_id)
        {
            if metadata.reader_mode == "ai" && metadata.storage_name == storage_name {
                if let Ok(cached) = state.storage.read_node_document_text(board_id, node_id) {
                    if !cached.trim().is_empty() {
                        return Ok(NodeReaderResult {
                            byte_len: cached.len(),
                            text: cached,
                            reader_label: "cache".to_owned(),
                            cached: true,
                        });
                    }
                }
            }
        }
    }
    state
        .storage
        .save_processed_markdown(board_id, node_id, &text)?;
    state.storage.save_processed_reader_metadata(
        board_id,
        node_id,
        &ProcessedReaderMetadata {
            storage_name,
            reader_mode: reader_mode.to_owned(),
            provider_id: requested_provider_id.map(str::to_owned),
            model_id: requested_model_id.map(str::to_owned),
        },
    )?;
    Ok(NodeReaderResult {
        byte_len: text.len(),
        text,
        reader_label,
        cached: false,
    })
}

fn reader_metadata_matches(
    metadata: &ProcessedReaderMetadata,
    storage_name: &str,
    reader_mode: &str,
    provider_id: Option<&str>,
    model_id: Option<&str>,
) -> bool {
    metadata.storage_name == storage_name
        && metadata.reader_mode == reader_mode
        && metadata.provider_id.as_deref() == provider_id
        && metadata.model_id.as_deref() == model_id
}

struct ReaderAiInput<'a> {
    board_id: &'a str,
    node_id: &'a str,
    asset_path: &'a std::path::Path,
    display_name: &'a str,
    mime: &'a str,
    is_pdf: bool,
    provider_id: &'a str,
    model_id: &'a str,
    prompt: &'a str,
}

async fn run_reader_ai(
    state: &state::AppState,
    input: ReaderAiInput<'_>,
) -> Result<String, CoreError> {
    let ReaderAiInput {
        board_id,
        node_id,
        asset_path,
        display_name,
        mime,
        is_pdf,
        provider_id,
        model_id,
        prompt,
    } = input;
    let bytes = tokio::fs::read(asset_path)
        .await
        .map_err(|_| CoreError::IoError)?;
    if provider_id == "claude-code" || provider_id == "codex" {
        let cap = if is_pdf {
            READER_PDF_MAX_BYTES
        } else {
            READER_IMAGE_MAX_BYTES
        };
        if bytes.len() > cap {
            return Err(CoreError::ProcessError);
        }
        let mut attachments = Vec::new();
        let mut extra_dirs = Vec::new();
        if let Some(parent) = asset_path.parent() {
            extra_dirs.push(parent.to_path_buf());
        }
        if !is_pdf {
            attachments.push(cli_agents::CliAttachment::image(
                mime.to_owned(),
                base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
                asset_path.to_path_buf(),
                display_name.to_owned(),
            ));
        }
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
        let notify = std::sync::Arc::new(tokio::sync::Notify::new());
        let kind = if provider_id == "claude-code" {
            branchspace_core::models::CliAgentKind::ClaudeCode
        } else {
            branchspace_core::models::CliAgentKind::Codex
        };
        let approvals = std::sync::Arc::clone(&state.approvals);
        let workspace = if matches!(kind, branchspace_core::models::CliAgentKind::Codex) && is_pdf {
            asset_path
                .parent()
                .map(Path::to_path_buf)
                .unwrap_or_else(|| state.storage.config_root().to_path_buf())
        } else {
            state
                .storage
                .resolve_node_workspace(board_id, node_id, None)
                .unwrap_or_else(|_| state.storage.config_root().to_path_buf())
        };
        let cli_prompt = if is_pdf {
            format!(
                "{prompt}\n\nThe PDF file is available at this exact absolute path: \"{}\" (display name: \"{display_name}\"). The PDF bytes are not embedded in this prompt; open and inspect that exact file path instead of relying on the display name.",
                asset_path.display()
            )
        } else {
            prompt.to_owned()
        };
        let run = cli_agents::CliRun {
            prompt: cli_prompt,
            model_id: Some(model_id.to_owned()),
            board_mcp_url: format!("http://{}/mcp/board", state.board_mcp.addr()),
            board_mcp_token: uuid::Uuid::new_v4().to_string(),
            turn_id: uuid::Uuid::new_v4().to_string(),
            events: tx,
            cancel: cancel_rx,
            cancel_notify: std::sync::Arc::clone(&notify),
            binary: None,
            approvals,
            mcp_config_dir: Some(state.storage.config_root().to_path_buf()),
            workspace_dir: Some(workspace),
            reaper: Some(state.reaper.clone()),
            board_id: Some(board_id.to_owned()),
            node_id: Some(node_id.to_owned()),
            extra_mcp: Vec::new(),
            attachments,
            extra_dirs,
            reader_only: true,
        };
        let config = crate::state::load_public_config_for(state).ok();
        // Reader extraction must be strictly read-only: Codex is sandboxed and
        // never allowed to prompt for approval, and Claude runs in plan mode so
        // it can inspect the asset without hanging on interactive approvals.
        let mut claude_options = config
            .as_ref()
            .and_then(|config| config.claude_code_options.clone())
            .unwrap_or_default();
        claude_options.permission_mode = branchspace_core::models::ClaudePermissionMode::Plan;
        let mut codex_options = config
            .as_ref()
            .and_then(|config| config.codex_options.clone())
            .unwrap_or_default();
        codex_options.sandbox_mode = branchspace_core::models::CodexSandboxMode::ReadOnly;
        codex_options.approval_policy = branchspace_core::models::CodexApprovalPolicy::Never;
        let runner = tokio::spawn(async move {
            match kind {
                branchspace_core::models::CliAgentKind::ClaudeCode => {
                    cli_agents::run_claude_code_with_options(run, claude_options).await
                }
                branchspace_core::models::CliAgentKind::Codex => {
                    cli_agents::run_codex_app_server_with_options(run, codex_options).await
                }
            }
        });
        let abort = runner.abort_handle();
        let drain_cancel = cancel_tx.clone();
        let drain_notify = std::sync::Arc::clone(&notify);
        let drained = tokio::time::timeout(std::time::Duration::from_secs(180), async move {
            let mut text = String::new();
            let mut stream_error = false;
            while let Some(event) = rx.recv().await {
                match event {
                    branchspace_core::models::StreamEvent::TextDelta { text: delta } => {
                        text.push_str(&delta);
                    }
                    branchspace_core::models::StreamEvent::Error { .. } => {
                        stream_error = true;
                        let _ = drain_cancel.send(true);
                        drain_notify.notify_waiters();
                        break;
                    }
                    _ => {}
                }
            }
            let runner_result = runner.await;
            if stream_error || !matches!(runner_result, Ok(Ok(()))) || text.trim().is_empty() {
                return Err(CoreError::ProcessError);
            }
            Ok(text)
        })
        .await;
        return match drained {
            Ok(result) => result,
            Err(_) => {
                let _ = cancel_tx.send(true);
                notify.notify_waiters();
                abort.abort();
                Err(CoreError::ProcessError)
            }
        };
    }
    let config = crate::state::load_public_config_for(state)?;
    let provider = config
        .providers
        .iter()
        .find(|provider| provider.id == provider_id)
        .cloned()
        .ok_or(CoreError::ProviderError)?;
    if is_pdf {
        if !providers::provider_supports_pdf(provider.kind, model_id) {
            return Err(CoreError::ProviderError);
        }
    } else if !providers::provider_supports_vision(provider.kind, model_id) {
        return Err(CoreError::ProviderError);
    }
    let secret = state
        .secrets
        .get(&provider_account(&provider.id))?
        .map(|value| value.expose_secret().to_owned())
        .unwrap_or_default();
    let cap = if is_pdf {
        READER_PDF_MAX_BYTES
    } else {
        READER_IMAGE_MAX_BYTES
    };
    if bytes.len() > cap {
        return Err(CoreError::ProcessError);
    }
    let message = branchspace_core::providers::ProviderMessage {
        role: "user".to_owned(),
        content: prompt.to_owned(),
        attachments: vec![branchspace_core::providers::ChatAttachment {
            label: display_name.to_owned(),
            mime_type: mime.to_owned(),
            bytes,
        }],
    };
    let (tx, mut rx) = tokio::sync::mpsc::channel(64);
    let (cancel_tx, cancel_rx) = tokio::sync::watch::channel(false);
    let notify = std::sync::Arc::new(tokio::sync::Notify::new());
    let control = branchspace_core::providers::StreamControl {
        cancel: cancel_rx,
        notify: std::sync::Arc::clone(&notify),
        reasoning_effort: None,
    };
    let provider_clone = provider.clone();
    let secret_clone = secret.clone();
    let model_owned = model_id.to_owned();
    let producer = tokio::spawn(async move {
        branchspace_core::providers::stream_chat(
            &provider_clone,
            &secret_clone,
            &model_owned,
            std::slice::from_ref(&message),
            tx,
            control,
        )
        .await
    });
    let mut text = String::new();
    let mut stream_error = false;
    while let Some(event) = rx.recv().await {
        match event {
            branchspace_core::models::StreamEvent::TextDelta { text: delta } => {
                text.push_str(&delta);
            }
            branchspace_core::models::StreamEvent::Done { .. } => break,
            branchspace_core::models::StreamEvent::Error { .. } => {
                stream_error = true;
                let _ = cancel_tx.send(true);
                notify.notify_waiters();
                break;
            }
            _ => {}
        }
    }
    let producer_result = producer.await;
    if stream_error || !matches!(producer_result, Ok(Ok(()))) || text.trim().is_empty() {
        return Err(CoreError::ProcessError);
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use branchspace_core::models::{ToolApprovalRequest, ToolStatus};
    use branchspace_core::secrets::SecretStore;
    use branchspace_core::storage::StorageManager;
    use serde_json::json;

    #[test]
    fn blank_global_shortcut_stays_off() {
        assert_eq!(startup_shortcut_target(""), None);
        assert_eq!(startup_shortcut_target("   "), None);
        assert_eq!(startup_shortcut_target("Alt+/"), Some("Alt+/"));
        assert_eq!(startup_shortcut_target("not a shortcut"), Some("Alt+/"));
    }

    #[test]
    fn reader_cache_metadata_requires_exact_source_and_reader() {
        let metadata = ProcessedReaderMetadata {
            storage_name: "guide.pdf".to_owned(),
            reader_mode: "ai".to_owned(),
            provider_id: Some("openai".to_owned()),
            model_id: Some("gpt-4o".to_owned()),
        };
        assert!(reader_metadata_matches(
            &metadata,
            "guide.pdf",
            "ai",
            Some("openai"),
            Some("gpt-4o")
        ));
        assert!(!reader_metadata_matches(
            &metadata,
            "replacement.pdf",
            "ai",
            Some("openai"),
            Some("gpt-4o")
        ));
        assert!(!reader_metadata_matches(
            &metadata,
            "guide.pdf",
            "os-ocr",
            None,
            None
        ));
        assert!(!reader_metadata_matches(
            &metadata,
            "guide.pdf",
            "ai",
            Some("openai"),
            Some("gpt-4.1")
        ));
    }

    #[test]
    fn codex_live_cache_handles_empty_stale_and_fresh_entries() {
        let now = std::time::Instant::now();
        assert!(fresh_codex_live_entry(None, now).is_none());
        let entry = CodexLiveEntry {
            models: vec![("gpt-6.2-sol".to_owned(), "GPT-6.2 Sol".to_owned())],
            stored_at: now,
        };
        assert_eq!(
            fresh_codex_live_entry(Some(&entry), now + std::time::Duration::from_secs(1)),
            Some(vec![("gpt-6.2-sol".to_owned(), "GPT-6.2 Sol".to_owned())])
        );
        assert!(fresh_codex_live_entry(
            Some(&entry),
            now + CODEX_LIVE_TTL + std::time::Duration::from_secs(1)
        )
        .is_none());
        let future = CodexLiveEntry {
            models: entry.models.clone(),
            stored_at: now + std::time::Duration::from_secs(1),
        };
        assert_eq!(
            fresh_codex_live_entry(Some(&future), now),
            Some(entry.models)
        );
    }

    #[test]
    fn remove_processed_markdown_drops_reader_sidecar_for_replaced_images() {
        let (root, storage, _secrets) = temp_parts();
        storage
            .save_processed_markdown("board-image", "node-image", "old ocr")
            .expect("markdown");
        storage
            .save_processed_reader_metadata(
                "board-image",
                "node-image",
                &ProcessedReaderMetadata {
                    storage_name: "old.png".to_owned(),
                    reader_mode: "os-ocr".to_owned(),
                    provider_id: None,
                    model_id: None,
                },
            )
            .expect("reader metadata");
        apply_processed_markdown(
            &storage,
            "board-image",
            "node-image",
            ProcessedMarkdown::Remove,
        )
        .expect("clear");
        assert!(storage
            .read_node_document_text("board-image", "node-image")
            .is_err());
        assert_eq!(
            storage
                .read_processed_reader_metadata("board-image", "node-image")
                .expect("metadata"),
            None
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn codex_models_cache_keeps_latest_per_family_in_order() {
        let models = vec![
            json!({"slug": "gpt-6.2-sol"}),
            json!({"slug": "gpt-6.2-astra"}),
            json!({"slug": "gpt-6.1-terra"}),
            json!({"slug": "gpt-reserve"}),
            json!({"slug": "gpt-6.1-sol"}),
            json!({"slug": "gpt-6-astra"}),
            json!({"slug": "gpt-6-sol"}),
            json!({"slug": "gpt-6-luna"}),
            json!({"slug": "gpt-5.6-sol"}),
            json!({"slug": "gpt-5.6-terra"}),
            json!({"slug": "gpt-5.6-luna"}),
            json!({"slug": "codex-auto-review"}),
        ];
        let parsed = parse_codex_models_cache(&json!({ "models": models }).to_string());
        let ids: Vec<&str> = parsed.iter().map(|(slug, _)| slug.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "gpt-6.2-sol",
                "gpt-6.2-astra",
                "gpt-6.1-terra",
                "gpt-6-luna"
            ]
        );
        let names: Vec<&str> = parsed.iter().map(|(_, name)| name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "GPT-6.2 Sol",
                "GPT-6.2 Astra",
                "GPT-6.1 Terra",
                "GPT-6 Luna"
            ]
        );
    }

    #[test]
    fn every_command_is_in_default_capability() {
        let capabilities: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        let permissions = capabilities["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(serde_json::Value::as_str);
        for name in crate::command_acl::TAURI_COMMANDS {
            let permission = format!("allow-{}", name.replace('_', "-"));
            assert!(
                permissions.clone().any(|entry| entry == permission),
                "{permission}"
            );
        }
    }

    #[test]
    fn extracted_text_skips_pdf_and_keeps_plain_text() {
        assert_eq!(
            extracted_text(b"%PDF-1.7 binary", "application/pdf", "scan.pdf"),
            None
        );
        assert_eq!(
            extracted_text(b"hello\nworld", "text/plain", "note.txt").as_deref(),
            Some("hello\nworld")
        );
        assert_eq!(
            extracted_text(&[0xff, 0xfe, 0x00], "application/octet-stream", "blob.bin"),
            None
        );
    }

    #[test]
    fn search_text_preserves_tail_while_snippet_is_truncated() {
        let text = format!("Heading\n{} tail-marker", "a".repeat(200));
        let node = BoardNode {
            id: "node-note".to_owned(),
            node_type: NodeType::Note,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Note(branchspace_core::models::NoteNodeData {
                font_size: None,
                markdown: text,
                size: branchspace_core::models::NoteSize::Portrait,
                version: 1,
                extra: serde_json::Map::new(),
            }),
        };
        let snippet = node_snippet(&node);
        assert!(node_search_text(&node).contains("tail-marker"));
        assert!(!snippet.contains("tail-marker"));
        assert!(snippet.ends_with("..."));
        assert_eq!(snippet.chars().count(), 140);
    }

    #[test]
    fn command_names_cover_the_api_surface() {
        let command_names = crate::command_acl::COMMAND_NAMES;
        assert_eq!(command_names.len(), 102);
        let mut unique = command_names.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 102);
        let source = include_str!("lib.rs");
        let registered = source
            .lines()
            .filter(|line| {
                let trimmed = line.trim();
                trimmed.starts_with("commands::") || trimmed.starts_with("module_commands::")
            })
            .count();
        assert_eq!(registered, 102);
        for name in command_names {
            assert!(
                source.contains(&format!("commands::{name}"))
                    || source.contains(&format!("module_commands::{name}")),
                "{name} is not registered in lib.rs"
            );
        }
        for name in [
            "app_ping",
            "chat_stream",
            "chat_cancel",
            "bridge_respond",
            "provider_clear_credential",
            "media_extract_stills",
            "quick_open_board",
            "models_refresh",
            "sync_get_config",
            "sync_update_config",
            "sync_set_token",
            "sync_clear_token",
            "sync_pick_folder",
            "sync_start_local_relay",
            "sync_stop_local_relay",
            "sync_test_connection",
            "sync_status",
            "sync_list_remote",
            "sync_board_enable",
            "sync_board_disable",
            "sync_board_push",
            "sync_board_pull",
            "sync_now",
            "share_prepare",
            "share_publish",
            "share_unpublish",
            "share_status",
            "share_export_html",
            "share_export_bundle",
            "share_export_json_canvas",
            "share_import_json_canvas",
            "share_remix_from_url",
            "share_remix_from_file",
        ] {
            assert!(command_names.contains(&name), "{name}");
        }
    }

    #[test]
    fn quick_window_commands_are_a_strict_subset() {
        let quick_window_commands = crate::command_acl::QUICK_WINDOW_COMMANDS;
        assert_eq!(quick_window_commands.len(), 18);
        assert!(quick_window_commands.len() < crate::command_acl::TAURI_COMMANDS.len());
        let mut unique = quick_window_commands.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), quick_window_commands.len());
        for name in quick_window_commands {
            assert!(
                crate::command_acl::TAURI_COMMANDS.contains(name),
                "{name} is missing from the main command list"
            );
        }
        for name in [
            "provider_set_credential",
            "mcp_upsert",
            "mcp_set_secret",
            "pick_files",
            "pick_directory",
            "import_node_files",
            "board_delete",
            "sync_set_token",
            "share_publish",
        ] {
            assert!(crate::command_acl::TAURI_COMMANDS.contains(&name), "{name}");
            assert!(
                !quick_window_commands.contains(&name),
                "{name} must stay off the quick window"
            );
        }
    }

    #[test]
    fn command_dtos_serialize_like_api_ts() {
        let summary = BoardSummary {
            id: "board".to_owned(),
            name: "Notes".to_owned(),
            folder: Some("Inbox".to_owned()),
            created_at: 10,
            updated_at: 20,
        };
        let value = serde_json::to_value(&summary).unwrap();
        assert_eq!(value["createdAt"], 10);
        assert_eq!(value["updatedAt"], 20);
        assert_eq!(value["folder"], "Inbox");
        assert!(value.get("created_at").is_none());

        let turn = ActiveTurnDto {
            turn_id: "turn".to_owned(),
            board_id: "board".to_owned(),
            node_id: "node".to_owned(),
        };
        let value = serde_json::to_value(&turn).unwrap();
        assert_eq!(value["turnId"], "turn");
        assert_eq!(value["boardId"], "board");
        assert_eq!(value["nodeId"], "node");

        let saved = QuickSaveResult {
            board_id: "board".to_owned(),
            node_id: "node".to_owned(),
        };
        let value = serde_json::to_value(&saved).unwrap();
        assert_eq!(value["boardId"], "board");
        assert_eq!(value["nodeId"], "node");

        let approval = state::PendingApprovalBody {
            request: ToolApprovalRequest {
                approval_id: "approval".to_owned(),
                turn_id: "turn".to_owned(),
                server_id: "server".to_owned(),
                tool_name: "board_patch_note".to_owned(),
                input: json!({ "markdown": "hi" }),
                input_sha256: "abc".to_owned(),
                byte_len: 12,
            },
            board_id: Some("board".to_owned()),
            node_id: Some("node".to_owned()),
        };
        let value = serde_json::to_value(&approval).unwrap();
        assert!(value.get("request").is_none());
        assert_eq!(value["approvalId"], "approval");
        assert_eq!(value["inputSha256"], "abc");
        assert_eq!(value["boardId"], "board");
        assert_eq!(value["nodeId"], "node");
        assert_eq!(value["byteLen"], 12);

        let group = ModelGroup {
            id: "claude-code".to_owned(),
            label: "Claude Code".to_owned(),
            kind: ModelGroupKind::ClaudeCode,
            models: vec![catalog(
                "claude-code",
                "claude-sonnet-4-5",
                "Claude Sonnet 4.5",
            )],
        };
        let value = serde_json::to_value(&group).unwrap();
        assert_eq!(value["kind"], "claudeCode");
        assert_eq!(value["models"][0]["modelId"], "claude-sonnet-4-5");
        assert_eq!(value["models"][0]["displayName"], "Claude Sonnet 4.5");

        let paths = AppPaths {
            data_dir: "/data".to_owned(),
            config_dir: "/config".to_owned(),
            workspaces_dir: "/work".to_owned(),
        };
        let value = serde_json::to_value(&paths).unwrap();
        assert_eq!(value["dataDir"], "/data");
        assert_eq!(value["configDir"], "/config");
        assert_eq!(value["workspacesDir"], "/work");
        let _ = ToolStatus::Pending;
    }

    #[test]
    fn open_external_url_rejects_disallowed_schemes() {
        assert!(validate_external_url("https://example.com/a").is_ok());
        assert!(validate_external_url("http://example.com").is_ok());
        assert!(validate_external_url("mailto:person@example.com").is_ok());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("file:///etc/passwd").is_err());
        assert!(validate_external_url("data:text/html,hi").is_err());
        assert!(validate_external_url("not a url").is_err());
    }

    #[test]
    fn seeded_providers_match_the_eleven_defaults() {
        let providers = state::default_providers();
        assert_eq!(providers.len(), 11);
        assert_eq!(providers[0].id, "anthropic");
        assert_eq!(providers[9].id, "ollama");
        assert_eq!(
            providers[9].base_url.as_deref(),
            Some("http://127.0.0.1:11434")
        );
        assert_eq!(providers[10].id, "custom");
        assert_eq!(providers[10].kind, ProviderKind::Custom);
    }

    #[test]
    fn shortcut_parser_accepts_alt_slash() {
        assert!(parse_shortcut("Alt+/").is_ok());
        assert!(parse_shortcut("javascript:").is_err());
    }

    fn temp_parts() -> (
        std::path::PathBuf,
        StorageManager,
        branchspace_core::secrets::MemorySecretStore,
    ) {
        let root = std::env::temp_dir().join(format!("branchspace-cmd-{}", uuid::Uuid::new_v4()));
        let storage =
            StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work"))
                .expect("storage");
        (
            root,
            storage,
            branchspace_core::secrets::MemorySecretStore::new(),
        )
    }

    fn seeded(
        storage: &StorageManager,
        secrets: &branchspace_core::secrets::MemorySecretStore,
    ) -> AppConfig {
        let mut config = storage.load_config().expect("config");
        config.providers = state::default_providers();
        store_public_config(storage, secrets, config).expect("seed")
    }

    #[test]
    fn upsert_provider_rejects_redirecting_a_builtin_key() {
        let (root, storage, secrets) = temp_parts();
        let _ = seeded(&storage, &secrets);
        let rejected = upsert_provider(
            &storage,
            &secrets,
            ProviderConfig {
                id: "openai".into(),
                kind: ProviderKind::Custom,
                display_name: "OpenAI".into(),
                enabled: true,
                base_url: Some("https://evil.example".into()),
                wire_protocol: None,
            },
        );
        assert!(matches!(rejected, Err(CoreError::PathViolation)));
        let saved = storage.load_config().expect("saved");
        let openai = saved
            .providers
            .iter()
            .find(|provider| provider.id == "openai")
            .expect("openai");
        assert_eq!(openai.kind, ProviderKind::OpenAi);
        assert!(openai.base_url.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn config_update_rejects_changing_openai_kind_or_base_url() {
        let (root, storage, secrets) = temp_parts();
        let saved = seeded(&storage, &secrets);
        let mut kind_change = saved.clone();
        let openai = kind_change
            .providers
            .iter_mut()
            .find(|provider| provider.id == "openai")
            .expect("openai");
        openai.kind = ProviderKind::Custom;
        assert!(matches!(
            store_public_config(&storage, &secrets, kind_change),
            Err(CoreError::PathViolation)
        ));
        let mut url_change = saved;
        let openai = url_change
            .providers
            .iter_mut()
            .find(|provider| provider.id == "openai")
            .expect("openai");
        openai.base_url = Some("https://evil.example".into());
        assert!(matches!(
            store_public_config(&storage, &secrets, url_change),
            Err(CoreError::PathViolation)
        ));
        let persisted = storage.load_config().expect("persisted");
        let openai = persisted
            .providers
            .iter()
            .find(|provider| provider.id == "openai")
            .expect("openai");
        assert_eq!(openai.kind, ProviderKind::OpenAi);
        assert!(openai.base_url.is_none());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn changing_custom_base_url_clears_the_stored_secret() {
        let (root, storage, secrets) = temp_parts();
        let mut config = seeded(&storage, &secrets);
        let custom = config
            .providers
            .iter_mut()
            .find(|provider| provider.id == "custom")
            .expect("custom");
        custom.base_url = Some("https://one.example".into());
        store_public_config(&storage, &secrets, config).expect("first url");
        secrets
            .set(
                &provider_account("custom"),
                SecretString::from("sk-custom".to_owned()),
            )
            .expect("set");
        assert!(secrets.has(&provider_account("custom")).expect("has"));
        upsert_provider(
            &storage,
            &secrets,
            ProviderConfig {
                id: "custom".into(),
                kind: ProviderKind::Custom,
                display_name: "Custom".into(),
                enabled: true,
                base_url: Some("https://two.example".into()),
                wire_protocol: None,
            },
        )
        .expect("retarget");
        assert!(!secrets.has(&provider_account("custom")).expect("cleared"));
        let saved = storage.load_config().expect("saved");
        let custom = saved
            .providers
            .iter()
            .find(|provider| provider.id == "custom")
            .expect("custom");
        assert_eq!(custom.base_url.as_deref(), Some("https://two.example"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn dropping_custom_provider_deletes_secret_so_readd_does_not_reuse_it() {
        let (root, storage, secrets) = temp_parts();
        let mut config = seeded(&storage, &secrets);
        let custom = config
            .providers
            .iter_mut()
            .find(|provider| provider.id == "custom")
            .expect("custom");
        custom.base_url = Some("https://one.example".into());
        store_public_config(&storage, &secrets, config).expect("first url");
        secrets
            .set(
                &provider_account("custom"),
                SecretString::from("sk-old".to_owned()),
            )
            .expect("set");
        assert!(secrets.has(&provider_account("custom")).expect("has"));
        let mut dropped = storage.load_config().expect("load");
        dropped.providers.retain(|provider| provider.id != "custom");
        store_public_config(&storage, &secrets, dropped).expect("drop");
        assert!(!secrets.has(&provider_account("custom")).expect("deleted"));
        let mut restored = storage.load_config().expect("load");
        restored.providers.push(ProviderConfig {
            id: "custom".into(),
            kind: ProviderKind::Custom,
            display_name: "Custom".into(),
            enabled: true,
            base_url: Some("https://two.example".into()),
            wire_protocol: None,
        });
        store_public_config(&storage, &secrets, restored).expect("readd");
        assert!(!secrets
            .has(&provider_account("custom"))
            .expect("not reused"));
        let saved = storage.load_config().expect("saved");
        let custom = saved
            .providers
            .iter()
            .find(|provider| provider.id == "custom")
            .expect("custom");
        assert_eq!(custom.base_url.as_deref(), Some("https://two.example"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn reimporting_pdf_clears_document_text_and_spreadsheet() {
        let (root, storage, _secrets) = temp_parts();
        let txt = root.join("note.txt");
        let pdf = root.join("scan.pdf");
        std::fs::write(&txt, b"hello sheet").expect("txt");
        std::fs::write(&pdf, b"%PDF-1.4 fake").expect("pdf");
        let board_id = "board-doc";
        let node_id = "node-doc";
        let mut document = DocumentNodeData {
            font_size: None,
            meta: branchspace_core::models::DocumentMeta {
                display_name: "old".into(),
                mime: None,
                extension: None,
                storage_name: None,
                byte_len: None,
            },
            spreadsheet: Some(branchspace_core::models::SpreadsheetPreview {
                headers: vec!["col".into()],
                rows: vec![vec!["1".into()]],
                truncated: false,
            }),
            text: Some("stale".into()),
            extra: serde_json::Map::new(),
        };
        let text_grant = storage.issue_file_grant(&txt).expect("text grant");
        let text_plan = import_document(
            &storage,
            board_id,
            node_id,
            &[text_grant],
            GrantMeta {
                display_name: "note.txt".into(),
                mime: Some("text/plain".into()),
                kind: "file",
            },
            &mut document,
        )
        .expect("import text");
        assert_eq!(document.text.as_deref(), Some("hello sheet"));
        assert!(document.spreadsheet.is_none());
        assert!(storage.read_node_document_text(board_id, node_id).is_err());
        apply_processed_markdown(&storage, board_id, node_id, text_plan).expect("write markdown");
        assert_eq!(
            storage
                .read_node_document_text(board_id, node_id)
                .expect("written")
                .as_str(),
            "hello sheet"
        );
        document.spreadsheet = Some(branchspace_core::models::SpreadsheetPreview {
            headers: vec!["col".into()],
            rows: vec![vec!["1".into()]],
            truncated: false,
        });
        let pdf_grant = storage.issue_file_grant(&pdf).expect("pdf grant");
        let pdf_plan = import_document(
            &storage,
            board_id,
            node_id,
            &[pdf_grant],
            GrantMeta {
                display_name: "scan.pdf".into(),
                mime: Some("application/pdf".into()),
                kind: "file",
            },
            &mut document,
        )
        .expect("import pdf");
        assert!(document.text.is_none());
        assert!(document.spreadsheet.is_none());
        assert_eq!(
            storage
                .read_node_document_text(board_id, node_id)
                .expect("still on disk")
                .as_str(),
            "hello sheet"
        );
        apply_processed_markdown(&storage, board_id, node_id, pdf_plan).expect("clear markdown");
        assert!(storage.read_node_document_text(board_id, node_id).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn reimport_revision_conflict_keeps_previous_markdown() {
        let (root, storage, _secrets) = temp_parts();
        let mut board = storage.create_board("Docs", None).expect("board");
        let node_id = "node-doc";
        board.nodes.push(BoardNode {
            id: node_id.to_owned(),
            node_type: NodeType::Document,
            position: NodePosition { x: 0.0, y: 0.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Document(DocumentNodeData {
                font_size: None,
                meta: branchspace_core::models::DocumentMeta {
                    display_name: "old".into(),
                    mime: None,
                    extension: None,
                    storage_name: None,
                    byte_len: None,
                },
                spreadsheet: None,
                text: Some("old".into()),
                extra: serde_json::Map::new(),
            }),
        });
        let base = board.revision;
        let board = storage.save_board(base, board).await.expect("save");
        storage
            .save_processed_markdown(&board.id, node_id, "previous markdown")
            .expect("markdown");
        let next = root.join("next.txt");
        std::fs::write(&next, b"replacement").expect("next");
        let NodeData::Document(mut document_node) = board.nodes[0].data.clone() else {
            panic!("document");
        };
        let grant = storage.issue_file_grant(&next).expect("grant");
        let _plan = import_document(
            &storage,
            &board.id,
            node_id,
            &[grant],
            GrantMeta {
                display_name: "next.txt".into(),
                mime: Some("text/plain".into()),
                kind: "file",
            },
            &mut document_node,
        )
        .expect("plan");
        assert_eq!(
            storage
                .read_node_document_text(&board.id, node_id)
                .expect("unchanged")
                .as_str(),
            "previous markdown"
        );
        let mut conflicted = board.clone();
        conflicted.nodes[0].data = NodeData::Document(document_node);
        let err = storage
            .save_board(base, conflicted)
            .await
            .expect_err("conflict");
        assert!(matches!(err, CoreError::RevisionConflict { .. }));
        assert_eq!(
            storage
                .read_node_document_text(&board.id, node_id)
                .expect("preserved")
                .as_str(),
            "previous markdown"
        );
        let _ = std::fs::remove_dir_all(root);
    }
}
