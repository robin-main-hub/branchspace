use branchspace_core::error::CoreError;
use branchspace_core::models::{
    LocalRelayStatus, SyncConfig, SyncConnectionState, SyncMode, SyncResult, SyncStatusSnapshot,
};
use branchspace_core::secrets::{
    generate_sync_token, sync_local_relay_token_account, sync_relay_token_account, SecretStore,
};
use branchspace_core::security::{validate_entity_id, validate_path_component};
use branchspace_core::storage::StorageManager;
use branchspace_core::sync::{
    delete_remote_board, forget_ledger_board, forget_local_board_ledger, ledger_remote_revision,
    list_remote_boards, pull_board, push_board, subscribe_relay_events, sync_target_key,
    test_relay_connection, SyncSseEvent, SyncSseSignal,
};
use branchspace_relay::{RelayConfig, RelayHandle};
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::net::SocketAddr;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, oneshot, watch};

use crate::state::{lock, BoardChanged, BoardForwarder};

const DEFAULT_RELAY_PORT: u16 = 47840;
const REMIX_FILE_MAX_BYTES: usize = branchspace_core::sync::SYNC_BLOB_MAX_BYTES;

struct RunningRelay {
    handle: RelayHandle,
    bind_addr: String,
    local_url: String,
    tailscale_url: Option<String>,
    port: u16,
    allow_lan: bool,
}

#[derive(Clone)]
pub(crate) struct LocalRelayUrls {
    pub local_url: String,
    pub tailscale_url: Option<String>,
}

#[derive(Clone)]
struct TrackedStatus {
    state: SyncConnectionState,
    last_synced_at: Option<i64>,
    last_error: Option<String>,
}

impl Default for TrackedStatus {
    fn default() -> Self {
        Self {
            state: SyncConnectionState::Off,
            last_synced_at: None,
            last_error: None,
        }
    }
}

pub struct SyncRuntime {
    local_relay: Mutex<Option<RunningRelay>>,
    sse_cancel: Mutex<Option<watch::Sender<bool>>>,
    sse_connected: Mutex<bool>,
    sse_generation: Arc<AtomicU64>,
    status: Mutex<TrackedStatus>,
    in_flight_boards: Mutex<HashSet<String>>,
    dirty_boards: Mutex<HashSet<String>>,
    reconcile: Mutex<ReconcileGate>,
    // Batches/deletes exclude single-board operations; singles share this gate.
    operations: tokio::sync::RwLock<()>,
    outbox: Mutex<()>,
    removed_notifications: Mutex<Vec<(String, u32, u32)>>,
    restored_notifications: Mutex<Vec<SyncResult>>,
}

impl SyncRuntime {
    pub fn new() -> Self {
        Self {
            local_relay: Mutex::new(None),
            sse_cancel: Mutex::new(None),
            sse_connected: Mutex::new(false),
            sse_generation: Arc::new(AtomicU64::new(0)),
            status: Mutex::new(TrackedStatus::default()),
            in_flight_boards: Mutex::new(HashSet::new()),
            dirty_boards: Mutex::new(HashSet::new()),
            reconcile: Mutex::new(ReconcileGate::default()),
            operations: tokio::sync::RwLock::new(()),
            outbox: Mutex::new(()),
            removed_notifications: Mutex::new(Vec::new()),
            restored_notifications: Mutex::new(Vec::new()),
        }
    }

    pub fn local_relay_status(&self, secrets: &dyn SecretStore) -> LocalRelayStatus {
        let has_token = secret_present(secrets);
        match lock(&self.local_relay).as_ref() {
            Some(running) => {
                let _bound = running.handle.addr;
                LocalRelayStatus {
                    running: true,
                    bind_addr: Some(running.bind_addr.clone()),
                    local_url: Some(running.local_url.clone()),
                    tailscale_url: running.tailscale_url.clone(),
                    has_token,
                }
            }
            None => LocalRelayStatus {
                running: false,
                bind_addr: None,
                local_url: None,
                tailscale_url: None,
                has_token,
            },
        }
    }

    pub fn running_local_url(&self) -> Option<String> {
        lock(&self.local_relay)
            .as_ref()
            .map(|running| running.local_url.clone())
    }

    pub fn local_urls(&self) -> Option<LocalRelayUrls> {
        lock(&self.local_relay)
            .as_ref()
            .map(|running| LocalRelayUrls {
                local_url: running.local_url.clone(),
                tailscale_url: running.tailscale_url.clone(),
            })
    }

    pub fn snapshot(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
    ) -> Result<SyncStatusSnapshot, CoreError> {
        let cfg = storage.load_sync_config()?;
        let tracked = lock(&self.status).clone();
        let pending = lock(&self.in_flight_boards).len();
        let state = if cfg.mode == SyncMode::Off {
            SyncConnectionState::Off
        } else {
            tracked.state
        };
        Ok(SyncStatusSnapshot {
            state,
            mode: cfg.mode,
            last_synced_at: tracked.last_synced_at,
            pending_uploads: u32::try_from(pending).unwrap_or(u32::MAX),
            last_error: tracked.last_error,
            local_relay: self.local_relay_status(secrets),
        })
    }

    pub async fn start_local_relay(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        port: Option<u16>,
        allow_lan: Option<bool>,
    ) -> Result<LocalRelayStatus, CoreError> {
        self.stop_handle();
        let token = resolve_local_relay_token(secrets)?;
        let cfg = storage.load_sync_config()?;
        let port = match port {
            Some(value) => value,
            None if cfg.local_relay_port == 0 => DEFAULT_RELAY_PORT,
            None => cfg.local_relay_port,
        };
        let allow_lan = allow_lan.unwrap_or(cfg.local_relay_lan);
        let host = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
        let bind_addr: SocketAddr = format!("{host}:{port}")
            .parse()
            .map_err(|_| CoreError::InvalidId)?;
        let tailscale_ip = if allow_lan {
            branchspace_relay::detect_tailscale_ipv4()
        } else {
            None
        };
        let local_guess = format!("http://127.0.0.1:{port}");
        let tailscale_guess = tailscale_ip
            .as_ref()
            .map(|ip| format!("http://{ip}:{port}"));
        let handle = branchspace_relay::start_relay(RelayConfig {
            data_dir: storage.config_root().join("relay-data"),
            bind_addr,
            auth_token: token,
            public_base_url: tailscale_guess.or(Some(local_guess)),
        })
        .await?;
        let addr = handle.addr;
        let local_url = format!("http://127.0.0.1:{}", addr.port());
        let tailscale_url = tailscale_ip.map(|ip| format!("http://{ip}:{}", addr.port()));
        *lock(&self.local_relay) = Some(RunningRelay {
            handle,
            bind_addr: addr.to_string(),
            local_url,
            tailscale_url,
            port: addr.port(),
            allow_lan,
        });
        Ok(self.local_relay_status(secrets))
    }

    pub fn stop_local_relay(&self, secrets: &dyn SecretStore) -> LocalRelayStatus {
        self.stop_handle();
        self.local_relay_status(secrets)
    }

