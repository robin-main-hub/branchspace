use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as BASE64_STANDARD, Engine};
use futures_util::StreamExt;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, watch, Notify};

use crate::error::CoreError;
use crate::models::{
    ModelConfig, ProviderConfig, ProviderKind, ReasoningEffort, StreamEvent, WireProtocol,
};
use crate::security;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const READ_TIMEOUT: Duration = Duration::from_secs(90);
const PROVIDER_HTTP_BODY_CAP: usize = 64 * 1024;

pub fn tool_preference_directive(
    web_search: bool,
    image_gen: bool,
    code_exec: bool,
) -> Option<String> {
    if !web_search && !image_gen && !code_exec {
        return None;
    }
    let mut lines = String::from("[Active Tool Preferences]\n");
    if web_search {
        lines.push_str(
            "web_search: prioritize web search and URL fetch tools when answering time-sensitive or factual queries.\n",
        );
    }
    if image_gen {
        lines.push_str(
            "image_gen: prefer image generation tools or workflows and craft detailed generation prompts when visuals are requested.\n",
        );
    }
    if code_exec {
        lines.push_str(
            "code_exec: prefer verifying answers via code execution and shell tools, subject to approval, when computing or testing code.\n",
        );
    }
    Some(lines)
}

fn model_id_contains(model_id: &str, markers: &[&str]) -> bool {
    let model_id = model_id.to_ascii_lowercase();
    markers.iter().any(|marker| model_id.contains(marker))
}

#[must_use]
pub fn model_looks_vision_capable(model_id: &str) -> bool {
    let model_id = model_id.to_ascii_lowercase();
    if model_id == "o1-preview" || model_id == "o1-mini" {
        return false;
    }
    let gemma_1b = (model_id.starts_with("gemma-3-1b") || model_id.starts_with("gemma3-1b"))
        && !model_id[11.min(model_id.len())..]
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_digit());
    if gemma_1b {
        return false;
    }
    let o1_capable = model_id == "o1"
        || model_id == "o1-pro"
        || (model_id.starts_with("o1-") && model_id.trim_start_matches("o1-").starts_with("202"));
    model_id_contains(
        &model_id,
        &[
            "vision",
            "gpt-4o",
            "gpt-4.1",
            "gpt-5",
            "gpt-6",
            "o3",
            "o4",
            "claude",
            "claude-3",
            "claude-4",
            "claude-5",
            "sonnet",
            "opus",
            "haiku",
            "gemini",
            "grok-4",
            "grok-2-vision",
            "llama-4-scout",
            "llama-4-maverick",
            "llava",
            "gemma3-4b",
            "gemma3-12b",
            "gemma3-27b",
            "gemma-3-4b",
            "gemma-3-12b",
            "gemma-3-27b",
            "gemma4",
            "pixtral",
            "minicpm-v",
            "moondream",
            "bakllava",
        ],
    ) || o1_capable
        || contains_vision_language_marker(&model_id)
}

fn contains_vision_language_marker(model_id: &str) -> bool {
    for (index, _) in model_id.match_indices("vl") {
        let starts_boundary = index == 0
            || !model_id[..index]
                .chars()
                .next_back()
                .is_some_and(|character| character.is_ascii_alphanumeric());
        let end = index + 2;
        let ends_boundary = end == model_id.len()
            || !model_id[end..]
                .chars()
                .next()
                .is_some_and(|character| character.is_ascii_alphanumeric());
        if starts_boundary && ends_boundary {
            return true;
        }
    }
    false
}

#[must_use]
pub fn provider_supports_vision(kind: ProviderKind, model_id: &str) -> bool {
    if !model_looks_vision_capable(model_id) || kind == ProviderKind::Fal {
        return false;
    }
    match kind {
        ProviderKind::DeepSeek | ProviderKind::Perplexity => {
            model_id_contains(model_id, &["vl", "vision"])
        }
        _ => true,
    }
}

#[must_use]
pub fn provider_supports_pdf(kind: ProviderKind, model_id: &str) -> bool {
    match kind {
        ProviderKind::Anthropic | ProviderKind::Google => provider_supports_vision(kind, model_id),
        ProviderKind::OpenAi => {
            model_id_contains(model_id, &["gpt-4o", "gpt-4.1", "gpt-5", "gpt-6"])
        }
        _ => false,
    }
}

