use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, Mutex};
use tokio::task::JoinHandle;

use crate::cli_agents::{build_sanitized_env, is_dangerous_env_key, kill_process_group};
use crate::error::CoreError;
use crate::models::{McpServerConfig, McpTransport};
#[cfg(test)]
use crate::providers::build_provider_client;

const POOL_CAP: usize = 16;
const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RPC_BYTES: usize = 4 * 1024 * 1024;
pub const MCP_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const RESERVED_SERVER_IDS: &[&str] = &["branchspace_board", "claude-code", "codex"];

enum SessionFault {
    Dead,
    Live,
}

#[derive(Debug, Clone, PartialEq)]
pub struct McpToolDescriptor {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

pub struct StdioMcpPool {
    inner: Mutex<PoolState>,
}

struct PoolState {
    order: VecDeque<String>,
    sessions: HashMap<String, Arc<Mutex<StdioSession>>>,
}

struct StdioSession {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    pgid: u32,
    next_id: u64,
}

impl StdioMcpPool {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(PoolState {
                order: VecDeque::new(),
                sessions: HashMap::new(),
            }),
        }
    }

    pub async fn list_tools(
        &self,
        config: &McpServerConfig,
        env_json: &str,
    ) -> Result<Vec<McpToolDescriptor>, CoreError> {
        let result = self
            .request(config, env_json, "tools/list", json!({}))
            .await?;
        Ok(parse_tools(&result))
    }

    pub async fn call_tool(
        &self,
        config: &McpServerConfig,
        env_json: &str,
        name: &str,
        arguments: Value,
    ) -> Result<Value, CoreError> {
        self.request(
            config,
            env_json,
            "tools/call",
            json!({"name": name, "arguments": arguments}),
        )
        .await
    }

    pub async fn active_count(&self) -> usize {
        self.inner.lock().await.sessions.len()
    }

    pub async fn shutdown_all(&self) {
        let sessions = {
            let mut guard = self.inner.lock().await;
            guard.order.clear();
            std::mem::take(&mut guard.sessions)
        };
        for (_, session) in sessions {
            let mut session = session.lock().await;
            session.shutdown().await;
        }
    }

    async fn request(
        &self,
        config: &McpServerConfig,
        env_json: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, CoreError> {
        let session = self.session_for(config, env_json).await?;
        let outcome = {
            let mut active = session.lock().await;
            active.request(method, params).await
        };
        match outcome {
            Ok(value) => Ok(value),
            Err(SessionFault::Live) => Err(CoreError::ProcessError),
            Err(SessionFault::Dead) => {
                self.retire_session(&config.id, &session).await;
                Err(CoreError::ProcessError)
            }
        }
    }

    async fn session_for(
        &self,
        config: &McpServerConfig,
        env_json: &str,
    ) -> Result<Arc<Mutex<StdioSession>>, CoreError> {
        if let Some(existing) = self.existing_session(&config.id).await {
            return Ok(existing);
        }
        let spawned = StdioSession::spawn(config, env_json).await?;
        let created = Arc::new(Mutex::new(spawned));
        let mut guard = self.inner.lock().await;
        if let Some(existing) = guard.sessions.get(&config.id).cloned() {
            drop(guard);
            let mut extra = created.lock().await;
            extra.shutdown().await;
            return Ok(existing);
        }
        loop {
            if guard.sessions.len() < POOL_CAP {
                break;
            }
            let victim = guard.order.iter().find(|id| {
                guard
                    .sessions
                    .get(id.as_str())
                    .is_some_and(|session| session.try_lock().is_ok())
            });
            let Some(old) = victim.cloned() else {
                break;
            };
            guard.order.retain(|item| item != &old);
            let Some(session) = guard.sessions.remove(&old) else {
                continue;
            };
            drop(guard);
            {
                let mut doomed = session.lock().await;
                doomed.shutdown().await;
            }
            guard = self.inner.lock().await;
            if guard.sessions.contains_key(&config.id) {
                drop(guard);
                let mut extra = created.lock().await;
                extra.shutdown().await;
                return self
                    .existing_session(&config.id)
                    .await
                    .ok_or(CoreError::ProcessError);
            }
        }
        touch(&mut guard.order, &config.id);
        guard
            .sessions
            .insert(config.id.clone(), Arc::clone(&created));
        Ok(created)
    }

    async fn existing_session(&self, id: &str) -> Option<Arc<Mutex<StdioSession>>> {
        let mut guard = self.inner.lock().await;
        let existing = guard.sessions.get(id).cloned()?;
        touch(&mut guard.order, id);
        Some(existing)
    }

    async fn retire_session(&self, id: &str, session: &Arc<Mutex<StdioSession>>) {
        let removed = {
            let mut guard = self.inner.lock().await;
            let current = guard
                .sessions
                .get(id)
                .is_some_and(|item| Arc::ptr_eq(item, session));
            if current {
                guard.order.retain(|item| item != id);
                guard.sessions.remove(id)
            } else {
                None
            }
        };
        if let Some(removed) = removed {
            let mut doomed = removed.lock().await;
            doomed.shutdown().await;
        }
    }
}