    pub fn restart_sse_watcher(
        self: &Arc<Self>,
        app: AppHandle,
        storage: Arc<StorageManager>,
        secrets: Arc<dyn SecretStore>,
        forwarder: Arc<BoardForwarder>,
    ) {
        let my_gen = self
            .sse_generation
            .fetch_add(1, Ordering::SeqCst)
            .wrapping_add(1);
        self.cancel_sse();
        let cfg = match storage.load_sync_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                self.record_failure(&err);
                return;
            }
        };
        let ctx = WatchCtx {
            app,
            storage: Arc::clone(&storage),
            secrets: Arc::clone(&secrets),
            forwarder,
        };
        if cfg.mode == SyncMode::Off {
            self.set_state_preserve_error(SyncConnectionState::Off);
            return;
        }
        if cfg.mode != SyncMode::Relay {
            self.set_state_preserve_error(SyncConnectionState::Idle);
            self.schedule_reconcile(&ctx);
            return;
        }
        let Some(url) = cfg.relay_url.clone().filter(|url| !url.trim().is_empty()) else {
            self.set_state_preserve_error(SyncConnectionState::Idle);
            return;
        };
        let Ok(Some(token)) = secrets.get(sync_relay_token_account()) else {
            self.set_state_preserve_error(SyncConnectionState::Idle);
            return;
        };
        if token.expose_secret().trim().is_empty() {
            self.set_state_preserve_error(SyncConnectionState::Idle);
            return;
        }
        let (tx, rx) = watch::channel(false);
        *lock(&self.sse_cancel) = Some(tx);
        *lock(&self.sse_connected) = false;
        self.set_state_preserve_error(SyncConnectionState::Idle);
        self.schedule_reconcile(&ctx);
        let runtime = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            runtime.watch_events(ctx, url, token, rx, my_gen).await;
        });
    }

    pub fn prepare_shared_token(
        &self,
        secrets: &dyn SecretStore,
        token: &str,
    ) -> Result<Option<(u16, bool)>, CoreError> {
        store_relay_token(secrets, token)?;
        let restart = lock(&self.local_relay)
            .as_ref()
            .map(|running| (running.port, running.allow_lan));
        if restart.is_some() {
            secrets.set(
                sync_local_relay_token_account(),
                SecretString::from(token.trim().to_owned()),
            )?;
        }
        Ok(restart)
    }

    pub fn trigger_auto_push(
        self: &Arc<Self>,
        app: AppHandle,
        storage: Arc<StorageManager>,
        secrets: Arc<dyn SecretStore>,
        board_id: String,
    ) {
        let runtime = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let cfg = match storage.load_sync_config() {
                Ok(cfg) => cfg,
                Err(_) => return,
            };
            if cfg.mode == SyncMode::Off || !cfg.auto_sync {
                return;
            }
            let folder = match storage.load_board(&board_id).await {
                Ok(board) => board.folder,
                Err(_) => return,
            };
            if !board_opted_in(&cfg, &board_id, folder.as_deref()) {
                lock(&runtime.dirty_boards).remove(&board_id);
                return;
            }
            let _ = runtime
                .push_tracked(&storage, secrets.as_ref(), &board_id)
                .await;
            runtime.emit_status(&app, &storage, secrets.as_ref());
        });
    }

    pub fn shutdown(&self) {
        let _ = self.sse_generation.fetch_add(1, Ordering::SeqCst);
        self.cancel_sse();
        self.stop_handle();
    }

    pub fn emit_status(
        &self,
        app: &AppHandle,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
    ) {
        // Commands, auto-push, SSE and reconcile all flush status here, so
        // removals reach the UI even when the caller has no write event.
        let removed = std::mem::take(&mut *lock(&self.removed_notifications));
        for (board_id, remote_revision, local_revision) in removed {
            emit_board_updated(app, &board_id, "removed_remotely");
            let notice = RemoteUpdated {
                board_id: board_id.clone(),
                remote_revision,
                device_id: String::new(),
            };
            let _ = app.emit("sync://board-removed", &notice);
            let _ = app.emit("sync://remote-updated", &notice);
            let _ = app.emit(
                "board://changed",
                BoardChanged {
                    board_id,
                    revision: local_revision,
                },
            );
        }
        for restored in std::mem::take(&mut *lock(&self.restored_notifications)) {
            emit_written(app, &restored, "");
            let _ = app.emit("sync://delete-conflict-restored", &restored);
        }
        if let Ok(snapshot) = self.snapshot(storage, secrets) {
            let _ = app.emit("sync://status", snapshot);
        }
    }

    pub async fn test_connection(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
    ) -> Result<SyncStatusSnapshot, CoreError> {
        let cfg = storage.load_sync_config()?;
        let tested = match cfg.mode {
            SyncMode::Off => Err(CoreError::BridgeUnavailable),
            SyncMode::Relay => {
                let url = cfg
                    .relay_url
                    .as_deref()
                    .ok_or(CoreError::BridgeUnavailable)?;
                let token = load_relay_token(secrets)?;
                test_relay_connection(url, &token).await
            }
            SyncMode::Folder => probe_sync_folder(storage),
        };
        match tested {
            Ok(()) => {
                let state = if cfg.mode == SyncMode::Relay {
                    SyncConnectionState::Live
                } else {
                    SyncConnectionState::Idle
                };
                self.set_state(state, None);
                self.snapshot(storage, secrets)
            }
            Err(err) => {
                let state = if cfg.mode == SyncMode::Off {
                    SyncConnectionState::Off
                } else if matches!(err, CoreError::IoError | CoreError::ProviderError) {
                    SyncConnectionState::Offline
                } else {
                    SyncConnectionState::Error
                };
                self.set_state(state, Some(err.to_string()));
                Err(err)
            }
        }
    }

    pub async fn push_tracked(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
    ) -> Result<SyncResult, CoreError> {
        self.sync_one(storage, secrets, board_id, true).await
    }

    pub async fn pull_tracked(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
    ) -> Result<SyncResult, CoreError> {
        {
            let _guard = self.operations.write().await;
            let cfg = storage.load_sync_config()?;
            let token = token_for_mode(&cfg, secrets)?;
            self.retry_local_deletes(storage, &cfg, &token).await?;
        }
        self.sync_one(storage, secrets, board_id, false).await
    }

    pub async fn sync_all_tracked(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
    ) -> Result<Vec<SyncResult>, CoreError> {
        let _operations = self.operations.write().await;
        self.mark_syncing();
        let cfg = match storage.load_sync_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        let token = match token_for_mode(&cfg, secrets) {
            Ok(token) => token,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        let cfg = match merge_outbox(storage, cfg) {
            Ok(cfg) => cfg,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        if let Err(err) = self.retry_local_deletes(storage, &cfg, &token).await {
            self.record_failure(&err);
            return Err(err);
        }
        let cfg = match merge_outbox(storage, storage.load_sync_config()?) {
            Ok(cfg) => cfg,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        let target = sync_target_key(storage, &cfg)?;
        let excluded: Vec<String> = load_local_deletes(storage)?
            .into_iter()
            .filter(|item| item.target == target)
            .map(|item| item.board_id)
            .collect();
        let result =
            branchspace_core::sync::sync_all_excluding(storage, &cfg, &token, &excluded).await;
        match &result {
            Ok(items) => {
                if let Err(err) = self.apply_batch_outbox(storage, items) {
                    self.record_failure(&err);
                }
            }
            Err(err) => self.record_failure(err),
        }
        result
    }

    pub async fn list_remote(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
    ) -> Result<branchspace_core::models::RemoteSyncList, CoreError> {
        let _runtime = self;
        let cfg = storage.load_sync_config()?;
        let token = token_for_mode(&cfg, secrets)?;
        list_remote_boards(storage, &cfg, &token).await
    }

    pub async fn remove_remote_board(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
    ) -> Result<(), CoreError> {
        let _operations = self.operations.write().await;
        validate_entity_id(board_id)?;
        let cfg = storage.load_sync_config()?;
        let token = token_for_mode(&cfg, secrets)?;
        let target = sync_target_key(storage, &cfg)?;
        let expected = ledger_remote_revision(storage, &target, board_id)?;
        delete_remote_board(storage, &cfg, &token, board_id, expected).await?;
        forget_ledger(storage, board_id)
    }

    pub async fn handle_local_board_deleted(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
    ) {
        let _operations = self.operations.write().await;
        let result = async {
            validate_entity_id(board_id)?;
            // A pull that started before the command's local delete may have
            // finished while this hook waited for the exclusive gate.
            if storage.board_on_disk(board_id)? {
                storage.delete_board(board_id).await?;
            }
            let mut cfg = storage.load_sync_config()?;
            let target = if cfg.mode == SyncMode::Off {
                None
            } else {
                Some(sync_target_key(storage, &cfg)?)
            };
            let expected = match target.as_deref() {
                Some(target) => ledger_remote_revision(storage, target, board_id)?,
                None => None,
            };
            // Persist the intent before removing the ledger. Failed network deletes
            // remain retryable and block reconciliation from importing the board.
            if let Some(target) = target.as_ref() {
                let mut pending = load_local_deletes(storage)?;
                if !pending
                    .iter()
                    .any(|item| item.board_id == board_id && item.target == *target)
                {
                    pending.push(LocalDelete {
                        board_id: board_id.to_owned(),
                        target: target.clone(),
                        expected,
                    });
                    store_local_deletes(storage, &pending)?;
                }
            }
            cfg.synced_board_ids.retain(|id| id != board_id);
            storage.save_sync_config(&cfg)?;
            forget_outbox_id(storage, board_id)?;
            lock(&self.dirty_boards).remove(board_id);
            forget_local_board_ledger(storage, board_id)?;
            if target.is_some() {
                let token = token_for_mode(&cfg, secrets)?;
                self.retry_local_deletes(storage, &cfg, &token).await?;
            }
            Ok::<(), CoreError>(())
        }
        .await;
        if let Err(err) = result {
            self.record_failure(&err);
        }
    }

    async fn retry_local_deletes(
        &self,
        storage: &StorageManager,
        cfg: &SyncConfig,
        token: &str,
    ) -> Result<(), CoreError> {
        let target = sync_target_key(storage, cfg)?;
        let mut pending = load_local_deletes(storage)?;
        for item in pending
            .clone()
            .into_iter()
            .filter(|item| item.target == target)
        {
            let expected = match item.expected {
                Some(revision) => revision,
                None => match list_remote_boards(storage, cfg, token).await {
                    Ok(remote) => remote
                        .boards
                        .iter()
                        .find(|board| board.id == item.board_id)
                        .map(|board| u64::from(board.remote_revision))
                        .unwrap_or(0),
                    Err(error) => {
                        self.record_failure(&error);
                        continue;
                    }
                },
            };
            let restore = match delete_remote_board(
                storage,
                cfg,
                token,
                &item.board_id,
                Some(expected),
            )
            .await
            {
                Ok(_) => false,
                Err(CoreError::RevisionConflict { .. }) => {
                    let mut current = storage.load_sync_config()?;
                    if !current.synced_board_ids.contains(&item.board_id) {
                        current.synced_board_ids.push(item.board_id.clone());
                        storage.save_sync_config(&current)?;
                    }
                    true
                }
                Err(error) => {
                    self.record_failure(&error);
                    continue;
                }
            };
            pending.retain(|entry| entry.board_id != item.board_id || entry.target != target);
            store_local_deletes(storage, &pending)?;
            if restore {
                let refreshed = storage.load_sync_config()?;
                match pull_board(storage, &refreshed, token, &item.board_id).await {
                    Ok(result) => lock(&self.restored_notifications).push(result),
                    Err(error) => self.record_failure(&error),
                }
            }
        }
        Ok(())
    }

    async fn sync_one(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
        push: bool,
    ) -> Result<SyncResult, CoreError> {
        let _operations = self.operations.read().await;
        if !self.claim_or_dirty(board_id) {
            loop {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                if lock(&self.in_flight_boards).insert(board_id.to_owned()) {
                    break;
                }
            }
        }
        let mut guard = InflightGuard::claimed(&self.in_flight_boards, board_id);
        loop {
            let result = self
                .sync_one_claimed(storage, secrets, board_id, push)
                .await;
            if !self.poll_dirty_and_maybe_release(board_id) {
                guard.released = true;
                return result;
            }
        }
    }

    async fn sync_one_claimed(
        &self,
        storage: &StorageManager,
        secrets: &dyn SecretStore,
        board_id: &str,
        push: bool,
    ) -> Result<SyncResult, CoreError> {
        self.mark_syncing();
        let cfg = match storage.load_sync_config() {
            Ok(cfg) => cfg,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        let target = sync_target_key(storage, &cfg)?;
        if load_local_deletes(storage)?
            .iter()
            .any(|item| item.board_id == board_id && item.target == target)
        {
            return Err(CoreError::BridgeUnavailable);
        }
        let token = match token_for_mode(&cfg, secrets) {
            Ok(token) => token,
            Err(err) => {
                self.record_failure(&err);
                return Err(err);
            }
        };
        let result = if push {
            push_board(storage, &cfg, &token, board_id).await
        } else {
            pull_board(storage, &cfg, &token, board_id).await
        };
        self.finish_board_result(storage, board_id, &result);
        result
    }

    async fn watch_events(
        self: &Arc<Self>,
        ctx: WatchCtx,
        relay_url: String,
        token: SecretString,
        mut cancel: watch::Receiver<bool>,
        my_gen: u64,
    ) {
        let (cancel_tx, cancel_rx) = oneshot::channel::<()>();
        let (event_tx, mut event_rx) = mpsc::channel(32);
        let token_value = token.expose_secret().to_owned();
        drop(token);
        let subscribe = subscribe_relay_events(&relay_url, &token_value, cancel_rx, event_tx);
        tokio::pin!(subscribe);
        let mut cancel_tx = Some(cancel_tx);
        let mut cancel_open = true;
        loop {
            tokio::select! {
                changed = cancel.changed(), if cancel_open => {
                    if changed.is_err() {
                        cancel_open = false;
                        cancel_tx.take();
                    } else if *cancel.borrow() {
                        cancel_tx.take();
                    }
                }
                event = event_rx.recv() => {
                    match event {
                        Some(signal @ SyncSseSignal::Connected) => {
                            if self.note_sse_if_current(my_gen, &signal) {
                                self.emit_status(&ctx.app, &ctx.storage, ctx.secrets.as_ref());
                                self.schedule_reconcile(&ctx);
                            }
                        }
                        Some(signal @ SyncSseSignal::Disconnected(_)) => {
                            if self.note_sse_if_current(my_gen, &signal) {
                                self.emit_status(&ctx.app, &ctx.storage, ctx.secrets.as_ref());
                            }
                        }
                        Some(signal @ SyncSseSignal::Lag) => {
                            let _ = self.note_sse_if_current(my_gen, &signal);
                            if self.generation_is_current(my_gen) {
                                self.schedule_reconcile(&ctx);
                            }
                        }
                        Some(SyncSseSignal::Event(SyncSseEvent::BoardUpdated {
                            board_id,
                            remote_revision: _,
                            updated_by_device,
                            ..
                        })) => {
                            if self.generation_is_current(my_gen) {
                                self.handle_remote_board(&ctx, &board_id, &updated_by_device)
                                    .await;
                            }
                        }
                        Some(SyncSseSignal::Event(SyncSseEvent::BoardDeleted { board_id })) => {
                            if self.generation_is_current(my_gen) {
                                self.handle_remote_deleted(&ctx, &board_id).await;
                            }
                        }
                        Some(SyncSseSignal::Event(SyncSseEvent::FoldersChanged { .. })) => {
                            if self.generation_is_current(my_gen) {
                                self.schedule_reconcile(&ctx);
                            }
                        }
                        None => break,
                    }
                }
                result = &mut subscribe => {
                    if self.finish_watcher_if_current(my_gen, result.err().as_ref()) {
                        self.emit_status(&ctx.app, &ctx.storage, ctx.secrets.as_ref());
                    }
                    break;
                }
            }
        }
    }

    fn generation_is_current(&self, gen: u64) -> bool {
        let _connected = lock(&self.sse_connected);
        let _tracked = lock(&self.status);
        self.sse_generation.load(Ordering::SeqCst) == gen
    }

    fn note_sse_if_current(&self, gen: u64, signal: &SyncSseSignal) -> bool {
        let mut connected = lock(&self.sse_connected);
        let mut tracked = lock(&self.status);
        if self.sse_generation.load(Ordering::SeqCst) != gen {
            return false;
        }
        note_sse_signal(&mut connected, &mut tracked, signal)
    }

    fn finish_watcher_if_current(&self, gen: u64, err: Option<&CoreError>) -> bool {
        let mut connected = lock(&self.sse_connected);
        let mut tracked = lock(&self.status);
        if self.sse_generation.load(Ordering::SeqCst) != gen {
            return false;
        }
        *connected = false;
        if let Some(err) = err {
            tracked.state = if matches!(err, CoreError::IoError | CoreError::ProviderError) {
                SyncConnectionState::Offline
            } else {
                SyncConnectionState::Error
            };
            tracked.last_error = Some(err.to_string());
        } else {
            tracked.state = SyncConnectionState::Offline;
            tracked.last_error = None;
        }
        true
    }

    async fn handle_remote_board(
        self: &Arc<Self>,
        ctx: &WatchCtx,
        board_id: &str,
        device_id: &str,
    ) {
        let cfg = match ctx.storage.load_sync_config() {
            Ok(cfg) => cfg,
            Err(_) => return,
        };
        if device_id == cfg.device_id {
            return;
        }
        let folder = match ctx.storage.load_board(board_id).await {
            Ok(board) => board.folder,
            Err(_) => None,
        };
        if !board_opted_in(&cfg, board_id, folder.as_deref()) {
            let remote_folder = match self.list_remote(&ctx.storage, ctx.secrets.as_ref()).await {
                Ok(remote) => remote
                    .boards
                    .into_iter()
                    .find(|board| board.id == board_id)
                    .and_then(|board| board.folder),
                Err(_) => return,
            };
            if !board_opted_in(&cfg, board_id, remote_folder.as_deref()) {
                return;
            }
        }
        self.sync_board_exclusive(ctx, board_id, device_id).await;
    }

    async fn handle_remote_deleted(self: &Arc<Self>, ctx: &WatchCtx, board_id: &str) {
        match ctx.storage.board_on_disk(board_id) {
            Ok(true) => self.sync_board_exclusive(ctx, board_id, "").await,
            Ok(false) => {
                let _ = forget_ledger(&ctx.storage, board_id);
            }
            Err(_) => {}
        }
    }

    async fn sync_board_exclusive(
        self: &Arc<Self>,
        ctx: &WatchCtx,
        board_id: &str,
        device_id: &str,
    ) {
        let result = self
            .pull_tracked(&ctx.storage, ctx.secrets.as_ref(), board_id)
            .await;
        if let Ok(item) = result.as_ref() {
            emit_written(&ctx.app, item, device_id);
            if item.action == "pulled" || item.action == "conflictSaved" {
                track_synced(&ctx.forwarder, item);
            }
        }
        self.emit_status(&ctx.app, &ctx.storage, ctx.secrets.as_ref());
    }

    fn claim_or_dirty(&self, board_id: &str) -> bool {
        let mut in_flight = lock(&self.in_flight_boards);
        let mut dirty = lock(&self.dirty_boards);
        if in_flight.contains(board_id) {
            dirty.insert(board_id.to_owned());
            false
        } else {
            in_flight.insert(board_id.to_owned());
            true
        }
    }

    fn poll_dirty_and_maybe_release(&self, board_id: &str) -> bool {
        let mut in_flight = lock(&self.in_flight_boards);
        let mut dirty = lock(&self.dirty_boards);
        if dirty.remove(board_id) {
            true
        } else {
            in_flight.remove(board_id);
            false
        }
    }

    fn schedule_reconcile(self: &Arc<Self>, ctx: &WatchCtx) {
        let start = {
            let mut gate = lock(&self.reconcile);
            if gate.running {
                gate.again = true;
                false
            } else {
                gate.running = true;
                gate.again = false;
                true
            }
        };
        if !start {
            return;
        }
        let runtime = Arc::clone(self);
        let ctx = ctx.clone();
        tauri::async_runtime::spawn(async move {
            runtime.run_reconcile(ctx).await;
        });
    }

    async fn run_reconcile(self: &Arc<Self>, ctx: WatchCtx) {
        loop {
            if let Ok(items) = self
                .sync_all_tracked(&ctx.storage, ctx.secrets.as_ref())
                .await
            {
                for item in &items {
                    emit_written(&ctx.app, item, "");
                    if item.action == "pulled" || item.action == "conflictSaved" {
                        track_synced(&ctx.forwarder, item);
                    }
                }
            }
            self.emit_status(&ctx.app, &ctx.storage, ctx.secrets.as_ref());
            let mut gate = lock(&self.reconcile);
            if gate.again {
                gate.again = false;
            } else {
                gate.running = false;
                break;
            }
        }
    }

    fn stop_handle(&self) {
        lock(&self.local_relay).take();
    }

    fn cancel_sse(&self) {
        *lock(&self.sse_connected) = false;
        if let Some(sender) = lock(&self.sse_cancel).take() {
            let _ = sender.send(true);
        }
    }

    fn mark_syncing(&self) {
        lock(&self.status).state = SyncConnectionState::Syncing;
    }

    fn set_state(&self, state: SyncConnectionState, error: Option<String>) {
        let mut tracked = lock(&self.status);
        tracked.state = state;
        tracked.last_error = error;
    }

    fn set_state_preserve_error(&self, state: SyncConnectionState) {
        lock(&self.status).state = state;
    }

    fn mark_incomplete(&self) {
        let mut tracked = lock(&self.status);
        tracked.state = SyncConnectionState::Error;
        if tracked.last_error.is_none() {
            tracked.last_error = Some("sync incomplete".to_owned());
        }
    }

    fn finish_board_result(
        &self,
        storage: &StorageManager,
        board_id: &str,
        result: &Result<SyncResult, CoreError>,
    ) {
        let _outbox = lock(&self.outbox);
        if let Ok(item) = result {
            self.queue_removed_notification(item);
        }
        match result {
            Ok(item) if item.action == "error" => match remember_failed(storage, &item.board_id) {
                Ok(()) => self.mark_incomplete(),
                Err(err) => self.record_failure(&err),
            },
            Ok(item) => match forget_outbox_id(storage, &item.board_id) {
                Ok(0) => self.record_success(storage, item.action == "conflictSaved"),
                Ok(_) => self.mark_incomplete(),
                Err(err) => self.record_failure(&err),
            },
            Err(err) => match remember_failed(storage, board_id) {
                Ok(()) => self.record_failure(err),
                Err(outbox_err) => self.record_failure(&outbox_err),
            },
        }
    }

    fn apply_batch_outbox(
        &self,
        storage: &StorageManager,
        items: &[SyncResult],
    ) -> Result<(), CoreError> {
        let _outbox = lock(&self.outbox);
        let mut pending = load_outbox(storage)?;
        let mut had_error = false;
        for item in items {
            self.queue_removed_notification(item);
            if item.action == "error" {
                had_error = true;
                if !pending.iter().any(|id| id == &item.board_id) {
                    pending.push(item.board_id.clone());
                }
            } else {
                pending.retain(|id| id != &item.board_id);
            }
        }
        store_outbox(storage, &pending)?;
        if had_error || !pending.is_empty() {
            self.mark_incomplete();
        } else {
            let conflict = items.iter().any(|item| item.action == "conflictSaved");
            self.record_success(storage, conflict);
        }
        Ok(())
    }

    fn queue_removed_notification(&self, item: &SyncResult) {
        if item.action == "removed_remotely" {
            let mut pending = lock(&self.removed_notifications);
            pending.retain(|(id, _, _)| id != &item.board_id);
            pending.push((
                item.board_id.clone(),
                item.remote_revision,
                item.local_revision,
            ));
        }
    }

    fn record_success(&self, storage: &StorageManager, conflict: bool) {
        let mode = storage
            .load_sync_config()
            .map(|cfg| cfg.mode)
            .unwrap_or(SyncMode::Off);
        let sse_live = *lock(&self.sse_connected);
        let mut tracked = lock(&self.status);
        tracked.state = if conflict {
            SyncConnectionState::Conflict
        } else if mode == SyncMode::Off {
            SyncConnectionState::Off
        } else if sse_live {
            SyncConnectionState::Live
        } else {
            SyncConnectionState::Idle
        };
        tracked.last_error = None;
        tracked.last_synced_at = Some(chrono::Utc::now().timestamp_millis());
    }

    fn record_failure(&self, err: &CoreError) {
        let state = if matches!(err, CoreError::IoError | CoreError::ProviderError) {
            SyncConnectionState::Offline
        } else {
            SyncConnectionState::Error
        };
        self.set_state(state, Some(err.to_string()));
    }
}

impl Default for SyncRuntime {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone)]
struct WatchCtx {
    app: AppHandle,
    storage: Arc<StorageManager>,
    secrets: Arc<dyn SecretStore>,
    forwarder: Arc<BoardForwarder>,
}

#[derive(Default)]
struct ReconcileGate {
    running: bool,
    again: bool,
}

struct InflightGuard<'a> {
    boards: &'a Mutex<HashSet<String>>,
    board_id: String,
    released: bool,
}

impl<'a> InflightGuard<'a> {
    fn claimed(boards: &'a Mutex<HashSet<String>>, board_id: &str) -> Self {
        Self {
            boards,
            board_id: board_id.to_owned(),
            released: false,
        }
    }
}

impl Drop for InflightGuard<'_> {
    fn drop(&mut self) {
        if !self.released {
            lock(self.boards).remove(&self.board_id);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoteUpdated {
    board_id: String,
    remote_revision: u32,
    device_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SyncBoardEvent {
    board_id: String,
    action: String,
}

fn board_updated_event(board_id: &str, action: &str) -> SyncBoardEvent {
    SyncBoardEvent {
        board_id: board_id.to_owned(),
        action: action.to_owned(),
    }
}

fn emit_board_updated(app: &AppHandle, board_id: &str, action: &str) {
    let _ = app.emit(
        "sync://board-updated",
        board_updated_event(board_id, action),
    );
}

pub(crate) fn hydrate_sync_config(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
) -> Result<SyncConfig, CoreError> {
    let mut cfg = storage.load_sync_config()?;
    cfg.has_relay_token = match secrets.has(sync_relay_token_account()) {
        Ok(present) => present,
        Err(CoreError::SecretStoreError) => false,
        Err(other) => return Err(other),
    };
    cfg.has_folder_target = storage.resolve_sync_folder()?.is_some();
    Ok(cfg)
}

pub(crate) fn apply_sync_config_update(
    storage: &StorageManager,
    secrets: &dyn SecretStore,
    mut config: SyncConfig,
    running: Option<&LocalRelayUrls>,
) -> Result<SyncConfig, CoreError> {
    if let Some(url) = config.relay_url.as_deref() {
        validate_sync_relay_url(url)?;
    }
    let existing = storage.load_sync_config()?;
    if relay_origin_changed(existing.relay_url.as_deref(), config.relay_url.as_deref()) {
        if config
            .relay_url
            .as_deref()
            .is_some_and(|url| running.is_some_and(|relay| relay_url_matches_local(url, relay)))
        {
            if let Some(token) = secrets.get(sync_local_relay_token_account())? {
                let trimmed = token.expose_secret().trim();
                if !trimmed.is_empty() {
                    secrets.set(
                        sync_relay_token_account(),
                        SecretString::from(trimmed.to_owned()),
                    )?;
                }
            }
        } else {
            secrets.delete(sync_relay_token_account())?;
        }
    }
    config.device_id = existing.device_id;
    for id in &config.synced_board_ids {
        validate_entity_id(id)?;
    }
    let mut folders = Vec::with_capacity(config.synced_folders.len());
    for folder in &config.synced_folders {
        folders.push(validate_path_component(folder)?);
    }
    config.synced_folders = folders;
    config.has_relay_token = secret_present(secrets);
    storage.save_sync_config(&config)?;
    hydrate_sync_config(storage, secrets)
}

pub(crate) fn validate_sync_relay_url(url: &str) -> Result<(), CoreError> {
    let parsed = url::Url::parse(url).map_err(|_| CoreError::InvalidId)?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::InvalidId);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.host_str().is_none() {
        return Err(CoreError::InvalidId);
    }
    Ok(())
}

pub(crate) fn load_relay_token(secrets: &dyn SecretStore) -> Result<String, CoreError> {
    let Some(secret) = secrets.get(sync_relay_token_account())? else {
        return Err(CoreError::BridgeUnavailable);
    };
    let token = secret.expose_secret().trim().to_owned();
    if token.is_empty() {
        Err(CoreError::BridgeUnavailable)
    } else {
        Ok(token)
    }
}

pub(crate) fn store_relay_token(secrets: &dyn SecretStore, token: &str) -> Result<(), CoreError> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidId);
    }
    secrets.set(
        sync_relay_token_account(),
        SecretString::from(trimmed.to_owned()),
    )
}

