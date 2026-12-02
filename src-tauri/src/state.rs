use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

use branchspace_core::approvals::ApprovalRegistry;
use branchspace_core::board_mcp::BoardMcpHandle;
use branchspace_core::cli_agents::PidfileReaper;
use branchspace_core::error::CoreError;
use branchspace_core::mcp_client::StdioMcpPool;
use branchspace_core::models::{
    AppConfig, CliAgentStatus, ModelConfig, ProviderConfig, ProviderKind, ProviderSummary,
    ToolApprovalRequest,
};
use branchspace_core::secrets::{provider_account, KeychainSecretStore, SecretStore};
use branchspace_core::storage::{BoardChangedEvent, StorageManager};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, Notify};

use crate::bridge::BridgeHub;
use crate::sync_runtime::SyncRuntime;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuickWindowMode {
    Compose,
    Answer,
    Saved,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickWindowState {
    pub visible: bool,
    pub mode: QuickWindowMode,
}

impl Default for QuickWindowState {
    fn default() -> Self {
        Self {
            visible: false,
            mode: QuickWindowMode::Compose,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardChanged {
    pub board_id: String,
    pub revision: u32,
}

#[derive(Debug, Clone)]
pub struct GrantMeta {
    pub display_name: String,
    pub mime: Option<String>,
    pub kind: &'static str,
}

pub struct TurnSlot {
    pub board_id: String,
    pub node_id: String,
    pub cancel: watch::Sender<bool>,
    pub notify: Arc<Notify>,
}

#[derive(Default)]
pub struct ActiveTurns {
    inner: Mutex<HashMap<String, TurnSlot>>,
}

impl ActiveTurns {
    pub fn insert(&self, turn_id: String, slot: TurnSlot) {
        lock(&self.inner).insert(turn_id, slot);
    }

    pub fn signal(&self, turn_id: &str) {
        if let Some(slot) = lock(&self.inner).remove(turn_id) {
            let _ = slot.cancel.send(true);
            slot.notify.notify_waiters();
        }
    }

    pub fn remove(&self, turn_id: &str) {
        lock(&self.inner).remove(turn_id);
    }

    pub fn ids(&self) -> Vec<String> {
        lock(&self.inner).keys().cloned().collect()
    }

    pub fn list(&self) -> Vec<(String, String, String)> {
        lock(&self.inner)
            .iter()
            .map(|(turn_id, slot)| (turn_id.clone(), slot.board_id.clone(), slot.node_id.clone()))
            .collect()
    }
}

pub struct BoardForwarder {
    app: AppHandle,
    storage: Arc<StorageManager>,
    subscribed: Mutex<HashSet<String>>,
}

impl BoardForwarder {
    pub fn new(app: AppHandle, storage: Arc<StorageManager>) -> Self {
        Self {
            app,
            storage,
            subscribed: Mutex::new(HashSet::new()),
        }
    }

    pub fn track(&self, board_id: &str) {
        {
            let mut guard = lock(&self.subscribed);
            if !guard.insert(board_id.to_owned()) {
                return;
            }
        }
        let Ok(mut receiver) = self.storage.subscribe(board_id) else {
            lock(&self.subscribed).remove(board_id);
            return;
        };
        let app = self.app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                match receiver.recv().await {
                    Ok(event) => emit_board_changed(&app, &event),
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    pub fn untrack(&self, board_id: &str) {
        lock(&self.subscribed).remove(board_id);
    }
}

fn emit_board_changed(app: &AppHandle, event: &BoardChangedEvent) {
    let payload = BoardChanged {
        board_id: event.board_id.clone(),
        revision: event.revision,
    };
    let _ = app.emit("board://changed", payload);
}

#[derive(Default)]
pub struct CliAgentCache {
    inner: Mutex<Option<Vec<CliAgentStatus>>>,
}

impl CliAgentCache {
    pub fn get(&self) -> Vec<CliAgentStatus> {
        let mut guard = lock(&self.inner);
        guard
            .get_or_insert_with(branchspace_core::cli_agents::detect_cli_agents)
            .clone()
    }

    pub fn refresh_with_overrides(
        &self,
        claude_path: Option<&str>,
        codex_path: Option<&str>,
    ) -> Vec<CliAgentStatus> {
        let detected =
            branchspace_core::cli_agents::detect_cli_agents_with_overrides(claude_path, codex_path);
        *lock(&self.inner) = Some(detected.clone());
        detected
    }
}

fn fallback_cli_cache() -> &'static CliAgentCache {
    static CACHE: OnceLock<CliAgentCache> = OnceLock::new();
    CACHE.get_or_init(CliAgentCache::default)
}

pub struct AppState {
    pub storage: Arc<StorageManager>,
    pub secrets: Arc<dyn SecretStore>,
    pub approvals: Arc<ApprovalRegistry>,
    pub board_mcp: Arc<BoardMcpHandle>,
    pub bridge: Arc<BridgeHub>,
    pub turns: Arc<ActiveTurns>,
    pub quick: Mutex<QuickWindowState>,
    pub reaper: PidfileReaper,
    pub mcp_pool: Arc<StdioMcpPool>,
    pub forwarder: Arc<BoardForwarder>,
    pub grants: Mutex<HashMap<String, GrantMeta>>,
    pub shortcut: Mutex<String>,
    pub sync: Arc<SyncRuntime>,
    pub cli_agents: Arc<CliAgentCache>,
}

impl AppState {
    pub async fn bootstrap(app: AppHandle) -> Result<Self, CoreError> {
        let storage = Arc::new(StorageManager::open_default()?);
        let secrets: Arc<dyn SecretStore> = Arc::new(KeychainSecretStore::new());
        let _ = load_public_config(&storage, secrets.as_ref())?;
        let reaper = PidfileReaper::open(storage.config_root())?;
        let approvals = Arc::new(ApprovalRegistry::new());
        let bridge = Arc::new(BridgeHub::new(Arc::clone(&storage)));
        bridge.bind_app(app.clone());
        let board_mcp = Arc::new(
            branchspace_core::board_mcp::start_board_mcp(
                Arc::clone(&bridge) as Arc<dyn branchspace_core::board_mcp::BoardToolExecutor>,
                Arc::clone(&approvals),
            )
            .await?
            .1,
        );
        Ok(Self {
            forwarder: Arc::new(BoardForwarder::new(app, Arc::clone(&storage))),
            storage,
            secrets,
            approvals,
            board_mcp,
            bridge,
            turns: Arc::new(ActiveTurns::default()),
            quick: Mutex::new(QuickWindowState::default()),
            reaper,
            mcp_pool: Arc::new(StdioMcpPool::new()),
            grants: Mutex::new(HashMap::new()),
            shortcut: Mutex::new(String::new()),
            sync: Arc::new(SyncRuntime::new()),
            cli_agents: Arc::new(CliAgentCache::default()),
        })
    }

    pub fn cancel_turn(&self, turn_id: &str) {
        let turns = Arc::clone(&self.turns);
        let mcp = Arc::clone(&self.board_mcp);
        let signal_id = turn_id.to_owned();
        let revoke_id = turn_id.to_owned();
        ordered_cancel(
            &self.approvals,
            turn_id,
            move || turns.signal(&signal_id),
            move || mcp.revoke_session(&revoke_id),
        );
    }

    pub fn cancel_all_turns(&self) {
        for turn_id in self.turns.ids() {
            self.cancel_turn(&turn_id);
        }
    }

    pub fn remember_grant(&self, id: &str, meta: GrantMeta) {
        lock(&self.grants).insert(id.to_owned(), meta);
    }

    pub fn take_grant_meta(&self, id: &str) -> GrantMeta {
        lock(&self.grants).remove(id).unwrap_or(GrantMeta {
            display_name: "file".to_owned(),
            mime: None,
            kind: "file",
        })
    }

    pub fn quick_snapshot(&self) -> QuickWindowState {
        lock(&self.quick).clone()
    }

    pub fn update_quick(&self, mutate: impl FnOnce(&mut QuickWindowState)) -> QuickWindowState {
        let mut guard = lock(&self.quick);
        mutate(&mut guard);
        guard.clone()
    }
}

pub fn ordered_cancel(
    approvals: &ApprovalRegistry,
    turn_id: &str,
    signal: impl FnOnce(),
    revoke: impl FnOnce(),
) {
    approvals.cancel_turn(turn_id);
    signal();
    revoke();
}

pub fn load_public_config(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
) -> Result<AppConfig, CoreError> {
    load_public_config_with_cache(storage, secrets, fallback_cli_cache())
}

pub fn load_public_config_with_cache(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    cli_agents: &CliAgentCache,
) -> Result<AppConfig, CoreError> {
    let mut config = storage.load_config()?;
    seed_providers_if_empty(&mut config);
    refresh_derived(&mut config, storage, secrets, cli_agents)?;
    storage.save_config(&config)?;
    Ok(config)
}

pub fn load_public_config_for(state: &AppState) -> Result<AppConfig, CoreError> {
    load_public_config_with_cache(&state.storage, state.secrets.as_ref(), &state.cli_agents)
}

pub fn builtin_provider_kind(id: &str) -> Option<ProviderKind> {
    match id {
        "anthropic" => Some(ProviderKind::Anthropic),
        "openai" => Some(ProviderKind::OpenAi),
        "google" => Some(ProviderKind::Google),
        "xai" => Some(ProviderKind::XAi),
        "openrouter" => Some(ProviderKind::OpenRouter),
        "deepseek" => Some(ProviderKind::DeepSeek),
        "groq" => Some(ProviderKind::Groq),
        "perplexity" => Some(ProviderKind::Perplexity),
        "fal" => Some(ProviderKind::Fal),
        "ollama" => Some(ProviderKind::Ollama),
        _ => None,
    }
}

pub fn enforce_provider_lock(
    existing: &[ProviderConfig],
    incoming: &[ProviderConfig],
    secrets: &dyn SecretStore,
) -> Result<(), CoreError> {
    for provider in incoming {
        if let Some(expected) = builtin_provider_kind(&provider.id) {
            if provider.kind != expected {
                return Err(CoreError::PathViolation);
            }
            if expected != ProviderKind::Ollama && provider.base_url.is_some() {
                return Err(CoreError::PathViolation);
            }
        }
        if let Some(previous) = existing.iter().find(|item| item.id == provider.id) {
            if previous.kind != provider.kind {
                return Err(CoreError::PathViolation);
            }
            if previous.base_url != provider.base_url {
                let _ = secrets.delete(&provider_account(&provider.id));
            }
        }
    }
    Ok(())
}

pub fn store_public_config(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    config: AppConfig,
) -> Result<AppConfig, CoreError> {
    store_public_config_with_cache(storage, secrets, config, fallback_cli_cache())
}

pub fn store_public_config_with_cache(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    mut config: AppConfig,
    cli_agents: &CliAgentCache,
) -> Result<AppConfig, CoreError> {
    let existing = storage.load_config()?;
    enforce_provider_lock(&existing.providers, &config.providers, secrets)?;
    for previous in &existing.providers {
        if !config.providers.iter().any(|item| item.id == previous.id) {
            let _ = secrets.delete(&provider_account(&previous.id));
        }
    }
    refresh_derived(&mut config, storage, secrets, cli_agents)?;
    storage.save_config(&config)?;
    Ok(config)
}

pub fn store_public_config_for(
    state: &AppState,
    config: AppConfig,
) -> Result<AppConfig, CoreError> {
    store_public_config_with_cache(
        &state.storage,
        state.secrets.as_ref(),
        config,
        &state.cli_agents,
    )
}

pub fn seed_providers_if_empty(config: &mut AppConfig) {
    if !config.providers.is_empty() {
        return;
    }
    config.providers = default_providers();
    if config.global_shortcut.trim().is_empty() {
        config.global_shortcut = "Alt+/".to_owned();
    }
    if config.default_chat_model.is_none() {
        config.default_chat_model = Some(named_model(
            "anthropic",
            "claude-sonnet-4-5",
            "Claude Sonnet 4.5",
        ));
    }
    if config.default_title_model.is_none() {
        config.default_title_model = Some(named_model(
            "anthropic",
            "claude-haiku-4-5",
            "Claude Haiku 4.5",
        ));
    }
    if config.default_orchestrator_model.is_none() {
        config.default_orchestrator_model = Some(named_model(
            "anthropic",
            "claude-sonnet-4-5",
            "Claude Sonnet 4.5",
        ));
    }
}

pub fn refresh_derived(
    config: &mut AppConfig,
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    cli_agents: &CliAgentCache,
) -> Result<(), CoreError> {
    let mut summaries = Vec::with_capacity(config.providers.len());
    for provider in &config.providers {
        summaries.push(provider_summary(provider, secrets)?);
    }
    config.provider_summaries = summaries;
    config.skills = storage.list_local_skills();
    config.cli_agents = cli_agents.get();
    Ok(())
}

pub fn provider_summary(
    provider: &ProviderConfig,
    secrets: &dyn SecretStore,
) -> Result<ProviderSummary, CoreError> {
    let has_credential = match secrets.has(&provider_account(&provider.id)) {
        Ok(present) => present,
        Err(CoreError::SecretStoreError) => false,
        Err(other) => return Err(other),
    };
    Ok(ProviderSummary {
        id: provider.id.clone(),
        kind: provider.kind,
        display_name: provider.display_name.clone(),
        enabled: provider.enabled,
        has_credential,
    })
}

pub fn default_providers() -> Vec<ProviderConfig> {
    vec![
        provider("anthropic", ProviderKind::Anthropic, "Anthropic", None),
        provider("openai", ProviderKind::OpenAi, "OpenAI", None),
        provider("google", ProviderKind::Google, "Google", None),
        provider("xai", ProviderKind::XAi, "xAI", None),
        provider("openrouter", ProviderKind::OpenRouter, "OpenRouter", None),
        provider("deepseek", ProviderKind::DeepSeek, "DeepSeek", None),
        provider("groq", ProviderKind::Groq, "Groq", None),
        provider("perplexity", ProviderKind::Perplexity, "Perplexity", None),
        provider("fal", ProviderKind::Fal, "Fal", None),
        provider(
            "ollama",
            ProviderKind::Ollama,
            "Ollama",
            Some("http://127.0.0.1:11434".to_owned()),
        ),
        provider("custom", ProviderKind::Custom, "Custom", None),
    ]
}

fn provider(
    id: &str,
    kind: ProviderKind,
    display_name: &str,
    base_url: Option<String>,
) -> ProviderConfig {
    ProviderConfig {
        id: id.to_owned(),
        kind,
        display_name: display_name.to_owned(),
        enabled: true,
        base_url,
        wire_protocol: None,
    }
}

pub fn named_model(provider_id: &str, model_id: &str, display_name: &str) -> ModelConfig {
    ModelConfig {
        provider_id: provider_id.to_owned(),
        model_id: model_id.to_owned(),
        display_name: Some(display_name.to_owned()),
    }
}

pub fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub fn mime_for_name(name: &str) -> Option<String> {
    let lower = name.to_ascii_lowercase();
    let mime = if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".pdf") {
        "application/pdf"
    } else if lower.ends_with(".docx") {
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    } else if lower.ends_with(".epub") {
        "application/epub+zip"
    } else if lower.ends_with(".txt") || lower.ends_with(".md") {
        "text/plain"
    } else if lower.ends_with(".wav") {
        "audio/wav"
    } else if lower.ends_with(".mp3") {
        "audio/mpeg"
    } else if lower.ends_with(".webm") {
        "audio/webm"
    } else {
        return None;
    };
    Some(mime.to_owned())
}

pub fn display_name(path: &std::path::Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("file")
        .to_owned()
}

pub fn approval_views(approvals: &ApprovalRegistry) -> Vec<PendingApprovalBody> {
    approvals
        .list_pending()
        .into_iter()
        .map(|entry| PendingApprovalBody {
            request: entry.request,
            board_id: entry.board_id,
            node_id: entry.node_id,
        })
        .collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalBody {
    #[serde(flatten)]
    pub request: ToolApprovalRequest,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub board_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,
}

pub fn spawn_approval_listener(app: AppHandle, approvals: Arc<ApprovalRegistry>) {
    let mut receiver = approvals.subscribe();
    let approvals = Arc::clone(&approvals);
    tauri::async_runtime::spawn(async move {
        loop {
            match receiver.recv().await {
                Ok(()) => {
                    let _ = app.emit("approvals://changed", approval_views(&approvals));
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

pub const QUICK_CAPTURES: &str = "Quick captures";