impl Default for StdioMcpPool {
    fn default() -> Self {
        Self::new()
    }
}

fn touch(order: &mut VecDeque<String>, id: &str) {
    order.retain(|item| item != id);
    order.push_back(id.to_owned());
}

impl StdioSession {
    async fn spawn(config: &McpServerConfig, env_json: &str) -> Result<Self, CoreError> {
        let program = config
            .command
            .as_deref()
            .filter(|command| {
                !command.is_empty() && !command.starts_with('-') && !command.contains('\0')
            })
            .ok_or(CoreError::ProcessError)?;
        let mut command = tokio::process::Command::new(program);
        for arg in &config.args {
            if arg.contains('\0') {
                return Err(CoreError::ProcessError);
            }
            command.arg(arg);
        }
        {
            #[cfg(unix)]
            {
                use std::os::unix::process::CommandExt;
                command.as_std_mut().process_group(0);
            }
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.as_std_mut().creation_flags(0x0800_0000);
            }
        }
        command.kill_on_drop(true);
        command.stdin(std::process::Stdio::piped());
        command.stdout(std::process::Stdio::piped());
        command.stderr(std::process::Stdio::null());
        command.env_clear();
        for (key, value) in process_env(env_json)? {
            command.env(key, value);
        }
        let mut child = command.spawn().map_err(|_| CoreError::ProcessError)?;
        let pgid = child.id().ok_or(CoreError::ProcessError)?;
        let stdin = child.stdin.take().ok_or(CoreError::ProcessError)?;
        let stdout = BufReader::new(child.stdout.take().ok_or(CoreError::ProcessError)?);
        let mut session = Self {
            child,
            stdin: Some(stdin),
            stdout,
            pgid,
            next_id: 1,
        };
        session.initialize().await?;
        Ok(session)
    }

    async fn initialize(&mut self) -> Result<(), CoreError> {
        let id = self.alloc_id();
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "branchspace", "version": "0.1.0"}
            }
        }))
        .await?;
        self.recv_id(id)
            .await
            .map_err(|_| CoreError::ProcessError)?;
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))
        .await?;
        Ok(())
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, SessionFault> {
        let id = self.alloc_id();
        self.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await
            .map_err(|_| SessionFault::Dead)?;
        let response = self.recv_id(id).await?;
        if response.get("error").is_some() {
            return Err(SessionFault::Live);
        }
        Ok(response.get("result").cloned().unwrap_or(Value::Null))
    }

    fn alloc_id(&mut self) -> u64 {
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        id
    }

    async fn send(&mut self, value: &Value) -> Result<(), CoreError> {
        let mut line = serde_json::to_vec(value).map_err(|_| CoreError::SerializationError)?;
        line.push(b'\n');
        let stdin = self.stdin.as_mut().ok_or(CoreError::ProcessError)?;
        stdin
            .write_all(&line)
            .await
            .map_err(|_| CoreError::ProcessError)?;
        stdin.flush().await.map_err(|_| CoreError::ProcessError)?;
        Ok(())
    }

    async fn recv_id(&mut self, id: u64) -> Result<Value, SessionFault> {
        let deadline = tokio::time::Instant::now() + RPC_TIMEOUT;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(SessionFault::Live);
            }
            let read =
                tokio::time::timeout(remaining, read_capped_line(&mut self.stdout, MAX_RPC_BYTES))
                    .await;
            let line = match read {
                Err(_) => return Err(SessionFault::Live),
                Ok(Err(_)) => return Err(SessionFault::Dead),
                Ok(Ok(None)) => return Err(SessionFault::Dead),
                Ok(Ok(Some(line))) => line,
            };
            let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
                continue;
            };
            if value.get("id").and_then(|item| item.as_u64()) == Some(id) {
                return Ok(value);
            }
        }
    }

    async fn shutdown(&mut self) {
        self.stdin.take();
        let pgid = self.pgid;
        let _ = tokio::task::spawn_blocking(move || kill_process_group(pgid)).await;
        let _ = self.child.wait().await;
    }
}

fn process_env(env_json: &str) -> Result<Vec<(String, String)>, CoreError> {
    let mut env = build_sanitized_env(&[]);
    for (key, value) in parse_string_map(env_json)? {
        if is_dangerous_env_key(&key)
            || key.contains('=')
            || key.contains('\0')
            || value.contains('\0')
        {
            continue;
        }
        env.retain(|(existing, _)| existing != &key);
        env.push((key, value));
    }
    Ok(env)
}