pub(crate) fn clear_relay_token(secrets: &dyn SecretStore) -> Result<(), CoreError> {
    secrets.delete(sync_relay_token_account())
}

pub(crate) fn board_opted_in(cfg: &SyncConfig, board_id: &str, folder: Option<&str>) -> bool {
    cfg.synced_board_ids.iter().any(|id| id == board_id)
        || folder.is_some_and(|folder| {
            cfg.synced_folders
                .iter()
                .any(|item| item.eq_ignore_ascii_case(folder))
        })
}

pub(crate) fn track_synced(forwarder: &BoardForwarder, result: &SyncResult) {
    forwarder.track(&result.board_id);
    if let Some(conflict) = result.conflict_board_id.as_deref() {
        forwarder.track(conflict);
    }
}

pub(crate) const EXPORT_READ_LIMIT: usize = REMIX_FILE_MAX_BYTES;

fn note_sse_signal(
    connected: &mut bool,
    status: &mut TrackedStatus,
    signal: &SyncSseSignal,
) -> bool {
    match signal {
        SyncSseSignal::Connected => {
            *connected = true;
            status.state = SyncConnectionState::Live;
            true
        }
        SyncSseSignal::Disconnected(reason) => {
            *connected = false;
            status.state = SyncConnectionState::Offline;
            if status.last_error.is_none() {
                status.last_error = Some(reason.clone());
            }
            true
        }
        SyncSseSignal::Lag => false,
        SyncSseSignal::Event(_) => false,
    }
}

