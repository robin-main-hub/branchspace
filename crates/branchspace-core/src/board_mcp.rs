use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Extension, Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::{from_fn_with_state, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

use crate::approvals::ApprovalRegistry;
use crate::error::CoreError;
use crate::models::{ApprovalDecision, ChatMode};

const BODY_LIMIT: usize = 1024 * 1024;
const PROTOCOL_VERSIONS: &[&str] = &["2024-11-05", "2025-03-26", "2025-06-18"];

#[derive(Debug, Clone)]
pub struct BoardSession {
    pub board_id: String,
    pub chat_node_id: String,
    pub turn_id: String,
    pub chat_mode: ChatMode,
    pub allowed_tools: Vec<String>,
    pub subagent_depth: u32,
    pub allow_permission_prompt: bool,
}

pub trait BoardToolExecutor: Send + Sync {
    fn execute<'a>(
        &'a self,
        session: &'a BoardSession,
        tool: &'a str,
        input: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, CoreError>> + Send + 'a>>;
}

#[derive(Clone)]
struct AuthedSession(BoardSession);

struct SessionRegistry {
    by_hash: Mutex<HashMap<String, BoardSession>>,
}

impl SessionRegistry {
    fn new() -> Self {
        Self {
            by_hash: Mutex::new(HashMap::new()),
        }
    }

    fn register_session(&self, mut session: BoardSession) -> String {
        let mode_tools = tools_for_mode(session.chat_mode);
        if session.allowed_tools.is_empty() {
            session.allowed_tools = mode_tools.iter().map(|tool| (*tool).to_owned()).collect();
        } else {
            session
                .allowed_tools
                .retain(|tool| mode_tools.iter().any(|allowed| allowed == tool));
        }
        session
            .allowed_tools
            .retain(|tool| tool != "approval_prompt");
        if session.allow_permission_prompt {
            session.allowed_tools.push("approval_prompt".to_owned());
        }
        let token = random_token();
        let hash = sha256_hex(token.as_bytes());
        let mut guard = self
            .by_hash
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(hash, session);
        token
    }

    fn revoke_session(&self, turn_id: &str) {
        let mut guard = self
            .by_hash
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.retain(|_, session| session.turn_id != turn_id);
    }

    fn authenticate(&self, token: &str) -> Option<BoardSession> {
        let hash = sha256_hex(token.as_bytes());
        let guard = self
            .by_hash
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((stored, session)) = guard.get_key_value(&hash) {
            if bool::from(stored.as_bytes().ct_eq(hash.as_bytes())) {
                return Some(session.clone());
            }
        }
        let _ = hash.as_bytes().ct_eq(dummy_hash().as_bytes());
        None
    }
}

#[derive(Clone)]
struct AppState {
    port: u16,
    sessions: Arc<SessionRegistry>,
    executor: Arc<dyn BoardToolExecutor>,
    approvals: Arc<ApprovalRegistry>,
}

pub struct BoardMcpHandle {
    addr: SocketAddr,
    sessions: Arc<SessionRegistry>,
    shutdown: Mutex<Option<oneshot::Sender<()>>>,
}

impl BoardMcpHandle {
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn register_session(&self, session: BoardSession) -> String {
        self.sessions.register_session(session)
    }

    pub fn revoke_session(&self, turn_id: &str) {
        self.sessions.revoke_session(turn_id);
    }
}

impl Drop for BoardMcpHandle {
    fn drop(&mut self) {
        if let Some(sender) = self
            .shutdown
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take()
        {
            let _ = sender.send(());
        }
    }
}

pub async fn start_board_mcp(
    executor: Arc<dyn BoardToolExecutor>,
    approvals: Arc<ApprovalRegistry>,
) -> Result<(SocketAddr, BoardMcpHandle), CoreError> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| CoreError::IoError)?;
    let addr = listener.local_addr().map_err(|_| CoreError::IoError)?;
    let sessions = Arc::new(SessionRegistry::new());
    let state = AppState {
        port: addr.port(),
        sessions: Arc::clone(&sessions),
        executor,
        approvals,
    };
    let app = board_router(state);
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.await;
            })
            .await;
    });
    Ok((
        addr,
        BoardMcpHandle {
            addr,
            sessions,
            shutdown: Mutex::new(Some(shutdown_tx)),
        },
    ))
}