fn parse_string_map(text: &str) -> Result<Vec<(String, String)>, CoreError> {
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let value: Value = serde_json::from_str(text).map_err(|_| CoreError::SerializationError)?;
    let object = value.as_object().ok_or(CoreError::SerializationError)?;
    let mut pairs = Vec::new();
    for (key, item) in object {
        if let Some(text) = item.as_str() {
            pairs.push((key.clone(), text.to_owned()));
        }
    }
    Ok(pairs)
}

pub fn parse_secret_map(text: &str) -> Result<Vec<(String, String)>, CoreError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    if trimmed.starts_with('{') {
        return parse_string_map(trimmed);
    }
    let mut pairs = Vec::new();
    for line in trimmed.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            return Err(CoreError::SerializationError);
        };
        let key = key.trim();
        if key.is_empty() {
            return Err(CoreError::SerializationError);
        }
        pairs.push((key.to_owned(), value.trim().to_owned()));
    }
    Ok(pairs)
}

pub fn validate_mcp_config(config: &McpServerConfig) -> Result<(), CoreError> {
    if config.id.is_empty()
        || RESERVED_SERVER_IDS.contains(&config.id.as_str())
        || !config
            .id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return Err(CoreError::InvalidId);
    }
    match config.transport {
        McpTransport::Stdio => {
            let command = config
                .command
                .as_deref()
                .filter(|command| !command.is_empty() && !command.contains('\0'))
                .ok_or(CoreError::InvalidId)?;
            let _ = command;
            Ok(())
        }
        McpTransport::Http | McpTransport::Sse => {
            let url = config
                .url
                .as_deref()
                .filter(|url| !url.is_empty())
                .ok_or(CoreError::InvalidId)?;
            let parsed = reqwest::Url::parse(url).map_err(|_| CoreError::SsrfBlocked)?;
            crate::extractors::validate_public_url(&parsed)
        }
    }
}

fn parse_tools(result: &Value) -> Vec<McpToolDescriptor> {
    result
        .get("tools")
        .and_then(|item| item.as_array())
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| {
                    let name = tool.get("name").and_then(|item| item.as_str())?;
                    Some(McpToolDescriptor {
                        name: name.to_owned(),
                        description: tool
                            .get("description")
                            .and_then(|item| item.as_str())
                            .map(str::to_owned),
                        input_schema: tool
                            .get("inputSchema")
                            .cloned()
                            .unwrap_or_else(|| json!({"type": "object"})),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

pub struct StreamableMcpClient {
    client: reqwest::Client,
    url: String,
    headers: Vec<(String, String)>,
    next_id: AtomicU64,
    session_id: Mutex<Option<String>>,
}

impl StreamableMcpClient {
    pub async fn connect(url: &str, headers_json: &str) -> Result<Self, CoreError> {
        validate_remote_url(url)?;
        let client = mcp_http_client(Some(RPC_TIMEOUT))?;
        Self::connect_with_client(client, url, headers_json).await
    }

    async fn connect_with_client(
        client: reqwest::Client,
        url: &str,
        headers_json: &str,
    ) -> Result<Self, CoreError> {
        let client = Self {
            client,
            url: url.to_owned(),
            headers: header_pairs(headers_json)?,
            next_id: AtomicU64::new(1),
            session_id: Mutex::new(None),
        };
        let _ = client
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "branchspace", "version": "0.1.0"}
                }),
            )
            .await?;
        client
            .notify("notifications/initialized", json!({}))
            .await?;
        Ok(client)
    }

    pub async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, CoreError> {
        Ok(parse_tools(&self.request("tools/list", json!({})).await?))
    }

    pub async fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, CoreError> {
        self.request("tools/call", json!({"name": name, "arguments": arguments}))
            .await
    }

    async fn notify(&self, method: &str, params: Value) -> Result<(), CoreError> {
        let response = self
            .post_raw(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
            .await?;
        let _ = read_limited_text(response).await?;
        Ok(())
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let response = self
            .post_raw(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))
            .await?;
        let text = read_limited_text(response).await?;
        let value = parse_rpc_text(&text)?;
        if value.get("error").is_some() {
            return Err(CoreError::ProviderError);
        }
        Ok(value.get("result").cloned().unwrap_or(Value::Null))
    }

    async fn post_raw(&self, payload: &Value) -> Result<reqwest::Response, CoreError> {
        let mut builder = self
            .client
            .post(&self.url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            );
        for (key, value) in &self.headers {
            builder = builder.header(key, value);
        }
        if let Some(session) = self.session_id.lock().await.clone() {
            builder = builder.header("mcp-session-id", session);
        }
        let response = builder
            .json(payload)
            .send()
            .await
            .map_err(|_| CoreError::ProviderError)?;
        if let Some(session) = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
        {
            *self.session_id.lock().await = Some(session.to_owned());
        }
        if !response.status().is_success() && response.status().as_u16() != 202 {
            return Err(CoreError::ProviderError);
        }
        Ok(response)
    }
}