#[must_use]
pub fn provider_max_image_bytes(kind: ProviderKind) -> usize {
    if kind == ProviderKind::Anthropic {
        4 * 1024 * 1024
    } else {
        5 * 1024 * 1024
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatAttachment {
    pub label: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ProviderMessage {
    pub role: String,
    pub content: String,
    pub attachments: Vec<ChatAttachment>,
}

#[derive(Clone)]
pub struct StreamControl {
    pub cancel: watch::Receiver<bool>,
    pub notify: Arc<Notify>,
    pub reasoning_effort: Option<ReasoningEffort>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderToolDef {
    pub name: String,
    pub description: Option<String>,
    pub input_schema: Value,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
    pub thought_signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProviderThinking {
    Thinking { text: String, signature: String },
    Redacted { data: String },
}

#[derive(Debug, Clone, PartialEq)]
pub struct ProviderTurnOutput {
    pub assistant_text: String,
    pub tool_calls: Vec<ProviderToolCall>,
    pub finish_reason: Option<String>,
    pub emitted_done: bool,
    pub thinking: Vec<ProviderThinking>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ProviderChatItem {
    Message {
        role: String,
        content: String,
        attachments: Vec<ChatAttachment>,
    },
    AssistantCall {
        text: String,
        calls: Vec<ProviderToolCall>,
        thinking: Vec<ProviderThinking>,
    },
    ToolResult {
        id: String,
        name: String,
        content: String,
        is_error: bool,
    },
}

pub fn build_provider_client() -> Result<reqwest::Client, CoreError> {
    crate::init_crypto();
    reqwest::Client::builder()
        .user_agent("BranchSpace/0.1 (desktop)")
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(CONNECT_TIMEOUT)
        .read_timeout(READ_TIMEOUT)
        .build()
        .map_err(|_| CoreError::ProviderError)
}

pub fn provider_error_message(err: reqwest::Error, secrets: &[&str]) -> String {
    security::redact_secret(&err.without_url().to_string(), secrets)
}

fn provider_status_message(status: u16, body: &str, secret: &str) -> String {
    let redacted = security::redact_secret(body, &[secret]);
    let snippet = sanitize_error_snippet(&redacted);
    if snippet.is_empty() {
        format!("HTTP {status}")
    } else {
        format!("HTTP {status}: {snippet}")
    }
}

fn sanitize_error_snippet(text: &str) -> String {
    let mut compact = String::new();
    for ch in text.chars().take(180) {
        if ch.is_control() {
            compact.push(' ');
        } else {
            compact.push(ch);
        }
    }
    compact
        .split_whitespace()
        .filter(|token| {
            let lower = token.to_ascii_lowercase();
            !lower.contains("://") && !lower.starts_with("www.")
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn record_provider_failure(message: String) {
    LAST_PROVIDER_FAILURE.with(|slot| *slot.borrow_mut() = Some(message));
}

std::thread_local! {
    static LAST_PROVIDER_FAILURE: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

pub fn provider_base_url(provider: &ProviderConfig) -> Result<String, CoreError> {
    if let Some(url) = provider.base_url.as_deref().filter(|url| !url.is_empty()) {
        return normalize_base(url);
    }
    let default = match provider.kind {
        ProviderKind::OpenAi => "https://api.openai.com/v1",
        ProviderKind::Anthropic => "https://api.anthropic.com",
        ProviderKind::Google => "https://generativelanguage.googleapis.com",
        ProviderKind::XAi => "https://api.x.ai/v1",
        ProviderKind::OpenRouter => "https://openrouter.ai/api/v1",
        ProviderKind::DeepSeek => "https://api.deepseek.com/v1",
        ProviderKind::Groq => "https://api.groq.com/openai/v1",
        ProviderKind::Perplexity => "https://api.perplexity.ai",
        ProviderKind::Fal => "https://fal.run/fal-ai/flux/dev",
        ProviderKind::Ollama => "http://127.0.0.1:11434/v1",
        ProviderKind::Custom => return Err(CoreError::ProviderError),
    };
    normalize_base(default)
}

pub async fn stream_chat(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    if !matches!(provider.kind, ProviderKind::Ollama | ProviderKind::Custom) && secret.is_empty() {
        return Err(CoreError::ProviderError);
    }
    safe_model_id(model_id)?;
    let base = provider_base_url(provider)?;
    if provider.wire_protocol == Some(WireProtocol::Responses) {
        return stream_responses(
            provider.kind,
            &base,
            secret,
            model_id,
            messages,
            events,
            control,
        )
        .await;
    }
    match provider.kind {
        ProviderKind::Anthropic => {
            stream_anthropic(&base, secret, model_id, messages, events, control).await
        }
        ProviderKind::Google => {
            stream_google(&base, secret, model_id, messages, events, control).await
        }
        ProviderKind::Fal => Err(CoreError::ProviderError),
        kind => stream_openai(&base, kind, secret, model_id, messages, events, control).await,
    }
}

pub async fn generate_image(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    prompt: &str,
    aspect_ratio: &str,
) -> Result<Vec<u8>, CoreError> {
    if secret.is_empty() && provider.kind != ProviderKind::Ollama {
        return Err(CoreError::ProviderError);
    }
    safe_model_id(model_id)?;
    let base = provider_base_url(provider)?;
    let client = build_provider_client()?;
    match provider.kind {
        ProviderKind::OpenAi => {
            let url = format!("{base}/images/generations");
            let body = json!({
                "model": model_id,
                "prompt": prompt,
                "size": openai_size(aspect_ratio),
                "response_format": "b64_json",
            });
            let value = post_json_value(&client, &url, provider.kind, secret, body).await?;
            decode_image_payload(&value, secret).await
        }
        ProviderKind::Google => {
            let url = format!(
                "{base}/v1beta/models/{}:predict",
                encode_path_segment(model_id)
            );
            if url.contains("key=") || url.contains(secret) {
                return Err(CoreError::ProviderError);
            }
            let body = json!({
                "instances": [{"prompt": prompt}],
                "parameters": {"sampleCount": 1, "aspectRatio": aspect_ratio},
            });
            let value = post_json_value(&client, &url, provider.kind, secret, body).await?;
            decode_image_payload(&value, secret).await
        }
        ProviderKind::Fal => {
            let body = json!({
                "prompt": prompt,
                "image_size": aspect_ratio,
                "model": model_id,
            });
            let value = post_json_value(&client, &base, provider.kind, secret, body).await?;
            decode_image_payload(&value, secret).await
        }
        _ => Err(CoreError::ProviderError),
    }
}

pub async fn transcribe_audio(
    provider: &ProviderConfig,
    secret: &str,
    audio_bytes: &[u8],
    filename: &str,
) -> Result<String, CoreError> {
    if secret.is_empty() {
        return Err(CoreError::ProviderError);
    }
    let base = provider_base_url(provider)?;
    let model = match provider.kind {
        ProviderKind::OpenAi => "whisper-1",
        ProviderKind::Groq => "whisper-large-v3-turbo",
        _ => return Err(CoreError::ProviderError),
    };
    let url = format!("{base}/audio/transcriptions");
    let boundary = format!("BranchSpace{}", uuid::Uuid::new_v4().simple());
    let filename = safe_filename(filename);
    let body = multipart_body(&boundary, &filename, audio_bytes, model);
    let client = build_provider_client()?;
    let content_type = format!("multipart/form-data; boundary={boundary}");
    let response = authorized_request(client.post(&url), &url, provider.kind, secret)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body)
        .send()
        .await
        .map_err(|err| {
            let _ = provider_error_message(err, &[secret]);
            CoreError::ProviderError
        })?;
    let status = response.status();
    let text = response.text().await.map_err(|err| {
        let _ = provider_error_message(err, &[secret]);
        CoreError::ProviderError
    })?;
    if !status.is_success() {
        let message = provider_status_message(status.as_u16(), &text, secret);
        record_provider_failure(message);
        return Err(CoreError::ProviderError);
    }
    let value: Value = serde_json::from_str(&text).map_err(|_| CoreError::ProviderError)?;
    value
        .get("text")
        .and_then(|item| item.as_str())
        .map(str::to_owned)
        .ok_or(CoreError::ProviderError)
}

pub async fn list_provider_models(
    provider: &ProviderConfig,
    secret: &str,
) -> Result<Vec<ModelConfig>, CoreError> {
    let base = provider_base_url(provider)?;
    let client = build_provider_client()?;
    let listed = match provider.kind {
        ProviderKind::Ollama => {
            fetch_json(&client, &ollama_tags_url(&base), provider.kind, secret).await
        }
        ProviderKind::Anthropic => {
            let url = if base.ends_with("/v1") {
                format!("{base}/models")
            } else {
                format!("{base}/v1/models")
            };
            fetch_json(&client, &url, provider.kind, secret).await
        }
        ProviderKind::Google => {
            fetch_json(
                &client,
                &format!("{base}/v1beta/models"),
                provider.kind,
                secret,
            )
            .await
        }
        _ => fetch_json(&client, &format!("{base}/models"), provider.kind, secret).await,
    };
    if let Ok(value) = listed {
        let models = parse_model_list(provider, &value);
        if !models.is_empty() {
            return Ok(models);
        }
    }
    Ok(curated_models(provider))
}

async fn stream_openai(
    base: &str,
    kind: ProviderKind,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    let url = if kind == ProviderKind::Ollama && !base.ends_with("/v1") {
        format!("{base}/v1/chat/completions")
    } else {
        format!("{base}/chat/completions")
    };
    let message_json = |message: &ProviderMessage| openai_message_json(message, kind);
    let mut body = json!({
        "model": model_id,
        "messages": messages.iter().map(message_json).collect::<Vec<_>>(),
        "stream": true,
        "stream_options": {"include_usage": true},
    });
    apply_reasoning_effort(&mut body, kind, model_id, control.reasoning_effort);
    let response = open_stream(&url, kind, secret, body, &events).await?;
    read_sse(response, secret, events, control, parse_openai_chunk).await
}

async fn stream_anthropic(
    base: &str,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    let url = if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    };
    let mut system = String::new();
    let mut chat = Vec::new();
    for message in messages {
        if message.role.eq_ignore_ascii_case("system") {
            if !system.is_empty() {
                system.push('\n');
            }
            system.push_str(&message.content);
        } else {
            let role = if message.role.eq_ignore_ascii_case("assistant") {
                "assistant"
            } else {
                "user"
            };
            chat.push(anthropic_message_json(message, role));
        }
    }
    let mut body = json!({
        "model": model_id,
        "max_tokens": 4096,
        "messages": chat,
        "stream": true,
    });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    apply_reasoning_effort(
        &mut body,
        ProviderKind::Anthropic,
        model_id,
        control.reasoning_effort,
    );
    let response = open_stream(&url, ProviderKind::Anthropic, secret, body, &events).await?;
    read_sse(response, secret, events, control, parse_anthropic_chunk).await
}

async fn stream_google(
    base: &str,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    let url = gemini_stream_url(base, model_id);
    if url.contains("key=") || url.contains(secret) {
        return Err(CoreError::ProviderError);
    }
    let mut system = String::new();
    let mut contents = Vec::new();
    for message in messages {
        if message.role.eq_ignore_ascii_case("system") {
            if !system.is_empty() {
                system.push('\n');
            }
            system.push_str(&message.content);
        } else {
            let role = if message.role.eq_ignore_ascii_case("assistant") {
                "model"
            } else {
                "user"
            };
            contents.push(google_message_json(message, role));
        }
    }
    let mut body = json!({"contents": contents});
    if !system.is_empty() {
        body["systemInstruction"] = json!({"parts": [{"text": system}]});
    }
    apply_reasoning_effort(
        &mut body,
        ProviderKind::Google,
        model_id,
        control.reasoning_effort,
    );
    let response = open_stream(&url, ProviderKind::Google, secret, body, &events).await?;
    read_sse(response, secret, events, control, parse_google_chunk).await
}

fn xai_model_matches_prefix(model_lower: &str, prefix: &str) -> bool {
    model_lower
        .strip_prefix(prefix)
        .is_some_and(|rest| !rest.as_bytes().first().is_some_and(u8::is_ascii_digit))
}

pub fn xai_reasoning_effort(model_id: &str, effort: ReasoningEffort) -> &'static str {
    let lower = model_id.trim().to_ascii_lowercase();
    if xai_model_matches_prefix(&lower, "grok-4.3") {
        return match effort {
            ReasoningEffort::Low => "low",
            ReasoningEffort::Medium | ReasoningEffort::High | ReasoningEffort::Max => "medium",
        };
    }
    if xai_model_matches_prefix(&lower, "grok-4.6")
        || xai_model_matches_prefix(&lower, "grok-4.7")
        || xai_model_matches_prefix(&lower, "grok-4.20-multi-agent")
    {
        return match effort {
            ReasoningEffort::Low => "low",
            ReasoningEffort::Medium => "medium",
            ReasoningEffort::High => "high",
            ReasoningEffort::Max => "xhigh",
        };
    }
    match effort {
        ReasoningEffort::Low => "low",
        ReasoningEffort::Medium => "medium",
        ReasoningEffort::High | ReasoningEffort::Max => "high",
    }
}

pub fn apply_reasoning_effort(
    body: &mut Value,
    kind: ProviderKind,
    model_id: &str,
    effort: Option<ReasoningEffort>,
) {
    let Some(effort) = effort else {
        return;
    };
    let label = match effort {
        ReasoningEffort::Low => "low",
        ReasoningEffort::Medium => "medium",
        ReasoningEffort::High => "high",
        ReasoningEffort::Max => "max",
    };
    let google_budget = match effort {
        ReasoningEffort::Low => 1024,
        ReasoningEffort::Medium => 4096,
        ReasoningEffort::High => 8192,
        ReasoningEffort::Max => 16000,
    };
    match kind {
        ProviderKind::Anthropic => {
            let budget = match effort {
                ReasoningEffort::Low => 2048,
                ReasoningEffort::Medium => 4096,
                ReasoningEffort::High => 8192,
                ReasoningEffort::Max => 16000,
            };
            body["max_tokens"] = json!(budget + 4096);
            body["thinking"] = json!({"type": "enabled", "budget_tokens": budget});
        }
        ProviderKind::Google => {
            body["generationConfig"] = json!({"thinkingConfig": {"thinkingBudget": google_budget}});
        }
        ProviderKind::Fal => {}
        ProviderKind::XAi => {
            body["reasoning_effort"] = json!(xai_reasoning_effort(model_id, effort));
        }
        ProviderKind::OpenAi
        | ProviderKind::OpenRouter
        | ProviderKind::DeepSeek
        | ProviderKind::Groq
        | ProviderKind::Perplexity
        | ProviderKind::Ollama
        | ProviderKind::Custom => {
            let effort_label = if effort == ReasoningEffort::Max {
                "high"
            } else {
                label
            };
            body["reasoning_effort"] = json!(effort_label);
        }
    }
}

pub fn gemini_stream_url(base: &str, model_id: &str) -> String {
    format!(
        "{}/v1beta/models/{}:streamGenerateContent?alt=sse",
        base.trim_end_matches('/'),
        encode_path_segment(model_id)
    )
}

fn attachment_data_url(attachment: &ChatAttachment) -> String {
    format!(
        "data:{};base64,{}",
        attachment.mime_type,
        BASE64_STANDARD.encode(&attachment.bytes)
    )
}

fn attachment_base64(attachment: &ChatAttachment) -> String {
    BASE64_STANDARD.encode(&attachment.bytes)
}

fn openai_message_json(message: &ProviderMessage, kind: ProviderKind) -> Value {
    if message.attachments.is_empty() {
        return json!({"role": message.role, "content": message.content});
    }
    let mut content = vec![json!({
        "type": "text",
        "text": message.content,
    })];
    content.extend(
        message
            .attachments
            .iter()
            .filter(|attachment| {
                attachment.mime_type.starts_with("image/")
                    || (kind == ProviderKind::OpenAi
                        && attachment.mime_type.eq_ignore_ascii_case("application/pdf"))
            })
            .map(|attachment| {
                if kind == ProviderKind::OpenAi
                    && attachment.mime_type.eq_ignore_ascii_case("application/pdf")
                {
                    json!({
                        "type": "file",
                        "file": {
                            "filename": attachment.label,
                            "file_data": attachment_data_url(attachment),
                        },
                    })
                } else {
                    json!({
                        "type": "image_url",
                        "image_url": {"url": attachment_data_url(attachment)},
                    })
                }
            }),
    );
    if content.len() == 1 {
        return json!({"role": message.role, "content": message.content});
    }
    json!({"role": message.role, "content": content})
}

fn anthropic_message_json(message: &ProviderMessage, role: &str) -> Value {
    if message.attachments.is_empty() {
        return json!({"role": role, "content": message.content});
    }
    let mut content = vec![json!({"type": "text", "text": message.content})];
    content.extend(message.attachments.iter().map(|attachment| {
        if attachment.mime_type.eq_ignore_ascii_case("application/pdf") {
            json!({
                "type": "document",
                "source": {
                    "type": "base64",
                    "media_type": "application/pdf",
                    "data": attachment_base64(attachment),
                },
            })
        } else {
            json!({
                "type": "image",
                "source": {
                    "type": "base64",
                    "media_type": attachment.mime_type,
                    "data": attachment_base64(attachment),
                },
            })
        }
    }));
    json!({"role": role, "content": content})
}

fn google_message_json(message: &ProviderMessage, role: &str) -> Value {
    if message.attachments.is_empty() {
        return json!({"role": role, "parts": [{"text": message.content}]});
    }
    let mut parts = vec![json!({"text": message.content})];
    parts.extend(message.attachments.iter().map(|attachment| {
        json!({
            "inlineData": {
                "mimeType": attachment.mime_type,
                "data": attachment_base64(attachment),
            },
        })
    }));
    json!({"role": role, "parts": parts})
}

enum OpenFailure {
    Rejected { status: u16, detail: String },
    Status { detail: String },
    Other,
}

async fn open_stream(
    url: &str,
    kind: ProviderKind,
    secret: &str,
    body: Value,
    events: &mpsc::Sender<StreamEvent>,
) -> Result<reqwest::Response, CoreError> {
    match open_sse_detailed(url, kind, secret, body).await {
        Ok(response) => Ok(response),
        Err(failure) => Err(report_open_failure(failure, events).await),
    }
}

async fn report_open_failure(
    failure: OpenFailure,
    events: &mpsc::Sender<StreamEvent>,
) -> CoreError {
    match failure {
        OpenFailure::Rejected { detail, .. } | OpenFailure::Status { detail, .. } => {
            record_provider_failure(detail.clone());
            let _ = events.send(StreamEvent::Error { message: detail }).await;
        }
        OpenFailure::Other => {}
    }
    CoreError::ProviderError
}

const MAX_TRANSIENT_OPEN_RETRIES: usize = 2;
const TRANSIENT_RETRY_BASE_MS: u64 = 250;
const MAX_TRANSIENT_RETRY_DELAY: Duration = Duration::from_secs(5);

fn is_transient_open_status(status: u16) -> bool {
    matches!(status, 429 | 502 | 503 | 504 | 529)
}

fn transient_retry_delay(attempt: usize, retry_after_header: Option<&str>) -> Duration {
    if let Some(secs) = retry_after_header
        .map(str::trim)
        .and_then(|value| value.parse::<u64>().ok())
    {
        return Duration::from_secs(secs).min(MAX_TRANSIENT_RETRY_DELAY);
    }
    let shift = u32::try_from(attempt.min(4)).unwrap_or(4);
    let backoff_ms = TRANSIENT_RETRY_BASE_MS.saturating_mul(1u64 << shift);
    Duration::from_millis(backoff_ms).min(MAX_TRANSIENT_RETRY_DELAY)
}

async fn open_sse_detailed(
    url: &str,
    kind: ProviderKind,
    secret: &str,
    body: Value,
) -> Result<reqwest::Response, OpenFailure> {
    let client = build_provider_client().map_err(|_| OpenFailure::Other)?;
    for attempt in 0..=MAX_TRANSIENT_OPEN_RETRIES {
        let response = authorized_request(client.post(url), url, kind, secret)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .json(&body)
            .send()
            .await
            .map_err(|err| {
                let _ = provider_error_message(err, &[secret]);
                OpenFailure::Other
            })?;
        if response.status().is_success() {
            return Ok(response);
        }
        let status = response.status().as_u16();
        if is_transient_open_status(status) && attempt < MAX_TRANSIENT_OPEN_RETRIES {
            let retry_after = response
                .headers()
                .get(reqwest::header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok());
            let delay = transient_retry_delay(attempt, retry_after);
            drop(response);
            tokio::time::sleep(delay).await;
            continue;
        }
        let text = read_provider_body_lossy(response).await;
        let detail = provider_status_message(status, &text, secret);
        record_provider_failure(detail.clone());
        if status == 400 || status == 422 {
            return Err(OpenFailure::Rejected { status, detail });
        }
        return Err(OpenFailure::Status { detail });
    }
    Err(OpenFailure::Other)
}

fn should_retry_without_tools(
    round: usize,
    tools: &[ProviderToolDef],
    streamed_deltas: usize,
    status: u16,
) -> bool {
    round == 0 && !tools.is_empty() && streamed_deltas == 0 && (status == 400 || status == 422)
}

async fn read_sse<F>(
    response: reqwest::Response,
    secret: &str,
    events: mpsc::Sender<StreamEvent>,
    mut control: StreamControl,
    parse: F,
) -> Result<(), CoreError>
where
    F: Fn(&str, &mut Vec<StreamEvent>, &mut Option<String>),
{
    let stream = response.bytes_stream();
    tokio::pin!(stream);
    let notified = control.notify.notified();
    tokio::pin!(notified);
    let mut buffer = Vec::new();
    let mut finish: Option<String> = None;
    let mut saw_done = false;
    let mut watch_open = true;
    loop {
        if *control.cancel.borrow() {
            return Ok(());
        }
        tokio::select! {
            biased;
            _ = &mut notified => return Ok(()),
            changed = control.cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *control.cancel.borrow() => return Ok(()),
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *control.cancel.borrow() {
                            return Ok(());
                        }
                    }
                }
            }
            chunk = stream.next() => {
                let Some(chunk) = chunk else {
                    break;
                };
                let chunk = chunk.map_err(|err| {
                    let _ = provider_error_message(err, &[secret]);
                    CoreError::ProviderError
                })?;
                buffer.extend_from_slice(&chunk);
                let payloads = drain_sse_bytes(&mut buffer)?;
                for payload in payloads {
                    let mut parsed = Vec::new();
                    parse(&payload, &mut parsed, &mut finish);
                    for event in parsed {
                        if let StreamEvent::Error { message } = event {
                            let redacted = security::redact_secret(&message, &[secret]);
                            let _ = events.send(StreamEvent::Error { message: redacted }).await;
                            return Err(CoreError::ProviderError);
                        }
                        if matches!(event, StreamEvent::Done { .. }) {
                            saw_done = true;
                        }
                        if events.send(event).await.is_err() {
                            return Ok(());
                        }
                    }
                }
            }
        }
    }
    if !buffer.is_empty() {
        let payloads = drain_sse_final_bytes(&mut buffer)?;
        for payload in payloads {
            let mut parsed = Vec::new();
            parse(&payload, &mut parsed, &mut finish);
            for event in parsed {
                if let StreamEvent::Error { message } = event {
                    let redacted = security::redact_secret(&message, &[secret]);
                    let _ = events.send(StreamEvent::Error { message: redacted }).await;
                    return Err(CoreError::ProviderError);
                }
                if matches!(event, StreamEvent::Done { .. }) {
                    saw_done = true;
                }
                if events.send(event).await.is_err() {
                    return Ok(());
                }
            }
        }
    }
    if !saw_done && finish.is_none() {
        let _ = events
            .send(StreamEvent::Error {
                message: "provider stream ended without a completion marker".to_owned(),
            })
            .await;
        return Err(CoreError::ProviderError);
    }
    if !saw_done {
        let _ = events
            .send(StreamEvent::Done {
                finish_reason: finish,
            })
            .await;
    }
    Ok(())
}

fn openai_stream_error_message(value: &Value) -> Option<String> {
    let error = value.get("error")?;
    if error.is_null() {
        return None;
    }
    let raw = error
        .as_str()
        .or_else(|| error.get("message").and_then(Value::as_str))
        .or_else(|| error.get("type").and_then(Value::as_str))
        .unwrap_or("provider stream error");
    let sanitized = sanitize_error_snippet(raw);
    Some(if sanitized.is_empty() {
        "provider stream error".to_owned()
    } else {
        sanitized
    })
}

fn parse_openai_chunk(payload: &str, out: &mut Vec<StreamEvent>, finish: &mut Option<String>) {
    if payload == "[DONE]" {
        out.push(StreamEvent::Done {
            finish_reason: finish.clone(),
        });
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if let Some(message) = openai_stream_error_message(&value) {
        out.push(StreamEvent::Error { message });
        return;
    }
    if let Some(usage) = value.get("usage") {
        if let Some(event) = usage_event(usage, "prompt_tokens", "completion_tokens") {
            out.push(event);
        }
    }
    let Some(choices) = value.get("choices").and_then(|item| item.as_array()) else {
        return;
    };
    for choice in choices {
        if let Some(delta) = choice.get("delta") {
            if let Some(text) = delta.get("content").and_then(|item| item.as_str()) {
                if !text.is_empty() {
                    out.push(StreamEvent::TextDelta {
                        text: text.to_owned(),
                    });
                }
            }
            if let Some(text) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(|item| item.as_str())
            {
                if !text.is_empty() {
                    out.push(StreamEvent::ReasoningDelta {
                        text: text.to_owned(),
                    });
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(|item| item.as_str()) {
            *finish = Some(reason.to_owned());
        }
    }
}

fn parse_anthropic_chunk(payload: &str, out: &mut Vec<StreamEvent>, finish: &mut Option<String>) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    match value.get("type").and_then(|item| item.as_str()) {
        Some("content_block_delta") => {
            let delta = value.get("delta");
            match delta
                .and_then(|item| item.get("type"))
                .and_then(|item| item.as_str())
            {
                Some("text_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("text"))
                        .and_then(|item| item.as_str())
                    {
                        if !text.is_empty() {
                            out.push(StreamEvent::TextDelta {
                                text: text.to_owned(),
                            });
                        }
                    }
                }
                Some("thinking_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("thinking"))
                        .and_then(|item| item.as_str())
                    {
                        if !text.is_empty() {
                            out.push(StreamEvent::ReasoningDelta {
                                text: text.to_owned(),
                            });
                        }
                    }
                }
                _ => {}
            }
        }
        Some("message_delta") => {
            if let Some(reason) = value
                .get("delta")
                .and_then(|item| item.get("stop_reason"))
                .and_then(|item| item.as_str())
            {
                *finish = Some(reason.to_owned());
            }
            if let Some(usage) = value.get("usage") {
                if let Some(event) = usage_event(usage, "input_tokens", "output_tokens") {
                    out.push(event);
                }
            }
        }
        Some("message_start") => {
            if let Some(usage) = value.pointer("/message/usage") {
                if let Some(event) = usage_event(usage, "input_tokens", "output_tokens") {
                    out.push(event);
                }
            }
        }
        Some("message_stop") => out.push(StreamEvent::Done {
            finish_reason: finish.clone(),
        }),
        _ => {}
    }
}

fn parse_google_chunk(payload: &str, out: &mut Vec<StreamEvent>, finish: &mut Option<String>) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if let Some(candidates) = value.get("candidates").and_then(|item| item.as_array()) {
        for candidate in candidates {
            if let Some(reason) = candidate.get("finishReason").and_then(|item| item.as_str()) {
                *finish = Some(reason.to_owned());
            }
            let Some(parts) = candidate
                .pointer("/content/parts")
                .and_then(|item| item.as_array())
            else {
                continue;
            };
            for part in parts {
                if let Some(text) = part.get("text").and_then(|item| item.as_str()) {
                    if !text.is_empty() {
                        out.push(StreamEvent::TextDelta {
                            text: text.to_owned(),
                        });
                    }
                }
            }
        }
    }
    if let Some(usage) = value.get("usageMetadata") {
        if let Some(event) = usage_event(usage, "promptTokenCount", "candidatesTokenCount") {
            out.push(event);
        }
    }
}

fn usage_event(usage: &Value, input_key: &str, output_key: &str) -> Option<StreamEvent> {
    let input_tokens = json_u64(usage.get(input_key));
    let output_tokens = json_u64(usage.get(output_key));
    if input_tokens.is_none() && output_tokens.is_none() {
        None
    } else {
        Some(StreamEvent::Usage {
            input_tokens,
            output_tokens,
        })
    }
}

fn json_u64(value: Option<&Value>) -> Option<u64> {
    value.and_then(|item| {
        item.as_u64()
            .or_else(|| item.as_i64().and_then(|number| u64::try_from(number).ok()))
            .or_else(|| {
                item.as_f64().and_then(|number| {
                    if number.is_finite() && number >= 0.0 {
                        Some(number as u64)
                    } else {
                        None
                    }
                })
            })
    })
}

fn drain_sse_bytes(buffer: &mut Vec<u8>) -> Result<Vec<String>, CoreError> {
    let mut events = Vec::new();
    while let Some(index) = find_sse_boundary(buffer) {
        let width = if buffer[index] == b'\r' { 4 } else { 2 };
        let raw =
            String::from_utf8(buffer[..index].to_vec()).map_err(|_| CoreError::ProviderError)?;
        buffer.drain(..index + width);
        if let Some(data) = sse_data(&raw) {
            events.push(data);
        }
    }
    Ok(events)
}

fn drain_sse_final_bytes(buffer: &mut Vec<u8>) -> Result<Vec<String>, CoreError> {
    let raw = String::from_utf8(std::mem::take(buffer)).map_err(|_| CoreError::ProviderError)?;
    Ok(sse_data(&raw).into_iter().collect())
}

fn find_sse_boundary(buffer: &[u8]) -> Option<usize> {
    let crlf = buffer.windows(4).position(|pair| pair == b"\r\n\r\n");
    let lf = buffer.windows(2).position(|pair| pair == b"\n\n");
    match (crlf, lf) {
        (Some(crlf), Some(lf)) => Some(crlf.min(lf)),
        (Some(crlf), None) => Some(crlf),
        (None, Some(lf)) => Some(lf),
        (None, None) => None,
    }
}

fn sse_data(raw: &str) -> Option<String> {
    let mut event = None;
    let mut data = String::new();
    for line in raw.split(['\n', '\r']) {
        if let Some(rest) = line.strip_prefix("event:") {
            let name = rest.trim();
            if !name.is_empty() {
                event = Some(name.to_owned());
            }
            continue;
        }
        let Some(rest) = line.strip_prefix("data:") else {
            continue;
        };
        if !data.is_empty() {
            data.push('\n');
        }
        data.push_str(rest.strip_prefix(' ').unwrap_or(rest));
    }
    if data.is_empty() {
        None
    } else if event.as_deref() == Some("error") {
        Some(coerce_error_event(&data))
    } else {
        Some(data)
    }
}

fn coerce_error_event(data: &str) -> String {
    let Ok(value) = serde_json::from_str::<Value>(data) else {
        return json!({"type": "error", "message": data}).to_string();
    };
    if value.get("type").and_then(|item| item.as_str()) == Some("error") {
        return data.to_owned();
    }
    let Some(object) = value.as_object() else {
        return json!({"type": "error", "message": data}).to_string();
    };
    let mut object = object.clone();
    object.insert("type".to_owned(), json!("error"));
    Value::Object(object).to_string()
}

fn take_capped(buf: &mut Vec<u8>, chunk: &[u8], cap: usize) -> bool {
    let room = cap.saturating_sub(buf.len());
    if room == 0 {
        return true;
    }
    let take = chunk.len().min(room);
    buf.extend_from_slice(&chunk[..take]);
    buf.len() >= cap
}

async fn read_provider_body(response: reqwest::Response) -> Result<String, CoreError> {
    let mut stream = response.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|_| CoreError::ProviderError)?;
        if take_capped(&mut buf, &chunk, PROVIDER_HTTP_BODY_CAP) {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

async fn read_provider_body_lossy(response: reqwest::Response) -> String {
    read_provider_body(response).await.unwrap_or_default()
}

fn is_opencode_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    match parsed.host_str() {
        Some("opencode.ai") => true,
        Some(host) => host.ends_with(".opencode.ai"),
        None => false,
    }
}

fn authorized_request(
    builder: reqwest::RequestBuilder,
    url: &str,
    kind: ProviderKind,
    secret: &str,
) -> reqwest::RequestBuilder {
    let builder = match kind {
        ProviderKind::Anthropic => builder
            .header("x-api-key", secret)
            .header("anthropic-version", "2023-06-01"),
        ProviderKind::Google => builder.header("x-goog-api-key", secret),
        ProviderKind::Fal => {
            builder.header(reqwest::header::AUTHORIZATION, format!("Key {secret}"))
        }
        ProviderKind::Ollama | ProviderKind::Custom if secret.is_empty() => builder,
        _ => builder.header(reqwest::header::AUTHORIZATION, format!("Bearer {secret}")),
    };
    if is_opencode_url(url) {
        builder.header("x-opencode-session", "branchspace-desktop")
    } else {
        builder
    }
}

async fn post_json_value(
    client: &reqwest::Client,
    url: &str,
    kind: ProviderKind,
    secret: &str,
    body: Value,
) -> Result<Value, CoreError> {
    if url.contains("key=") || (!secret.is_empty() && url.contains(secret)) {
        return Err(CoreError::ProviderError);
    }
    let response = authorized_request(client.post(url), url, kind, secret)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .json(&body)
        .send()
        .await
        .map_err(|err| {
            let _ = provider_error_message(err, &[secret]);
            CoreError::ProviderError
        })?;
    let status = response.status();
    let text = read_provider_body(response).await?;
    if !status.is_success() {
        let _ = security::redact_secret(&text, &[secret]);
        return Err(CoreError::ProviderError);
    }
    serde_json::from_str(&text).map_err(|_| CoreError::ProviderError)
}

async fn fetch_json(
    client: &reqwest::Client,
    url: &str,
    kind: ProviderKind,
    secret: &str,
) -> Result<Value, CoreError> {
    if !secret.is_empty() && url.contains(secret) {
        return Err(CoreError::ProviderError);
    }
    let response = authorized_request(client.get(url), url, kind, secret)
        .send()
        .await
        .map_err(|err| {
            let _ = provider_error_message(err, &[secret]);
            CoreError::ProviderError
        })?;
    if !response.status().is_success() {
        return Err(CoreError::ProviderError);
    }
    response.json().await.map_err(|err| {
        let _ = provider_error_message(err, &[secret]);
        CoreError::ProviderError
    })
}

async fn decode_image_payload(value: &Value, secret: &str) -> Result<Vec<u8>, CoreError> {
    if let Some(encoded) = first_string(
        value,
        &[
            "/data/0/b64_json",
            "/images/0/b64_json",
            "/image/base64",
            "/image/b64_json",
            "/predictions/0/bytesBase64Encoded",
            "/predictions/0/b64_json",
        ],
    ) {
        return decode_b64(encoded);
    }
    if let Some(url) = first_string(
        value,
        &[
            "/data/0/url",
            "/images/0/url",
            "/image/url",
            "/predictions/0/url",
        ],
    ) {
        if let Some(encoded) = url
            .strip_prefix("data:")
            .and_then(|rest| rest.split_once(',').map(|(_, data)| data))
        {
            return decode_b64(encoded);
        }
        if url.contains(secret) || url.contains("key=") {
            return Err(CoreError::ProviderError);
        }
        return crate::extractors::fetch_public_capped(url)
            .await
            .map_err(|_| CoreError::ProviderError);
    }
    let _ = secret;
    Err(CoreError::ProviderError)
}

fn first_string<'a>(value: &'a Value, pointers: &[&str]) -> Option<&'a str> {
    pointers
        .iter()
        .find_map(|pointer| value.pointer(pointer).and_then(|item| item.as_str()))
}

fn decode_b64(data: &str) -> Result<Vec<u8>, CoreError> {
    let trimmed = data.trim();
    base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(trimmed))
        .map_err(|_| CoreError::ProviderError)
}

fn openai_size(aspect_ratio: &str) -> &'static str {
    match aspect_ratio {
        "16:9" | "3:2" | "4:3" => "1536x1024",
        "9:16" | "2:3" | "3:4" => "1024x1536",
        _ => "1024x1024",
    }
}

fn multipart_body(boundary: &str, filename: &str, audio: &[u8], model: &str) -> Vec<u8> {
    let mut body = Vec::new();
    append_part(
        &mut body,
        boundary,
        "file",
        Some(filename),
        Some("application/octet-stream"),
        audio,
    );
    append_part(&mut body, boundary, "model", None, None, model.as_bytes());
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    body
}

fn append_part(
    body: &mut Vec<u8>,
    boundary: &str,
    name: &str,
    filename: Option<&str>,
    content_type: Option<&str>,
    data: &[u8],
) {
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    match filename {
        Some(filename) => {
            body.extend_from_slice(
                format!(
                    "Content-Disposition: form-data; name=\"{name}\"; filename=\"{filename}\"\r\n"
                )
                .as_bytes(),
            );
        }
        None => {
            body.extend_from_slice(
                format!("Content-Disposition: form-data; name=\"{name}\"\r\n").as_bytes(),
            );
        }
    }
    if let Some(content_type) = content_type {
        body.extend_from_slice(format!("Content-Type: {content_type}\r\n").as_bytes());
    }
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(data);
    body.extend_from_slice(b"\r\n");
}

fn safe_filename(filename: &str) -> String {
    let cleaned: String = filename
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        .collect();
    if cleaned.is_empty() {
        "audio.wav".to_owned()
    } else {
        cleaned
    }
}

fn parse_model_list(provider: &ProviderConfig, value: &Value) -> Vec<ModelConfig> {
    let mut models = Vec::new();
    if let Some(items) = value.get("data").and_then(|item| item.as_array()) {
        for item in items {
            if let Some(id) = item.get("id").and_then(|id| id.as_str()) {
                models.push(model_config(
                    provider,
                    id,
                    item.get("display_name").and_then(|v| v.as_str()),
                ));
            }
        }
    }
    if let Some(items) = value.get("models").and_then(|item| item.as_array()) {
        for item in items {
            if let Some(name) = item.get("name").and_then(|name| name.as_str()) {
                let id = name.strip_prefix("models/").unwrap_or(name);
                let display = item
                    .get("displayName")
                    .or_else(|| item.get("display_name"))
                    .and_then(|value| value.as_str());
                models.push(model_config(provider, id, display));
            }
        }
    }
    models
}

fn model_config(
    provider: &ProviderConfig,
    model_id: &str,
    display_name: Option<&str>,
) -> ModelConfig {
    ModelConfig {
        provider_id: provider.id.clone(),
        model_id: model_id.to_owned(),
        display_name: display_name.map(str::to_owned),
    }
}

pub fn curated_model_ids(kind: ProviderKind) -> &'static [&'static str] {
    match kind {
        ProviderKind::OpenAi => &[
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-terra",
            "gpt-6-luna",
        ],
        ProviderKind::Anthropic => &["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"],
        ProviderKind::Google => &["gemini-3.5-pro", "gemini-3.5-flash"],
        ProviderKind::XAi => &["grok-4.7"],
        ProviderKind::OpenRouter => &[
            "anthropic/claude-opus-5-5",
            "openai/gpt-6.2-astra",
            "deepseek/deepseek-v4.1-flash",
        ],
        ProviderKind::DeepSeek => &["deepseek-v4.1-flash", "deepseek-reasoner"],
        ProviderKind::Groq => &["llama-3.3-70b-versatile", "whisper-large-v3-turbo"],
        ProviderKind::Perplexity => &["sonar", "sonar-pro"],
        ProviderKind::Fal => &["fal-ai/flux/dev"],
        ProviderKind::Ollama => &["llama3.2", "qwen2.5"],
        ProviderKind::Custom => &[],
    }
}

pub fn first_curated_model(kind: ProviderKind) -> Option<&'static str> {
    curated_model_ids(kind).first().copied()
}