fn emit_written(app: &AppHandle, item: &SyncResult, device_id: &str) {
    if item.action != "pulled" && item.action != "conflictSaved" {
        return;
    }
    emit_board_updated(app, &item.board_id, "updated");
    let _ = app.emit(
        "sync://remote-updated",
        RemoteUpdated {
            board_id: item.board_id.clone(),
            remote_revision: item.remote_revision,
            device_id: device_id.to_owned(),
        },
    );
    let _ = app.emit(
        "board://changed",
        BoardChanged {
            board_id: item.board_id.clone(),
            revision: item.local_revision,
        },
    );
    if let Some(conflict) = item.conflict_board_id.clone() {
        let _ = app.emit(
            "board://changed",
            BoardChanged {
                board_id: conflict,
                revision: item.local_revision,
            },
        );
    }
}

fn secret_present(secrets: &dyn SecretStore) -> bool {
    secrets.has(sync_relay_token_account()).unwrap_or_default()
}

fn resolve_local_relay_token(secrets: &dyn SecretStore) -> Result<SecretString, CoreError> {
    if let Some(existing) = nonempty_secret(secrets, sync_relay_token_account())? {
        secrets.set(sync_local_relay_token_account(), existing.clone())?;
        return Ok(existing);
    }
    if let Some(existing) = nonempty_secret(secrets, sync_local_relay_token_account())? {
        secrets.set(sync_local_relay_token_account(), existing.clone())?;
        return Ok(existing);
    }
    let generated = generate_sync_token();
    secrets.set(sync_local_relay_token_account(), generated.clone())?;
    secrets.set(sync_relay_token_account(), generated.clone())?;
    Ok(generated)
}