pub struct LegacySseMcpClient {
    sse_client: reqwest::Client,
    post_client: reqwest::Client,
    post_url: String,
    headers: Vec<(String, String)>,
    next_id: AtomicU64,
    inbound: Mutex<mpsc::Receiver<String>>,
    task: JoinHandle<()>,
}

impl Drop for LegacySseMcpClient {
    fn drop(&mut self) {
        self.task.abort();
        let _keepalive = &self.sse_client;
    }
}

impl LegacySseMcpClient {
    pub async fn connect(url: &str, headers_json: &str) -> Result<Self, CoreError> {
        validate_remote_url(url)?;
        let sse_client = mcp_http_client(None)?;
        let post_client = mcp_http_client(Some(RPC_TIMEOUT))?;
        Self::connect_sse(sse_client, post_client, url, headers_json, true).await
    }

    #[cfg(test)]
    async fn connect_with_clients_loopback(
        sse_client: reqwest::Client,
        post_client: reqwest::Client,
        url: &str,
        headers_json: &str,
    ) -> Result<Self, CoreError> {
        Self::connect_sse(sse_client, post_client, url, headers_json, false).await
    }

    async fn connect_sse(
        sse_client: reqwest::Client,
        post_client: reqwest::Client,
        url: &str,
        headers_json: &str,
        require_public: bool,
    ) -> Result<Self, CoreError> {
        let headers = header_pairs(headers_json)?;
        let mut builder = sse_client
            .get(url)
            .header(reqwest::header::ACCEPT, "text/event-stream");
        for (key, value) in &headers {
            builder = builder.header(key, value);
        }
        let response = builder.send().await.map_err(|_| CoreError::ProviderError)?;
        if !response.status().is_success() {
            return Err(CoreError::ProviderError);
        }
        let mut stream = response.bytes_stream();
        let mut buffer = String::new();
        let endpoint = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let Some(chunk) = stream.next().await else {
                    return Err(CoreError::ProviderError);
                };
                let chunk = chunk.map_err(|_| CoreError::ProviderError)?;
                if buffer.len().saturating_add(chunk.len()) > MAX_RPC_BYTES {
                    return Err(CoreError::ProviderError);
                }
                buffer.push_str(&String::from_utf8_lossy(&chunk));
                if let Some(data) = take_sse_data(&mut buffer, "endpoint") {
                    return Ok(data);
                }
            }
        })
        .await
        .map_err(|_| CoreError::ProviderError)??;
        let post_url = resolve_sse_post_url(url, &endpoint, require_public)?;
        let (tx, rx) = mpsc::channel(256);
        let task = tokio::spawn(async move {
            loop {
                while let Some(data) = take_sse_data(&mut buffer, "") {
                    if tx.try_send(data).is_err() {
                        return;
                    }
                }
                let Some(chunk) = stream.next().await else {
                    return;
                };
                let Ok(chunk) = chunk else {
                    return;
                };
                if buffer.len().saturating_add(chunk.len()) > MAX_RPC_BYTES {
                    return;
                }
                buffer.push_str(&String::from_utf8_lossy(&chunk));
            }
        });
        let connected = Self {
            sse_client,
            post_client,
            post_url,
            headers,
            next_id: AtomicU64::new(1),
            inbound: Mutex::new(rx),
            task,
        };
        let _ = connected
            .request(
                "initialize",
                json!({
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "branchspace", "version": "0.1.0"}
                }),
            )
            .await?;
        connected.notify("notifications/initialized").await?;
        Ok(connected)
    }

    async fn notify(&self, method: &str) -> Result<(), CoreError> {
        let payload = json!({"jsonrpc": "2.0", "method": method, "params": {}});
        let mut builder = self
            .post_client
            .post(&self.post_url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            );
        for (key, value) in &self.headers {
            builder = builder.header(key, value);
        }
        let response = builder
            .json(&payload)
            .send()
            .await
            .map_err(|_| CoreError::ProviderError)?;
        if !response.status().is_success() && response.status().as_u16() != 202 {
            return Err(CoreError::ProviderError);
        }
        let _ = read_limited_text(response).await?;
        Ok(())
    }

    pub async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, CoreError> {
        Ok(parse_tools(&self.request("tools/list", json!({})).await?))
    }

    pub async fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, CoreError> {
        self.request("tools/call", json!({"name": name, "arguments": arguments}))
            .await
    }

    async fn request(&self, method: &str, params: Value) -> Result<Value, CoreError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
        let mut builder = self
            .post_client
            .post(&self.post_url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            );
        for (key, value) in &self.headers {
            builder = builder.header(key, value);
        }
        let response = builder
            .json(&payload)
            .send()
            .await
            .map_err(|_| CoreError::ProviderError)?;
        if !response.status().is_success() && response.status().as_u16() != 202 {
            return Err(CoreError::ProviderError);
        }
        let body = read_limited_text(response).await?;
        if let Ok(value) = serde_json::from_str::<Value>(&body) {
            if value.get("id").and_then(|item| item.as_u64()) == Some(id)
                && value.get("error").is_none()
            {
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        }
        let deadline = tokio::time::Instant::now() + RPC_TIMEOUT;
        let mut inbound = self.inbound.lock().await;
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(CoreError::ProviderError);
            }
            let message = tokio::time::timeout(remaining, inbound.recv())
                .await
                .map_err(|_| CoreError::ProviderError)?
                .ok_or(CoreError::ProviderError)?;
            let Ok(value) = serde_json::from_str::<Value>(&message) else {
                continue;
            };
            if value.get("id").and_then(|item| item.as_u64()) == Some(id) {
                if value.get("error").is_some() {
                    return Err(CoreError::ProviderError);
                }
                return Ok(value.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    }
}

