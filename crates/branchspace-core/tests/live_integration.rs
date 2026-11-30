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
#[ignore = "requires the live local Grok Responses proxy at 127.0.0.1:10200"]
async fn live_grok_responses_integration() -> Result<(), Box<dyn std::error::Error>> {
    use branchspace_core::context::render_board_context_md;
    use branchspace_core::models::{BoardDocument, ReasoningEffort, WireProtocol};
    use std::collections::HashMap;
    use std::time::Duration;

    branchspace_core::init_crypto();
    let board: BoardDocument = serde_json::from_value(json!({
        "id": "b_grok_live", "name": "한국어 부모 문맥", "revision": 1,
        "viewMode": "canvas", "lastViewport": {"x": 0, "y": 0, "zoom": 1},
        "createdAt": 0, "updatedAt": 0,
        "nodes": [
            {"id": "n_parent", "type": "note", "position": {"x": 0, "y": 0},
             "data": {"kind": "note", "markdown": "오늘 오전 회의에서 확정한 FILA 라벨 샘플 출고 예정일은 2026-12-03입니다.", "size": "portrait", "version": 1}},
            {"id": "n_child", "type": "note", "position": {"x": 100, "y": 0},
             "data": {"kind": "note", "markdown": "부모 노드 메모의 출고 예정일을 요약하세요.", "size": "portrait", "version": 1}}
        ],
        "edges": [{"id": "e_parent_child", "source": "n_parent", "target": "n_child"}]
    }))?;
    // Assemble the incoming DAG parent slice, excluding the child prompt itself.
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
        id: "grok-live".to_owned(),
        kind: ProviderKind::Custom,
        display_name: "Local Grok Responses".to_owned(),
        enabled: true,
        base_url: Some("http://127.0.0.1:10200/v1".to_owned()),
        wire_protocol: Some(WireProtocol::Responses),
    };
    let messages = vec![
        ProviderMessage {
            role: "system".to_owned(),
            content: format!("다음은 사용자의 캔버스 부모 노드 메모입니다.\n{context}"),
            attachments: Vec::new(),
        },
        ProviderMessage {
            role: "user".to_owned(),
            content: "위 부모 노드 메모에 적힌 FILA 라벨 샘플 출고 예정일을 한국어로 한 줄로 답해 주세요.".to_owned(),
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
    let producer = stream_chat(&provider, "", "xai-3/grok-4.7", &messages, tx, control);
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
        println!(
            "LIVE_GROK_RESPONSES deltas={deltas} done={done} text={:?}",
            text.trim()
        );
        assert!(
            text.contains("2026-12-03") || text.contains("12월 3일"),
            "parent context missing in response: {text}"
        );
    };
    // Dropping the joined futures on timeout cancels both; no detached producer remains.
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

    // 1. Live CLI detection on this Mac
    let agents = detect_cli_agents();
    let claude = agents
        .iter()
        .find(|a| a.agent == CliAgentKind::ClaudeCode)
        .expect("claude entry");
    let codex = agents
        .iter()
        .find(|a| a.agent == CliAgentKind::Codex)
        .expect("codex entry");
    println!("LIVE_CLI claude={:?} codex={:?}", claude, codex);
    assert!(claude.installed, "expected local claude CLI installed");
    assert!(codex.installed, "expected local codex CLI installed");

    // 2. Live local Ollama model listing + SSE streaming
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
    println!(
        "LIVE_OLLAMA_MODELS count={} first={:?}",
        models.len(),
        models.first()
    );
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
    println!(
        "LIVE_OLLAMA_STREAM model={} reply={:?} saw_done={}",
        chosen_model,
        text.trim(),
        saw_done
    );
    assert!(saw_done, "expected Done event from live Ollama stream");
    assert!(
        !text.trim().is_empty(),
        "expected non-empty live Ollama reply"
    );

    // 3. Live /mcp/board negative security assertions + JCS approval TOCTOU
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

    // Origin header -> 403
    let origin_res = client
        .post(&url)
        .header("Origin", "https://evil.example")
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .expect("origin req");
    assert_eq!(origin_res.status().as_u16(), 403);

    // Wrong Host header -> 403
    let host_res = client
        .post(&url)
        .header("Host", "evil.local:9999")
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .expect("host req");
    assert_eq!(host_res.status().as_u16(), 403);

    // Bad Bearer -> 401
    let auth_res = client
        .post(&url)
        .header("Authorization", "Bearer wrong-token")
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .expect("auth req");
    assert_eq!(auth_res.status().as_u16(), 401);

    // Batch JSON-RPC array -> 400
    let batch_res = client
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!([{"jsonrpc":"2.0","id":1,"method":"tools/list"}]))
        .send()
        .await
        .expect("batch req");
    assert_eq!(batch_res.status().as_u16(), 400);

    // GET -> 405
    let get_res = client
        .get(&url)
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .expect("get req");
    assert_eq!(get_res.status().as_u16(), 405);

    // Chat mode must block board_create_node
    let blocked_res = client
        .post(&url)
        .header("Authorization", format!("Bearer {token}"))
        .json(&json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"board_create_node","arguments":{}}}))
        .send()
        .await
        .expect("blocked tool req");
    let blocked_body: Value = blocked_res.json().await.expect("json");
    assert!(
        blocked_body.get("error").is_some(),
        "chat mode must reject board_create_node"
    );

    // JCS TOCTOU mismatch burns single-use approval
    let (req, _rx) =
        approvals.request_approval("t_live", "shell", "bash", json!({"cmd": "ls"}), None, None);
    assert!(approvals
        .resolve(
            &req.approval_id,
            ApprovalDecision::AcceptForSession,
            &req.input_sha256
        )
        .is_err());
    assert!(
        approvals.list_pending().is_empty(),
        "failed resolve must burn single-use approval"
    );
    println!("LIVE_SECURITY_NEGATIVE_SUITE: ALL PASS (Origin 403, Host 403, Auth 401, Batch 400, GET 405, Mode allowlist, JCS TOCTOU)");
}