fn board_router(state: AppState) -> Router {
    Router::new()
        .route(
            "/mcp/board",
            post(mcp_board_post)
                .get(mcp_board_get)
                .delete(mcp_board_delete),
        )
        .layer(DefaultBodyLimit::max(BODY_LIMIT))
        .layer(from_fn_with_state(state.clone(), guard))
        .with_state(state)
}

pub fn tools_for_mode(mode: ChatMode) -> &'static [&'static str] {
    match mode {
        ChatMode::Orchestrator => &[
            "board_create_node",
            "board_connect_nodes",
            "board_update_node",
            "board_read_node_context",
            "board_spawn_subagent",
            "board_switch_mode",
            "board_list_notes",
            "board_read_note",
            "board_patch_note",
            "board_generate_image",
        ],
        ChatMode::Agent => &[
            "board_list_notes",
            "board_read_note",
            "board_patch_note",
            "board_read_node_context",
            "board_switch_mode",
        ],
        ChatMode::Image => &["board_generate_image", "board_read_node_context"],
        ChatMode::Chat => &[],
    }
}

async fn guard(State(state): State<AppState>, mut request: Request, next: Next) -> Response {
    if request.headers().contains_key(header::ORIGIN) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let expected = format!("127.0.0.1:{}", state.port);
    let host_ok = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        == Some(expected.as_str());
    if !host_ok {
        return StatusCode::FORBIDDEN.into_response();
    }
    if request.method() == axum::http::Method::GET {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let token = bearer_token(request.headers());
    let Some(token) = token else {
        let _ = dummy_hash().as_bytes().ct_eq(dummy_hash().as_bytes());
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let Some(session) = state.sessions.authenticate(&token) else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    request.extensions_mut().insert(AuthedSession(session));
    next.run(request).await
}

async fn mcp_board_get() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

async fn mcp_board_delete(
    State(state): State<AppState>,
    Extension(AuthedSession(session)): Extension<AuthedSession>,
) -> StatusCode {
    state.sessions.revoke_session(&session.turn_id);
    StatusCode::NO_CONTENT
}

async fn mcp_board_post(
    State(state): State<AppState>,
    headers: HeaderMap,
    Extension(AuthedSession(session)): Extension<AuthedSession>,
    body: Bytes,
) -> Response {
    if let Some(version) = headers.get("mcp-protocol-version") {
        let known = version
            .to_str()
            .ok()
            .is_some_and(|value| PROTOCOL_VERSIONS.contains(&value));
        if !known {
            return StatusCode::BAD_REQUEST.into_response();
        }
    }
    let value: Value = match serde_json::from_slice(&body) {
        Ok(value) => value,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    if value.is_array() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if !value.is_object() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let method = value
        .get("method")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let id = value.get("id").cloned().unwrap_or(Value::Null);
    if !value.as_object().is_some_and(|map| map.contains_key("id")) {
        return StatusCode::ACCEPTED.into_response();
    }
    let result = match method {
        "initialize" => json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {"tools": {"listChanged": false}},
            "serverInfo": {"name": "branchspace-board", "version": "0.1.0"}
        }),
        "tools/list" => json!({"tools": tool_descriptors(&session)}),
        "tools/call" => match call_tool(
            &state,
            &session,
            value.get("params").cloned().unwrap_or(Value::Null),
        )
        .await
        {
            Ok(payload) => payload,
            Err(message) => {
                return json_rpc(
                    StatusCode::OK,
                    &json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "error": {"code": -32601, "message": message}
                    }),
                );
            }
        },
        _ => {
            return json_rpc(
                StatusCode::OK,
                &json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {"code": -32601, "message": "method not found"}
                }),
            );
        }
    };
    json_rpc(
        StatusCode::OK,
        &json!({"jsonrpc": "2.0", "id": id, "result": result}),
    )
}

async fn call_tool(
    state: &AppState,
    session: &BoardSession,
    params: Value,
) -> Result<Value, String> {
    let name = params
        .get("name")
        .and_then(|item| item.as_str())
        .ok_or_else(|| "tool not allowed".to_owned())?;
    if !tool_allowed(session, name) {
        return Err("tool not allowed".to_owned());
    }
    let arguments = params
        .get("arguments")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if name == "approval_prompt" {
        return Ok(approval_prompt(state, session, arguments).await);
    }
    let output = state
        .executor
        .execute(session, name, arguments)
        .await
        .map_err(|_| "tool failed".to_owned())?;
    Ok(tool_result(&output, false))
}