pub async fn connect_remote(
    config: &McpServerConfig,
    headers_json: &str,
) -> Result<RemoteMcp, CoreError> {
    let url = config.url.as_deref().ok_or(CoreError::ProviderError)?;
    match config.transport {
        McpTransport::Http => Ok(RemoteMcp::Http(
            StreamableMcpClient::connect(url, headers_json).await?,
        )),
        McpTransport::Sse => Ok(RemoteMcp::Sse(
            LegacySseMcpClient::connect(url, headers_json).await?,
        )),
        McpTransport::Stdio => Err(CoreError::ProcessError),
    }
}

pub enum RemoteMcp {
    Http(StreamableMcpClient),
    Sse(LegacySseMcpClient),
}

impl RemoteMcp {
    pub async fn list_tools(&self) -> Result<Vec<McpToolDescriptor>, CoreError> {
        match self {
            Self::Http(client) => client.list_tools().await,
            Self::Sse(client) => client.list_tools().await,
        }
    }

    pub async fn call_tool(&self, name: &str, arguments: Value) -> Result<Value, CoreError> {
        match self {
            Self::Http(client) => client.call_tool(name, arguments).await,
            Self::Sse(client) => client.call_tool(name, arguments).await,
        }
    }
}

fn parse_rpc_text(text: &str) -> Result<Value, CoreError> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(CoreError::ProviderError);
    }
    if let Ok(value) = serde_json::from_str::<Value>(trimmed) {
        return Ok(value);
    }
    for line in trimmed.lines() {
        let Some(data) = line.trim().strip_prefix("data:") else {
            continue;
        };
        let data = data.trim();
        if data.is_empty() || data == "[DONE]" {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(data) {
            if value.get("result").is_some() || value.get("error").is_some() {
                return Ok(value);
            }
        }
    }
    Err(CoreError::ProviderError)
}

fn header_pairs(headers_json: &str) -> Result<Vec<(String, String)>, CoreError> {
    let mut pairs = Vec::new();
    for (key, value) in parse_string_map(headers_json)? {
        if key.is_empty()
            || key
                .bytes()
                .any(|byte| byte.is_ascii_whitespace() || byte == b':')
            || value
                .bytes()
                .any(|byte| byte == b'\r' || byte == b'\n' || byte == 0)
        {
            continue;
        }
        let lower = key.to_ascii_lowercase();
        if lower == "host" || lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        pairs.push((key, value));
    }
    Ok(pairs)
}

fn validate_remote_url(url: &str) -> Result<(), CoreError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| CoreError::SsrfBlocked)?;
    crate::extractors::validate_public_url(&parsed)
}

fn mcp_http_client(total_timeout: Option<Duration>) -> Result<reqwest::Client, CoreError> {
    crate::init_crypto();
    let mut builder = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .connect_timeout(MCP_CONNECT_TIMEOUT)
        .dns_resolver(crate::extractors::SafePublicDnsResolver);
    if let Some(timeout) = total_timeout {
        builder = builder.timeout(timeout);
    }
    builder.build().map_err(|_| CoreError::ProviderError)
}

async fn read_limited_text(response: reqwest::Response) -> Result<String, CoreError> {
    let mut stream = response.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| CoreError::ProviderError)?;
        if buf.len().saturating_add(chunk.len()) > MAX_RPC_BYTES {
            return Err(CoreError::ProviderError);
        }
        buf.extend_from_slice(&chunk);
    }
    String::from_utf8(buf).map_err(|_| CoreError::ProviderError)
}

async fn read_capped_line(
    reader: &mut BufReader<ChildStdout>,
    limit: usize,
) -> Result<Option<String>, CoreError> {
    let mut buf = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| CoreError::ProcessError)?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map(|index| index + 1).unwrap_or(available.len());
        if buf.len().saturating_add(take) > limit {
            return Err(CoreError::ProcessError);
        }
        buf.extend_from_slice(&available[..take]);
        let finished = newline.is_some();
        reader.consume(take);
        if finished {
            break;
        }
    }
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