fn nonempty_secret(
    secrets: &dyn SecretStore,
    account: &str,
) -> Result<Option<SecretString>, CoreError> {
    let Some(existing) = secrets.get(account)? else {
        return Ok(None);
    };
    let trimmed = existing.expose_secret().trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(SecretString::from(trimmed.to_owned())))
    }
}

fn relay_origin_changed(previous: Option<&str>, next: Option<&str>) -> bool {
    match (previous, next) {
        (None, None) => false,
        (Some(left), Some(right)) => !same_sync_origin(left, right),
        _ => true,
    }
}

fn relay_url_matches_local(url: &str, running: &LocalRelayUrls) -> bool {
    same_sync_origin(url, &running.local_url)
        || running
            .tailscale_url
            .as_deref()
            .is_some_and(|tailscale| same_sync_origin(url, tailscale))
}

fn same_sync_origin(left: &str, right: &str) -> bool {
    match (url::Url::parse(left), url::Url::parse(right)) {
        (Ok(left), Ok(right)) => {
            left.scheme() == right.scheme()
                && left.host() == right.host()
                && left.port_or_known_default() == right.port_or_known_default()
        }
        _ => left.trim_end_matches('/') == right.trim_end_matches('/'),
    }
}

fn token_for_mode(cfg: &SyncConfig, secrets: &dyn SecretStore) -> Result<String, CoreError> {
    match cfg.mode {
        SyncMode::Off => Err(CoreError::BridgeUnavailable),
        SyncMode::Folder => Ok(String::new()),
        SyncMode::Relay => load_relay_token(secrets),
    }
}