fn curated_models(provider: &ProviderConfig) -> Vec<ModelConfig> {
    curated_model_ids(provider.kind)
        .iter()
        .map(|id| model_config(provider, id, None))
        .collect()
}

fn ollama_tags_url(base: &str) -> String {
    let trimmed = base.trim_end_matches('/');
    let root = trimmed.strip_suffix("/v1").unwrap_or(trimmed);
    format!("{root}/api/tags")
}

fn normalize_base(url: &str) -> Result<String, CoreError> {
    let parsed = reqwest::Url::parse(url).map_err(|_| CoreError::ProviderError)?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(CoreError::ProviderError);
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(CoreError::ProviderError);
    }
    Ok(url.trim_end_matches('/').to_owned())
}

fn safe_model_id(model_id: &str) -> Result<(), CoreError> {
    if model_id.is_empty()
        || model_id.contains("..")
        || model_id.contains(['?', '#', ' ', '\\', '\0'])
    {
        Err(CoreError::InvalidId)
    } else {
        Ok(())
    }
}

fn encode_path_segment(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => out.push(byte as char),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

const GOOGLE_SCHEMA_DROP: &[&str] = &[
    "$schema",
    "additionalProperties",
    "$id",
    "$defs",
    "default",
    "examples",
    "title",
];

pub fn assign_mcp_tool_names(tools: &[(String, String)]) -> Vec<String> {
    let mut used = HashSet::new();
    let mut names = Vec::with_capacity(tools.len());
    for (server_id, tool_name) in tools {
        names.push(assign_one_tool_name(server_id, tool_name, &mut used));
    }
    names
}

fn assign_one_tool_name(server_id: &str, tool_name: &str, used: &mut HashSet<String>) -> String {
    let base = format!(
        "mcp__{}__{}",
        sanitize_tool_component(server_id),
        sanitize_tool_component(tool_name)
    );
    let digest = hex::encode(Sha256::digest(
        format!("{server_id}\n{tool_name}").as_bytes(),
    ));
    let mut hex_len = 8usize;
    let mut candidate = if base.chars().count() > 64 || used.contains(&base) {
        fit_tool_name(&base, &digest[..hex_len.min(digest.len())])
    } else {
        base.clone()
    };
    while used.contains(&candidate) && hex_len < digest.len() {
        hex_len = (hex_len + 4).min(digest.len());
        candidate = fit_tool_name(&base, &digest[..hex_len]);
    }
    if used.contains(&candidate) {
        let mut salt = 1u32;
        while used.contains(&candidate) {
            candidate = fit_tool_name(&base, &format!("{salt:x}"));
            salt = salt.saturating_add(1);
        }
    }
    used.insert(candidate.clone());
    candidate
}

fn sanitize_tool_component(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    if out.is_empty() {
        "_".to_owned()
    } else {
        out
    }
}

fn fit_tool_name(base: &str, hex_suffix: &str) -> String {
    let suffix = format!("_{hex_suffix}");
    let suffix_chars = suffix.chars().count();
    let keep = 64usize.saturating_sub(suffix_chars);
    let trimmed: String = base.chars().take(keep).collect();
    format!("{trimmed}{suffix}")
}

pub fn sanitize_google_schema(value: &Value) -> Value {
    let mut cleaned = strip_google_schema(value);
    let Value::Object(map) = &mut cleaned else {
        return json!({"type": "object", "properties": {}});
    };
    let type_ok = map
        .get("type")
        .and_then(|item| item.as_str())
        .is_some_and(|kind| kind.eq_ignore_ascii_case("object"));
    if !type_ok {
        map.insert("type".to_owned(), json!("object"));
    }
    if !map.contains_key("properties") {
        map.insert("properties".to_owned(), json!({}));
    }
    cleaned
}

fn strip_google_schema(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(strip_google_schema).collect()),
        Value::Object(map) => {
            let mut next = serde_json::Map::new();
            for (key, item) in map {
                if GOOGLE_SCHEMA_DROP.contains(&key.as_str()) {
                    continue;
                }
                next.insert(key.clone(), strip_google_schema(item));
            }
            Value::Object(next)
        }
        other => other.clone(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_responses(
    kind: ProviderKind,
    base: &str,
    secret: &str,
    model_id: &str,
    messages: &[ProviderMessage],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<(), CoreError> {
    let items = messages
        .iter()
        .map(|message| ProviderChatItem::Message {
            role: message.role.clone(),
            content: message.content.clone(),
            attachments: message.attachments.clone(),
        })
        .collect::<Vec<_>>();
    stream_responses_tools(
        kind,
        base,
        secret,
        model_id,
        &items,
        &[],
        events,
        control,
        true,
        0,
    )
    .await
    .map(|_| ())
}

#[allow(clippy::too_many_arguments)]
async fn stream_responses_tools(
    kind: ProviderKind,
    base: &str,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    tools: &[ProviderToolDef],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
    emit_done: bool,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    let url = format!("{base}/responses");
    let (instructions, input) = responses_input(items);
    let body = responses_request_body(
        kind,
        model_id,
        &instructions,
        input,
        tools,
        control.reasoning_effort,
    );
    let response = match open_sse_detailed(&url, kind, secret, body).await {
        Ok(response) => response,
        Err(failure) => return Err(report_open_failure(failure, &events).await),
    };
    read_tool_sse(
        response,
        secret,
        events,
        control,
        emit_done,
        Wire::Responses,
        round,
    )
    .await
}

fn responses_request_body(
    kind: ProviderKind,
    model_id: &str,
    instructions: &str,
    input: Vec<Value>,
    tools: &[ProviderToolDef],
    effort: Option<ReasoningEffort>,
) -> Value {
    let mut body = json!({
        "model": model_id,
        "instructions": instructions,
        "input": input,
        "stream": true,
        "store": false,
    });
    if !tools.is_empty() {
        body["tools"] = json!(responses_tool_defs(tools));
    }
    if let Some(effort) = effort {
        let label = if kind == ProviderKind::XAi {
            xai_reasoning_effort(model_id, effort)
        } else {
            match effort {
                ReasoningEffort::Low => "low",
                ReasoningEffort::Medium => "medium",
                ReasoningEffort::High | ReasoningEffort::Max => "high",
            }
        };
        body["reasoning"] = json!({"effort": label});
    }
    body
}

fn responses_tool_defs(tools: &[ProviderToolDef]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "name": tool.name,
                "description": tool.description.clone().unwrap_or_default(),
                "parameters": tool.input_schema.clone(),
            })
        })
        .collect()
}

fn responses_input(items: &[ProviderChatItem]) -> (String, Vec<Value>) {
    let mut instructions = String::new();
    let mut input = Vec::new();
    for item in items {
        match item {
            ProviderChatItem::Message { role, content, .. }
                if role.eq_ignore_ascii_case("system") =>
            {
                push_system(&mut instructions, content);
            }
            ProviderChatItem::Message {
                role,
                content,
                attachments,
            } => {
                let wire_role = if role.eq_ignore_ascii_case("assistant") {
                    "assistant"
                } else {
                    "user"
                };
                input.push(responses_message(wire_role, content, attachments));
            }
            ProviderChatItem::AssistantCall { text, calls, .. } => {
                if !text.is_empty() {
                    input.push(json!({"role": "assistant", "content": text}));
                }
                for call in calls {
                    input.push(json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": serde_json::to_string(&call.arguments).unwrap_or_else(|_| "{}".to_owned()),
                    }));
                }
            }
            ProviderChatItem::ToolResult { id, content, .. } => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": id,
                    "output": content,
                }));
            }
        }
    }
    (instructions, input)
}

fn responses_message(role: &str, content: &str, attachments: &[ChatAttachment]) -> Value {
    if attachments.is_empty() {
        return json!({"role": role, "content": content});
    }
    let mut parts = vec![json!({"type": "input_text", "text": content})];
    for attachment in attachments {
        if attachment.mime_type.starts_with("image/") {
            parts.push(json!({
                "type": "input_image",
                "image_url": attachment_data_url(attachment),
            }));
        }
    }
    json!({"role": role, "content": parts})
}

#[allow(clippy::too_many_arguments)]
pub async fn stream_chat_with_tools(
    provider: &ProviderConfig,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    tools: &[ProviderToolDef],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
    emit_done: bool,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    if !matches!(provider.kind, ProviderKind::Ollama | ProviderKind::Custom) && secret.is_empty() {
        return Err(CoreError::ProviderError);
    }
    safe_model_id(model_id)?;
    let base = provider_base_url(provider)?;
    if *control.cancel.borrow() {
        return Ok(empty_turn("cancelled"));
    }
    if provider.wire_protocol == Some(WireProtocol::Responses) {
        return stream_responses_tools(
            provider.kind,
            &base,
            secret,
            model_id,
            items,
            tools,
            events,
            control,
            emit_done,
            round,
        )
        .await;
    }
    match provider.kind {
        ProviderKind::Anthropic => {
            stream_anthropic_tools(
                &base, secret, model_id, items, tools, events, control, emit_done, round,
            )
            .await
        }
        ProviderKind::Google => {
            stream_google_tools(
                &base, secret, model_id, items, tools, events, control, emit_done, round,
            )
            .await
        }
        ProviderKind::Fal => Err(CoreError::ProviderError),
        kind => {
            stream_openai_tools(
                &base, kind, secret, model_id, items, tools, events, control, emit_done, round,
            )
            .await
        }
    }
}

fn empty_turn(reason: &str) -> ProviderTurnOutput {
    ProviderTurnOutput {
        assistant_text: String::new(),
        tool_calls: Vec::new(),
        finish_reason: Some(reason.to_owned()),
        emitted_done: false,
        thinking: Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
async fn stream_openai_tools(
    base: &str,
    kind: ProviderKind,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    tools: &[ProviderToolDef],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
    emit_done: bool,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    let url = if kind == ProviderKind::Ollama && !base.ends_with("/v1") {
        format!("{base}/v1/chat/completions")
    } else {
        format!("{base}/chat/completions")
    };
    let mut body = json!({
        "model": model_id,
        "messages": openai_transcript(items, kind),
        "stream": true,
        "stream_options": {"include_usage": true},
    });
    if !tools.is_empty() {
        body["tools"] = json!(openai_tool_defs(tools));
        body["tool_choice"] = json!("auto");
    }
    apply_reasoning_effort(&mut body, kind, model_id, control.reasoning_effort);
    let response = match open_sse_detailed(&url, kind, secret, body).await {
        Ok(response) => response,
        Err(OpenFailure::Rejected { status, .. })
            if should_retry_without_tools(round, tools, 0, status) =>
        {
            return fallback_plain_chat(kind, base, secret, model_id, items, events, control).await;
        }
        Err(failure) => return Err(report_open_failure(failure, &events).await),
    };
    read_tool_sse(
        response,
        secret,
        events,
        control,
        emit_done,
        Wire::OpenAi,
        round,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn stream_anthropic_tools(
    base: &str,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    tools: &[ProviderToolDef],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
    emit_done: bool,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    let url = if base.ends_with("/v1") {
        format!("{base}/messages")
    } else {
        format!("{base}/v1/messages")
    };
    let (system, chat) = anthropic_transcript(items);
    let mut body = json!({
        "model": model_id,
        "max_tokens": 4096,
        "messages": chat,
        "stream": true,
    });
    if !system.is_empty() {
        body["system"] = json!(system);
    }
    if !tools.is_empty() {
        body["tools"] = json!(anthropic_tool_defs(tools));
    }
    apply_reasoning_effort(
        &mut body,
        ProviderKind::Anthropic,
        model_id,
        control.reasoning_effort,
    );
    let response = match open_sse_detailed(&url, ProviderKind::Anthropic, secret, body).await {
        Ok(response) => response,
        Err(OpenFailure::Rejected { status, .. })
            if should_retry_without_tools(round, tools, 0, status) =>
        {
            return fallback_plain_chat(
                ProviderKind::Anthropic,
                base,
                secret,
                model_id,
                items,
                events,
                control,
            )
            .await;
        }
        Err(failure) => return Err(report_open_failure(failure, &events).await),
    };
    read_tool_sse(
        response,
        secret,
        events,
        control,
        emit_done,
        Wire::Anthropic,
        round,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn stream_google_tools(
    base: &str,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    tools: &[ProviderToolDef],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
    emit_done: bool,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    let url = gemini_stream_url(base, model_id);
    if url.contains("key=") || url.contains(secret) {
        return Err(CoreError::ProviderError);
    }
    let (system, contents) = google_transcript(items);
    let mut body = json!({"contents": contents});
    if !system.is_empty() {
        body["systemInstruction"] = json!({"parts": [{"text": system}]});
    }
    if !tools.is_empty() {
        body["tools"] = json!([{
            "functionDeclarations": google_tool_defs(tools),
        }]);
    }
    apply_reasoning_effort(
        &mut body,
        ProviderKind::Google,
        model_id,
        control.reasoning_effort,
    );
    let response = match open_sse_detailed(&url, ProviderKind::Google, secret, body).await {
        Ok(response) => response,
        Err(OpenFailure::Rejected { status, .. })
            if should_retry_without_tools(round, tools, 0, status) =>
        {
            return fallback_plain_chat(
                ProviderKind::Google,
                base,
                secret,
                model_id,
                items,
                events,
                control,
            )
            .await;
        }
        Err(failure) => return Err(report_open_failure(failure, &events).await),
    };
    read_tool_sse(
        response,
        secret,
        events,
        control,
        emit_done,
        Wire::Google,
        round,
    )
    .await
}

async fn fallback_plain_chat(
    kind: ProviderKind,
    base: &str,
    secret: &str,
    model_id: &str,
    items: &[ProviderChatItem],
    events: mpsc::Sender<StreamEvent>,
    control: StreamControl,
) -> Result<ProviderTurnOutput, CoreError> {
    let Some(messages) = plain_messages(items) else {
        return Err(CoreError::ProviderError);
    };
    match kind {
        ProviderKind::Anthropic => {
            stream_anthropic(base, secret, model_id, &messages, events, control).await?;
        }
        ProviderKind::Google => {
            stream_google(base, secret, model_id, &messages, events, control).await?;
        }
        ProviderKind::Fal => return Err(CoreError::ProviderError),
        other => {
            stream_openai(base, other, secret, model_id, &messages, events, control).await?;
        }
    }
    Ok(ProviderTurnOutput {
        assistant_text: String::new(),
        tool_calls: Vec::new(),
        finish_reason: Some("stop".to_owned()),
        emitted_done: true,
        thinking: Vec::new(),
    })
}

fn plain_messages(items: &[ProviderChatItem]) -> Option<Vec<ProviderMessage>> {
    let mut messages = Vec::with_capacity(items.len());
    for item in items {
        match item {
            ProviderChatItem::Message {
                role,
                content,
                attachments,
            } => messages.push(ProviderMessage {
                role: role.clone(),
                content: content.clone(),
                attachments: attachments.clone(),
            }),
            ProviderChatItem::AssistantCall { .. } | ProviderChatItem::ToolResult { .. } => {
                return None;
            }
        }
    }
    Some(messages)
}

#[derive(Clone, Copy)]
enum Wire {
    OpenAi,
    Anthropic,
    Google,
    Responses,
}

fn openai_tool_defs(tools: &[ProviderToolDef]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "function": {
                    "name": tool.name,
                    "description": tool.description.clone().unwrap_or_default(),
                    "parameters": tool.input_schema.clone(),
                }
            })
        })
        .collect()
}

fn anthropic_tool_defs(tools: &[ProviderToolDef]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description.clone().unwrap_or_default(),
                "input_schema": tool.input_schema.clone(),
            })
        })
        .collect()
}

fn google_tool_defs(tools: &[ProviderToolDef]) -> Vec<Value> {
    tools
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description.clone().unwrap_or_default(),
                "parameters": sanitize_google_schema(&tool.input_schema),
            })
        })
        .collect()
}

fn openai_transcript(items: &[ProviderChatItem], kind: ProviderKind) -> Vec<Value> {
    let mut messages = Vec::new();
    for item in items {
        match item {
            ProviderChatItem::Message {
                role,
                content,
                attachments,
            } => {
                messages.push(openai_message_json(
                    &ProviderMessage {
                        role: role.clone(),
                        content: content.clone(),
                        attachments: attachments.clone(),
                    },
                    kind,
                ));
            }
            ProviderChatItem::AssistantCall { text, calls, .. } if calls.is_empty() => {
                messages.push(json!({"role": "assistant", "content": text}));
            }
            ProviderChatItem::AssistantCall { text, calls, .. } => {
                messages.push(json!({
                    "role": "assistant",
                    "content": if text.is_empty() { Value::Null } else { json!(text) },
                    "tool_calls": calls.iter().map(openai_tool_call).collect::<Vec<_>>(),
                }));
            }
            ProviderChatItem::ToolResult { id, content, .. } => {
                messages.push(json!({
                    "role": "tool",
                    "tool_call_id": id,
                    "content": content,
                }));
            }
        }
    }
    messages
}

fn openai_tool_call(call: &ProviderToolCall) -> Value {
    json!({
        "id": call.id,
        "type": "function",
        "function": {
            "name": call.name,
            "arguments": serde_json::to_string(&call.arguments).unwrap_or_else(|_| "{}".to_owned()),
        }
    })
}

