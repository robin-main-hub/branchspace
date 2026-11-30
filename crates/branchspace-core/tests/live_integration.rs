#![forbid(unsafe_code)]

use std::sync::Arc;

use branchspace_core::approvals::ApprovalRegistry;
use branchspace_core::board_mcp::{start_board_mcp, BoardSession, BoardToolExecutor};
use branchspace_core::cli_agents::detect_cli_agents;
use branchspace_core::error::CoreError;
use branchspace_core::models::{
    ApprovalDecision, ChatMode, CliAgentKind, ProviderConfig, ProviderKind, StreamEvent,
};
use branchspace_core::providers::{
    list_provider_models, stream_chat, ProviderMessage, StreamControl,
};
use serde_json::{json, Value};
use tokio::sync::{mpsc, watch, Notify};

struct NoopExecutor;

#[tokio::test]
#[ignore = "requires a live Responses-compatible endpoint configured via BRANCHSPACE_RESPONSES_BASE_URL"]
async fn live_responses_integration() -> Result<(), Box<dyn std::error::Error>> {
    use branchspace_core::context::render_board_context_md;
    use branchspace_core::models::{BoardDocument, ReasoningEffort, WireProtocol};
    use std::collections::HashMap;
    use std::time::Duration;

    branchspace_core::init_crypto();
    let base_url = std::env::var("BRANCHSPACE_RESPONSES_BASE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:8000/v1".to_owned());
    let model = std::env::var("BRANCHSPACE_RESPONSES_MODEL")
        .unwrap_or_else(|_| "demo-responses-model".to_owned());
    let api_key = std::env::var("BRANCHSPACE_RESPONSES_API_KEY").unwrap_or_default();

    let board: BoardDocument = serde_json::from_value(json!({
        "id": "b_responses_live", "name": "Parent Context", "revision": 1,
        "viewMode": "canvas", "lastViewport": {"x": 0, "y": 0, "zoom": 1},
        "createdAt": 0, "updatedAt": 0,
        "nodes": [
            {"id": "n_parent", "type": "note", "position": {"x": 0, "y": 0},
             "data": {"kind": "note", "markdown": "Project Alpha launch target date is 2026-12-03.", "size": "portrait", "version": 1}},
            {"id": "n_child", "type": "note", "position": {"x": 100, "y": 0},
             "data": {"kind": "note", "markdown": "Summarize the launch target date from the parent note.", "size": "portrait", "version": 1}}
        ],
        "edges": [{"id": "e_parent_child", "source": "n_parent", "target": "n_child"}]
    }))?;
    let mut parents = board.clone();
    parents.nodes.retain(|node| {
        board
            .edges
            .iter()
            .any(|edge| edge.target == "n_child" && edge.source == node.id)
    });
    let context = render_board_context_md(&parents, &HashMap::new());
    assert!(context.contains("2026-12-03"));
    let provider = ProviderConfig {
        id: "responses-live".to_owned(),
        kind: ProviderKind::Custom,
        display_name: "Custom Responses".to_owned(),
        enabled: true,
        base_url: Some(base_url),
        wire_protocol: Some(WireProtocol::Responses),
    };
    let messages = vec![
        ProviderMessage {
            role: "system".to_owned(),
            content: format!("Canvas parent node context:\n{context}"),
            attachments: Vec::new(),
        },
        ProviderMessage {
            role: "user".to_owned(),
            content: "Reply in one line with the launch target date from the parent note."
                .to_owned(),
            attachments: Vec::new(),
        },
    ];
    let (tx, mut rx) = mpsc::channel(64);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let control = StreamControl {
        cancel: cancel_rx,
        notify: Arc::new(Notify::new()),
        reasoning_effort: Some(ReasoningEffort::Medium),
    };
    let producer = stream_chat(&provider, &api_key, &model, &messages, tx, control);
    let consumer = async {
        let mut text = String::new();
        let mut deltas = 0;
        let mut done = false;
        while let Some(event) = rx.recv().await {
            match event {
                StreamEvent::TextDelta { text: chunk } => {
                    assert!(!chunk.contains('\u{fffd}'), "corrupted UTF-8 delta");
                    deltas += 1;
                    text.push_str(&chunk);
                }
                StreamEvent::Done { .. } => done = true,
                StreamEvent::Error { .. } => panic!("provider returned an error event: {event:?}"),
                _ => {}
            }
        }
        assert!(deltas > 0 && done, "expected TextDelta and Done");
        assert!(
            text.contains("2026-12-03"),
            "parent context missing: {text}"
        );
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(120), async {
        tokio::join!(producer, consumer)
    })
    .await?;
    result?;
    Ok(())
}

impl BoardToolExecutor for NoopExecutor {
    fn execute<'a>(
        &'a self,
        _session: &'a BoardSession,
        tool: &'a str,
        _input: Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, CoreError>> + Send + 'a>>
    {
        let name = tool.to_owned();
        Box::pin(async move { Ok(json!({ "ok": true, "tool": name })) })
    }
}