#[cfg(test)]
async fn connect_remote_for_test(
    config: &McpServerConfig,
    headers_json: &str,
) -> Result<RemoteMcp, CoreError> {
    let url = config.url.as_deref().ok_or(CoreError::ProviderError)?;
    let client = build_provider_client()?;
    match config.transport {
        McpTransport::Http => Ok(RemoteMcp::Http(
            StreamableMcpClient::connect_with_client(client, url, headers_json).await?,
        )),
        McpTransport::Sse => Ok(RemoteMcp::Sse(
            LegacySseMcpClient::connect_with_clients_loopback(
                client.clone(),
                client,
                url,
                headers_json,
            )
            .await?,
        )),
        McpTransport::Stdio => Err(CoreError::ProcessError),
    }
}

#[cfg(test)]
fn resolve_endpoint(base: &str, data: &str) -> Result<String, CoreError> {
    resolve_sse_post_url(base, data, true)
}

fn resolve_sse_post_url(base: &str, data: &str, require_public: bool) -> Result<String, CoreError> {
    let data = data.trim();
    let base_url = reqwest::Url::parse(base).map_err(|_| CoreError::ProviderError)?;
    let resolved = if data.starts_with("http://") || data.starts_with("https://") {
        reqwest::Url::parse(data).map_err(|_| CoreError::ProviderError)?
    } else {
        base_url.join(data).map_err(|_| CoreError::ProviderError)?
    };
    if require_public {
        validate_remote_url(resolved.as_str())?;
    } else if (resolved.scheme() != "http" && resolved.scheme() != "https")
        || !resolved.username().is_empty()
        || resolved.password().is_some()
    {
        return Err(CoreError::SsrfBlocked);
    }
    if resolved.scheme() != base_url.scheme()
        || resolved.host_str() != base_url.host_str()
        || resolved.port_or_known_default() != base_url.port_or_known_default()
    {
        return Err(CoreError::SsrfBlocked);
    }
    Ok(resolved.to_string())
}

fn take_sse_data(buffer: &mut String, wanted_event: &str) -> Option<String> {
    let split = buffer
        .find("\n\n")
        .map(|index| (index, 2))
        .or_else(|| buffer.find("\r\n\r\n").map(|index| (index, 4)))?;
    let raw = buffer[..split.0].to_owned();
    buffer.replace_range(..split.0 + split.1, "");
    let mut event = String::new();
    let mut data = String::new();
    for line in raw.split(['\n', '\r']) {
        if let Some(rest) = line.strip_prefix("event:") {
            event = rest.trim().to_owned();
        } else if let Some(rest) = line.strip_prefix("data:") {
            if !data.is_empty() {
                data.push('\n');
            }
            data.push_str(rest.trim());
        }
    }
    if data.is_empty() {
        return None;
    }
    if wanted_event.is_empty()
        || event == wanted_event
        || data.starts_with("http://")
        || data.starts_with("https://")
        || data.starts_with('/')
    {
        Some(data)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    use axum::body::Bytes;
    use axum::extract::{Request, State};
    use axum::http::StatusCode;
    use axum::routing::{get, post};
    use axum::Router;
    use serde_json::json;

    fn bash_config(id: &str, script: &str) -> McpServerConfig {
        McpServerConfig {
            id: id.to_owned(),
            name: id.to_owned(),
            transport: McpTransport::Stdio,
            enabled: true,
            args: vec!["-c".into(), script.to_owned()],
            command: Some("/bin/bash".into()),
            url: None,
        }
    }

    const BASH_RPC: &str = r#"
id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
case "$method" in
  initialize)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"mock\",\"version\":\"0\"}}}"
    ;;
  tools/list)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"echo\",\"description\":\"${MCP_TEST_VALUE}|${NODE_OPTIONS}\",\"inputSchema\":{\"type\":\"object\"}}]}}"
    ;;
  tools/call)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}"
    ;;