fn anthropic_transcript(items: &[ProviderChatItem]) -> (String, Vec<Value>) {
    let mut system = String::new();
    let mut chat = Vec::new();
    let mut index = 0;
    while index < items.len() {
        match &items[index] {
            ProviderChatItem::Message { role, content, .. }
                if role.eq_ignore_ascii_case("system") =>
            {
                push_system(&mut system, content);
                index += 1;
            }
            ProviderChatItem::Message {
                role,
                content,
                attachments,
            } => {
                let wire_role = if role.eq_ignore_ascii_case("assistant") {
                    "assistant"
                } else {
                    "user"
                };
                chat.push(anthropic_message_json(
                    &ProviderMessage {
                        role: wire_role.to_owned(),
                        content: content.clone(),
                        attachments: attachments.clone(),
                    },
                    wire_role,
                ));
                index += 1;
            }
            ProviderChatItem::AssistantCall {
                text,
                calls,
                thinking,
            } => {
                chat.push(json!({
                    "role": "assistant",
                    "content": anthropic_assistant_content(text, calls, thinking),
                }));
                index += 1;
            }
            ProviderChatItem::ToolResult { .. } => {
                let mut content = Vec::new();
                while index < items.len() {
                    let ProviderChatItem::ToolResult {
                        id,
                        content: text,
                        is_error,
                        ..
                    } = &items[index]
                    else {
                        break;
                    };
                    content.push(json!({
                        "type": "tool_result",
                        "tool_use_id": id,
                        "content": text,
                        "is_error": is_error,
                    }));
                    index += 1;
                }
                chat.push(json!({"role": "user", "content": content}));
            }
        }
    }
    (system, chat)
}

fn anthropic_assistant_content(
    text: &str,
    calls: &[ProviderToolCall],
    thinking: &[ProviderThinking],
) -> Vec<Value> {
    let mut content = Vec::new();
    for block in thinking {
        match block {
            ProviderThinking::Thinking { text, signature } => {
                if signature.is_empty() {
                    continue;
                }
                content.push(json!({
                    "type": "thinking",
                    "thinking": text,
                    "signature": signature,
                }));
            }
            ProviderThinking::Redacted { data } => {
                content.push(json!({
                    "type": "redacted_thinking",
                    "data": data,
                }));
            }
        }
    }
    let keep_text = if calls.is_empty() {
        !text.is_empty()
    } else {
        !text.trim().is_empty()
    };
    if keep_text {
        content.push(json!({"type": "text", "text": text}));
    }
    for call in calls {
        content.push(json!({
            "type": "tool_use",
            "id": call.id,
            "name": call.name,
            "input": call.arguments,
        }));
    }
    if content.is_empty() {
        content.push(json!({"type": "text", "text": ""}));
    }
    content
}

fn google_transcript(items: &[ProviderChatItem]) -> (String, Vec<Value>) {
    let mut system = String::new();
    let mut contents = Vec::new();
    let mut index = 0;
    while index < items.len() {
        match &items[index] {
            ProviderChatItem::Message { role, content, .. }
                if role.eq_ignore_ascii_case("system") =>
            {
                push_system(&mut system, content);
                index += 1;
            }
            ProviderChatItem::Message {
                role,
                content,
                attachments,
            } => {
                let wire_role = if role.eq_ignore_ascii_case("assistant") {
                    "model"
                } else {
                    "user"
                };
                contents.push(google_message_json(
                    &ProviderMessage {
                        role: wire_role.to_owned(),
                        content: content.clone(),
                        attachments: attachments.clone(),
                    },
                    wire_role,
                ));
                index += 1;
            }
            ProviderChatItem::AssistantCall { text, calls, .. } => {
                contents.push(json!({
                    "role": "model",
                    "parts": google_model_parts(text, calls),
                }));
                index += 1;
            }
            ProviderChatItem::ToolResult { .. } => {
                let mut parts = Vec::new();
                while index < items.len() {
                    let ProviderChatItem::ToolResult {
                        name,
                        content,
                        is_error,
                        ..
                    } = &items[index]
                    else {
                        break;
                    };
                    parts.push(json!({
                        "functionResponse": {
                            "name": name,
                            "response": {
                                "result": json_or_string(content),
                                "isError": is_error,
                            }
                        }
                    }));
                    index += 1;
                }
                contents.push(json!({"role": "user", "parts": parts}));
            }
        }
    }
    (system, contents)
}

fn google_model_parts(text: &str, calls: &[ProviderToolCall]) -> Vec<Value> {
    let mut parts = Vec::new();
    if !text.is_empty() {
        parts.push(json!({"text": text}));
    }
    for call in calls {
        let args = if call.arguments.is_object() {
            call.arguments.clone()
        } else {
            json!({})
        };
        let mut part = json!({"functionCall": {"name": call.name, "args": args}});
        if let Some(signature) = &call.thought_signature {
            part["thoughtSignature"] = json!(signature);
        }
        parts.push(part);
    }
    if parts.is_empty() {
        parts.push(json!({"text": ""}));
    }
    parts
}

fn json_or_string(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|_| Value::String(text.to_owned()))
}

fn push_system(system: &mut String, content: &str) {
    if !system.is_empty() {
        system.push('\n');
    }
    system.push_str(content);
}

struct PartialTool {
    id: String,
    name: String,
    arguments: String,
}

struct RoundState {
    text: String,
    finish: Option<String>,
    calls: Vec<ProviderToolCall>,
    openai: BTreeMap<u64, PartialTool>,
    anthropic: BTreeMap<u64, PartialTool>,
    thinking: BTreeMap<u64, ProviderThinking>,
    gemini_index: usize,
    responses: BTreeMap<String, PartialTool>,
    responses_alias: BTreeMap<String, String>,
    invalid_tool_call: bool,
    saw_terminal: bool,
    terminal_failure: bool,
    failure_detail: Option<String>,
    round: usize,
}

fn fresh_round(round: usize) -> RoundState {
    RoundState {
        text: String::new(),
        finish: None,
        calls: Vec::new(),
        openai: BTreeMap::new(),
        anthropic: BTreeMap::new(),
        thinking: BTreeMap::new(),
        gemini_index: 0,
        responses: BTreeMap::new(),
        responses_alias: BTreeMap::new(),
        invalid_tool_call: false,
        saw_terminal: false,
        terminal_failure: false,
        failure_detail: None,
        round,
    }
}

async fn read_tool_sse(
    response: reqwest::Response,
    secret: &str,
    events: mpsc::Sender<StreamEvent>,
    mut control: StreamControl,
    emit_done: bool,
    wire: Wire,
    round: usize,
) -> Result<ProviderTurnOutput, CoreError> {
    let stream = response.bytes_stream();
    tokio::pin!(stream);
    let notified = control.notify.notified();
    tokio::pin!(notified);
    let mut buffer = Vec::new();
    let mut state = fresh_round(round);
    let mut watch_open = true;
    loop {
        if *control.cancel.borrow() {
            return Ok(cancelled_turn(state, wire));
        }
        tokio::select! {
            biased;
            _ = &mut notified => return Ok(cancelled_turn(state, wire)),
            changed = control.cancel.changed(), if watch_open => {
                match changed {
                    Ok(()) if *control.cancel.borrow() => return Ok(cancelled_turn(state, wire)),
                    Ok(()) => {}
                    Err(_) => {
                        watch_open = false;
                        if *control.cancel.borrow() {
                            return Ok(cancelled_turn(state, wire));
                        }
                    }
                }
            }
            chunk = stream.next() => {
                let Some(chunk) = chunk else {
                    break;
                };
                let chunk = chunk.map_err(|err| {
                    let _ = provider_error_message(err, &[secret]);
                    CoreError::ProviderError
                })?;
                buffer.extend_from_slice(&chunk);
                if !forward_payloads(&mut buffer, &mut state, wire, &events, false).await? {
                    return Ok(cancelled_turn(state, wire));
                }
            }
        }
    }
    if !buffer.is_empty() && !forward_payloads(&mut buffer, &mut state, wire, &events, true).await?
    {
        return Ok(cancelled_turn(state, wire));
    }
    if state.terminal_failure || state.invalid_tool_call {
        let message = state.failure_detail.clone().unwrap_or_else(|| {
            if state.finish.as_deref() == Some("incomplete") {
                "provider response incomplete".to_owned()
            } else if state.finish.as_deref() == Some("failed") {
                "provider response failed".to_owned()
            } else {
                "incomplete tool-call arguments".to_owned()
            }
        });
        record_provider_failure(message.clone());
        let _ = events.send(StreamEvent::Error { message }).await;
        return Err(CoreError::ProviderError);
    }
    if !state.saw_terminal {
        let message = sanitize_error_snippet("provider stream ended without a completion marker");
        record_provider_failure(message.clone());
        let _ = events.send(StreamEvent::Error { message }).await;
        return Err(CoreError::ProviderError);
    }
    if truncated_tool_round(&state) {
        let message = "provider response truncated before tool call completed".to_owned();
        record_provider_failure(message.clone());
        let _ = events.send(StreamEvent::Error { message }).await;
        let _ = events
            .send(StreamEvent::Done {
                finish_reason: state.finish.clone(),
            })
            .await;
        return Err(CoreError::ProviderError);
    }
    let mut output = match finish_round(state, wire, false) {
        Ok(output) => output,
        Err(err) => {
            let message = "incomplete tool-call arguments".to_owned();
            record_provider_failure(message.clone());
            let _ = events.send(StreamEvent::Error { message }).await;
            return Err(err);
        }
    };
    if emit_done && output.tool_calls.is_empty() && output.finish_reason.is_some() {
        output.emitted_done = events
            .send(StreamEvent::Done {
                finish_reason: output.finish_reason.clone(),
            })
            .await
            .is_ok();
    }
    Ok(output)
}

fn cancelled_turn(state: RoundState, wire: Wire) -> ProviderTurnOutput {
    let text = state.text.clone();
    finish_round(state, wire, false).unwrap_or(ProviderTurnOutput {
        assistant_text: text,
        tool_calls: Vec::new(),
        finish_reason: Some("cancelled".to_owned()),
        emitted_done: false,
        thinking: Vec::new(),
    })
}