async fn approval_prompt(state: &AppState, session: &BoardSession, arguments: Value) -> Value {
    let (server_id, tool_name, input) = approval_subject(&arguments);
    let (request, receiver) = state.approvals.request_approval(
        &session.turn_id,
        &server_id,
        &tool_name,
        input.clone(),
        Some(session.chat_node_id.clone()),
        Some(session.board_id.clone()),
    );
    let decision = receiver.await.unwrap_or(ApprovalDecision::Cancel);
    let behavior = match decision {
        ApprovalDecision::Accept | ApprovalDecision::AcceptForSession => "allow",
        ApprovalDecision::Decline | ApprovalDecision::Cancel => "deny",
    };
    tool_result(
        &json!({
            "behavior": behavior,
            "updatedInput": input,
            "approvalId": request.approval_id,
        }),
        behavior == "deny",
    )
}

fn approval_subject(arguments: &Value) -> (String, String, Value) {
    let tool_name = arguments
        .get("tool_name")
        .or_else(|| arguments.get("toolName"))
        .and_then(|item| item.as_str())
        .unwrap_or("approval_prompt");
    let input = arguments
        .get("input")
        .cloned()
        .unwrap_or_else(|| arguments.clone());
    ("claude-code".to_owned(), tool_name.to_owned(), input)
}

fn tool_allowed(session: &BoardSession, tool: &str) -> bool {
    if tool == "approval_prompt" {
        return session.allow_permission_prompt
            && session
                .allowed_tools
                .iter()
                .any(|allowed| allowed == "approval_prompt");
    }
    tools_for_mode(session.chat_mode).contains(&tool)
        && session.allowed_tools.iter().any(|allowed| allowed == tool)
}

fn tool_descriptors(session: &BoardSession) -> Vec<Value> {
    let mut names: Vec<&str> = tools_for_mode(session.chat_mode)
        .iter()
        .copied()
        .filter(|tool| session.allowed_tools.iter().any(|allowed| allowed == *tool))
        .collect();
    if session.allow_permission_prompt
        && session
            .allowed_tools
            .iter()
            .any(|allowed| allowed == "approval_prompt")
        && !names.contains(&"approval_prompt")
    {
        names.push("approval_prompt");
    }
    names
        .into_iter()
        .map(|tool| {
            json!({
                "name": tool,
                "description": tool_description(tool),
                "inputSchema": {"type": "object", "additionalProperties": true}
            })
        })
        .collect()
}

fn tool_description(tool: &str) -> &'static str {
    match tool {
        "board_create_node" => "Create a board node",
        "board_connect_nodes" => "Connect two board nodes",
        "board_update_node" => "Update a board node",
        "board_read_node_context" => "Read node context",
        "board_spawn_subagent" => "Spawn a subagent",
        "board_switch_mode" => "Switch chat mode",
        "board_list_notes" => "List notes",
        "board_read_note" => "Read a note",
        "board_patch_note" => "Patch a note",
        "board_generate_image" => "Generate an image",
        "approval_prompt" => "Ask the user to approve a tool call",
        _ => "Board tool",
    }
}

fn tool_result(output: &Value, is_error: bool) -> Value {
    let text = serde_json::to_string(output).unwrap_or_else(|_| "null".to_owned());
    json!({
        "content": [{"type": "text", "text": text}],
        "isError": is_error
    })
}

fn json_rpc(status: StatusCode, value: &Value) -> Response {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .header("mcp-protocol-version", "2025-06-18")
        .body(axum::body::Body::from(body))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn bearer_token(headers: &HeaderMap) -> Option<String> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let token = value.strip_prefix("Bearer ")?;
    if token.is_empty() || token.bytes().any(|byte| byte.is_ascii_whitespace()) {
        None
    } else {
        Some(token.to_owned())
    }
}

