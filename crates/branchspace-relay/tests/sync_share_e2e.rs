use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use branchspace_core::models::{
    BoardDocument, BoardNode, ChatMessage, ChatMode, ChatNodeData, ContextMode, ImageNodeData,
    MessagePart, MessageRole, NodeData, NodePosition, NodeType, NoteNodeData, NoteSize,
    ShareChoices, SyncMode,
};
use branchspace_core::security::sha256_hex;
use branchspace_core::share::{
    fetch_remix_from_url, prepare_share, publish_share_to_relay, render_share_html,
    sanitize_for_share, unpublish_share_on_relay,
};
use branchspace_core::storage::StorageManager;
use branchspace_core::sync::{
    list_remote_boards, pull_board, push_board, subscribe_relay_events, sync_client, SyncSseEvent,
    SyncSseSignal,
};
use branchspace_relay::{start_relay, RelayConfig};
use secrecy::SecretString;
use tokio::sync::{mpsc, oneshot};

const TOKEN: &str = "relay-token-test";
const PNG: &[u8] = &[
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8, 0xCF, 0xC0, 0x00,
    0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xFE, 0x02, 0xFE, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45,
    0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
];

struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn temp_dir(label: &str) -> TempDir {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let path =
        std::env::temp_dir().join(format!("bs-{label}-{nanos}-{seq}-{}", std::process::id()));
    std::fs::create_dir_all(&path).unwrap();
    TempDir(path)
}

fn open_storage(root: &std::path::Path) -> StorageManager {
    StorageManager::open(&root.join("data"), &root.join("config"), &root.join("work")).unwrap()
}

fn note(id: &str, markdown: &str, y: f64) -> BoardNode {
    BoardNode {
        id: id.to_owned(),
        node_type: NodeType::Note,
        position: NodePosition { x: 20.0, y },
        width: Some(280.0),
        height: Some(160.0),
        parent_id: None,
        style: None,
        data: NodeData::Note(NoteNodeData {
            font_size: None,
            markdown: markdown.to_owned(),
            size: NoteSize::Letter,
            version: 1,
            extra: serde_json::Map::new(),
        }),
    }
}