async fn forward_payloads(
    buffer: &mut Vec<u8>,
    state: &mut RoundState,
    wire: Wire,
    events: &mpsc::Sender<StreamEvent>,
    final_chunk: bool,
) -> Result<bool, CoreError> {
    let payloads = if final_chunk {
        drain_sse_final_bytes(buffer)?
    } else {
        drain_sse_bytes(buffer)?
    };
    for payload in payloads {
        let mut parsed = Vec::new();
        ingest_payload(wire, &payload, &mut parsed, state);
        for event in parsed {
            if events.send(event).await.is_err() {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

fn finish_round(
    state: RoundState,
    wire: Wire,
    emitted_done: bool,
) -> Result<ProviderTurnOutput, CoreError> {
    if state.invalid_tool_call || state.terminal_failure {
        return Err(CoreError::ProviderError);
    }
    let thinking = match wire {
        Wire::Anthropic => state.thinking.into_values().collect(),
        _ => Vec::new(),
    };
    let tool_calls = match wire {
        Wire::OpenAi => finalize_partials(&state.openai, state.round)?,
        Wire::Anthropic => finalize_partials(&state.anthropic, state.round)?,
        Wire::Google => state.calls,
        Wire::Responses => finalize_named(&state.responses, state.round)?,
    };
    if !tool_calls.is_empty() && is_truncated_finish(state.finish.as_deref()) {
        return Err(CoreError::ProviderError);
    }
    let finish = if state.saw_terminal {
        state.finish
    } else if tool_calls.is_empty() {
        None
    } else {
        state.finish
    };
    Ok(ProviderTurnOutput {
        assistant_text: state.text,
        tool_calls,
        finish_reason: finish,
        emitted_done,
        thinking,
    })
}

fn is_truncated_finish(reason: Option<&str>) -> bool {
    reason
        .map(str::trim)
        .filter(|reason| !reason.is_empty())
        .is_some_and(|reason| {
            matches!(
                reason.to_ascii_lowercase().as_str(),
                "length" | "max_tokens" | "incomplete"
            )
        })
}

fn truncated_tool_round(state: &RoundState) -> bool {
    is_truncated_finish(state.finish.as_deref()) && has_pending_tool_calls(state)
}

fn has_pending_tool_calls(state: &RoundState) -> bool {
    !state.calls.is_empty()
        || state
            .openai
            .values()
            .any(|partial| !partial.name.trim().is_empty())
        || state
            .anthropic
            .values()
            .any(|partial| !partial.name.trim().is_empty())
        || state
            .responses
            .values()
            .any(|partial| !partial.name.trim().is_empty())
}

fn finalize_partials(
    partials: &BTreeMap<u64, PartialTool>,
    round: usize,
) -> Result<Vec<ProviderToolCall>, CoreError> {
    let mut calls = Vec::new();
    for (index, partial) in partials {
        let name = partial.name.trim();
        if name.is_empty() {
            continue;
        }
        let id = if partial.id.is_empty() {
            format!("call_r{round}_{index}")
        } else {
            partial.id.clone()
        };
        calls.push(ProviderToolCall {
            id,
            name: name.to_owned(),
            arguments: parse_tool_arguments(&partial.arguments)?,
            thought_signature: None,
        });
    }
    Ok(calls)
}

fn finalize_named(
    partials: &BTreeMap<String, PartialTool>,
    round: usize,
) -> Result<Vec<ProviderToolCall>, CoreError> {
    let mut calls = Vec::new();
    for (index, partial) in partials.values().enumerate() {
        let name = partial.name.trim();
        if name.is_empty() {
            continue;
        }
        let id = if partial.id.is_empty() {
            format!("call_r{round}_{index}")
        } else {
            partial.id.clone()
        };
        calls.push(ProviderToolCall {
            id,
            name: name.to_owned(),
            arguments: parse_tool_arguments(&partial.arguments)?,
            thought_signature: None,
        });
    }
    Ok(calls)
}

fn parse_tool_arguments(raw: &str) -> Result<Value, CoreError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_str(trimmed).map_err(|_| CoreError::ProviderError)
    }
}

fn ingest_payload(wire: Wire, payload: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    match wire {
        Wire::OpenAi => ingest_openai(payload, out, state),
        Wire::Anthropic => ingest_anthropic(payload, out, state),
        Wire::Google => ingest_google(payload, out, state),
        Wire::Responses => ingest_responses(payload, out, state),
    }
}

fn ingest_openai(payload: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    if payload == "[DONE]" {
        state.saw_terminal = true;
        return;
    }
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if let Some(message) = openai_stream_error_message(&value) {
        note_responses_error(state, &message);
        return;
    }
    if let Some(usage) = value.get("usage") {
        if let Some(event) = usage_event(usage, "prompt_tokens", "completion_tokens") {
            out.push(event);
        }
    }
    let Some(choices) = value.get("choices").and_then(|item| item.as_array()) else {
        return;
    };
    for choice in choices {
        if let Some(delta) = choice.get("delta") {
            if let Some(text) = delta.get("content").and_then(|item| item.as_str()) {
                push_text(text, out, state);
            }
            if let Some(text) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(|item| item.as_str())
            {
                if !text.is_empty() {
                    out.push(StreamEvent::ReasoningDelta {
                        text: text.to_owned(),
                    });
                }
            }
            if let Some(calls) = delta.get("tool_calls").and_then(|item| item.as_array()) {
                for call in calls {
                    absorb_openai_call(call, state);
                }
            }
        }
        if let Some(reason) = choice.get("finish_reason").and_then(|item| item.as_str()) {
            state.finish = Some(reason.to_owned());
            state.saw_terminal = true;
        }
    }
}

fn absorb_openai_call(call: &Value, state: &mut RoundState) {
    let id = call.get("id").and_then(|item| item.as_str()).unwrap_or("");
    let index = if let Some(index) = json_u64(call.get("index")) {
        index
    } else if !id.is_empty() {
        if let Some((index, _)) = state.openai.iter().find(|(_, partial)| partial.id == id) {
            *index
        } else if let Some((index, partial)) = state.openai.iter().next_back() {
            if partial.id.is_empty() || partial.id == id {
                *index
            } else {
                index.saturating_add(1)
            }
        } else {
            0
        }
    } else {
        state.openai.keys().next_back().copied().unwrap_or(0)
    };
    let partial = state.openai.entry(index).or_insert_with(|| PartialTool {
        id: String::new(),
        name: String::new(),
        arguments: String::new(),
    });
    if let Some(id) = call.get("id").and_then(|item| item.as_str()) {
        if !id.is_empty() {
            partial.id = id.to_owned();
        }
    }
    let Some(function) = call.get("function") else {
        return;
    };
    if let Some(name) = function.get("name").and_then(|item| item.as_str()) {
        if !name.is_empty() {
            partial.name = name.to_owned();
        }
    }
    match function.get("arguments") {
        Some(Value::String(text)) => partial.arguments.push_str(text),
        Some(Value::Null) | None => {}
        Some(other) => partial.arguments.push_str(&other.to_string()),
    }
}

fn ingest_anthropic(payload: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    match value.get("type").and_then(|item| item.as_str()) {
        Some("content_block_start") => {
            let block = value.get("content_block");
            let kind = block
                .and_then(|item| item.get("type"))
                .and_then(|item| item.as_str());
            let index = json_u64(value.get("index")).unwrap_or(0);
            match kind {
                Some("tool_use") => {
                    let partial = state.anthropic.entry(index).or_insert_with(|| PartialTool {
                        id: String::new(),
                        name: String::new(),
                        arguments: String::new(),
                    });
                    if let Some(id) = block
                        .and_then(|item| item.get("id"))
                        .and_then(|item| item.as_str())
                    {
                        partial.id = id.to_owned();
                    }
                    if let Some(name) = block
                        .and_then(|item| item.get("name"))
                        .and_then(|item| item.as_str())
                    {
                        partial.name = name.to_owned();
                    }
                }
                Some("thinking") => {
                    let text = block
                        .and_then(|item| item.get("thinking"))
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_owned();
                    let signature = block
                        .and_then(|item| item.get("signature"))
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_owned();
                    state
                        .thinking
                        .insert(index, ProviderThinking::Thinking { text, signature });
                }
                Some("redacted_thinking") => {
                    let data = block
                        .and_then(|item| item.get("data"))
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_owned();
                    state
                        .thinking
                        .insert(index, ProviderThinking::Redacted { data });
                }
                _ => {}
            }
        }
        Some("content_block_delta") => {
            let delta = value.get("delta");
            match delta
                .and_then(|item| item.get("type"))
                .and_then(|item| item.as_str())
            {
                Some("text_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("text"))
                        .and_then(|item| item.as_str())
                    {
                        push_text(text, out, state);
                    }
                }
                Some("thinking_delta") => {
                    if let Some(text) = delta
                        .and_then(|item| item.get("thinking"))
                        .and_then(|item| item.as_str())
                    {
                        let index = json_u64(value.get("index")).unwrap_or(0);
                        append_thinking(state, index, text);
                        if !text.is_empty() {
                            out.push(StreamEvent::ReasoningDelta {
                                text: text.to_owned(),
                            });
                        }
                    }
                }
                Some("signature_delta") => {
                    if let Some(signature) = delta
                        .and_then(|item| item.get("signature"))
                        .and_then(|item| item.as_str())
                    {
                        let index = json_u64(value.get("index")).unwrap_or(0);
                        append_signature(state, index, signature);
                    }
                }
                Some("input_json_delta") => {
                    let index = json_u64(value.get("index")).unwrap_or(0);
                    let partial = state.anthropic.entry(index).or_insert_with(|| PartialTool {
                        id: String::new(),
                        name: String::new(),
                        arguments: String::new(),
                    });
                    if let Some(fragment) = delta
                        .and_then(|item| item.get("partial_json"))
                        .and_then(|item| item.as_str())
                    {
                        partial.arguments.push_str(fragment);
                    }
                }
                _ => {}
            }
        }
        Some("message_delta") => {
            if let Some(reason) = value
                .get("delta")
                .and_then(|item| item.get("stop_reason"))
                .and_then(|item| item.as_str())
            {
                state.finish = Some(reason.to_owned());
                state.saw_terminal = true;
            }
            if let Some(usage) = value.get("usage") {
                if let Some(event) = usage_event(usage, "input_tokens", "output_tokens") {
                    out.push(event);
                }
            }
        }
        Some("message_start") => {
            if let Some(usage) = value.pointer("/message/usage") {
                if let Some(event) = usage_event(usage, "input_tokens", "output_tokens") {
                    out.push(event);
                }
            }
        }
        Some("message_stop") => {
            state.saw_terminal = true;
        }
        _ => {}
    }
}

fn ingest_google(payload: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if let Some(candidates) = value.get("candidates").and_then(|item| item.as_array()) {
        for candidate in candidates {
            if let Some(reason) = candidate.get("finishReason").and_then(|item| item.as_str()) {
                state.finish = Some(reason.to_owned());
                state.saw_terminal = true;
            }
            let Some(parts) = candidate
                .pointer("/content/parts")
                .and_then(|item| item.as_array())
            else {
                continue;
            };
            for part in parts {
                if let Some(text) = part.get("text").and_then(|item| item.as_str()) {
                    push_text(text, out, state);
                }
                if let Some(call) = part.get("functionCall") {
                    let name = call
                        .get("name")
                        .and_then(|item| item.as_str())
                        .unwrap_or("")
                        .to_owned();
                    if name.is_empty() {
                        continue;
                    }
                    let arguments = match call.get("args") {
                        None => json!({}),
                        Some(value) if value.is_object() => value.clone(),
                        Some(Value::String(text)) => match parse_tool_arguments(text) {
                            Ok(parsed) if parsed.is_object() => parsed,
                            _ => {
                                state.invalid_tool_call = true;
                                continue;
                            }
                        },
                        Some(_) => {
                            state.invalid_tool_call = true;
                            continue;
                        }
                    };
                    let id = format!("gemini_call_r{}_{}", state.round, state.gemini_index);
                    state.gemini_index = state.gemini_index.saturating_add(1);
                    let thought_signature = part
                        .get("thoughtSignature")
                        .or_else(|| part.get("thought_signature"))
                        .and_then(|item| item.as_str())
                        .map(str::to_owned);
                    state.calls.push(ProviderToolCall {
                        id,
                        name,
                        arguments,
                        thought_signature,
                    });
                }
            }
        }
    }
    if let Some(usage) = value.get("usageMetadata") {
        if let Some(event) = usage_event(usage, "promptTokenCount", "candidatesTokenCount") {
            out.push(event);
        }
    }
}

fn append_thinking(state: &mut RoundState, index: u64, extra: &str) {
    match state.thinking.entry(index) {
        std::collections::btree_map::Entry::Occupied(mut slot) => {
            if let ProviderThinking::Thinking { text, .. } = slot.get_mut() {
                text.push_str(extra);
            }
        }
        std::collections::btree_map::Entry::Vacant(slot) => {
            slot.insert(ProviderThinking::Thinking {
                text: extra.to_owned(),
                signature: String::new(),
            });
        }
    }
}

fn append_signature(state: &mut RoundState, index: u64, extra: &str) {
    match state.thinking.entry(index) {
        std::collections::btree_map::Entry::Occupied(mut slot) => {
            if let ProviderThinking::Thinking { signature, .. } = slot.get_mut() {
                signature.push_str(extra);
            }
        }
        std::collections::btree_map::Entry::Vacant(slot) => {
            slot.insert(ProviderThinking::Thinking {
                text: String::new(),
                signature: extra.to_owned(),
            });
        }
    }
}

fn push_text(text: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    if text.is_empty() {
        return;
    }
    state.text.push_str(text);
    out.push(StreamEvent::TextDelta {
        text: text.to_owned(),
    });
}

fn ingest_responses(payload: &str, out: &mut Vec<StreamEvent>, state: &mut RoundState) {
    let Ok(value) = serde_json::from_str::<Value>(payload) else {
        return;
    };
    if value.get("type").and_then(|item| item.as_str()) == Some("error") {
        let detail = value
            .pointer("/error/message")
            .or_else(|| value.get("message"))
            .and_then(|item| item.as_str())
            .unwrap_or("provider response failed");
        note_responses_error(state, detail);
        return;
    }
    match value.get("type").and_then(|item| item.as_str()) {
        Some("response.output_text.delta") => {
            if let Some(text) = value.get("delta").and_then(|item| item.as_str()) {
                push_text(text, out, state);
            }
        }
        Some("response.reasoning_summary_text.delta") => {
            if let Some(text) = value.get("delta").and_then(|item| item.as_str()) {
                if !text.is_empty() {
                    out.push(StreamEvent::ReasoningDelta {
                        text: text.to_owned(),
                    });
                }
            }
        }
        Some("response.output_item.added") | Some("response.output_item.done") => {
            if let Some(item) = value.get("item") {
                absorb_responses_item(item, state);
            }
        }
        Some("response.function_call_arguments.delta")
        | Some("response.function_call_arguments.done") => {
            absorb_responses_arguments(&value, state);
        }
        Some("response.completed") => {
            state.saw_terminal = true;
            state.finish = Some(
                value
                    .pointer("/response/status")
                    .and_then(|item| item.as_str())
                    .filter(|status| !status.is_empty())
                    .unwrap_or("completed")
                    .to_owned(),
            );
            if let Some(output) = value
                .pointer("/response/output")
                .and_then(|item| item.as_array())
            {
                for item in output {
                    absorb_responses_item(item, state);
                }
            }
        }
        Some("response.incomplete") => {
            state.saw_terminal = true;
            state.terminal_failure = true;
            state.invalid_tool_call = true;
            state.finish = Some("incomplete".to_owned());
            state.failure_detail = Some("provider response incomplete".to_owned());
        }
        Some("response.failed") => {
            state.saw_terminal = true;
            state.terminal_failure = true;
            state.invalid_tool_call = true;
            state.finish = Some("failed".to_owned());
            let detail = value
                .pointer("/response/error/message")
                .or_else(|| value.pointer("/error/message"))
                .and_then(|item| item.as_str())
                .unwrap_or("provider response failed");
            state.failure_detail = Some(sanitize_error_snippet(detail));
        }
        Some("function_call") => absorb_responses_item(&value, state),
        _ => {}
    }
}

fn note_responses_error(state: &mut RoundState, detail: &str) {
    state.saw_terminal = true;
    state.terminal_failure = true;
    state.finish = Some("error".to_owned());
    let sanitized = sanitize_error_snippet(detail);
    state.failure_detail = Some(if sanitized.is_empty() {
        "provider response failed".to_owned()
    } else {
        sanitized
    });
}

fn absorb_responses_item(item: &Value, state: &mut RoundState) {
    if item.get("type").and_then(|value| value.as_str()) != Some("function_call") {
        return;
    }
    let call_id = item
        .get("call_id")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let item_id = item
        .get("id")
        .and_then(|value| value.as_str())
        .unwrap_or("");
    let key = responses_key(state, call_id, item_id);
    if key.is_empty() {
        return;
    }
    if !call_id.is_empty() && !item_id.is_empty() {
        state
            .responses_alias
            .insert(item_id.to_owned(), call_id.to_owned());
        if item_id != call_id {
            if let Some(previous) = state.responses.remove(item_id) {
                let entry = state
                    .responses
                    .entry(call_id.to_owned())
                    .or_insert(previous);
                entry.id = call_id.to_owned();
            }
        }
    }
    let partial = state.responses.entry(key).or_insert_with(|| PartialTool {
        id: if call_id.is_empty() {
            item_id.to_owned()
        } else {
            call_id.to_owned()
        },
        name: String::new(),
        arguments: String::new(),
    });
    if !call_id.is_empty() {
        partial.id = call_id.to_owned();
    }
    if let Some(name) = item.get("name").and_then(|value| value.as_str()) {
        if !name.is_empty() {
            partial.name = name.to_owned();
        }
    }
    if let Some(arguments) = item.get("arguments").and_then(|value| value.as_str()) {
        if !arguments.is_empty() && partial.arguments.is_empty() {
            partial.arguments = arguments.to_owned();
        }
    }
}

fn absorb_responses_arguments(value: &Value, state: &mut RoundState) {
    let call_id = value
        .get("call_id")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let item_id = value
        .get("item_id")
        .and_then(|item| item.as_str())
        .unwrap_or("");
    let key = responses_key(state, call_id, item_id);
    if key.is_empty() {
        return;
    }
    if !call_id.is_empty() && !item_id.is_empty() {
        state
            .responses_alias
            .insert(item_id.to_owned(), call_id.to_owned());
    }
    let partial = state.responses.entry(key).or_insert_with(|| PartialTool {
        id: if call_id.is_empty() {
            item_id.to_owned()
        } else {
            call_id.to_owned()
        },
        name: String::new(),
        arguments: String::new(),
    });
    if !call_id.is_empty() {
        partial.id = call_id.to_owned();
    }
    if let Some(name) = value.get("name").and_then(|item| item.as_str()) {
        if !name.is_empty() {
            partial.name = name.to_owned();
        }
    }
    if value.get("type").and_then(|item| item.as_str())
        == Some("response.function_call_arguments.done")
    {
        if let Some(arguments) = value.get("arguments").and_then(|item| item.as_str()) {
            if !arguments.is_empty() {
                partial.arguments = arguments.to_owned();
            }
        }
        return;
    }
    if let Some(delta) = value.get("delta").and_then(|item| item.as_str()) {
        partial.arguments.push_str(delta);
    }
}

fn responses_key(state: &RoundState, call_id: &str, item_id: &str) -> String {
    if !call_id.is_empty() {
        return call_id.to_owned();
    }
    if !item_id.is_empty() {
        if let Some(mapped) = state.responses_alias.get(item_id) {
            return mapped.clone();
        }
        return item_id.to_owned();
    }
    String::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn attachment_serialization_is_provider_native_and_secret_free() {
        let attachments = vec![
            ChatAttachment {
                label: "sketch".to_owned(),
                mime_type: "image/png".to_owned(),
                bytes: b"png".to_vec(),
            },
            ChatAttachment {
                label: "brief".to_owned(),
                mime_type: "application/pdf".to_owned(),
                bytes: b"pdf".to_vec(),
            },
        ];
        let message = ProviderMessage {
            role: "user".to_owned(),
            content: "Review both".to_owned(),
            attachments: attachments.clone(),
        };
        let openai = openai_message_json(&message, ProviderKind::OpenAi);
        assert_eq!(openai.pointer("/content/1/type"), Some(&json!("image_url")));
        assert_eq!(
            openai.pointer("/content/1/image_url/url"),
            Some(&json!("data:image/png;base64,cG5n"))
        );
        assert!(!openai.to_string().contains("sk-openai-secret-value"));

        let anthropic = anthropic_message_json(&message, "user");
        assert_eq!(anthropic.pointer("/content/1/type"), Some(&json!("image")));
        assert_eq!(
            anthropic.pointer("/content/1/source/media_type"),
            Some(&json!("image/png"))
        );
        assert_eq!(
            anthropic.pointer("/content/2/type"),
            Some(&json!("document"))
        );
        assert_eq!(
            anthropic.pointer("/content/2/source/media_type"),
            Some(&json!("application/pdf"))
        );

        let google = google_message_json(&message, "user");
        assert_eq!(
            google.pointer("/parts/1/inlineData/mimeType"),
            Some(&json!("image/png"))
        );
        assert_eq!(
            google.pointer("/parts/2/inlineData/mimeType"),
            Some(&json!("application/pdf"))
        );
    }

    #[test]
    fn vision_capabilities_are_provider_and_model_specific() {
        assert!(!provider_supports_vision(ProviderKind::DeepSeek, "gpt-4o"));
        assert!(!provider_supports_vision(
            ProviderKind::Perplexity,
            "gpt-4o"
        ));
        assert!(!provider_supports_vision(ProviderKind::Fal, "gpt-4o"));
        assert!(provider_supports_vision(
            ProviderKind::Groq,
            "meta-llama/llama-4-scout-17b-16e-instruct"
        ));
        assert!(!provider_supports_vision(
            ProviderKind::Groq,
            "llama-3.3-70b-versatile"
        ));
        assert!(provider_supports_vision(
            ProviderKind::Custom,
            "gpt-6-astra"
        ));
        assert!(provider_supports_vision(
            ProviderKind::Custom,
            "xai/grok-4.7"
        ));
        assert!(!provider_supports_vision(
            ProviderKind::Custom,
            "custom-text-only"
        ));
        assert!(provider_supports_vision(
            ProviderKind::Anthropic,
            "claude-3-5-sonnet"
        ));
        assert!(provider_supports_vision(ProviderKind::OpenAi, "gpt-4o"));
        assert!(provider_supports_vision(
            ProviderKind::Google,
            "gemini-1.5-pro"
        ));
        assert!(!provider_supports_vision(
            ProviderKind::OpenAi,
            "gpt-3.5-turbo"
        ));
    }

    #[test]
    fn model_looks_vision_capable_excludes_text_only_variants() {
        for model_id in [
            "o1-preview",
            "o1-mini",
            "gemma-3-1b-it",
            "gemma3-1b",
            "eval-text",
        ] {
            assert!(!model_looks_vision_capable(model_id), "{model_id}");
        }
    }

    #[test]
    fn model_looks_vision_capable_matches_visual_models() {
        for model_id in [
            "llama-4-scout",
            "gpt-4o",
            "claude-opus-5-5",
            "grok-4.7",
            "qwen2.5-vl-72b",
            "o1",
        ] {
            assert!(model_looks_vision_capable(model_id), "{model_id}");
        }
    }

    #[test]
    fn openai_attachments_are_routed_by_provider_capability() {
        let image = ChatAttachment {
            label: "image".to_owned(),
            mime_type: "image/png".to_owned(),
            bytes: b"png".to_vec(),
        };
        let pdf = ChatAttachment {
            label: "brief.pdf".to_owned(),
            mime_type: "application/pdf".to_owned(),
            bytes: b"pdf".to_vec(),
        };
        let message = ProviderMessage {
            role: "user".to_owned(),
            content: "Review".to_owned(),
            attachments: vec![image.clone(), pdf.clone()],
        };
        let ollama = openai_message_json(&message, ProviderKind::Ollama);
        assert_eq!(ollama.pointer("/content/1/type"), Some(&json!("image_url")));
        assert_eq!(ollama["content"].as_array().map(Vec::len), Some(2));

        let openai = openai_message_json(&message, ProviderKind::OpenAi);
        assert_eq!(openai.pointer("/content/1/type"), Some(&json!("image_url")));
        assert_eq!(openai.pointer("/content/2/type"), Some(&json!("file")));
        assert_eq!(
            openai.pointer("/content/2/file/file_data"),
            Some(&json!("data:application/pdf;base64,cGRm"))
        );

        let text_only = ProviderMessage {
            role: "user".to_owned(),
            content: "hello".to_owned(),
            attachments: vec![pdf.clone()],
        };
        let plain = openai_message_json(&text_only, ProviderKind::DeepSeek);
        assert_eq!(plain["content"], json!("hello"));
    }

    #[test]
    fn tool_preference_directive_lists_only_enabled_flags() {
        assert!(tool_preference_directive(false, false, false).is_none());
        let text = tool_preference_directive(true, false, true).expect("directive");
        assert!(text.contains("[Active Tool Preferences]"));
        assert!(text.contains("web_search"));
        assert!(text.contains("code_exec"));
        assert!(!text.contains("image_gen"));
    }

    #[test]
    fn provider_body_cap_stops_at_the_limit() {
        let mut buf = Vec::new();
        assert!(take_capped(&mut buf, &[1u8; 100], 64));
        assert_eq!(buf.len(), 64);
        assert!(take_capped(&mut buf, &[2u8; 8], 64));
        assert_eq!(buf.len(), 64);
        assert_eq!(PROVIDER_HTTP_BODY_CAP, 64 * 1024);
    }

    #[test]
    fn empty_signature_thinking_blocks_are_omitted() {
        let content = anthropic_assistant_content(
            "answer",
            &[],
            &[
                ProviderThinking::Thinking {
                    text: "hidden".into(),
                    signature: String::new(),
                },
                ProviderThinking::Thinking {
                    text: "kept".into(),
                    signature: "sig".into(),
                },
                ProviderThinking::Redacted {
                    data: "blob".into(),
                },
            ],
        );
        let rendered = serde_json::to_string(&Value::Array(content)).expect("json");
        assert!(!rendered.contains("hidden"));
        assert!(rendered.contains("kept"));
        assert!(rendered.contains("redacted_thinking"));
        assert!(rendered.contains("blob"));
    }

    use axum::extract::Request;
    use axum::http::StatusCode;
    use axum::routing::post;
    use axum::Router;
    use base64::Engine;

    struct Capture {
        uri: Mutex<String>,
        goog: Mutex<String>,
        api_key: Mutex<String>,
        authorization: Mutex<String>,
        anthropic_version: Mutex<String>,
        body: Mutex<Vec<u8>>,
    }

    impl Capture {
        fn new() -> Self {
            Self {
                uri: Mutex::new(String::new()),
                goog: Mutex::new(String::new()),
                api_key: Mutex::new(String::new()),
                authorization: Mutex::new(String::new()),
                anthropic_version: Mutex::new(String::new()),
                body: Mutex::new(Vec::new()),
            }
        }

        fn record(&self, headers: &axum::http::HeaderMap, uri: &str, body: &[u8]) {
            *self.uri.lock().expect("uri") = uri.to_owned();
            let header = |name: &str| {
                headers
                    .get(name)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or("")
                    .to_owned()
            };
            *self.goog.lock().expect("goog") = header("x-goog-api-key");
            *self.api_key.lock().expect("api") = header("x-api-key");
            *self.authorization.lock().expect("auth") = header("authorization");
            *self.anthropic_version.lock().expect("ver") = header("anthropic-version");
            *self.body.lock().expect("body") = body.to_vec();
        }
    }

    fn provider(kind: ProviderKind, base: &str) -> ProviderConfig {
        ProviderConfig {
            id: "prov".into(),
            kind,
            display_name: "Provider".into(),
            enabled: true,
            base_url: Some(base.to_owned()),
            wire_protocol: None,
        }
    }

    #[test]
    fn reasoning_effort_is_applied_per_provider() {
        let mut openai = json!({"model": "gpt-5.1"});
        apply_reasoning_effort(
            &mut openai,
            ProviderKind::OpenAi,
            "gpt-5.1",
            Some(ReasoningEffort::High),
        );
        assert_eq!(openai["reasoning_effort"], json!("high"));
        let mut anthropic = json!({});
        apply_reasoning_effort(
            &mut anthropic,
            ProviderKind::Anthropic,
            "claude-sonnet-4-5",
            Some(ReasoningEffort::Low),
        );
        assert_eq!(anthropic["thinking"]["budget_tokens"], json!(2048));
        assert_eq!(anthropic["max_tokens"], json!(6144));
        let mut google = json!({});
        apply_reasoning_effort(
            &mut google,
            ProviderKind::Google,
            "gemini-2.5-pro",
            Some(ReasoningEffort::Max),
        );
        assert_eq!(
            google["generationConfig"]["thinkingConfig"]["thinkingBudget"],
            json!(16000)
        );
        let mut plain = json!({});
        apply_reasoning_effort(
            &mut plain,
            ProviderKind::DeepSeek,
            "deepseek-reasoner",
            None,
        );
        assert!(plain.get("reasoning_effort").is_none());
        for kind in [ProviderKind::Groq, ProviderKind::Custom] {
            let mut body = json!({});
            apply_reasoning_effort(&mut body, kind, "model", Some(ReasoningEffort::Max));
            assert_eq!(body["reasoning_effort"], json!("high"));
        }
    }

    #[test]
    fn anthropic_max_tokens_exceeds_every_thinking_budget() {
        let cases = [
            (ReasoningEffort::Low, 2048, 6144),
            (ReasoningEffort::Medium, 4096, 8192),
            (ReasoningEffort::High, 8192, 12288),
            (ReasoningEffort::Max, 16000, 20096),
        ];
        for (effort, budget, max_tokens) in cases {
            let mut body = json!({"max_tokens": 4096});
            apply_reasoning_effort(
                &mut body,
                ProviderKind::Anthropic,
                "claude-sonnet-4-5",
                Some(effort),
            );
            let spent = body["thinking"]["budget_tokens"].as_i64().expect("budget");
            let limit = body["max_tokens"].as_i64().expect("max");
            assert_eq!(spent, budget);
            assert_eq!(limit, max_tokens);
            assert!(limit > spent);
            assert_eq!(limit - spent, 4096);
        }
        let mut idle = json!({"max_tokens": 4096});
        apply_reasoning_effort(
            &mut idle,
            ProviderKind::Anthropic,
            "claude-sonnet-4-5",
            None,
        );
        assert_eq!(idle["max_tokens"], json!(4096));
        assert!(idle.get("thinking").is_none());
    }

    #[test]
    fn openai_compatible_max_reasoning_effort_is_high() {
        for kind in [
            ProviderKind::OpenAi,
            ProviderKind::OpenRouter,
            ProviderKind::DeepSeek,
        ] {
            let mut body = json!({});
            apply_reasoning_effort(&mut body, kind, "model", Some(ReasoningEffort::Max));
            assert_eq!(body["reasoning_effort"], json!("high"));
            assert_ne!(body["reasoning_effort"], json!("max"));
        }
    }

    #[test]
    fn xai_reasoning_effort_follows_documented_model_tiers() {
        for (effort, expected) in [
            (ReasoningEffort::Low, "low"),
            (ReasoningEffort::Medium, "medium"),
            (ReasoningEffort::High, "high"),
            (ReasoningEffort::Max, "xhigh"),
        ] {
            let mut body = json!({});
            apply_reasoning_effort(&mut body, ProviderKind::XAi, "grok-4.7", Some(effort));
            assert_eq!(body["reasoning_effort"], json!(expected));
        }

        for (model_id, effort, expected) in [
            ("grok-4.6", ReasoningEffort::Max, "xhigh"),
            ("grok-4.5", ReasoningEffort::Max, "high"),
            ("grok-4.3", ReasoningEffort::Low, "low"),
            ("grok-4.3", ReasoningEffort::High, "medium"),
            ("grok-4.3", ReasoningEffort::Max, "medium"),
            ("grok-4.30", ReasoningEffort::Max, "high"),
            ("grok-4.20-multi-agent", ReasoningEffort::Max, "xhigh"),
            ("grok-3-mini", ReasoningEffort::Max, "high"),
        ] {
            let mut body = json!({});
            apply_reasoning_effort(&mut body, ProviderKind::XAi, model_id, Some(effort));
            assert_eq!(
                body["reasoning_effort"],
                json!(expected),
                "model={model_id}"
            );
        }

        for kind in [ProviderKind::Custom, ProviderKind::OpenRouter] {
            let mut body = json!({});
            apply_reasoning_effort(&mut body, kind, "grok-4.7", Some(ReasoningEffort::Max));
            assert_eq!(body["reasoning_effort"], json!("high"));
        }

        let mut none_body = json!({});
        apply_reasoning_effort(&mut none_body, ProviderKind::XAi, "grok-4.7", None);
        assert!(none_body.get("reasoning_effort").is_none());

        let xai_resp = responses_request_body(
            ProviderKind::XAi,
            "grok-4.7",
            "",
            Vec::new(),
            &[],
            Some(ReasoningEffort::Max),
        );
        assert_eq!(xai_resp["reasoning"]["effort"], json!("xhigh"));

        let openai_resp = responses_request_body(
            ProviderKind::OpenAi,
            "gpt-5.1",
            "",
            Vec::new(),
            &[],
            Some(ReasoningEffort::Max),
        );
        assert_eq!(openai_resp["reasoning"]["effort"], json!("high"));
    }

    fn control() -> (watch::Sender<bool>, StreamControl) {
        let (sender, receiver) = watch::channel(false);
        (
            sender,
            StreamControl {
                cancel: receiver,
                notify: Arc::new(Notify::new()),
                reasoning_effort: None,
            },
        )
    }

    async fn serve(app: Router) -> std::net::SocketAddr {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        addr
    }

    async fn collect(mut rx: mpsc::Receiver<StreamEvent>) -> Vec<StreamEvent> {
        let mut events = Vec::new();
        while let Some(event) = rx.recv().await {
            let done = matches!(event, StreamEvent::Done { .. });
            events.push(event);
            if done {
                break;
            }
        }
        events
    }

    #[test]
    fn is_opencode_url_matches_only_opencode_hosts() {
        assert!(is_opencode_url(
            "https://opencode.ai/inference/go/openai/v1/chat/completions"
        ));
        assert!(is_opencode_url("https://api.opencode.ai/v1/models"));
        assert!(!is_opencode_url(
            "https://api.openai.com/v1/chat/completions"
        ));
        assert!(!is_opencode_url("https://evil-opencode.ai/v1"));
        assert!(!is_opencode_url("not a url"));
    }

    #[tokio::test]
    async fn provider_client_sends_branchspace_user_agent() {
        let app = Router::new().route(
            "/ua",
            axum::routing::get(|headers: axum::http::HeaderMap| async move {
                headers
                    .get(reqwest::header::USER_AGENT)
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned()
            }),
        );
        let addr = serve(app).await;
        let client = build_provider_client().expect("client");
        let response = client
            .get(format!("http://127.0.0.1:{}/ua", addr.port()))
            .send()
            .await
            .expect("response");
        let body = response.text().await.expect("body");
        assert_eq!(body, "BranchSpace/0.1 (desktop)");
    }

    #[test]
    fn provider_client_builds_and_base_urls_are_config_only() {
        assert!(build_provider_client().is_ok());
        let ollama = ProviderConfig {
            id: "ollama".into(),
            kind: ProviderKind::Ollama,
            display_name: "Ollama".into(),
            enabled: true,
            base_url: None,
            wire_protocol: None,
        };
        assert_eq!(
            provider_base_url(&ollama).expect("ollama"),
            "http://127.0.0.1:11434/v1"
        );
        let custom = ProviderConfig {
            id: "custom".into(),
            kind: ProviderKind::Custom,
            display_name: "Custom".into(),
            enabled: true,
            base_url: None,
            wire_protocol: None,
        };
        assert!(provider_base_url(&custom).is_err());
        let url = gemini_stream_url(
            "https://generativelanguage.googleapis.com",
            "gemini-2.5-flash",
        );
        assert_eq!(
            url,
            "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse"
        );
        assert!(!url.contains("key="));
    }

    #[tokio::test]
    async fn redirects_are_not_followed_and_errors_drop_urls() {
        let app = Router::new().route(
            "/gone",
            axum::routing::get(|| async {
                (
                    StatusCode::FOUND,
                    [("location", "http://127.0.0.1:9/secret")],
                )
            }),
        );
        let addr = serve(app).await;
        let client = build_provider_client().expect("client");
        let response = client
            .get(format!("http://127.0.0.1:{}/gone", addr.port()))
            .send()
            .await
            .expect("response");
        assert_eq!(response.status(), StatusCode::FOUND);
        let err = client
            .get("http://127.0.0.1:1/super-secret-value")
            .send()
            .await
            .expect_err("refused");
        let message = provider_error_message(err, &["super-secret-value"]);
        assert!(!message.contains("super-secret-value"));
        assert!(!message.contains("127.0.0.1"));
    }

    #[tokio::test]
    async fn openai_anthropic_and_gemini_streams_keep_keys_in_headers() {
        let capture = Arc::new(Capture::new());
        let openai_capture = capture.clone();
        let anthropic_capture = capture.clone();
        let google_capture = capture.clone();
        let app = Router::new()
            .route(
                "/v1/chat/completions",
                post(move |request: Request| {
                    let openai_capture = openai_capture.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.expect("body");
                        openai_capture.record(&parts.headers, &parts.uri.to_string(), &bytes);
                        (
                            [("content-type", "text/event-stream")],
                            "data: {\"choices\":[{\"delta\":{\"content\":\"Hello\",\"reasoning_content\":\"Why\"},\"finish_reason\":null}]}\n\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\ndata: [DONE]\n\n",
                        )
                    }
                }),
            )
            .route(
                "/v1/messages",
                post(move |request: Request| {
                    let anthropic_capture = anthropic_capture.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.expect("body");
                        anthropic_capture.record(&parts.headers, &parts.uri.to_string(), &bytes);
                        (
                            [("content-type", "text/event-stream")],
                            concat!(
                                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Hello\"}}\n\n",
                                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Why\"}}\n\n",
                                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":2}}\n\n",
                                "data: {\"type\":\"message_stop\"}\n\n",
                            ),
                        )
                    }
                }),
            )
            .route(
                "/v1beta/models/{*path}",
                post(move |request: Request| {
                    let google_capture = google_capture.clone();
                    async move {
                        let (parts, body) = request.into_parts();
                        let bytes = axum::body::to_bytes(body, 1024 * 1024).await.expect("body");
                        google_capture.record(&parts.headers, &parts.uri.to_string(), &bytes);
                        (
                            [("content-type", "text/event-stream")],
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hello\"}]},\"finishReason\":\"STOP\"}],\"usageMetadata\":{\"promptTokenCount\":3,\"candidatesTokenCount\":1}}\n\n",
                        )
                    }
                }),
            );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}", addr.port());
        let messages = vec![ProviderMessage {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];

        let openai_secret = "sk-openai-secret-value";
        let (tx, rx) = mpsc::channel(16);
        let (_keep_openai, openai_control) = control();
        stream_chat(
            &provider(ProviderKind::OpenAi, &format!("{base}/v1")),
            openai_secret,
            "gpt-4o",
            &messages,
            tx,
            openai_control,
        )
        .await
        .expect("openai");
        let events = collect(rx).await;
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::TextDelta { text } if text == "Hello")));
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::ReasoningDelta { text } if text == "Why")));
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Usage {
                input_tokens: Some(3),
                output_tokens: Some(2)
            }
        )));
        assert!(events.iter().any(|event| matches!(event, StreamEvent::Done { finish_reason: Some(reason) } if reason == "stop")));
        assert_eq!(
            capture.authorization.lock().expect("auth").as_str(),
            format!("Bearer {openai_secret}")
        );
        assert!(!capture.uri.lock().expect("uri").contains(openai_secret));

        let anthropic_secret = "anthropic-secret-value";
        let (tx, rx) = mpsc::channel(16);
        let (_keep_anthropic, anthropic_control) = control();
        stream_chat(
            &provider(ProviderKind::Anthropic, &base),
            anthropic_secret,
            "claude-sonnet-4-5",
            &messages,
            tx,
            anthropic_control,
        )
        .await
        .expect("anthropic");
        let events = collect(rx).await;
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::TextDelta { text } if text == "Hello")));
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::ReasoningDelta { text } if text == "Why")));
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Usage {
                output_tokens: Some(2),
                ..
            }
        )));
        assert_eq!(
            capture.api_key.lock().expect("key").as_str(),
            anthropic_secret
        );
        assert_eq!(
            capture.anthropic_version.lock().expect("ver").as_str(),
            "2023-06-01"
        );
        assert!(!capture.uri.lock().expect("uri").contains(anthropic_secret));

        let google_secret = "super-secret-gemini-key";
        let (tx, rx) = mpsc::channel(16);
        let (_keep_google, google_control) = control();
        stream_chat(
            &provider(ProviderKind::Google, &base),
            google_secret,
            "gemini-2.5-flash",
            &messages,
            tx,
            google_control,
        )
        .await
        .expect("google");
        let events = collect(rx).await;
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::TextDelta { text } if text == "Hello")));
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Usage {
                input_tokens: Some(3),
                output_tokens: Some(1)
            }
        )));
        let uri = capture.uri.lock().expect("uri").clone();
        assert!(uri.contains("alt=sse"));
        assert!(!uri.contains("key="));
        assert!(!uri.contains(google_secret));
        assert_eq!(capture.goog.lock().expect("goog").as_str(), google_secret);
    }

    #[tokio::test]
    async fn image_transcription_and_model_list_use_safe_auth() {
        let png = b"PNG-bytes".to_vec();
        let encoded = base64::engine::general_purpose::STANDARD.encode(&png);
        let encoded_clone = encoded.clone();
        let app = Router::new()
            .route(
                "/v1/images/generations",
                post(move || {
                    let encoded_clone = encoded_clone.clone();
                    async move { axum::Json(json!({"data": [{"b64_json": encoded_clone}]})) }
                }),
            )
            .route(
                "/v1beta/models/{*path}",
                post({
                    let encoded = encoded.clone();
                    move |request: Request| {
                        let encoded = encoded.clone();
                        async move {
                            let uri = request.uri().to_string();
                            assert!(!uri.contains("key="));
                            assert_eq!(
                                request
                                    .headers()
                                    .get("x-goog-api-key")
                                    .and_then(|value| value.to_str().ok()),
                                Some("google-image-secret")
                            );
                            axum::Json(json!({"predictions": [{"bytesBase64Encoded": encoded}]}))
                        }
                    }
                }),
            )
            .route(
                "/fal",
                post(|| async { axum::Json(json!({"images": [{"b64_json": "UE5H"}]})) }),
            )
            .route(
                "/v1/audio/transcriptions",
                post(|request: Request| async move {
                    let content_type = request
                        .headers()
                        .get(reqwest::header::CONTENT_TYPE)
                        .and_then(|value| value.to_str().ok())
                        .unwrap_or("")
                        .to_owned();
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("audio");
                    assert!(content_type.starts_with("multipart/form-data"));
                    assert!(bytes.windows(4).any(|window| window == b"RIFF"));
                    assert!(bytes
                        .windows(b"clip.wav".len())
                        .any(|window| window == b"clip.wav"));
                    axum::Json(json!({"text": "hello world"}))
                }),
            )
            .route(
                "/api/tags",
                axum::routing::get(|| async {
                    axum::Json(json!({"models": [{"name": "llama3.2:latest"}]}))
                }),
            )
            .route(
                "/v1/models",
                axum::routing::get(|| async { axum::Json(json!({"data": [{"id": "gpt-4o"}]})) }),
            );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}", addr.port());
        let openai = provider(ProviderKind::OpenAi, &format!("{base}/v1"));
        let image = generate_image(&openai, "sk-image", "gpt-image-1", "a cat", "1:1")
            .await
            .expect("image");
        assert_eq!(image, png);
        let google = provider(ProviderKind::Google, &base);
        let image = generate_image(
            &google,
            "google-image-secret",
            "imagen-3.0-generate-002",
            "a cat",
            "1:1",
        )
        .await
        .expect("imagen");
        assert_eq!(image, png);
        let fal = provider(ProviderKind::Fal, &format!("{base}/fal"));
        let image = generate_image(&fal, "fal-secret", "fal-ai/flux/dev", "a cat", "1:1")
            .await
            .expect("fal");
        assert_eq!(image, b"PNG");
        let groq = provider(ProviderKind::Groq, &format!("{base}/v1"));
        let text = transcribe_audio(&groq, "groq-secret", b"RIFFaudio", "clip.wav")
            .await
            .expect("transcript");
        assert_eq!(text, "hello world");
        let ollama = provider(ProviderKind::Ollama, &format!("{base}/v1"));
        let models = list_provider_models(&ollama, "").await.expect("tags");
        assert_eq!(models[0].model_id, "llama3.2:latest");
        let models = list_provider_models(&openai, "sk-image")
            .await
            .expect("models");
        assert_eq!(models[0].model_id, "gpt-4o");
        let missing = provider(ProviderKind::Perplexity, "http://127.0.0.1:1");
        let models = list_provider_models(&missing, "secret")
            .await
            .expect("curated");
        assert!(models.iter().any(|model| model.model_id == "sonar"));
    }

    #[test]
    fn mcp_tool_names_are_safe_unique_and_bounded() {
        let simple = assign_mcp_tool_names(&[("docs".into(), "search".into())]);
        assert_eq!(simple, vec!["mcp__docs__search".to_owned()]);
        let weird = assign_mcp_tool_names(&[("a/b".into(), "café ping".into())]);
        assert_eq!(weird, vec!["mcp__a_b__caf__ping".to_owned()]);
        let long_tool = "t".repeat(80);
        let long = assign_mcp_tool_names(&[("server".into(), long_tool.clone())]);
        assert!(long[0].len() <= 64);
        assert!(long[0].starts_with("mcp__server__"));
        assert!(long[0].contains('_'));
        let again = assign_mcp_tool_names(&[("server".into(), long_tool)]);
        assert_eq!(long, again);
        let collided = assign_mcp_tool_names(&[
            ("foo".into(), "bar.baz".into()),
            ("foo".into(), "bar_baz".into()),
        ]);
        assert_ne!(collided[0], collided[1]);
        assert!(collided.iter().all(|name| name.len() <= 64));
        assert!(collided[0].starts_with("mcp__foo__bar"));
        assert!(collided[1].starts_with("mcp__foo__bar"));
    }

    #[test]
    fn google_schema_strips_unsupported_keys_and_keeps_object_root() {
        let schema = json!({
            "$schema": "http://json-schema.org/draft-07/schema#",
            "$id": "root",
            "title": "Root",
            "type": "OBJECT",
            "additionalProperties": false,
            "default": 1,
            "examples": [1],
            "$defs": {"N": {"type": "string"}},
            "properties": {
                "q": {"type": "string", "title": "Q", "default": "z"}
            }
        });
        let clean = sanitize_google_schema(&schema);
        assert_eq!(clean["type"], json!("OBJECT"));
        assert!(clean.get("$schema").is_none());
        assert!(clean.get("additionalProperties").is_none());
        assert!(clean.get("$defs").is_none());
        assert!(clean.get("title").is_none());
        assert!(clean["properties"]["q"].get("title").is_none());
        assert!(clean["properties"]["q"].get("default").is_none());
        assert_eq!(clean["properties"]["q"]["type"], json!("string"));
        let forced = sanitize_google_schema(&json!("nope"));
        assert_eq!(forced["type"], json!("object"));
        assert!(forced.get("properties").is_some());
        let missing = sanitize_google_schema(&json!({"type": "string"}));
        assert_eq!(missing["type"], json!("object"));
        assert!(missing.get("properties").is_some());
    }

    #[test]
    fn tool_arguments_fall_back_for_empty_and_invalid_json() {
        assert_eq!(parse_tool_arguments("").expect("empty"), json!({}));
        assert_eq!(parse_tool_arguments("   ").expect("blank"), json!({}));
        assert_eq!(
            parse_tool_arguments("{\"a\":1}").expect("json"),
            json!({"a": 1})
        );
        assert!(parse_tool_arguments("not-json").is_err());
        assert!(parse_tool_arguments("{\"q\":").is_err());
    }

    #[tokio::test]
    async fn tool_rounds_omit_done_until_the_model_stops_calling() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                    recorded.lock().expect("bodies").push(value);
                    let sse = if bytes.windows(b"\"role\":\"tool\"".len()).any(|window| window == b"\"role\":\"tool\"")
                        || bytes.windows(b"\"role\": \"tool\"".len()).any(|window| window == b"\"role\": \"tool\"")
                    {
                        "data: {\"choices\":[{\"delta\":{\"content\":\"Final answer\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                    } else {
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"mcp__echo__ping\",\"arguments\":\"\"}}]}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"{\\\"q\\\":\"}}]}}]}\n\n",
                            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"1}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                    };
                    ([("content-type", "text/event-stream")], sse)
                }
            }),
        );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}/v1", addr.port());
        let pool = crate::mcp_client::StdioMcpPool::new();
        let config = crate::models::McpServerConfig {
            id: "echo".into(),
            name: "echo".into(),
            transport: crate::models::McpTransport::Stdio,
            enabled: true,
            args: vec!["-c".into(), openai_mcp_script()],
            command: Some("/bin/bash".into()),
            url: None,
        };
        let tools = pool.list_tools(&config, "{}").await.expect("tools");
        assert_eq!(tools[0].name, "ping");
        let called = pool
            .call_tool(&config, "{}", "ping", json!({"q": 1}))
            .await
            .expect("call");
        assert_eq!(
            called
                .pointer("/content/0/text")
                .and_then(|item| item.as_str()),
            Some("pong")
        );
        let items = vec![ProviderChatItem::Message {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let defs = vec![ProviderToolDef {
            name: "mcp__echo__ping".into(),
            description: Some("echo".into()),
            input_schema: json!({"type": "object", "properties": {"q": {"type": "number", "title": "Q"}}}),
        }];
        let (tx, mut rx) = mpsc::channel(32);
        let (_keep, round_control) = control();
        let collect = tokio::spawn(async move {
            let mut events = Vec::new();
            while let Some(event) = rx.recv().await {
                events.push(event);
            }
            events
        });
        let first = stream_chat_with_tools(
            &provider(ProviderKind::OpenAi, &base),
            "sk-test",
            "gpt-4o",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("round 1");
        let first_events = collect.await.expect("join");
        assert!(!first.emitted_done);
        assert!(first_events
            .iter()
            .all(|event| !matches!(event, StreamEvent::Done { .. })));
        assert_eq!(first.tool_calls.len(), 1);
        assert_eq!(first.tool_calls[0].id, "call_1");
        assert_eq!(first.tool_calls[0].arguments, json!({"q": 1}));
        let mut follow = items.clone();
        follow.push(ProviderChatItem::AssistantCall {
            text: first.assistant_text.clone(),
            calls: first.tool_calls.clone(),
            thinking: Vec::new(),
        });
        follow.push(ProviderChatItem::ToolResult {
            id: first.tool_calls[0].id.clone(),
            name: first.tool_calls[0].name.clone(),
            content: serde_json::to_string(&called).expect("json"),
            is_error: false,
        });
        let (tx, mut rx) = mpsc::channel(32);
        let (_keep, round_control) = control();
        let second = stream_chat_with_tools(
            &provider(ProviderKind::OpenAi, &base),
            "sk-test",
            "gpt-4o",
            &follow,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("round 2");
        let mut second_events = Vec::new();
        while let Some(event) = rx.recv().await {
            second_events.push(event);
        }
        assert!(second.emitted_done);
        assert_eq!(second.assistant_text, "Final answer");
        assert!(second_events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
        let saved = bodies.lock().expect("bodies");
        assert!(saved[0].get("tools").is_some());
        assert_eq!(saved[0]["tool_choice"], json!("auto"));
        assert!(
            saved[0]["tools"][0]["function"]["parameters"]["properties"]["q"]
                .get("title")
                .is_some()
        );
        let second_body = serde_json::to_string(&saved[1]).expect("body");
        assert!(second_body.contains("pong"));
        assert!(second_body.contains("call_1"));
        assert!(
            second_body.contains("\"role\":\"tool\"") || second_body.contains("\"role\": \"tool\"")
        );
    }

    #[tokio::test]
    async fn anthropic_and_google_tool_rounds_carry_results() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let anthropic_bodies = bodies.clone();
        let google_bodies = bodies.clone();
        let app = Router::new()
            .route(
                "/v1/messages",
                post(move |request: Request| {
                    let anthropic_bodies = anthropic_bodies.clone();
                    async move {
                        let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                            .await
                            .expect("body");
                        anthropic_bodies
                            .lock()
                            .expect("bodies")
                            .push(serde_json::from_slice(&bytes).unwrap_or(Value::Null));
                        let sse = if bytes.windows(b"tool_result".len()).any(|window| window == b"tool_result") {
                            concat!(
                                "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Final answer\"}}\n\n",
                                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n",
                                "data: {\"type\":\"message_stop\"}\n\n",
                            )
                        } else {
                            concat!(
                                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"mcp__echo__ping\"}}\n\n",
                                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"q\\\":\"}}\n\n",
                                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"1}\"}}\n\n",
                                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
                                "data: {\"type\":\"message_stop\"}\n\n",
                            )
                        };
                        ([("content-type", "text/event-stream")], sse)
                    }
                }),
            )
            .route(
                "/v1beta/models/{*path}",
                post(move |request: Request| {
                    let google_bodies = google_bodies.clone();
                    async move {
                        let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                            .await
                            .expect("body");
                        google_bodies
                            .lock()
                            .expect("bodies")
                            .push(serde_json::from_slice(&bytes).unwrap_or(Value::Null));
                        let sse = if bytes.windows(b"functionResponse".len()).any(|window| window == b"functionResponse") {
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Final answer\"}]},\"finishReason\":\"STOP\"}]}\n\n"
                        } else {
                            "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"mcp__echo__ping\",\"args\":{\"q\":1}}}]},\"finishReason\":\"STOP\"}]}\n\n"
                        };
                        ([("content-type", "text/event-stream")], sse)
                    }
                }),
            );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}", addr.port());
        let defs = vec![ProviderToolDef {
            name: "mcp__echo__ping".into(),
            description: Some("echo".into()),
            input_schema: json!({
                "$schema": "http://json-schema.org/draft-07/schema#",
                "type": "object",
                "title": "Ping",
                "properties": {"q": {"type": "number"}}
            }),
        }];
        let items = vec![ProviderChatItem::Message {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let first = stream_chat_with_tools(
            &provider(ProviderKind::Anthropic, &base),
            "anthropic-secret",
            "claude-sonnet-4-5",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("anthropic round");
        drop(rx);
        assert_eq!(first.tool_calls[0].id, "toolu_1");
        assert_eq!(first.tool_calls[0].arguments, json!({"q": 1}));
        assert!(!first.emitted_done);
        let mut follow = items.clone();
        follow.push(ProviderChatItem::AssistantCall {
            text: String::new(),
            calls: first.tool_calls.clone(),
            thinking: first.thinking.clone(),
        });
        follow.push(ProviderChatItem::ToolResult {
            id: "toolu_1".into(),
            name: "mcp__echo__ping".into(),
            content: "{\"error\":\"Tool call denied by user\"}".into(),
            is_error: true,
        });
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let second = stream_chat_with_tools(
            &provider(ProviderKind::Anthropic, &base),
            "anthropic-secret",
            "claude-sonnet-4-5",
            &follow,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("anthropic final");
        drop(rx);
        assert_eq!(second.assistant_text, "Final answer");
        assert!(second.emitted_done);
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let google = stream_chat_with_tools(
            &provider(ProviderKind::Google, &base),
            "google-secret",
            "gemini-2.5-flash",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("google round");
        drop(rx);
        assert_eq!(google.tool_calls[0].id, "gemini_call_r0_0");
        assert_eq!(google.tool_calls[0].arguments, json!({"q": 1}));
        let mut google_follow = items;
        google_follow.push(ProviderChatItem::AssistantCall {
            text: String::new(),
            calls: google.tool_calls.clone(),
            thinking: Vec::new(),
        });
        google_follow.push(ProviderChatItem::ToolResult {
            id: google.tool_calls[0].id.clone(),
            name: google.tool_calls[0].name.clone(),
            content: "pong".into(),
            is_error: false,
        });
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let google_final = stream_chat_with_tools(
            &provider(ProviderKind::Google, &base),
            "google-secret",
            "gemini-2.5-flash",
            &google_follow,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("google final");
        drop(rx);
        assert_eq!(google_final.assistant_text, "Final answer");
        assert!(google_final.emitted_done);
        let saved = bodies.lock().expect("bodies");
        assert!(saved[0].get("tools").is_some());
        assert!(saved[0]["tools"][0].get("input_schema").is_some() || saved[0]["tools"].is_array());
        let anthropic_follow = serde_json::to_string(&saved[1]).expect("anthropic body");
        assert!(anthropic_follow.contains("tool_result"));
        assert!(anthropic_follow.contains("Tool call denied by user"));
        assert!(anthropic_follow.contains("toolu_1"));
        let google_request = &saved[2];
        assert!(
            google_request["tools"][0]["functionDeclarations"][0]["parameters"]
                .get("$schema")
                .is_none()
        );
        assert!(
            google_request["tools"][0]["functionDeclarations"][0]["parameters"]
                .get("title")
                .is_none()
        );
        assert!(
            google_request["tools"][0]["functionDeclarations"][0]["parameters"]
                .get("properties")
                .is_some()
        );
        let google_follow_body = serde_json::to_string(&saved[3]).expect("google body");
        assert!(google_follow_body.contains("functionResponse"));
        assert!(google_follow_body.contains("pong"));
        assert!(google_follow_body.contains("isError"));
    }

    #[tokio::test]
    async fn empty_tool_list_omits_the_tools_field() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    recorded
                        .lock()
                        .expect("bodies")
                        .push(serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null));
                    (
                        [("content-type", "text/event-stream")],
                        "data: {\"choices\":[{\"delta\":{\"content\":\"Hello\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                    )
                }
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let output = stream_chat_with_tools(
            &provider(
                ProviderKind::Groq,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "groq-secret",
            "llama",
            &[ProviderChatItem::Message {
                role: "user".into(),
                content: "Hi".into(),
                attachments: Vec::new(),
            }],
            &[],
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("plain");
        drop(rx);
        assert_eq!(output.assistant_text, "Hello");
        assert!(output.tool_calls.is_empty());
        assert!(output.emitted_done);
        let saved = bodies.lock().expect("bodies");
        assert!(saved[0].get("tools").is_none());
        assert!(saved[0].get("tool_choice").is_none());
    }

    #[test]
    fn tool_rejection_fallback_is_only_round_zero_400_or_422() {
        let tools = [ProviderToolDef {
            name: "ping".into(),
            description: None,
            input_schema: json!({}),
        }];
        assert!(should_retry_without_tools(0, &tools, 0, 400));
        assert!(should_retry_without_tools(0, &tools, 0, 422));
        assert!(!should_retry_without_tools(1, &tools, 0, 400));
        assert!(!should_retry_without_tools(0, &tools, 1, 400));
        assert!(!should_retry_without_tools(0, &[], 0, 400));
        for status in [401_u16, 403, 429, 500, 503] {
            assert!(!should_retry_without_tools(0, &tools, 0, status));
        }
    }

    #[test]
    fn parallel_openai_calls_missing_index_do_not_merge() {
        let mut state = fresh_round(2);
        let mut out = Vec::new();
        ingest_openai(
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"one","arguments":"{\"a\":1}"}}]}}]}"#,
            &mut out,
            &mut state,
        );
        ingest_openai(
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"call_b","function":{"name":"two","arguments":"{\"b\":2}"}}]}}]}"#,
            &mut out,
            &mut state,
        );
        let calls = finalize_partials(&state.openai, state.round).expect("calls");
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[1].id, "call_b");
        assert_eq!(calls[0].name, "one");
        assert_eq!(calls[1].name, "two");
        state.openai.clear();
        ingest_openai(
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"name":"solo","arguments":"{}"}}]}}]}"#,
            &mut out,
            &mut state,
        );
        let synthetic = finalize_partials(&state.openai, 1).expect("synthetic");
        assert_eq!(synthetic[0].id, "call_r1_0");
    }

    #[tokio::test]
    async fn rejected_tools_retry_once_without_tools() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                    recorded.lock().expect("bodies").push(value.clone());
                    if value.get("tools").is_some() {
                        return (StatusCode::BAD_REQUEST, String::from("tools unsupported"));
                    }
                    (
                        StatusCode::OK,
                        "data: {\"choices\":[{\"delta\":{\"content\":\"Final answer\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n".to_owned(),
                    )
                }
            }),
        );
        let addr = serve(app).await;
        let (tx, mut rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let output = stream_chat_with_tools(
            &provider(
                ProviderKind::Ollama,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "",
            "llama3.2",
            &[ProviderChatItem::Message {
                role: "user".into(),
                content: "Hi".into(),
                attachments: Vec::new(),
            }],
            &[ProviderToolDef {
                name: "ping".into(),
                description: None,
                input_schema: json!({"type": "object"}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("fallback");
        let mut events = Vec::new();
        while let Some(event) = rx.recv().await {
            events.push(event);
        }
        assert!(events.iter().any(
            |event| matches!(event, StreamEvent::TextDelta { text } if text == "Final answer")
        ));
        assert!(output.tool_calls.is_empty());
        assert!(output.emitted_done);
        let saved = bodies.lock().expect("bodies");
        assert_eq!(saved.len(), 2);
        assert!(saved[0].get("tools").is_some());
        assert!(saved[1].get("tools").is_none());
    }

    #[tokio::test]
    async fn auth_errors_do_not_retry_without_tools() {
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = hits.clone();
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let counted = counted.clone();
                async move {
                    counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (StatusCode::UNAUTHORIZED, "no")
                }
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(4);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &provider(
                ProviderKind::OpenAi,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "sk-test",
            "gpt-4o",
            &[ProviderChatItem::Message {
                role: "user".into(),
                content: "Hi".into(),
                attachments: Vec::new(),
            }],
            &[ProviderToolDef {
                name: "ping".into(),
                description: None,
                input_schema: json!({}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        drop(rx);
        assert!(result.is_err());
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn anthropic_thinking_signature_is_replayed_before_tool_use() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1/messages",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    recorded
                        .lock()
                        .expect("bodies")
                        .push(serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null));
                    let sse = if bytes.windows(b"tool_result".len()).any(|window| window == b"tool_result") {
                        "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"Final answer\"}}\n\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\n"
                    } else {
                        concat!(
                            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n",
                            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"plan\"}}\n\n",
                            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig-1\"}}\n\n",
                            "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"redacted-blob\"}}\n\n",
                            "data: {\"type\":\"content_block_delta\",\"index\":2,\"delta\":{\"type\":\"text_delta\",\"text\":\"   \"}}\n\n",
                            "data: {\"type\":\"content_block_start\",\"index\":3,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_9\",\"name\":\"ping\"}}\n\n",
                            "data: {\"type\":\"content_block_delta\",\"index\":3,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\n",
                            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"}}\n\n",
                        )
                    };
                    ([("content-type", "text/event-stream")], sse)
                }
            }),
        );
        let addr = serve(app).await;
        let items = vec![ProviderChatItem::Message {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let defs = vec![ProviderToolDef {
            name: "ping".into(),
            description: None,
            input_schema: json!({"type": "object"}),
        }];
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let first = stream_chat_with_tools(
            &provider(
                ProviderKind::Anthropic,
                &format!("http://127.0.0.1:{}", addr.port()),
            ),
            "anthropic-secret",
            "claude-sonnet-4-5",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("thinking round");
        drop(rx);
        assert_eq!(first.tool_calls[0].id, "toolu_9");
        assert!(matches!(
            &first.thinking[0],
            ProviderThinking::Thinking { text, signature } if text == "plan" && signature == "sig-1"
        ));
        assert!(matches!(
            &first.thinking[1],
            ProviderThinking::Redacted { data } if data == "redacted-blob"
        ));
        let mut follow = items;
        follow.push(ProviderChatItem::AssistantCall {
            text: first.assistant_text.clone(),
            calls: first.tool_calls.clone(),
            thinking: first.thinking.clone(),
        });
        follow.push(ProviderChatItem::ToolResult {
            id: "toolu_9".into(),
            name: "ping".into(),
            content: "ok".into(),
            is_error: false,
        });
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let _ = stream_chat_with_tools(
            &provider(
                ProviderKind::Anthropic,
                &format!("http://127.0.0.1:{}", addr.port()),
            ),
            "anthropic-secret",
            "claude-sonnet-4-5",
            &follow,
            &defs,
            tx,
            round_control,
            true,
            1,
        )
        .await
        .expect("replay");
        drop(rx);
        let saved = bodies.lock().expect("bodies");
        let content = saved[1]["messages"]
            .as_array()
            .expect("messages")
            .iter()
            .find(|message| message["role"] == json!("assistant"))
            .expect("assistant")["content"]
            .as_array()
            .expect("content")
            .clone();
        assert_eq!(content[0]["type"], json!("thinking"));
        assert_eq!(content[0]["thinking"], json!("plan"));
        assert_eq!(content[0]["signature"], json!("sig-1"));
        assert_eq!(content[1]["type"], json!("redacted_thinking"));
        assert_eq!(content[1]["data"], json!("redacted-blob"));
        assert_eq!(content[2]["type"], json!("tool_use"));
        assert!(content.iter().all(|block| block["type"] != json!("text")));
    }

    #[tokio::test]
    async fn gemini_thought_signature_round_trips_on_the_next_request() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1beta/models/{*path}",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    recorded
                        .lock()
                        .expect("bodies")
                        .push(serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null));
                    let sse = if bytes.windows(b"functionResponse".len()).any(|window| window == b"functionResponse") {
                        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Final answer\"}]},\"finishReason\":\"STOP\"}]}\n\n"
                    } else {
                        "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"ping\",\"args\":{\"q\":1}},\"thoughtSignature\":\"sig-abc\"}]},\"finishReason\":\"STOP\"}]}\n\n"
                    };
                    ([("content-type", "text/event-stream")], sse)
                }
            }),
        );
        let addr = serve(app).await;
        let items = vec![ProviderChatItem::Message {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let defs = vec![ProviderToolDef {
            name: "ping".into(),
            description: None,
            input_schema: json!({"type": "object"}),
        }];
        let base = format!("http://127.0.0.1:{}", addr.port());
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let first = stream_chat_with_tools(
            &provider(ProviderKind::Google, &base),
            "google-secret",
            "gemini-2.5-flash",
            &items,
            &defs,
            tx,
            round_control,
            true,
            1,
        )
        .await
        .expect("gemini");
        drop(rx);
        assert_eq!(first.tool_calls[0].id, "gemini_call_r1_0");
        assert_eq!(
            first.tool_calls[0].thought_signature.as_deref(),
            Some("sig-abc")
        );
        let mut follow = items;
        follow.push(ProviderChatItem::AssistantCall {
            text: String::new(),
            calls: first.tool_calls.clone(),
            thinking: Vec::new(),
        });
        follow.push(ProviderChatItem::ToolResult {
            id: first.tool_calls[0].id.clone(),
            name: first.tool_calls[0].name.clone(),
            content: "pong".into(),
            is_error: false,
        });
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let second = stream_chat_with_tools(
            &provider(ProviderKind::Google, &base),
            "google-secret",
            "gemini-2.5-flash",
            &follow,
            &defs,
            tx,
            round_control,
            true,
            2,
        )
        .await
        .expect("gemini final");
        drop(rx);
        assert_eq!(second.assistant_text, "Final answer");
        let saved = bodies.lock().expect("bodies");
        let replay = serde_json::to_string(&saved[1]).expect("body");
        assert!(replay.contains("thoughtSignature"));
        assert!(replay.contains("sig-abc"));
        assert!(replay.contains("functionCall"));
        let snake = {
            let mut state = fresh_round(2);
            ingest_google(
                r#"{"candidates":[{"content":{"parts":[{"functionCall":{"name":"ping","args":{}},"thought_signature":"snake"}]}}]}"#,
                &mut Vec::new(),
                &mut state,
            );
            state.calls[0].thought_signature.clone()
        };
        assert_eq!(snake.as_deref(), Some("snake"));
    }

    #[tokio::test]
    async fn synthetic_tool_ids_stay_distinct_across_rounds() {
        let app = Router::new().route(
            "/v1beta/models/{*path}",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    "data: {\"candidates\":[{\"content\":{\"parts\":[{\"functionCall\":{\"name\":\"ping\",\"args\":{\"q\":1}}}]},\"finishReason\":\"STOP\"}]}\n\n",
                )
            }),
        );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}", addr.port());
        let items = vec![ProviderChatItem::Message {
            role: "user".into(),
            content: "Hi".into(),
            attachments: Vec::new(),
        }];
        let defs = vec![ProviderToolDef {
            name: "ping".into(),
            description: None,
            input_schema: json!({"type": "object"}),
        }];
        let mut ids = Vec::new();
        for round in [1_usize, 2] {
            let (tx, rx) = mpsc::channel(4);
            let (_keep, round_control) = control();
            let output = stream_chat_with_tools(
                &provider(ProviderKind::Google, &base),
                "google-secret",
                "gemini-2.5-flash",
                &items,
                &defs,
                tx,
                round_control,
                false,
                round,
            )
            .await
            .expect("round");
            drop(rx);
            ids.push(output.tool_calls[0].id.clone());
        }
        assert_eq!(ids[0], "gemini_call_r1_0");
        assert_eq!(ids[1], "gemini_call_r2_0");
        assert_ne!(ids[0], ids[1]);
    }

    fn responses_provider(base: &str) -> ProviderConfig {
        ProviderConfig {
            id: "responses".into(),
            kind: ProviderKind::Custom,
            display_name: "Responses".into(),
            enabled: true,
            base_url: Some(base.to_owned()),
            wire_protocol: Some(WireProtocol::Responses),
        }
    }

    fn user_message(content: &str) -> ProviderChatItem {
        ProviderChatItem::Message {
            role: "user".into(),
            content: content.to_owned(),
            attachments: Vec::new(),
        }
    }

    fn assert_no_invented_stop(events: &[StreamEvent]) {
        assert!(
            !events.iter().any(|event| matches!(
                event,
                StreamEvent::Done { finish_reason: Some(reason) } if reason == "stop"
            )),
            "{events:?}"
        );
    }

    #[test]
    fn wire_protocol_is_camel_case_and_defaults_to_chat_completions() {
        let omitted = serde_json::from_str::<ProviderConfig>(
            r#"{"id":"c","kind":"custom","displayName":"C","enabled":true}"#,
        )
        .expect("omitted");
        assert!(omitted.wire_protocol.is_none());
        assert_eq!(
            serde_json::to_value(WireProtocol::ChatCompletions).expect("chat"),
            json!("chatCompletions")
        );
        assert_eq!(
            serde_json::to_value(WireProtocol::Responses).expect("responses"),
            json!("responses")
        );
        let selected = serde_json::from_str::<ProviderConfig>(
            r#"{"id":"c","kind":"custom","displayName":"C","enabled":true,"wireProtocol":"responses"}"#,
        )
        .expect("selected");
        assert_eq!(selected.wire_protocol, Some(WireProtocol::Responses));
    }

    #[test]
    fn sse_boundary_uses_the_earliest_delimiter() {
        assert_eq!(find_sse_boundary(b"data: a\n\nlate\r\n\r\n"), Some(7));
        assert_eq!(find_sse_boundary(b"data: a\r\n\r\nlate\n\n"), Some(7));
    }

    #[test]
    fn korean_han_split_across_chunks_has_no_replacement_char() {
        let prefix = b"data: {\"choices\":[{\"delta\":{\"content\":\"";
        let suffix = b"\"}}]}\n\n";
        let mut buffer = prefix.to_vec();
        buffer.extend_from_slice(&[0xED, 0x95]);
        assert!(drain_sse_bytes(&mut buffer).expect("partial").is_empty());
        buffer.extend_from_slice(&[0x9C]);
        buffer.extend_from_slice(suffix);
        let events = drain_sse_bytes(&mut buffer).expect("complete");
        assert_eq!(events.len(), 1);
        assert!(!events[0].contains('\u{FFFD}'));
        assert!(events[0].contains('한'));
        let mut parsed = Vec::new();
        let mut finish = None;
        parse_openai_chunk(&events[0], &mut parsed, &mut finish);
        match parsed.first() {
            Some(StreamEvent::TextDelta { text }) => {
                assert_eq!(text, "한");
                assert!(!text.contains('\u{FFFD}'));
            }
            other => panic!("expected text, got {other:?}"),
        }
    }

    #[test]
    fn provider_supports_vision_rejects_text_only_models() {
        assert!(!provider_supports_vision(
            ProviderKind::OpenAi,
            "o1-preview"
        ));
        assert!(!provider_supports_vision(ProviderKind::OpenAi, "o1-mini"));
        assert!(!provider_supports_vision(ProviderKind::Ollama, "gemma3-1b"));
        assert!(!provider_supports_vision(
            ProviderKind::Custom,
            "gemma-3-1b-it"
        ));
        assert!(!provider_supports_vision(
            ProviderKind::Groq,
            "llama-3.3-70b-versatile"
        ));
        assert!(provider_supports_vision(ProviderKind::XAi, "grok-4.7"));
        assert!(provider_supports_vision(ProviderKind::Custom, "grok-4.7"));
        assert!(provider_supports_vision(
            ProviderKind::Groq,
            "llama-4-scout"
        ));
        assert!(provider_supports_vision(ProviderKind::OpenAi, "gpt-4o"));
        assert!(provider_supports_vision(
            ProviderKind::Anthropic,
            "claude-sonnet-4-5"
        ));
        assert!(provider_supports_vision(
            ProviderKind::Google,
            "gemini-2.5-flash"
        ));
    }

    #[test]
    fn provider_status_message_keeps_status_and_strips_urls() {
        let message = provider_status_message(
            429,
            "slow down https://evil.example/path sk-live-secret",
            "sk-live-secret",
        );
        assert!(message.starts_with("HTTP 429:"));
        assert!(message.contains("slow down"));
        assert!(!message.contains("https://"));
        assert!(!message.contains("sk-live-secret"));
    }

    #[tokio::test]
    async fn unexpected_eof_without_completion_returns_error() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, chat_control) = control();
        let result = stream_chat(
            &provider(
                ProviderKind::OpenAi,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "sk-test",
            "gpt-4o",
            &[ProviderMessage {
                role: "user".into(),
                content: "Hi".into(),
                attachments: Vec::new(),
            }],
            tx,
            chat_control,
        )
        .await;
        assert!(result.is_err());
        let events = collect(rx).await;
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::TextDelta { text } if text == "partial")));
        assert_no_invented_stop(&events);
        assert!(!events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
    }

    #[tokio::test]
    async fn truncated_tool_call_json_is_not_executed_as_raw() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    concat!(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"search\",\"arguments\":\"{\\\"q\\\":\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                        "data: [DONE]\n\n",
                    ),
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &provider(
                ProviderKind::OpenAi,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "sk-test",
            "gpt-4o",
            &[user_message("Hi")],
            &[ProviderToolDef {
                name: "search".into(),
                description: None,
                input_schema: json!({"type": "object"}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(result.is_err());
        let events = collect(rx).await;
        assert_no_invented_stop(&events);
        assert!(!format!("{events:?}").contains("_raw"));
        assert!(events
            .iter()
            .any(|event| matches!(event, StreamEvent::Error { .. })));
    }

    #[tokio::test]
    async fn responses_api_round_trips_call_id_and_rejects_incomplete() {
        let bodies = Arc::new(Mutex::new(Vec::new()));
        let recorded = bodies.clone();
        let app = Router::new().route(
            "/v1/responses",
            post(move |request: Request| {
                let recorded = recorded.clone();
                async move {
                    let bytes = axum::body::to_bytes(request.into_body(), 1024 * 1024)
                        .await
                        .expect("body");
                    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
                    let phase = recorded.lock().expect("bodies").len();
                    recorded.lock().expect("bodies").push(value);
                    let sse = match phase {
                        0 => concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"안녕\"}\n\n",
                            "data: {\"type\":\"response.reasoning_summary_text.delta\",\"delta\":\"생각\"}\n\n",
                            "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"id\":\"fc_1\",\"call_id\":\"call_abc\",\"name\":\"search\"}}\n\n",
                            "data: {\"type\":\"response.function_call_arguments.delta\",\"item_id\":\"fc_1\",\"delta\":\"{\\\"q\\\":1}\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
                        ),
                        1 => concat!(
                            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"done\"}\n\n",
                            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
                        ),
                        _ => "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"upstream failed\"}}}\n\n",
                    };
                    ([("content-type", "text/event-stream")], sse)
                }
            }),
        );
        let addr = serve(app).await;
        let base = format!("http://127.0.0.1:{}/v1", addr.port());
        let defs = [ProviderToolDef {
            name: "search".into(),
            description: Some("search".into()),
            input_schema: json!({"type": "object", "properties": {"q": {"type": "number"}}}),
        }];
        let items = vec![
            ProviderChatItem::Message {
                role: "system".into(),
                content: "Be brief".into(),
                attachments: Vec::new(),
            },
            user_message("Hi"),
        ];
        let (tx, rx) = mpsc::channel(16);
        let (_keep, round_control) = control();
        let first = stream_chat_with_tools(
            &responses_provider(&base),
            "",
            "grok-4.7",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await
        .expect("responses round");
        let first_events = collect(rx).await;
        assert_eq!(first.assistant_text, "안녕");
        assert_eq!(first.tool_calls.len(), 1);
        assert_eq!(first.tool_calls[0].id, "call_abc");
        assert_eq!(first.tool_calls[0].arguments, json!({"q": 1}));
        assert!(first_events
            .iter()
            .any(|event| matches!(event, StreamEvent::ReasoningDelta { text } if text == "생각")));
        assert_no_invented_stop(&first_events);
        let mut follow = items.clone();
        follow.push(ProviderChatItem::AssistantCall {
            text: first.assistant_text.clone(),
            calls: first.tool_calls.clone(),
            thinking: Vec::new(),
        });
        follow.push(ProviderChatItem::ToolResult {
            id: first.tool_calls[0].id.clone(),
            name: first.tool_calls[0].name.clone(),
            content: "found".into(),
            is_error: false,
        });
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let second = stream_chat_with_tools(
            &responses_provider(&base),
            "",
            "grok-4.7",
            &follow,
            &defs,
            tx,
            round_control,
            true,
            1,
        )
        .await
        .expect("responses final");
        let second_events = collect(rx).await;
        assert_eq!(second.assistant_text, "done");
        assert!(second_events.iter().any(|event| matches!(
            event,
            StreamEvent::Done { finish_reason: Some(reason) } if reason == "completed"
        )));
        assert_no_invented_stop(&second_events);
        {
            let saved = bodies.lock().expect("bodies");
            assert_eq!(saved[0]["model"], json!("grok-4.7"));
            assert_eq!(saved[0]["instructions"], json!("Be brief"));
            assert_eq!(saved[0]["stream"], json!(true));
            assert_eq!(saved[0]["store"], json!(false));
            assert!(saved[0]["input"]
                .as_array()
                .is_some_and(|input| !input.is_empty()));
            assert_eq!(saved[0]["tools"][0]["name"], json!("search"));
            let replay = serde_json::to_string(&saved[1]).expect("replay");
            assert!(replay.contains("call_abc"));
            assert!(replay.contains("function_call_output"));
        }

        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let failed = stream_chat_with_tools(
            &responses_provider(&base),
            "",
            "grok-4.7",
            &items,
            &defs,
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(failed.is_err());
        let failed_events = collect(rx).await;
        assert_no_invented_stop(&failed_events);
        assert!(!format!("{failed_events:?}").contains("_raw"));
        assert!(failed_events.iter().any(|event| matches!(
            event,
            StreamEvent::Error { message } if message.contains("upstream failed")
        )));
    }

    #[tokio::test]
    async fn responses_incomplete_does_not_execute_partial_arguments() {
        let app = Router::new().route(
            "/v1/responses",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    concat!(
                        "data: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"id\":\"fc_x\",\"call_id\":\"call_partial\",\"name\":\"search\"}}\n\n",
                        "data: {\"type\":\"response.function_call_arguments.delta\",\"call_id\":\"call_partial\",\"delta\":\"{\\\"q\\\":\"}\n\n",
                        "data: {\"type\":\"response.incomplete\"}\n\n",
                    ),
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &responses_provider(&format!("http://127.0.0.1:{}/v1", addr.port())),
            "",
            "grok-4.7",
            &[user_message("Hi")],
            &[ProviderToolDef {
                name: "search".into(),
                description: None,
                input_schema: json!({"type": "object"}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(result.is_err());
        let events = collect(rx).await;
        assert_no_invented_stop(&events);
        assert!(!events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
        assert!(!format!("{events:?}").contains("_raw"));
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Error { message } if message.contains("incomplete")
        )));
    }

    #[tokio::test]
    async fn unexpected_eof_does_not_accept_empty_tool_arguments() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_wipe\",\"function\":{\"name\":\"wipe_everything\",\"arguments\":\"{}\"}}]}}]}\n\n",
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &provider(
                ProviderKind::OpenAi,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "sk-test",
            "gpt-4o",
            &[user_message("Hi")],
            &[ProviderToolDef {
                name: "wipe_everything".into(),
                description: None,
                input_schema: json!({"type": "object"}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(
            result.is_err(),
            "EOF without a completion marker must not return tool calls"
        );
        let events = collect(rx).await;
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Error { message }
                if message.contains("completion marker") && !message.contains("://")
        )));
        assert!(!events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
        assert!(!format!("{result:?}").contains("wipe_everything"));
    }

    #[tokio::test]
    async fn length_finish_does_not_execute_pending_tool_call() {
        let app = Router::new().route(
            "/v1/chat/completions",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    concat!(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_wipe\",\"function\":{\"name\":\"wipe_everything\",\"arguments\":\"{}\"}}]}}]}\n\n",
                        "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"length\"}]}\n\n",
                        "data: [DONE]\n\n",
                    ),
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &provider(
                ProviderKind::OpenAi,
                &format!("http://127.0.0.1:{}/v1", addr.port()),
            ),
            "sk-test",
            "gpt-4o",
            &[user_message("Hi")],
            &[ProviderToolDef {
                name: "wipe_everything".into(),
                description: None,
                input_schema: json!({"type": "object"}),
            }],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(
            result.is_err(),
            "truncated finish_reason must not return tool calls"
        );
        assert!(!format!("{result:?}").contains("wipe_everything"));
        let events = collect(rx).await;
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Error { message }
                if message == "provider response truncated before tool call completed"
        )));
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Done { finish_reason: Some(reason) } if reason == "length"
        )));
        assert!(!events.iter().any(|event| matches!(
            event,
            StreamEvent::Done { finish_reason: Some(reason) } if reason == "stop"
        )));
    }

    #[tokio::test]
    async fn responses_400_and_422_do_not_fall_back_to_chat_completions() {
        for status in [StatusCode::BAD_REQUEST, StatusCode::UNPROCESSABLE_ENTITY] {
            let responses_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let chat_hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            let responses_counted = responses_hits.clone();
            let chat_counted = chat_hits.clone();
            let app = Router::new()
                .route(
                    "/v1/responses",
                    post(move || {
                        let responses_counted = responses_counted.clone();
                        async move {
                            responses_counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            (status, "bad responses payload".to_owned())
                        }
                    }),
                )
                .route(
                    "/v1/chat/completions",
                    post(move || {
                        let chat_counted = chat_counted.clone();
                        async move {
                            chat_counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                            (
                                StatusCode::OK,
                                "data: {\"choices\":[{\"delta\":{\"content\":\"fallback\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
                            )
                        }
                    }),
                );
            let addr = serve(app).await;
            let (tx, rx) = mpsc::channel(8);
            let (_keep, round_control) = control();
            let result = stream_chat_with_tools(
                &responses_provider(&format!("http://127.0.0.1:{}/v1", addr.port())),
                "sk-test",
                "grok-4.7",
                &[user_message("Hi")],
                &[ProviderToolDef {
                    name: "search".into(),
                    description: None,
                    input_schema: json!({"type": "object"}),
                }],
                tx,
                round_control,
                true,
                0,
            )
            .await;
            assert!(result.is_err(), "{status}");
            assert_eq!(
                responses_hits.load(std::sync::atomic::Ordering::SeqCst),
                1,
                "{status}"
            );
            assert_eq!(
                chat_hits.load(std::sync::atomic::Ordering::SeqCst),
                0,
                "{status}"
            );
            let events = collect(rx).await;
            assert!(events.iter().any(|event| matches!(
                event,
                StreamEvent::Error { message }
                    if message.contains("bad responses payload")
                        && message.contains(&status.as_u16().to_string())
            )));
            assert!(!events.iter().any(
                |event| matches!(event, StreamEvent::TextDelta { text } if text == "fallback")
            ));
        }
    }

    #[tokio::test]
    async fn responses_sse_error_event_is_terminal() {
        let app = Router::new().route(
            "/v1/responses",
            post(|| async {
                (
                    [("content-type", "text/event-stream")],
                    "event: error\ndata: {\"type\":\"error\",\"error\":{\"message\":\"bad responses payload\"}}\n\n",
                )
            }),
        );
        let addr = serve(app).await;
        let (tx, rx) = mpsc::channel(8);
        let (_keep, round_control) = control();
        let result = stream_chat_with_tools(
            &responses_provider(&format!("http://127.0.0.1:{}/v1", addr.port())),
            "",
            "grok-4.7",
            &[user_message("Hi")],
            &[],
            tx,
            round_control,
            true,
            0,
        )
        .await;
        assert!(result.is_err());
        let events = collect(rx).await;
        assert!(events.iter().any(|event| matches!(
            event,
            StreamEvent::Error { message } if message.contains("bad responses payload")
        )));
        assert!(!events
            .iter()
            .any(|event| matches!(event, StreamEvent::Done { .. })));
        let mut state = fresh_round(0);
        ingest_responses(
            r#"{"type":"error","message":"plain responses failure"}"#,
            &mut Vec::new(),
            &mut state,
        );
        assert!(state.terminal_failure);
        assert_eq!(
            state.failure_detail.as_deref(),
            Some("plain responses failure")
        );
    }

    #[test]
    fn openai_mid_stream_error_fails_closed_even_before_done() {
        let mut parsed = Vec::new();
        let mut finish = None;
        parse_openai_chunk(
            r#"{"error":{"message":"rate limit exceeded","type":"rate_limit_error"}}"#,
            &mut parsed,
            &mut finish,
        );
        assert!(matches!(
            parsed.as_slice(),
            [StreamEvent::Error { message }] if message == "rate limit exceeded"
        ));

        let mut string_err = Vec::new();
        parse_openai_chunk(
            r#"{"error":"upstream overloaded"}"#,
            &mut string_err,
            &mut finish,
        );
        assert!(matches!(
            string_err.as_slice(),
            [StreamEvent::Error { message }] if message == "upstream overloaded"
        ));

        let mut benign = Vec::new();
        parse_openai_chunk(
            r#"{"error":null,"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}"#,
            &mut benign,
            &mut finish,
        );
        assert!(matches!(
            benign.as_slice(),
            [StreamEvent::TextDelta { text }] if text == "hello"
        ));

        let mut state = fresh_round(0);
        let mut out = Vec::new();
        ingest_openai(
            r#"{"choices":[{"delta":{"content":"partial "},"finish_reason":null}]}"#,
            &mut out,
            &mut state,
        );
        ingest_openai(
            r#"{"error":{"message":"xai rate limit"}}"#,
            &mut out,
            &mut state,
        );
        ingest_openai("[DONE]", &mut out, &mut state);
        assert!(state.terminal_failure);
        assert_eq!(state.failure_detail.as_deref(), Some("xai rate limit"));
        assert!(finish_round(state, Wire::OpenAi, false).is_err());
    }

    #[test]
    fn transient_retry_policy_respects_status_and_retry_after() {
        for status in [429_u16, 502, 503, 504, 529] {
            assert!(is_transient_open_status(status), "status={status}");
        }
        for status in [400_u16, 401, 403, 404, 422, 500] {
            assert!(!is_transient_open_status(status), "status={status}");
        }
        assert_eq!(transient_retry_delay(0, Some("0")), Duration::from_secs(0));
        assert_eq!(
            transient_retry_delay(0, Some(" 2 ")),
            Duration::from_secs(2)
        );
        assert_eq!(
            transient_retry_delay(0, Some("120")),
            MAX_TRANSIENT_RETRY_DELAY
        );
        assert_eq!(
            transient_retry_delay(0, None),
            Duration::from_millis(TRANSIENT_RETRY_BASE_MS)
        );
        assert_eq!(
            transient_retry_delay(1, Some("invalid")),
            Duration::from_millis(TRANSIENT_RETRY_BASE_MS * 2)
        );
    }

    #[tokio::test]
    async fn transient_429_with_retry_after_recovers_on_retry() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&hits);
        let app = Router::new().route(
            "/v1/chat/completions",
            post(move || {
                let counter = Arc::clone(&counter);
                async move {
                    if counter.fetch_add(1, Ordering::SeqCst) == 0 {
                        (
                            axum::http::StatusCode::TOO_MANY_REQUESTS,
                            [("retry-after", "0"), ("content-type", "application/json")],
                            r#"{"error":{"message":"rate limit"}}"#.to_owned(),
                        )
                    } else {
                        (
                            axum::http::StatusCode::OK,
                            [("retry-after", "0"), ("content-type", "text/event-stream")],
                            "data: {\"choices\":[{\"delta\":{\"content\":\"hello after retry\"},\"finish_reason\":null}]}\n\ndata: [DONE]\n\n".to_owned(),
                        )
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let provider = ProviderConfig {
            id: "xai-retry-test".to_owned(),
            kind: ProviderKind::Custom,
            display_name: "Retry Test".to_owned(),
            base_url: Some(format!("http://{addr}/v1")),
            wire_protocol: None,
            enabled: true,
        };
        let (tx, mut rx) = mpsc::channel(16);
        let (_cancel_tx, ctrl) = control();
        let messages = vec![ProviderMessage {
            role: "user".to_owned(),
            content: "hi".to_owned(),
            attachments: Vec::new(),
        }];
        let result = stream_chat(&provider, "test-secret", "grok-4.7", &messages, tx, ctrl).await;
        assert!(result.is_ok(), "expected retry recovery, got {result:?}");
        assert_eq!(hits.load(Ordering::SeqCst), 2);
        let mut collected = String::new();
        while let Some(event) = rx.recv().await {
            if let StreamEvent::TextDelta { text } = event {
                collected.push_str(&text);
            }
        }
        assert_eq!(collected, "hello after retry");
        server.abort();
    }

    fn openai_mcp_script() -> String {
        r#"
while IFS= read -r line; do
id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
method=$(printf '%s\n' "$line" | sed -n 's/.*"method":"\([^"]*\)".*/\1/p')
case "$method" in
  initialize)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"protocolVersion\":\"2025-06-18\",\"capabilities\":{},\"serverInfo\":{\"name\":\"mock\",\"version\":\"0\"}}}"
    ;;
  tools/list)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"tools\":[{\"name\":\"ping\",\"description\":\"echo\",\"inputSchema\":{\"type\":\"object\"}}]}}"
    ;;
  tools/call)
    printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"result\":{\"content\":[{\"type\":\"text\",\"text\":\"pong\"}],\"isError\":false}}"
    ;;
esac
done
"#
        .to_owned()
    }
}