fn random_token() -> String {
    let mut bytes = [0_u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn dummy_hash() -> String {
    "0".repeat(64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    use crate::models::ApprovalDecision;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpStream;

    struct Echo;

    impl BoardToolExecutor for Echo {
        fn execute<'a>(
            &'a self,
            session: &'a BoardSession,
            tool: &'a str,
            input: Value,
        ) -> Pin<Box<dyn Future<Output = Result<Value, CoreError>> + Send + 'a>> {
            let mode = session.chat_mode;
            let tool = tool.to_owned();
            Box::pin(async move {
                Ok(json!({
                    "tool": tool,
                    "mode": format!("{mode:?}"),
                    "input": input,
                }))
            })
        }
    }

    fn session(mode: ChatMode, turn: &str) -> BoardSession {
        BoardSession {
            board_id: "board".into(),
            chat_node_id: "chat".into(),
            turn_id: turn.into(),
            chat_mode: mode,
            allowed_tools: Vec::new(),
            subagent_depth: 0,
            allow_permission_prompt: false,
        }
    }

    async fn raw(addr: SocketAddr, request: &str) -> u16 {
        let mut stream = TcpStream::connect(addr).await.expect("connect");
        stream.write_all(request.as_bytes()).await.expect("write");
        stream.flush().await.expect("flush");
        let mut buf = Vec::new();
        let _ = stream.read_to_end(&mut buf).await;
        let text = String::from_utf8_lossy(&buf);
        text.split_whitespace()
            .nth(1)
            .and_then(|status| status.parse().ok())
            .unwrap_or(0)
    }

    async fn rpc(addr: SocketAddr, token: &str, body: &Value) -> (u16, Value) {
        crate::init_crypto();
        let client = reqwest::Client::builder().build().expect("client");
        let response = client
            .post(format!("http://{addr}/mcp/board"))
            .header("authorization", format!("Bearer {token}"))
            .header("mcp-protocol-version", "2025-06-18")
            .json(body)
            .send()
            .await
            .expect("rpc");
        let status = response.status().as_u16();
        let value = response.json().await.unwrap_or(Value::Null);
        (status, value)
    }

    #[test]
    fn router_builds_without_panic() {
        let state = AppState {
            port: 9,
            sessions: Arc::new(SessionRegistry::new()),
            executor: Arc::new(Echo),
            approvals: Arc::new(ApprovalRegistry::new()),
        };
        let _app = board_router(state);
    }

    #[test]
    fn mode_allowlists_are_scoped() {
        assert!(tools_for_mode(ChatMode::Orchestrator).contains(&"board_spawn_subagent"));
        assert!(!tools_for_mode(ChatMode::Agent).contains(&"board_create_node"));
        assert!(!tools_for_mode(ChatMode::Image).contains(&"board_list_notes"));
        assert!(tools_for_mode(ChatMode::Chat).is_empty());
        assert!(!tools_for_mode(ChatMode::Agent).contains(&"approval_prompt"));
        assert!(!tools_for_mode(ChatMode::Orchestrator).contains(&"approval_prompt"));
    }

    #[tokio::test]
    async fn live_board_server_enforces_origin_host_auth_and_modes() {
        let approvals = Arc::new(ApprovalRegistry::new());
        let (addr, handle) = start_board_mcp(Arc::new(Echo), Arc::clone(&approvals))
            .await
            .expect("bind");
        assert_eq!(handle.addr(), addr);
        let mut orchestrator_session = session(ChatMode::Orchestrator, "turn-orch");
        orchestrator_session.allow_permission_prompt = true;
        let orchestrator = handle.register_session(orchestrator_session);
        let chat = handle.register_session(session(ChatMode::Chat, "turn-chat"));
        assert_ne!(orchestrator, sha256_hex(orchestrator.as_bytes()));

        let origin = format!(
            "POST /mcp/board HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nOrigin: http://evil.test\r\nAuthorization: Bearer {orchestrator}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            addr.port()
        );
        assert_eq!(raw(addr, &origin).await, 403);

        let bad_host = format!(
            "POST /mcp/board HTTP/1.1\r\nHost: localhost:{}\r\nAuthorization: Bearer {orchestrator}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
            addr.port()
        );
        assert_eq!(raw(addr, &bad_host).await, 403);

        let get_status = raw(
            addr,
            &format!(
                "GET /mcp/board HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
                addr.port()
            ),
        )
        .await;
        assert_eq!(get_status, 405);

        let (status, _) = rpc(
            addr,
            "not-the-token",
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize"}),
        )
        .await;
        assert_eq!(status, 401);

        let (status, _) = rpc(
            addr,
            &orchestrator,
            &json!([{"jsonrpc":"2.0","id":1,"method":"initialize"}]),
        )
        .await;
        assert_eq!(status, 400);

        let (status, listed) = rpc(
            addr,
            &orchestrator,
            &json!({"jsonrpc":"2.0","id":7,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, 200);
        let names: Vec<&str> = listed
            .pointer("/result/tools")
            .and_then(|value| value.as_array())
            .expect("tools")
            .iter()
            .filter_map(|tool| tool.get("name").and_then(|name| name.as_str()))
            .collect();
        assert!(names.contains(&"board_create_node"));
        assert!(names.contains(&"approval_prompt"));

        let (status, called) = rpc(
            addr,
            &orchestrator,
            &json!({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"board_list_notes","arguments":{"limit":1}}}),
        )
        .await;
        assert_eq!(status, 200);
        let text = called
            .pointer("/result/content/0/text")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        assert!(text.contains("board_list_notes"));

        let (status, blocked) = rpc(
            addr,
            &chat,
            &json!({"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"board_list_notes","arguments":{}}}),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            blocked
                .pointer("/error/message")
                .and_then(|value| value.as_str()),
            Some("tool not allowed")
        );
        let (status, chat_tools) = rpc(
            addr,
            &chat,
            &json!({"jsonrpc":"2.0","id":10,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, 200);
        let chat_names = chat_tools
            .pointer("/result/tools")
            .and_then(|value| value.as_array())
            .expect("chat tools");
        assert!(chat_names.is_empty());
        let (status, rejected) = rpc(
            addr,
            &chat,
            &json!({
                "jsonrpc":"2.0",
                "id":15,
                "method":"tools/call",
                "params":{"name":"approval_prompt","arguments":{"tool_name":"Read","input":{}}}
            }),
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            rejected
                .pointer("/error/message")
                .and_then(|value| value.as_str()),
            Some("tool not allowed")
        );

        let approvals_task = Arc::clone(&approvals);
        let addr_task = addr;
        let token = orchestrator.clone();
        let call = tokio::spawn(async move {
            rpc(
                addr_task,
                &token,
                &json!({
                    "jsonrpc":"2.0",
                    "id":11,
                    "method":"tools/call",
                    "params":{"name":"approval_prompt","arguments":{"tool_name":"board_list_notes","input":{"ok":true}}}
                }),
            )
            .await
        });
        let pending = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let pending = approvals_task.list_pending();
                if let Some(entry) = pending.into_iter().next() {
                    return entry;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("pending approval");
        assert_eq!(pending.request.server_id, "claude-code");
        assert_eq!(pending.board_id.as_deref(), Some("board"));
        assert_eq!(pending.node_id.as_deref(), Some("chat"));
        approvals_task
            .resolve(
                &pending.request.approval_id,
                ApprovalDecision::Accept,
                &pending.request.input_sha256,
            )
            .expect("resolve");
        let (status, approved) = call.await.expect("join");
        assert_eq!(status, 200);
        let text = approved
            .pointer("/result/content/0/text")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        assert!(text.contains("allow"));

        crate::init_crypto();
        let client = reqwest::Client::builder().build().expect("client");
        let deleted = client
            .delete(format!("http://{addr}/mcp/board"))
            .header("authorization", format!("Bearer {orchestrator}"))
            .send()
            .await
            .expect("delete");
        assert_eq!(deleted.status(), StatusCode::NO_CONTENT);
        let (status, _) = rpc(
            addr,
            &orchestrator,
            &json!({"jsonrpc":"2.0","id":12,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, 401);
        let (status, _) = rpc(
            addr,
            &chat,
            &json!({"jsonrpc":"2.0","id":13,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, 200);
        handle.revoke_session("turn-chat");
        let (status, _) = rpc(
            addr,
            &chat,
            &json!({"jsonrpc":"2.0","id":14,"method":"tools/list"}),
        )
        .await;
        assert_eq!(status, 401);
    }
}