fn probe_sync_folder(storage: &StorageManager) -> Result<(), CoreError> {
    let path = storage
        .resolve_sync_folder()?
        .ok_or(CoreError::BridgeUnavailable)?;
    let meta = std::fs::symlink_metadata(&path).map_err(|_| CoreError::PathViolation)?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(CoreError::PathViolation);
    }
    let dir = cap_std::fs::Dir::open_ambient_dir(&path, cap_std::ambient_authority())
        .map_err(|_| CoreError::IoError)?;
    if let Ok(existing) = dir.symlink_metadata(".branchspace-write-probe") {
        if existing.is_symlink() {
            return Err(CoreError::PathViolation);
        }
    }
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    open_private_options(&mut options);
    let file = dir
        .open_with(".branchspace-write-probe", &options)
        .map_err(|_| CoreError::IoError)?;
    drop(file);
    dir.remove_file(".branchspace-write-probe")
        .map_err(|_| CoreError::IoError)?;
    Ok(())
}

fn open_private_options(options: &mut cap_std::fs::OpenOptions) {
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

const OUTBOX_FILE: &str = "sync_outbox.json";

#[derive(Clone, Serialize, Deserialize)]
struct LocalDelete {
    board_id: String,
    target: String,
    expected: Option<u64>,
}

fn load_local_deletes(storage: &StorageManager) -> Result<Vec<LocalDelete>, CoreError> {
    match std::fs::read(storage.config_root().join("sync_local_deletes.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(CoreError::IoError),
    }
}

fn store_local_deletes(storage: &StorageManager, pending: &[LocalDelete]) -> Result<(), CoreError> {
    let bytes = serde_json::to_vec(pending).map_err(|_| CoreError::SerializationError)?;
    write_private_file(
        &storage.config_root().join("sync_local_deletes.json"),
        &bytes,
    )
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncOutboxFile {
    board_ids: Vec<String>,
}

fn outbox_path(storage: &StorageManager) -> std::path::PathBuf {
    storage.config_root().join(OUTBOX_FILE)
}

fn load_outbox(storage: &StorageManager) -> Result<Vec<String>, CoreError> {
    match std::fs::read(outbox_path(storage)) {
        Ok(bytes) => {
            let file: SyncOutboxFile =
                serde_json::from_slice(&bytes).map_err(|_| CoreError::SerializationError)?;
            Ok(file.board_ids)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err(CoreError::IoError),
    }
}

fn store_outbox(storage: &StorageManager, ids: &[String]) -> Result<(), CoreError> {
    let path = outbox_path(storage);
    if ids.is_empty() {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err(CoreError::IoError),
        };
    }
    let bytes = serde_json::to_vec(&SyncOutboxFile {
        board_ids: ids.to_vec(),
    })
    .map_err(|_| CoreError::SerializationError)?;
    write_private_file(&path, &bytes)
}

fn remember_failed(storage: &StorageManager, board_id: &str) -> Result<(), CoreError> {
    let mut pending = load_outbox(storage)?;
    if !pending.iter().any(|id| id == board_id) {
        pending.push(board_id.to_owned());
        store_outbox(storage, &pending)?;
    }
    Ok(())
}

fn forget_outbox_id(storage: &StorageManager, board_id: &str) -> Result<usize, CoreError> {
    let mut pending = load_outbox(storage)?;
    let before = pending.len();
    pending.retain(|id| id != board_id);
    if pending.len() != before {
        store_outbox(storage, &pending)?;
    }
    Ok(pending.len())
}

fn merge_outbox(storage: &StorageManager, mut cfg: SyncConfig) -> Result<SyncConfig, CoreError> {
    for id in load_outbox(storage)? {
        if validate_entity_id(&id).is_err() {
            continue;
        }
        if !cfg.synced_board_ids.iter().any(|existing| existing == &id) {
            cfg.synced_board_ids.push(id);
        }
    }
    Ok(cfg)
}

fn forget_ledger(storage: &StorageManager, board_id: &str) -> Result<(), CoreError> {
    let cfg = storage.load_sync_config()?;
    let target = sync_target_key(storage, &cfg)?;
    forget_ledger_board(storage, &target, board_id)
}

pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or(CoreError::IoError)?;
    let temp = parent.join(format!(".branchspace-{}.tmp", uuid::Uuid::new_v4()));
    let write_result = (|| -> Result<(), CoreError> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(|_| CoreError::IoError)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o600))
                .map_err(|_| CoreError::IoError)?;
        }
        std::io::Write::write_all(&mut file, bytes).map_err(|_| CoreError::IoError)?;
        file.sync_all().map_err(|_| CoreError::IoError)?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|_| CoreError::IoError)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| CoreError::IoError)?;
        }
        Ok(())
    })();
    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use branchspace_core::secrets::MemorySecretStore;

    #[tokio::test]
    async fn concurrent_push_batch_and_pull_share_the_board_gate() {
        let (root, storage) = temp_storage();
        let runtime = SyncRuntime::new();
        let secrets = MemorySecretStore::new();
        let board = storage.create_board("Concurrent", None).expect("board");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("mkdir");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("config");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![board.id.clone()];
        storage.save_sync_config(&cfg).expect("save");
        // Hold a prior operation open so join! must exercise the waiter/dirty
        // path even when all folder I/O completes without yielding.
        assert!(runtime.claim_or_dirty(&board.id));
        let held = InflightGuard::claimed(&runtime.in_flight_boards, &board.id);
        let release = async {
            tokio::time::sleep(Duration::from_millis(25)).await;
            assert!(lock(&runtime.dirty_boards).contains(&board.id));
            drop(held);
        };
        let (a, b, c, d, ()) = tokio::join!(
            runtime.push_tracked(&storage, &secrets, &board.id),
            runtime.push_tracked(&storage, &secrets, &board.id),
            runtime.sync_all_tracked(&storage, &secrets),
            runtime.pull_tracked(&storage, &secrets, &board.id),
            release,
        );
        assert!(a.expect("push").conflict_board_id.is_none());
        assert!(b.expect("push").conflict_board_id.is_none());
        assert!(c
            .expect("batch")
            .iter()
            .all(|item| item.conflict_board_id.is_none()));
        assert!(d.expect("pull").conflict_board_id.is_none());
        assert_eq!(storage.list_boards().expect("boards").len(), 1);
        assert!(lock(&runtime.in_flight_boards).is_empty());
        assert!(lock(&runtime.dirty_boards).is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn local_delete_tombstones_and_reconcile_prunes_missing_outbox() {
        let (root, storage) = temp_storage();
        let runtime = SyncRuntime::new();
        let secrets = MemorySecretStore::new();
        let board = storage.create_board("Delete", None).expect("board");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("mkdir");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("config");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![board.id.clone()];
        storage.save_sync_config(&cfg).expect("save");
        runtime
            .push_tracked(&storage, &secrets, &board.id)
            .await
            .expect("push");
        remember_failed(&storage, &board.id).expect("outbox");
        storage.delete_board(&board.id).await.expect("local delete");
        runtime
            .handle_local_board_deleted(&storage, &secrets, &board.id)
            .await;
        assert!(!storage
            .load_sync_config()
            .expect("cfg")
            .synced_board_ids
            .contains(&board.id));
        assert!(load_outbox(&storage).expect("outbox").is_empty());
        let target = sync_target_key(&storage, &cfg).expect("target");
        assert_eq!(
            ledger_remote_revision(&storage, &target, &board.id).expect("ledger"),
            None
        );
        let manifest: branchspace_core::sync::SyncManifest =
            serde_json::from_slice(&std::fs::read(folder.join("manifest.json")).expect("manifest"))
                .expect("json");
        assert!(manifest
            .tombstones
            .iter()
            .any(|item| item.board_id == board.id));
        // Both a tombstoned ID and an entirely unknown ID must drain.
        remember_failed(&storage, &board.id).expect("stale outbox");
        remember_failed(&storage, "missing-board").expect("poison outbox");
        let items = runtime
            .sync_all_tracked(&storage, &secrets)
            .await
            .expect("sync");
        assert_eq!(items.len(), 2);
        assert!(items.iter().all(|item| item.action == "removed_remotely"));
        assert_eq!(lock(&runtime.removed_notifications).len(), 2);
        for item in &items {
            runtime.queue_removed_notification(item);
        }
        assert_eq!(
            lock(&runtime.removed_notifications).len(),
            2,
            "notifications deduplicate"
        );
        assert!(load_outbox(&storage).expect("pruned").is_empty());
        assert!(lock(&runtime.status).last_error.is_none());
        assert!(!storage.board_on_disk(&board.id).expect("absent"));
        assert!(load_local_deletes(&storage).expect("pending").is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn local_delete_409_unblocks_sync_and_restores_remote_edit() {
        let (root, storage) = temp_storage();
        let runtime = SyncRuntime::new();
        let secrets = MemorySecretStore::new();
        let board = storage
            .create_board("Delete conflict", None)
            .expect("board");
        let other = storage.create_board("Other board", None).expect("other");
        let folder = root.join("remote");
        std::fs::create_dir_all(&folder).expect("mkdir");
        storage.bind_sync_folder(&folder).expect("bind");
        let mut cfg = storage.load_sync_config().expect("config");
        cfg.mode = SyncMode::Folder;
        cfg.synced_board_ids = vec![board.id.clone(), other.id.clone()];
        storage.save_sync_config(&cfg).expect("save");
        runtime
            .push_tracked(&storage, &secrets, &board.id)
            .await
            .expect("push");
        // Simulate peer device advancing remote revision to 2 before local delete.
        let peer_storage = StorageManager::open(
            &root.join("peer-data"),
            &root.join("peer-config"),
            &root.join("peer-work"),
        )
        .expect("peer storage");
        peer_storage.bind_sync_folder(&folder).expect("peer bind");
        let mut peer_cfg = peer_storage.load_sync_config().expect("peer cfg");
        peer_cfg.mode = SyncMode::Folder;
        peer_cfg.synced_board_ids = vec![board.id.clone()];
        peer_storage.save_sync_config(&peer_cfg).expect("peer save");
        let peer_runtime = SyncRuntime::new();
        peer_runtime
            .pull_tracked(&peer_storage, &secrets, &board.id)
            .await
            .expect("peer pull");
        let mut peer_doc = peer_storage.load_board(&board.id).await.expect("peer load");
        let peer_rev = peer_doc.revision;
        peer_doc.name = "Peer edited revision 2".to_owned();
        peer_storage
            .save_board(peer_rev, peer_doc)
            .await
            .expect("peer edit");
        peer_runtime
            .push_tracked(&peer_storage, &secrets, &board.id)
            .await
            .expect("peer push r2");
        storage.delete_board(&board.id).await.expect("delete");
        runtime
            .handle_local_board_deleted(&storage, &secrets, &board.id)
            .await;
        // 409 clears the stale pending delete, restores the newer peer edit, and never wedges sync_all.
        assert!(load_local_deletes(&storage).expect("cleared").is_empty());
        assert!(storage.board_on_disk(&board.id).expect("restored"));
        let restarted = SyncRuntime::new();
        let items = restarted
            .sync_all_tracked(&storage, &secrets)
            .await
            .expect("sync_all must succeed without permanent wedge");
        assert!(items.iter().any(|item| item.board_id == other.id));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn offline_local_delete_is_durable_and_blocks_resurrection() {
        let (root, storage) = temp_storage();
        let runtime = SyncRuntime::new();
        let secrets = MemorySecretStore::new();
        let board = storage.create_board("Offline delete", None).expect("board");
        let mut cfg = storage.load_sync_config().expect("config");
        cfg.mode = SyncMode::Relay;
        cfg.relay_url = Some("http://127.0.0.1:1".into());
        cfg.synced_board_ids = vec![board.id.clone()];
        storage.save_sync_config(&cfg).expect("save");
        secrets
            .set(
                sync_relay_token_account(),
                SecretString::from("offline-test-token"),
            )
            .expect("token");
        storage.delete_board(&board.id).await.expect("delete");
        runtime
            .handle_local_board_deleted(&storage, &secrets, &board.id)
            .await;
        let pending = load_local_deletes(&storage).expect("pending");
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].board_id, board.id);
        let restarted = SyncRuntime::new();
        assert!(restarted
            .pull_tracked(&storage, &secrets, &board.id)
            .await
            .is_err());
        assert!(!storage.board_on_disk(&board.id).expect("absent"));
        assert_eq!(load_local_deletes(&storage).expect("preserved").len(), 1);
        let _ = std::fs::remove_dir_all(root);
    }

    fn temp_storage() -> (std::path::PathBuf, StorageManager) {
        let root = std::env::temp_dir().join(format!("branchspace-sync-{}", uuid::Uuid::new_v4()));
        let storage =
            StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work"))
                .expect("storage");
        (root, storage)
    }

    #[test]
    fn changing_relay_url_deletes_the_stored_sync_token() {
        let (root, storage) = temp_storage();
        let secrets = MemorySecretStore::new();
        let mut cfg = storage.load_sync_config().expect("config");
        let device_id = cfg.device_id.clone();
        cfg.mode = SyncMode::Relay;
        cfg.relay_url = Some("http://127.0.0.1:47840".into());
        storage.save_sync_config(&cfg).expect("save");
        secrets
            .set(
                sync_relay_token_account(),
                SecretString::from("sync-token-keep-me"),
            )
            .expect("set token");

        let mut same = storage.load_sync_config().expect("reload");
        same.auto_sync = true;
        same.device_id = "hijacked-device".into();
        let kept = apply_sync_config_update(&storage, &secrets, same, None).expect("same url");
        assert_eq!(kept.device_id, device_id);
        assert!(kept.has_relay_token);
        assert!(secrets
            .has(sync_relay_token_account())
            .expect("still stored"));

        let mut changed = storage.load_sync_config().expect("reload");
        changed.relay_url = Some("http://127.0.0.1:9".into());
        changed.device_id = "hijacked-device".into();
        let saved = apply_sync_config_update(&storage, &secrets, changed, None).expect("new url");
        assert_eq!(saved.device_id, device_id);
        assert!(!saved.has_relay_token);
        assert_eq!(saved.relay_url.as_deref(), Some("http://127.0.0.1:9"));
        assert!(!secrets.has(sync_relay_token_account()).expect("deleted"));

        secrets
            .set(
                sync_relay_token_account(),
                SecretString::from("sync-token-keep-me"),
            )
            .expect("restore");
        let mut bad = storage.load_sync_config().expect("reload");
        bad.relay_url = Some("https://user:pw@evil.example".into());
        assert!(apply_sync_config_update(&storage, &secrets, bad, None).is_err());
        assert!(secrets
            .has(sync_relay_token_account())
            .expect("kept on invalid url"));
        let persisted = storage.load_sync_config().expect("persisted");
        assert_eq!(persisted.relay_url.as_deref(), Some("http://127.0.0.1:9"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn embedded_local_relay_starts_on_ephemeral_port_and_stops() {
        let runtime = SyncRuntime::new();
        let (root, storage) = temp_storage();
        let secrets = MemorySecretStore::new();
        let status = runtime
            .start_local_relay(&storage, &secrets, Some(0), Some(false))
            .await
            .expect("start");
        assert!(status.running);
        assert!(status.has_token);
        let url = status.local_url.clone().expect("local url");
        assert!(url.starts_with("http://127.0.0.1:"));
        assert_ne!(url, "http://127.0.0.1:0");
        let token = secrets
            .get(sync_relay_token_account())
            .expect("read")
            .expect("token");
        let serialized = serde_json::to_string(&status).expect("json");
        assert!(!serialized.contains(token.expose_secret()));
        assert!(!serialized.contains("sync-token"));
        let client = branchspace_core::sync::sync_client().expect("client");
        let health = client
            .get(format!("{url}/health"))
            .send()
            .await
            .expect("health");
        assert_eq!(health.status().as_u16(), 200);
        let stopped = runtime.stop_local_relay(&secrets);
        assert!(!stopped.running);
        assert!(stopped.has_token);
        assert!(stopped.local_url.is_none());
        let mut down = false;
        for _ in 0..20 {
            match client.get(format!("{url}/health")).send().await {
                Err(_) => {
                    down = true;
                    break;
                }
                Ok(response) if !response.status().is_success() => {
                    down = true;
                    break;
                }
                Ok(_) => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
        assert!(down, "relay kept serving /health after stop");
        runtime.shutdown();
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn tauri_spawn_from_a_non_tokio_thread_does_not_panic() {
        let (tx, rx) = std::sync::mpsc::channel();
        let joined = std::thread::spawn(move || {
            tauri::async_runtime::spawn(async move {
                let _ = tx.send(true);
            });
        })
        .join();
        assert!(joined.is_ok());
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).ok(), Some(true));
    }

    #[test]
    fn sse_starts_idle_and_becomes_live_only_after_connect() {
        let mut connected = false;
        let mut status = TrackedStatus {
            state: SyncConnectionState::Idle,
            ..TrackedStatus::default()
        };
        assert!(!note_sse_signal(
            &mut connected,
            &mut status,
            &SyncSseSignal::Event(SyncSseEvent::FoldersChanged {
                folders: Vec::new()
            })
        ));
        assert_eq!(status.state, SyncConnectionState::Idle);
        assert!(note_sse_signal(
            &mut connected,
            &mut status,
            &SyncSseSignal::Connected
        ));
        assert!(connected);
        assert_eq!(status.state, SyncConnectionState::Live);
        status.last_error = Some("sync incomplete".into());
        assert!(note_sse_signal(
            &mut connected,
            &mut status,
            &SyncSseSignal::Connected
        ));
        assert_eq!(status.last_error.as_deref(), Some("sync incomplete"));
        assert!(!note_sse_signal(
            &mut connected,
            &mut status,
            &SyncSseSignal::Lag
        ));
        assert_eq!(status.state, SyncConnectionState::Live);
        assert_eq!(status.last_error.as_deref(), Some("sync incomplete"));
        assert!(note_sse_signal(
            &mut connected,
            &mut status,
            &SyncSseSignal::Disconnected("eof".into())
        ));
        assert!(!connected);
        assert_eq!(status.state, SyncConnectionState::Offline);
        assert_eq!(status.last_error.as_deref(), Some("sync incomplete"));
    }

    #[test]
    fn corrupt_outbox_is_not_overwritten() {
        let (root, storage) = temp_storage();
        let path = storage.config_root().join("sync_outbox.json");
        std::fs::write(&path, b"{").expect("corrupt");
        let err = remember_failed(&storage, "board-a");
        assert!(err.is_err());
        assert_eq!(std::fs::read(&path).expect("read"), b"{");
        let runtime = SyncRuntime::new();
        runtime.mark_incomplete();
        assert_eq!(
            lock(&runtime.status).last_error.as_deref(),
            Some("sync incomplete")
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn pointing_sync_at_the_running_local_relay_copies_its_token() {
        let (root, storage) = temp_storage();
        let secrets = MemorySecretStore::new();
        secrets
            .set(
                sync_local_relay_token_account(),
                SecretString::from("local-relay-secret"),
            )
            .expect("local");
        secrets
            .set(sync_relay_token_account(), SecretString::from("old-shared"))
            .expect("shared");
        let mut cfg = storage.load_sync_config().expect("cfg");
        cfg.mode = SyncMode::Relay;
        cfg.relay_url = Some("http://127.0.0.1:1".into());
        storage.save_sync_config(&cfg).expect("save");
        let mut next = storage.load_sync_config().expect("reload");
        next.relay_url = Some("http://127.0.0.1:47840".into());
        let running = LocalRelayUrls {
            local_url: "http://127.0.0.1:47840".into(),
            tailscale_url: Some("http://100.64.0.2:47840".into()),
        };
        let saved =
            apply_sync_config_update(&storage, &secrets, next, Some(&running)).expect("copy");
        assert_eq!(saved.relay_url.as_deref(), Some("http://127.0.0.1:47840"));
        let shared = secrets
            .get(sync_relay_token_account())
            .expect("read")
            .expect("token");
        assert_eq!(shared.expose_secret(), "local-relay-secret");
        assert!(secrets
            .has(sync_local_relay_token_account())
            .expect("local kept"));
        let mut other = storage.load_sync_config().expect("reload");
        other.relay_url = Some("http://127.0.0.1:9".into());
        let cleared =
            apply_sync_config_update(&storage, &secrets, other, Some(&running)).expect("clear");
        assert!(!cleared.has_relay_token);
        assert!(secrets
            .has(sync_local_relay_token_account())
            .expect("local still kept"));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn stale_sse_watcher_cannot_mark_the_runtime_offline() {
        let runtime = SyncRuntime::new();
        runtime.set_state(SyncConnectionState::Live, None);
        let stale = runtime.sse_generation.fetch_add(1, Ordering::SeqCst);
        assert!(!runtime.finish_watcher_if_current(stale, None));
        assert_eq!(lock(&runtime.status).state, SyncConnectionState::Live);
        let current = runtime.sse_generation.load(Ordering::SeqCst);
        assert!(runtime.finish_watcher_if_current(current, None));
        assert_eq!(lock(&runtime.status).state, SyncConnectionState::Offline);
    }
}