esac
"#;

    fn rpc_script() -> String {
        format!("while IFS= read -r line; do\n{BASH_RPC}\ndone\n")
    }

    #[tokio::test]
    async fn stdio_pool_speaks_json_rpc_and_evicts_at_sixteen() {
        let pool = StdioMcpPool::new();
        let config = bash_config("one", &rpc_script());
        let tools = pool
            .list_tools(
                &config,
                r#"{"MCP_TEST_VALUE":"from-keychain","NODE_OPTIONS":"--inspect"}"#,
            )
            .await
            .expect("tools");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, "echo");
        assert_eq!(tools[0].description.as_deref(), Some("from-keychain|"));
        let called = pool
            .call_tool(
                &config,
                r#"{"MCP_TEST_VALUE":"from-keychain"}"#,
                "echo",
                json!({"n": 1}),
            )
            .await
            .expect("call");
        assert_eq!(
            called
                .pointer("/content/0/text")
                .and_then(|value| value.as_str()),
            Some("ok")
        );

        for index in 0..POOL_CAP {
            let config = bash_config(&format!("srv-{index}"), &rpc_script());
            pool.list_tools(&config, "{}").await.expect("fill");
        }
        assert_eq!(pool.active_count().await, POOL_CAP);
        let extra = bash_config("srv-extra", &rpc_script());
        pool.list_tools(&extra, "{}").await.expect("evict");
        assert_eq!(pool.active_count().await, POOL_CAP);
        assert!(!pool.inner.lock().await.sessions.contains_key("srv-0"));
    }

    #[tokio::test]
    async fn stdio_pool_keeps_a_slow_server_off_the_other_session() {
        let pool = Arc::new(StdioMcpPool::new());
        let slow = bash_config("slow", &delayed_rpc_script());
        let fast = bash_config("fast", &rpc_script());
        pool.list_tools(&slow, "{}").await.expect("slow list");
        pool.list_tools(&fast, "{}").await.expect("fast list");
        let slow_pool = Arc::clone(&pool);
        let slow_task = tokio::spawn(async move {
            slow_pool
                .call_tool(&slow, "{}", "echo", json!({}))
                .await
                .expect("slow call")
        });
        let started = tokio::time::Instant::now();
        let fast_result = pool
            .call_tool(&fast, "{}", "echo", json!({}))
            .await
            .expect("fast call");
        assert!(started.elapsed() < Duration::from_millis(800));
        assert_eq!(
            fast_result
                .pointer("/content/0/text")
                .and_then(|value| value.as_str()),
            Some("ok")
        );
        let slow_result = slow_task.await.expect("join");
        assert_eq!(
            slow_result
                .pointer("/content/0/text")
                .and_then(|value| value.as_str()),
            Some("slow")
        );
    }

    fn delayed_rpc_script() -> String {
        r#"while IFS= read -r line; do
id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
case "$method" in
  initialize)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"slow\",\"version\":\"0\"}}}"
    ;;
  tools/call)
    sleep 1
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"slow\"}]}}"
    ;;
  *)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[]}}"
    ;;