#[tokio::test]
#[ignore = "live local host integration (requires local ollama + claude/codex CLIs)"]
async fn live_host_ollama_cli_and_board_mcp_security_smoke() {
    branchspace_core::init_crypto();
    let agents = detect_cli_agents();
    let claude = agents
        .iter()
        .find(|a| a.agent == CliAgentKind::ClaudeCode)
        .expect("claude entry");
    let codex = agents
        .iter()
        .find(|a| a.agent == CliAgentKind::Codex)
        .expect("codex entry");
    assert!(claude.installed, "expected local claude CLI installed");
    assert!(codex.installed, "expected local codex CLI installed");

    let ollama = ProviderConfig {
        id: "ollama".to_owned(),
        kind: ProviderKind::Ollama,
        display_name: "Ollama".to_owned(),
        enabled: true,
        base_url: Some("http://127.0.0.1:11434".to_owned()),
        wire_protocol: None,
    };
    let models = list_provider_models(&ollama, "")
        .await
        .expect("list ollama models");
    assert!(
        !models.is_empty(),
        "expected at least one local ollama model"
    );
    let chosen_model = models
        .iter()
        .find(|m| {
            !m.model_id.contains(":cloud")
                && !m.model_id.contains("embed")
                && !m.model_id.contains("bge")
        })
        .unwrap_or(&models[0])
        .model_id
        .clone();

    let (tx, mut rx) = mpsc::channel(64);
    let (_cancel_tx, cancel_rx) = watch::channel(false);
    let control = StreamControl {
        cancel: cancel_rx,
        notify: Arc::new(Notify::new()),
        reasoning_effort: None,
    };
    let messages = vec![ProviderMessage {
        role: "user".to_owned(),
        content: "Reply with exactly one word: PONG".to_owned(),
        attachments: Vec::new(),
    }];
    let ollama_for_task = ollama.clone();
    let model_for_task = chosen_model.clone();
    let producer = tokio::spawn(async move {
        stream_chat(
            &ollama_for_task,
            "",
            &model_for_task,
            &messages,
            tx,
            control,
        )
        .await
    });
    let mut text = String::new();
    let mut saw_done = false;
    while let Some(ev) = rx.recv().await {
        match ev {
            StreamEvent::TextDelta { text: chunk } => text.push_str(&chunk),
            StreamEvent::Done { .. } => {
                saw_done = true;
                break;
            }
            _ => {}
        }
    }
    producer
        .await
        .expect("producer join")
        .expect("live ollama stream_chat");
    assert!(saw_done && !text.trim().is_empty());

    let approvals = Arc::new(ApprovalRegistry::new());
    let (addr, handle) = start_board_mcp(Arc::new(NoopExecutor), Arc::clone(&approvals))
        .await
        .expect("start board mcp");
    let token = handle.register_session(BoardSession {
        board_id: "b_live".to_owned(),
        chat_node_id: "n_live".to_owned(),
        turn_id: "t_live".to_owned(),
        chat_mode: ChatMode::Chat,
        allowed_tools: Vec::new(),
        subagent_depth: 0,
        allow_permission_prompt: false,
    });
    let url = format!("http://{addr}/mcp/board");
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("client");

    assert_eq!(
        client
            .post(&url)
            .header("Origin", "https://evil.example")
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .expect("origin")
            .status()
            .as_u16(),
        403
    );
    assert_eq!(
        client
            .post(&url)
            .header("Host", "evil.local:9999")
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .expect("host")
            .status()
            .as_u16(),
        403
    );
    assert_eq!(
        client
            .post(&url)
            .header("Authorization", "Bearer wrong-token")
            .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
            .send()
            .await
            .expect("auth")
            .status()
            .as_u16(),
        401
    );
    assert_eq!(
        client
            .post(&url)
            .header("Authorization", format!("Bearer {token}"))
            .json(&json!([{"jsonrpc":"2.0","id":1,"method":"tools/list"}]))
            .send()
            .await
            .expect("batch")
            .status()
            .as_u16(),
        400
    );
    assert_eq!(
        client
            .get(&url)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .expect("get")
            .status()
            .as_u16(),
        405
    );

    let blocked_body: Value = client.post(&url).header("Authorization", format!("Bearer {token}")).json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"board_create_node","arguments":{}}})).send().await.expect("blocked").json().await.expect("json");
    assert!(blocked_body.get("error").is_some());

    let (req, _rx) =
        approvals.request_approval("t_live", "shell", "bash", json!({"cmd": "ls"}), None, None);
    assert!(approvals
        .resolve(
            &req.approval_id,
            ApprovalDecision::AcceptForSession,
            &req.input_sha256
        )
        .is_err());
    assert!(approvals.list_pending().is_empty());
}