fn chat(id: &str, text: &str) -> BoardNode {
    BoardNode {
        id: id.to_owned(),
        node_type: NodeType::Chat,
        position: NodePosition { x: 360.0, y: 20.0 },
        width: Some(320.0),
        height: Some(220.0),
        parent_id: None,
        style: None,
        data: NodeData::Chat(ChatNodeData {
            font_size: None,
            chat_mode: ChatMode::Chat,
            context_mode: ContextMode::Smart,
            messages: vec![ChatMessage {
                id: "msg00001".to_owned(),
                role: MessageRole::User,
                parts: vec![MessagePart::Text {
                    text: text.to_owned(),
                }],
                created_at: 5,
                is_streaming: false,
                parent_message_id: None,
            }],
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

fn image_node(storage_name: &str) -> BoardNode {
    BoardNode {
        id: "image0001".to_owned(),
        node_type: NodeType::Image,
        position: NodePosition { x: 40.0, y: 240.0 },
        width: Some(200.0),
        height: Some(200.0),
        parent_id: None,
        style: None,
        data: NodeData::Image(ImageNodeData {
            alt: Some("pixel".to_owned()),
            storage_name: Some(storage_name.to_owned()),
            generation: None,
            extra: serde_json::Map::new(),
        }),
    }
}

async fn seed_board(storage: &StorageManager, chat_text: &str, note_text: &str) -> BoardDocument {
    let created = storage.create_board("Field Notes", None).unwrap();
    let asset = storage
        .save_board_image_bytes(&created.id, PNG, Some("png"))
        .unwrap();
    let mut document = created.clone();
    document.nodes.push(chat("chat00001", chat_text));
    document.nodes.push(note("note00001", note_text, 20.0));
    document.nodes.push(image_node(&asset.storage_name));
    storage
        .save_board(created.revision, document)
        .await
        .unwrap()
}

fn relay_cfg(
    storage: &StorageManager,
    url: &str,
    board_id: &str,
) -> branchspace_core::models::SyncConfig {
    let mut cfg = storage.load_sync_config().unwrap();
    cfg.mode = SyncMode::Relay;
    cfg.relay_url = Some(url.to_owned());
    cfg.synced_board_ids = vec![board_id.to_owned()];
    storage.save_sync_config(&cfg).unwrap();
    storage.load_sync_config().unwrap()
}

fn note_text(document: &BoardDocument) -> String {
    document
        .nodes
        .iter()
        .find_map(|node| match &node.data {
            NodeData::Note(note) => Some(note.markdown.clone()),
            _ => None,
        })
        .unwrap_or_default()
}

async fn start() -> (TempDir, branchspace_relay::RelayHandle, String) {
    let dir = temp_dir("relay");
    let handle = start_relay(RelayConfig {
        data_dir: dir.0.join("relay-data"),
        bind_addr: "127.0.0.1:0".parse().unwrap(),
        auth_token: SecretString::from(TOKEN),
        public_base_url: None,
    })
    .await
    .unwrap();
    let url = format!("http://{}", handle.addr);
    (dir, handle, url)
}

#[tokio::test]
async fn multi_device_relay_sync_roundtrip() {
    let (_relay_dir, handle, url) = start().await;
    let device_a = temp_dir("device-a");
    let device_b = temp_dir("device-b");
    let storage_a = open_storage(&device_a.0);
    let storage_b = open_storage(&device_b.0);
    let board = seed_board(&storage_a, "hello from A", "shared note").await;
    let cfg_a = relay_cfg(&storage_a, &url, &board.id);
    let pushed = push_board(&storage_a, &cfg_a, TOKEN, &board.id)
        .await
        .unwrap();
    assert_eq!(pushed.action, "pushed");
    assert!(pushed.uploaded_blobs >= 1);

    let cfg_b = relay_cfg(&storage_b, &url, &board.id);
    let listed = list_remote_boards(&storage_b, &cfg_b, TOKEN).await.unwrap();
    assert_eq!(listed.boards.len(), 1);
    assert!(!listed.boards[0].local_present);
    let pulled = pull_board(&storage_b, &cfg_b, TOKEN, &board.id)
        .await
        .unwrap();
    assert_eq!(pulled.action, "pulled");
    let remote = storage_b.load_board(&board.id).await.unwrap();
    assert_eq!(remote.name, board.name);
    assert_eq!(note_text(&remote), "shared note");
    let assets = storage_b.list_board_assets(&board.id).unwrap();
    let image = assets
        .iter()
        .find(|(subdir, _, _)| subdir == "images")
        .unwrap();
    assert_eq!(image.2, PNG);
    assert_eq!(sha256_hex(&image.2), sha256_hex(PNG));
    drop(handle);
}

#[tokio::test]
async fn relay_sse_notifies_peer_of_revision_two() {
    let (_relay_dir, handle, url) = start().await;
    let device_a = temp_dir("sse-a");
    let storage_a = open_storage(&device_a.0);
    let board = seed_board(&storage_a, "hello", "rev1").await;
    let cfg_a = relay_cfg(&storage_a, &url, &board.id);
    push_board(&storage_a, &cfg_a, TOKEN, &board.id)
        .await
        .unwrap();

    let (cancel_tx, cancel_rx) = oneshot::channel();
    let (tx, mut rx) = mpsc::channel(8);
    let listen_url = url.clone();
    let listener = tokio::spawn(async move {
        let _ = subscribe_relay_events(&listen_url, TOKEN, cancel_rx, tx).await;
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut next = storage_a.load_board(&board.id).await.unwrap();
    next.nodes.iter_mut().for_each(|node| {
        if let NodeData::Note(note) = &mut node.data {
            note.markdown = "rev2".to_owned();
        }
    });
    let saved = storage_a.save_board(next.revision, next).await.unwrap();
    let pushed = push_board(&storage_a, &cfg_a, TOKEN, &saved.id)
        .await
        .unwrap();
    assert_eq!(pushed.action, "pushed");
    assert_eq!(pushed.remote_revision, 2);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    let mut saw = None;
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
            Ok(Some(SyncSseSignal::Event(SyncSseEvent::BoardUpdated {
                board_id,
                remote_revision,
                ..
            }))) => {
                saw = Some((board_id, remote_revision));
                break;
            }
            Ok(Some(_)) => continue,
            _ => break,
        }
    }
    let (board_id, remote_revision) = saw.expect("board updated event");
    assert_eq!(board_id, board.id);
    assert_eq!(remote_revision, 2);
    drop(cancel_tx);
    drop(handle);
    let _ = listener.await;
}

#[tokio::test]
async fn offline_conflict_preserves_both_edits() {
    let (_relay_dir, handle, url) = start().await;
    let device_a = temp_dir("conflict-a");
    let device_b = temp_dir("conflict-b");
    let storage_a = open_storage(&device_a.0);
    let storage_b = open_storage(&device_b.0);
    let board = seed_board(&storage_a, "hello", "original").await;
    let cfg_a = relay_cfg(&storage_a, &url, &board.id);
    push_board(&storage_a, &cfg_a, TOKEN, &board.id)
        .await
        .unwrap();
    let cfg_b = relay_cfg(&storage_b, &url, &board.id);
    pull_board(&storage_b, &cfg_b, TOKEN, &board.id)
        .await
        .unwrap();

    let mut local_a = storage_a.load_board(&board.id).await.unwrap();
    local_a.nodes.iter_mut().for_each(|node| {
        if let NodeData::Note(note) = &mut node.data {
            note.markdown = "alpha-edit".to_owned();
        }
    });
    let saved_a = storage_a
        .save_board(local_a.revision, local_a)
        .await
        .unwrap();
    let mut local_b = storage_b.load_board(&board.id).await.unwrap();
    local_b.nodes.iter_mut().for_each(|node| {
        if let NodeData::Note(note) = &mut node.data {
            note.markdown = "beta-edit".to_owned();
        }
    });
    let saved_b = storage_b
        .save_board(local_b.revision, local_b)
        .await
        .unwrap();
    let pushed_b = push_board(&storage_b, &cfg_b, TOKEN, &saved_b.id)
        .await
        .unwrap();
    assert_eq!(pushed_b.action, "pushed");
    let pushed_a = push_board(&storage_a, &cfg_a, TOKEN, &saved_a.id)
        .await
        .unwrap();
    assert_eq!(pushed_a.action, "conflictSaved");
    let conflict_id = pushed_a.conflict_board_id.unwrap();
    let conflict = storage_a.load_board(&conflict_id).await.unwrap();
    let synced = storage_a.load_board(&board.id).await.unwrap();
    assert_eq!(note_text(&conflict), "alpha-edit");
    assert_eq!(note_text(&synced), "beta-edit");
    drop(handle);
}

#[tokio::test]
async fn folder_mirror_syncs_and_preserves_conflicts() {
    let mirror_root = temp_dir("mirror");
    let mirror = mirror_root.0.join("drive");
    std::fs::create_dir_all(&mirror).unwrap();
    let device_a = temp_dir("folder-a");
    let device_b = temp_dir("folder-b");
    let storage_a = open_storage(&device_a.0);
    let storage_b = open_storage(&device_b.0);
    let shown = storage_a.bind_sync_folder(&mirror).unwrap();
    assert!(!shown.contains('/'));
    storage_b.bind_sync_folder(&mirror).unwrap();
    let board = seed_board(&storage_a, "folder hello", "folder note").await;
    let mut cfg_a = storage_a.load_sync_config().unwrap();
    cfg_a.mode = SyncMode::Folder;
    cfg_a.synced_board_ids = vec![board.id.clone()];
    storage_a.save_sync_config(&cfg_a).unwrap();
    let cfg_a = storage_a.load_sync_config().unwrap();
    let pushed = push_board(&storage_a, &cfg_a, "", &board.id).await.unwrap();
    assert_eq!(pushed.action, "pushed");
    let mut cfg_b = storage_b.load_sync_config().unwrap();
    cfg_b.mode = SyncMode::Folder;
    cfg_b.synced_board_ids = vec![board.id.clone()];
    storage_b.save_sync_config(&cfg_b).unwrap();
    let cfg_b = storage_b.load_sync_config().unwrap();
    let pulled = pull_board(&storage_b, &cfg_b, "", &board.id).await.unwrap();
    assert_eq!(pulled.action, "pulled");
    let image = storage_b
        .list_board_assets(&board.id)
        .unwrap()
        .into_iter()
        .find(|(subdir, _, _)| subdir == "images")
        .unwrap();
    assert_eq!(sha256_hex(&image.2), sha256_hex(PNG));

    let mut local_a = storage_a.load_board(&board.id).await.unwrap();
    local_a.nodes.iter_mut().for_each(|node| {
        if let NodeData::Note(note) = &mut node.data {
            note.markdown = "folder-alpha".to_owned();
        }
    });
    storage_a
        .save_board(local_a.revision, local_a)
        .await
        .unwrap();
    let mut local_b = storage_b.load_board(&board.id).await.unwrap();
    local_b.nodes.iter_mut().for_each(|node| {
        if let NodeData::Note(note) = &mut node.data {
            note.markdown = "folder-beta".to_owned();
        }
    });
    storage_b
        .save_board(local_b.revision, local_b)
        .await
        .unwrap();
    assert_eq!(
        push_board(&storage_b, &cfg_b, "", &board.id)
            .await
            .unwrap()
            .action,
        "pushed"
    );
    let conflicted = push_board(&storage_a, &cfg_a, "", &board.id).await.unwrap();
    assert_eq!(conflicted.action, "conflictSaved");
    let copy = storage_a
        .load_board(conflicted.conflict_board_id.as_deref().unwrap())
        .await
        .unwrap();
    assert_eq!(note_text(&copy), "folder-alpha");
    assert_eq!(
        note_text(&storage_a.load_board(&board.id).await.unwrap()),
        "folder-beta"
    );
}

#[tokio::test]
async fn remote_share_redacts_and_remixes() {
    let (_relay_dir, handle, url) = start().await;
    let device_a = temp_dir("share-a");
    let device_b = temp_dir("share-b");
    let storage_a = open_storage(&device_a.0);
    let storage_b = open_storage(&device_b.0);
    let created = storage_a.create_board("Private", None).unwrap();
    let asset = storage_a
        .save_board_image_bytes(&created.id, PNG, Some("png"))
        .unwrap();
    let mut document = created.clone();
    document.nodes.push(chat(
        "chat00001",
        "token sk-secret123456789012345678901234 please",
    ));
    document.nodes.push(note(
        "note00001",
        "see /Users/alice/private.txt and </script><script>alert(1)</script>",
        20.0,
    ));
    document
        .nodes
        .push(note("hidden01", "HIDDEN_MARKER_NODE", 200.0));
    document.nodes.push(image_node(&asset.storage_name));
    let saved = storage_a
        .save_board(created.revision, document)
        .await
        .unwrap();
    let prepared = prepare_share(&storage_a, &saved.id).await.unwrap();
    assert!(prepared.audit.redacted_secrets >= 1);
    assert!(prepared.audit.stripped_paths >= 1);
    let choices = ShareChoices {
        title: "Shared".to_owned(),
        include_deleted_nodes: false,
        fold_long_messages: true,
        allow_remix: true,
        hidden_node_ids: vec!["hidden01".to_owned()],
    };
    let history = storage_a.read_history(&saved.id).unwrap();
    let sanitized = sanitize_for_share(&storage_a, &saved, &history, &choices).unwrap();
    assert!(sanitized
        .document
        .nodes
        .iter()
        .all(|node| node.id != "hidden01"));
    let cfg_a = relay_cfg(&storage_a, &url, &saved.id);
    let published = publish_share_to_relay(&storage_a, &cfg_a, TOKEN, &saved.id, &choices)
        .await
        .unwrap();
    let client = sync_client().unwrap();
    let page = client.get(&published.share_url).send().await.unwrap();
    assert_eq!(page.status(), 200);
    let csp = page
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(csp.contains("default-src 'none'"));
    assert!(page.headers().get("x-content-type-options").is_some());
    let html = page.text().await.unwrap();
    assert!(!html.contains("sk-secret123456789012345678901234"));
    assert!(!html.contains("/Users/alice/private.txt"));
    assert!(!html.contains("HIDDEN_MARKER_NODE"));
    assert!(html.contains("\\u003c/script\\u003e"));
    assert!(!html.contains("</script><script>"));
    let sha = sha256_hex(PNG);
    let asset_url = format!("{url}/s/{}/assets/{sha}", published.slug);
    let image = client.get(&asset_url).send().await.unwrap();
    assert_eq!(image.status(), 200);
    assert_eq!(image.bytes().await.unwrap().as_ref(), PNG);
    let missing = client
        .get(format!(
            "{url}/s/{}/assets/{}",
            published.slug,
            "ab".repeat(32)
        ))
        .send()
        .await
        .unwrap();
    assert_eq!(missing.status(), 404);
    let cfg_b = relay_cfg(&storage_b, &url, &saved.id);
    let remixed = fetch_remix_from_url(&storage_b, &cfg_b, &published.share_url)
        .await
        .unwrap();
    assert_ne!(remixed.id, saved.id);
    assert!(remixed.name.contains("Remix"));
    assert!(remixed.nodes.iter().all(|node| node.id != "hidden01"));
    let remix_note = note_text(&remixed);
    assert!(!remix_note.contains("/Users/alice/private.txt"));
    assert!(!remix_note.contains("sk-secret"));
    let remix_image = storage_b
        .list_board_assets(&remixed.id)
        .unwrap()
        .into_iter()
        .find(|(subdir, _, _)| subdir == "images")
        .unwrap();
    assert_eq!(sha256_hex(&remix_image.2), sha);
    unpublish_share_on_relay(&storage_a, &cfg_a, TOKEN, &saved.id)
        .await
        .unwrap();
    let gone = client.get(&published.share_url).send().await.unwrap();
    assert_eq!(gone.status(), 404);
    drop(handle);
}

#[tokio::test]
async fn relay_rejects_origin_bad_bearer_and_bad_hash() {
    let (_relay_dir, handle, url) = start().await;
    let client = sync_client().unwrap();
    let manifest = format!("{url}/api/sync/manifest");
    let origin = client
        .get(&manifest)
        .header("Origin", "https://evil.example")
        .header("Authorization", format!("Bearer {TOKEN}"))
        .send()
        .await
        .unwrap();
    assert_eq!(origin.status(), 403);
    let missing = client.get(&manifest).send().await.unwrap();
    assert_eq!(missing.status(), 401);
    let bad = client
        .get(&manifest)
        .header("Authorization", "Bearer wrong-token")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), 401);
    let sha = "ab".repeat(32);
    let mismatch = client
        .put(format!("{url}/api/sync/blobs/{sha}"))
        .header("Authorization", format!("Bearer {TOKEN}"))
        .body("nope")
        .send()
        .await
        .unwrap();
    assert_eq!(mismatch.status(), 400);
    let escaped = render_share_html(
        &branchspace_core::share::ShareBundle {
            version: 1,
            slug: None,
            title: "x".to_owned(),
            published_at: 1,
            allow_remix: false,
            fold_long_messages: true,
            include_deleted_nodes: false,
            document: BoardDocument {
                id: "board1234".to_owned(),
                name: "x".to_owned(),
                folder: None,
                revision: 0,
                view_mode: branchspace_core::models::ViewMode::Canvas,
                last_viewport: branchspace_core::models::Viewport {
                    x: 0.0,
                    y: 0.0,
                    zoom: 1.0,
                },
                last_active_node_id: None,
                created_at: 1,
                updated_at: 1,
                nodes: vec![note("note00001", "</script>", 0.0)],
                edges: Vec::new(),
            },
            history: Vec::new(),
            assets: Vec::new(),
        },
        None,
        None,
    );
    assert!(escaped.contains("\\u003c/script\\u003e"));
    assert!(!escaped.contains("</script><script"));
    drop(handle);
}