esac
done
"#
        .to_owned()
    }

    #[test]
    fn remote_http_client_builds_without_a_proxy() {
        mcp_http_client(Some(Duration::from_secs(1))).expect("client");
    }

    #[tokio::test]
    async fn bounded_sse_queue_rejects_overflow() {
        let (tx, _rx) = mpsc::channel::<String>(1);
        assert!(tx.try_send("one".to_owned()).is_ok());
        assert!(tx.try_send("two".to_owned()).is_err());
    }

    #[tokio::test]
    async fn streamable_http_and_legacy_sse_round_trip() {
        let app = Router::new().route(
            "/mcp",
            post(|request: Request| async move {
                let headers = request.headers().clone();
                assert_eq!(
                    headers.get("x-test").and_then(|value| value.to_str().ok()),
                    Some("yes")
                );
                let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                    .await
                    .expect("body");
                let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                if value.get("id").is_none() {
                    return (StatusCode::ACCEPTED, axum::Json(json!({})));
                }
                let id = value.get("id").cloned().unwrap_or(Value::Null);
                let method = value.get("method").and_then(|item| item.as_str()).unwrap_or("");
                let result = match method {
                    "initialize" => json!({"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "http", "version": "0"}}),
                    "tools/list" => json!({"tools": [{"name": "remote", "description": "d", "inputSchema": {"type": "object"}}]}),
                    "tools/call" => json!({"content": [{"type": "text", "text": "called"}]}),
                    _ => json!({}),
                };
                (
                    StatusCode::OK,
                    axum::Json(json!({"jsonrpc": "2.0", "id": id, "result": result})),
                )
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let config = McpServerConfig {
            id: "http".into(),
            name: "http".into(),
            transport: McpTransport::Http,
            enabled: true,
            args: Vec::new(),
            command: None,
            url: Some(format!("http://{addr}/mcp")),
        };
        let remote = connect_remote_for_test(&config, r#"{"X-Test":"yes"}"#)
            .await
            .expect("http");
        let tools = remote.list_tools().await.expect("list");
        assert_eq!(tools[0].name, "remote");
        let called = remote.call_tool("remote", json!({})).await.expect("call");
        assert_eq!(
            called.pointer("/content/0/text").and_then(|v| v.as_str()),
            Some("called")
        );

        let hub = Arc::new(tokio::sync::Mutex::new(
            None::<mpsc::UnboundedSender<Bytes>>,
        ));
        let hub_get = Arc::clone(&hub);
        let sse_app = Router::new()
            .route(
                "/sse",
                get(move || {
                    let hub_get = Arc::clone(&hub_get);
                    async move {
                        let (tx, rx) = mpsc::unbounded_channel();
                        *hub_get.lock().await = Some(tx);
                        let stream = futures_util::stream::unfold((rx, true), |(mut rx, first)| async move {
                            if first {
                                let bytes = Bytes::from("event: endpoint\ndata: /messages\n\n");
                                return Some((Ok::<Bytes, std::io::Error>(bytes), (rx, false)));
                            }
                            let next = rx.recv().await?;
                            Some((Ok(next), (rx, false)))
                        });
                        (
                            [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                            axum::body::Body::from_stream(stream),
                        )
                    }
                }),
            )
            .route(
                "/messages",
                post(move |State(hub): State<Arc<tokio::sync::Mutex<Option<mpsc::UnboundedSender<Bytes>>>>>, body: Bytes| async move {
                    let value: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    let id = value.get("id").cloned().unwrap_or(Value::Null);
                    let method = value.get("method").and_then(|item| item.as_str()).unwrap_or("");
                    let result = match method {
                        "initialize" => json!({"protocolVersion": "2025-06-18", "capabilities": {}, "serverInfo": {"name": "sse", "version": "0"}}),
                        "tools/list" => json!({"tools": [{"name": "sse-tool", "description": "s", "inputSchema": {"type": "object"}}]}),
                        _ => json!({}),
                    };
                    let payload = json!({"jsonrpc": "2.0", "id": id, "result": result});
                    let frame = format!("data: {payload}\n\n");
                    if let Some(tx) = hub.lock().await.as_ref() {
                        let _ = tx.send(Bytes::from(frame));
                    }
                    StatusCode::ACCEPTED
                }),
            )
            .with_state(hub);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind sse");
        let sse_addr = listener.local_addr().expect("sse addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, sse_app).await;
        });
        let sse_config = McpServerConfig {
            id: "sse".into(),
            name: "sse".into(),
            transport: McpTransport::Sse,
            enabled: true,
            args: Vec::new(),
            command: None,
            url: Some(format!("http://{sse_addr}/sse")),
        };
        let remote = connect_remote_for_test(&sse_config, "{}")
            .await
            .expect("sse");
        let tools = remote.list_tools().await.expect("sse tools");
        assert_eq!(tools[0].name, "sse-tool");
    }

    #[test]
    fn sse_endpoint_must_stay_on_the_same_origin() {
        let relative =
            resolve_endpoint("https://good.example/sse", "/messages?session=1").expect("relative");
        assert!(relative.starts_with("https://good.example/messages"));
        let same = resolve_endpoint("https://good.example/sse", "https://good.example/post")
            .expect("same");
        assert!(same.starts_with("https://good.example/post"));
        assert_eq!(
            resolve_endpoint("https://good.example/sse", "https://evil.example/post"),
            Err(CoreError::SsrfBlocked)
        );
        let pairs = parse_secret_map("TOKEN=abc\n# comment\nNAME=value").expect("lines");
        assert_eq!(
            pairs,
            vec![
                ("TOKEN".into(), "abc".into()),
                ("NAME".into(), "value".into())
            ]
        );
        let json_pairs = parse_secret_map(r#"{"A":"1"}"#).expect("json");
        assert_eq!(json_pairs, vec![("A".into(), "1".into())]);
    }

    #[tokio::test]
    async fn connect_remote_rejects_loopback_and_localhost() {
        let loopback = McpServerConfig {
            id: "loop".into(),
            name: "loop".into(),
            transport: McpTransport::Http,
            enabled: true,
            args: Vec::new(),
            command: None,
            url: Some("http://127.0.0.1:9/mcp".into()),
        };
        assert!(matches!(
            connect_remote(&loopback, "{}").await,
            Err(CoreError::SsrfBlocked)
        ));
        let local = McpServerConfig {
            id: "local".into(),
            name: "local".into(),
            transport: McpTransport::Sse,
            enabled: true,
            args: Vec::new(),
            command: None,
            url: Some("http://localhost:9/sse".into()),
        };
        assert!(matches!(
            connect_remote(&local, "{}").await,
            Err(CoreError::SsrfBlocked)
        ));
    }

    #[test]
    fn reserved_server_ids_are_rejected() {
        for id in ["branchspace_board", "claude-code", "codex"] {
            let config = bash_config(id, "true");
            assert_eq!(validate_mcp_config(&config), Err(CoreError::InvalidId));
        }
    }

    #[tokio::test]
    async fn dead_stdio_session_leaves_the_pool() {
        let script = r#"
while IFS= read -r line; do
id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
case "$method" in
  initialize)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"mock\",\"version\":\"0\"}}}"
    ;;
  *)
    exit 0
    ;;
esac
done
"#;
        let pool = StdioMcpPool::new();
        let config = bash_config("dead", script);
        assert!(pool.list_tools(&config, "{}").await.is_err());
        assert_eq!(pool.active_count().await, 0);
    }
}
