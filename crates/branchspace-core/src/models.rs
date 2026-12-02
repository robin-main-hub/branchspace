use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::error::CoreErrorPayload;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum NodeType {
    Chat,
    Image,
    Document,
    Note,
    Webpage,
    MediaPost,
    Sketch,
    Group,
    Deck,
    Page,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ChatMode {
    Agent,
    Chat,
    Image,
    Orchestrator,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ReasoningEffort {
    Low,
    Medium,
    High,
    Max,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ContextMode {
    Smart,
    Isolated,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum EdgeStyle {
    Default,
    Straight,
    Step,
    Smoothstep,
    Simplebezier,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ViewMode {
    Canvas,
    Linear,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ThemeMode {
    System,
    Light,
    Dark,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ApprovalDecision {
    Accept,
    AcceptForSession,
    Decline,
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum GesturePreset {
    Trackpad,
    Mouse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum MessageRole {
    User,
    Assistant,
    System,
    Tool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ToolStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum NoteSize {
    Portrait,
    Letter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum MediaPostPlatform {
    Youtube,
    Tiktok,
    Instagram,
    Facebook,
    X,
    Linkedin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum ProviderKind {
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
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum McpTransport {
    Stdio,
    Http,
    Sse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum CliAgentKind {
    ClaudeCode,
    Codex,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum EditPreset {
    Refine,
    Shorten,
    Polish,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct FileGrantId(pub String);

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct NodePosition {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct NodeStyle {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct Viewport {
    pub x: f64,
    pub y: f64,
    pub zoom: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ToolInvocationView {
    pub tool_call_id: String,
    pub tool_name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    pub input: serde_json::Value,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<serde_json::Value>,
    pub status: ToolStatus,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_sha256: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum MessagePart {
    Text {
        text: String,
    },
    Reasoning {
        text: String,
    },
    Image {
        storage_name: String,
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        alt: Option<String>,
    },
    Tool {
        invocation: ToolInvocationView,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ChatMessage {
    pub id: String,
    pub role: MessageRole,
    pub parts: Vec<MessagePart>,
    #[ts(type = "number")]
    pub created_at: i64,
    pub is_streaming: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ImageGenState {
    pub prompt: String,
    pub aspect_ratio: String,
    pub status: ToolStatus,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct DocumentMeta {
    pub display_name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extension: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_name: Option<String>,
    #[ts(type = "number")]
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub byte_len: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SpreadsheetPreview {
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SketchPoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SketchStroke {
    pub points: Vec<SketchPoint>,
    pub color: String,
    pub width: f64,
    pub eraser: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ChatNodeData {
    pub chat_mode: ChatMode,
    pub context_mode: ContextMode,
    pub messages: Vec<ChatMessage>,
    pub is_streaming: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_from_message_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior_mode: Option<ChatMode>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_switched: Option<bool>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_grant: Option<FileGrantId>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ImageNodeData {
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_name: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<ImageGenState>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct DocumentNodeData {
    pub meta: DocumentMeta,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spreadsheet: Option<SpreadsheetPreview>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct NoteNodeData {
    pub markdown: String,
    pub size: NoteSize,
    pub version: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct WebpageNodeData {
    pub url: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub markdown: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum TranscriptStatus {
    Ready,
    Unavailable,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct MediaPostNodeData {
    pub platform: MediaPostPlatform,
    pub url: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_storage_name: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_status: Option<TranscriptStatus>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_language: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_error: Option<String>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SketchNodeData {
    pub strokes: Vec<SketchStroke>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub storage_name: Option<String>,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct GroupNodeData {
    pub title: String,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct DeckNodeData {
    pub title: String,
    pub member_order: Vec<String>,
    pub expanded: bool,
    #[serde(flatten)]
    #[ts(skip)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct PageNodeData {
    pub page_id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub font_size: Option<f64>,
}

pub const DEFAULT_NODE_FONT_SIZE: f64 = 13.0;
pub const MIN_NODE_FONT_SIZE: f64 = 10.0;
pub const MAX_NODE_FONT_SIZE: f64 = 20.0;

pub fn clamp_node_font_size(value: f64) -> f64 {
    value.clamp(MIN_NODE_FONT_SIZE, MAX_NODE_FONT_SIZE)
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum NodeData {
    Chat(ChatNodeData),
    Image(ImageNodeData),
    Document(DocumentNodeData),
    Note(NoteNodeData),
    Webpage(WebpageNodeData),
    MediaPost(MediaPostNodeData),
    Sketch(SketchNodeData),
    Group(GroupNodeData),
    Deck(DeckNodeData),
    Page(PageNodeData),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct BoardNode {
    pub id: String,
    #[serde(rename = "type")]
    pub node_type: NodeType,
    pub position: NodePosition,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<NodeStyle>,
    pub data: NodeData,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct BoardEdge {
    pub id: String,
    pub source: String,
    pub target: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_handle: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_handle: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct BoardDocument {
    pub id: String,
    pub name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub revision: u32,
    pub view_mode: ViewMode,
    pub last_viewport: Viewport,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_active_node_id: Option<String>,
    #[ts(type = "number")]
    pub created_at: i64,
    #[ts(type = "number")]
    pub updated_at: i64,
    pub nodes: Vec<BoardNode>,
    pub edges: Vec<BoardEdge>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum HistoryEvent {
    Baseline {
        document: BoardDocument,
    },
    NodeAdd {
        node: BoardNode,
    },
    NodeRemove {
        node_id: String,
    },
    NodeMove {
        node_id: String,
        position: NodePosition,
    },
    NodeResize {
        node_id: String,
        width: f64,
        height: f64,
    },
    NodeUpdate {
        node_id: String,
        data: NodeData,
    },
    MessageAdd {
        node_id: String,
        message: ChatMessage,
    },
    MessageUpdate {
        node_id: String,
        message: ChatMessage,
    },
    MessageRemove {
        node_id: String,
        message_id: String,
    },
    EdgeAdd {
        edge: BoardEdge,
    },
    EdgeRemove {
        edge_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct HistoryEntry {
    pub v: u32,
    #[ts(type = "number")]
    pub t: i64,
    pub event: HistoryEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct NavigationSettings {
    pub gesture_preset: GesturePreset,
    pub pinch_zoom_sensitivity: u8,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ProviderConfig {
    pub id: String,
    pub kind: ProviderKind,
    pub display_name: String,
    pub enabled: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_protocol: Option<WireProtocol>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum WireProtocol {
    ChatCompletions,
    Responses,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ProviderSummary {
    pub id: String,
    pub kind: ProviderKind,
    pub display_name: String,
    pub enabled: bool,
    pub has_credential: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ModelConfig {
    pub provider_id: String,
    pub model_id: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct PersonaPrompt {
    pub id: String,
    pub name: String,
    pub prompt: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub transport: McpTransport,
    pub enabled: bool,
    pub args: Vec<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct LocalSkillInfo {
    pub name: String,
    pub source: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct CliAgentStatus {
    pub agent: CliAgentKind,
    pub installed: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub authenticated: bool,
    #[ts(optional = nullable)]
    #[serde(
        rename = "accountLabel",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub account_label: Option<String>,
    #[ts(optional = nullable)]
    #[serde(
        rename = "binaryPath",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub binary_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "../../src/lib/bindings.ts")]
pub enum ClaudePermissionMode {
    #[default]
    Default,
    AcceptEdits,
    Plan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = "../../src/lib/bindings.ts")]
pub enum CodexApprovalPolicy {
    #[default]
    OnRequest,
    Untrusted,
    Never,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
#[ts(export_to = "../../src/lib/bindings.ts")]
pub enum CodexSandboxMode {
    #[default]
    WorkspaceWrite,
    ReadOnly,
    DangerFullAccess,
}

pub const DEFAULT_CLAUDE_MAX_TURNS: u32 = 100;
pub const MIN_CLAUDE_MAX_TURNS: u32 = 0;
pub const MAX_CLAUDE_MAX_TURNS: u32 = 10_000;

fn default_claude_max_turns() -> u32 {
    DEFAULT_CLAUDE_MAX_TURNS
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "../../src/lib/bindings.ts")]
pub struct ClaudeCodeOptions {
    #[serde(default)]
    pub permission_mode: ClaudePermissionMode,
    #[serde(default = "default_claude_max_turns")]
    pub max_turns: u32,
    #[serde(default)]
    pub cli_path: Option<String>,
}

impl Default for ClaudeCodeOptions {
    fn default() -> Self {
        Self {
            permission_mode: ClaudePermissionMode::default(),
            max_turns: DEFAULT_CLAUDE_MAX_TURNS,
            cli_path: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export_to = "../../src/lib/bindings.ts")]
#[derive(Default)]
pub struct CodexOptions {
    #[serde(default)]
    pub approval_policy: CodexApprovalPolicy,
    #[serde(default)]
    pub sandbox_mode: CodexSandboxMode,
    #[serde(default)]
    pub cli_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct AppConfig {
    pub theme: ThemeMode,
    pub navigation: NavigationSettings,
    pub edge_style: EdgeStyle,
    pub ui_sounds: bool,
    pub record_history: bool,
    pub global_shortcut: String,
    pub providers: Vec<ProviderConfig>,
    pub provider_summaries: Vec<ProviderSummary>,
    pub personas: Vec<PersonaPrompt>,
    pub mcp_servers: Vec<McpServerConfig>,
    pub skills: Vec<LocalSkillInfo>,
    pub cli_agents: Vec<CliAgentStatus>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_chat_model: Option<ModelConfig>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_title_model: Option<ModelConfig>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_orchestrator_model: Option<ModelConfig>,
    #[ts(optional = nullable)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claude_code_options: Option<ClaudeCodeOptions>,
    #[ts(optional = nullable)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_options: Option<CodexOptions>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum StreamEvent {
    AttachmentSkipped {
        label: String,
        reason: String,
    },
    TextDelta {
        text: String,
    },
    ReasoningDelta {
        text: String,
    },
    ToolCallStart {
        tool_call_id: String,
        tool_name: String,
        input: serde_json::Value,
    },
    ToolCallResult {
        tool_call_id: String,
        output: serde_json::Value,
    },
    ApprovalRequest {
        approval: ToolApprovalRequest,
    },
    ModeSwitch {
        prior_mode: ChatMode,
        mode: ChatMode,
    },
    ImageGenerated {
        node_id: String,
        storage_name: String,
    },
    Usage {
        #[ts(type = "number")]
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        input_tokens: Option<u64>,
        #[ts(type = "number")]
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_tokens: Option<u64>,
    },
    Error {
        message: String,
    },
    Done {
        #[ts(optional)]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        finish_reason: Option<String>,
    },
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ChatToolHints {
    #[serde(default)]
    pub web_search: bool,
    #[serde(default)]
    pub image_gen: bool,
    #[serde(default)]
    pub code_exec: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ChatStreamRequest {
    pub board_id: String,
    pub node_id: String,
    pub text: String,
    pub model: ModelConfig,
    pub chat_mode: ChatMode,
    pub context_mode: ContextMode,
    pub base_revision: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<ReasoningEffort>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub persona_id: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subagent_depth: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_hints: Option<ChatToolHints>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ContextPlan {
    pub target_node_id: String,
    pub ordered_node_ids: Vec<String>,
    pub mention_node_ids: Vec<String>,
    pub isolated: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch_from_message_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct EditTextAiRequest {
    pub board_id: String,
    pub node_id: String,
    pub instruction: String,
    pub selection: String,
    pub base_revision: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<EditPreset>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct GenerateImageRequest {
    pub board_id: String,
    pub node_id: String,
    pub prompt: String,
    pub aspect_ratio: String,
    pub model: ModelConfig,
    pub base_revision: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ToolApprovalRequest {
    pub approval_id: String,
    pub turn_id: String,
    pub server_id: String,
    pub tool_name: String,
    pub input: serde_json::Value,
    pub input_sha256: String,
    #[ts(type = "number")]
    pub byte_len: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum BridgeRequest {
    BoardWrite {
        request_id: String,
        board_id: String,
        base_revision: u32,
        document: BoardDocument,
    },
    NoteEdit {
        request_id: String,
        board_id: String,
        node_id: String,
        markdown: String,
        base_revision: u32,
    },
    ModeSwitch {
        request_id: String,
        board_id: String,
        node_id: String,
        mode: ChatMode,
    },
    Subagent {
        request_id: String,
        board_id: String,
        parent_node_id: String,
        prompt: String,
        depth: u32,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct BridgeResult {
    pub request_id: String,
    pub ok: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revision: Option<u32>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<CoreErrorPayload>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum SyncMode {
    Off,
    Relay,
    Folder,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SyncConfig {
    pub mode: SyncMode,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_url: Option<String>,
    pub device_id: String,
    pub device_name: String,
    pub auto_sync: bool,
    pub has_relay_token: bool,
    pub has_folder_target: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_display_name: Option<String>,
    pub synced_board_ids: Vec<String>,
    pub synced_folders: Vec<String>,
    pub local_relay_port: u16,
    pub local_relay_lan: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct LocalRelayStatus {
    pub running: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bind_addr: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_url: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tailscale_url: Option<String>,
    pub has_token: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub enum SyncConnectionState {
    Off,
    Idle,
    Syncing,
    Live,
    Conflict,
    Offline,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SyncStatusSnapshot {
    pub state: SyncConnectionState,
    pub mode: SyncMode,
    #[ts(type = "number")]
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_synced_at: Option<i64>,
    pub pending_uploads: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    pub local_relay: LocalRelayStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct RemoteBoardEntry {
    pub id: String,
    pub name: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder: Option<String>,
    pub remote_revision: u32,
    #[ts(type = "number")]
    pub updated_at: i64,
    pub updated_by_device: String,
    pub content_sha256: String,
    pub asset_count: u32,
    pub local_present: bool,
    pub local_synced: bool,
    pub in_sync: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct RemoteSyncList {
    pub boards: Vec<RemoteBoardEntry>,
    pub folders: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SyncResult {
    pub board_id: String,
    pub action: String,
    pub local_revision: u32,
    pub remote_revision: u32,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_board_id: Option<String>,
    pub uploaded_blobs: u32,
    pub downloaded_blobs: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ShareChoices {
    pub title: String,
    pub include_deleted_nodes: bool,
    pub fold_long_messages: bool,
    pub allow_remix: bool,
    pub hidden_node_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, Default)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ShareAssetAudit {
    pub total_images: u32,
    pub ready_images: u32,
    pub skipped_images: u32,
    pub redacted_secrets: u32,
    pub stripped_paths: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SharePrepared {
    pub board_id: String,
    pub default_title: String,
    pub node_count: u32,
    pub step_count: u32,
    pub audit: ShareAssetAudit,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_slug: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_share_url: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub existing_remix_url: Option<String>,
    pub choices: ShareChoices,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct SharePublished {
    pub board_id: String,
    pub slug: String,
    pub share_url: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remix_url: Option<String>,
    #[ts(type = "number")]
    pub published_at: i64,
    pub title: String,
    pub allow_remix: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ShareStatus {
    pub board_id: String,
    pub published: bool,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slug: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_url: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remix_url: Option<String>,
    #[ts(type = "number")]
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<i64>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub allow_remix: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export, export_to = "../../src/lib/bindings.ts")]
pub struct ShareExportResult {
    pub file_name: String,
    #[ts(type = "number")]
    pub byte_len: usize,
    pub audit: ShareAssetAudit,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::CoreError;

    #[test]
    fn export_bindings() {
        let cfg = ts_rs::Config::from_env().with_out_dir(env!("CARGO_MANIFEST_DIR"));
        macro_rules! export_type {
            ($($ty:ty),+ $(,)?) => {
                $(<$ty as ts_rs::TS>::export_all(&cfg).expect("export bindings");)+
            };
        }
        export_type!(
            CoreError,
            CoreErrorPayload,
            NodeType,
            ChatMode,
            ReasoningEffort,
            ContextMode,
            EdgeStyle,
            ViewMode,
            ThemeMode,
            ApprovalDecision,
            GesturePreset,
            MessageRole,
            ToolStatus,
            NoteSize,
            MediaPostPlatform,
            ProviderKind,
            McpTransport,
            CliAgentKind,
            EditPreset,
            FileGrantId,
            NodePosition,
            NodeStyle,
            Viewport,
            ToolInvocationView,
            MessagePart,
            ChatMessage,
            ImageGenState,
            DocumentMeta,
            SpreadsheetPreview,
            SketchPoint,
            SketchStroke,
            ChatNodeData,
            ImageNodeData,
            DocumentNodeData,
            NoteNodeData,
            WebpageNodeData,
            MediaPostNodeData,
            SketchNodeData,
            GroupNodeData,
            DeckNodeData,
            PageNodeData,
            NodeData,
            BoardNode,
            BoardEdge,
            BoardDocument,
            HistoryEvent,
            HistoryEntry,
            NavigationSettings,
            ProviderConfig,
            WireProtocol,
            ProviderSummary,
            ModelConfig,
            PersonaPrompt,
            McpServerConfig,
            LocalSkillInfo,
            CliAgentStatus,
            ClaudePermissionMode,
            ClaudeCodeOptions,
            CodexApprovalPolicy,
            CodexSandboxMode,
            CodexOptions,
            AppConfig,
            StreamEvent,
            ChatToolHints,
            ChatStreamRequest,
            ContextPlan,
            EditTextAiRequest,
            GenerateImageRequest,
            ToolApprovalRequest,
            BridgeRequest,
            BridgeResult,
            SyncMode,
            SyncConfig,
            LocalRelayStatus,
            SyncConnectionState,
            SyncStatusSnapshot,
            RemoteBoardEntry,
            RemoteSyncList,
            SyncResult,
            ShareChoices,
            ShareAssetAudit,
            SharePrepared,
            SharePublished,
            ShareStatus,
            ShareExportResult,
        );
    }

    #[test]
    fn chat_tool_hints_deserialize_omitted_and_partial() {
        let omitted = serde_json::from_str::<ChatToolHints>("{}").expect("empty");
        assert_eq!(omitted, ChatToolHints::default());
        let partial =
            serde_json::from_str::<ChatToolHints>(r#"{"webSearch":true}"#).expect("partial");
        assert!(partial.web_search);
        assert!(!partial.image_gen);
        assert!(!partial.code_exec);
        let raw = r#"{
            "boardId":"b",
            "nodeId":"n",
            "text":"hi",
            "model":{"providerId":"openai","modelId":"gpt"},
            "chatMode":"chat",
            "contextMode":"smart",
            "baseRevision":1
        }"#;
        let request = serde_json::from_str::<ChatStreamRequest>(raw).expect("request");
        assert!(request.tool_hints.is_none());
        let with_hints = serde_json::from_str::<ChatStreamRequest>(
            r#"{
                "boardId":"b",
                "nodeId":"n",
                "text":"hi",
                "model":{"providerId":"openai","modelId":"gpt"},
                "chatMode":"chat",
                "contextMode":"smart",
                "baseRevision":1,
                "toolHints":{"imageGen":true,"codeExec":true}
            }"#,
        )
        .expect("hints");
        let hints = with_hints.tool_hints.expect("present");
        assert!(!hints.web_search);
        assert!(hints.image_gen);
        assert!(hints.code_exec);
    }

    fn note_node(id: &str, markdown: &str) -> BoardNode {
        BoardNode {
            id: id.to_owned(),
            node_type: NodeType::Note,
            position: NodePosition { x: 1.0, y: 2.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Note(NoteNodeData {
                font_size: None,
                markdown: markdown.to_owned(),
                size: NoteSize::Portrait,
                version: 1,
                extra: serde_json::Map::new(),
            }),
        }
    }

    fn edge(label: Option<&str>) -> BoardEdge {
        BoardEdge {
            id: "e1".to_owned(),
            source: "n1".to_owned(),
            target: "n2".to_owned(),
            source_handle: None,
            target_handle: None,
            label: label.map(str::to_owned),
        }
    }

    #[test]
    fn page_node_and_edge_label_round_trip() {
        let node = BoardNode {
            id: "page1".to_owned(),
            node_type: NodeType::Page,
            position: NodePosition { x: 4.0, y: 5.0 },
            width: None,
            height: None,
            parent_id: None,
            style: None,
            data: NodeData::Page(PageNodeData {
                font_size: None,
                page_id: "doc-1".to_owned(),
                title: Some("Spec".to_owned()),
            }),
        };
        let raw = serde_json::to_string(&node).expect("serialize page");
        assert!(raw.contains("\"type\":\"page\""));
        assert!(raw.contains("\"kind\":\"page\""));
        assert!(raw.contains("\"pageId\":\"doc-1\""));
        assert!(raw.contains("\"title\":\"Spec\""));
        let decoded: BoardNode = serde_json::from_str(&raw).expect("deserialize page");
        assert_eq!(decoded, node);

        let untitled = PageNodeData {
            font_size: None,
            page_id: "doc-2".to_owned(),
            title: None,
        };
        let untitled_raw = serde_json::to_string(&untitled).expect("serialize untitled");
        assert!(!untitled_raw.contains("title"));
        let untitled_back: PageNodeData =
            serde_json::from_str(&untitled_raw).expect("deserialize untitled");
        assert_eq!(untitled_back, untitled);

        let labeled = edge(Some("depends"));
        let labeled_raw = serde_json::to_string(&labeled).expect("serialize label");
        assert!(labeled_raw.contains("\"label\":\"depends\""));
        let labeled_back: BoardEdge =
            serde_json::from_str(&labeled_raw).expect("deserialize label");
        assert_eq!(labeled_back, labeled);

        let unlabeled = edge(None);
        let unlabeled_raw = serde_json::to_string(&unlabeled).expect("serialize unlabeled");
        assert!(!unlabeled_raw.contains("label"));
        let unlabeled_back: BoardEdge =
            serde_json::from_str(&unlabeled_raw).expect("deserialize unlabeled");
        assert_eq!(unlabeled_back.label, None);
        let legacy = r#"{"id":"e1","source":"n1","target":"n2"}"#;
        let legacy_back: BoardEdge = serde_json::from_str(legacy).expect("legacy edge");
        assert_eq!(legacy_back, unlabeled);
    }

    #[test]
    fn node_font_size_defaults_and_round_trips() {
        assert_eq!(clamp_node_font_size(9.0), MIN_NODE_FONT_SIZE);
        assert_eq!(clamp_node_font_size(13.0), DEFAULT_NODE_FONT_SIZE);
        assert_eq!(clamp_node_font_size(25.0), MAX_NODE_FONT_SIZE);
        let legacy = serde_json::from_str::<NoteNodeData>(
            r#"{"kind":"note","markdown":"hi","size":"portrait","version":1}"#,
        )
        .expect("legacy note");
        assert_eq!(legacy.font_size, None);
        let legacy_raw = serde_json::to_string(&legacy).expect("serialize legacy note");
        assert!(!legacy_raw.contains("fontSize"));
        let sized = NoteNodeData {
            font_size: Some(11.0),
            markdown: "hi".to_owned(),
            size: NoteSize::Portrait,
            version: 1,
            extra: serde_json::Map::new(),
        };
        let sized_raw = serde_json::to_string(&sized).expect("serialize sized note");
        assert!(sized_raw.contains("\"fontSize\":11.0"));
        let sized_back: NoteNodeData =
            serde_json::from_str(&sized_raw).expect("deserialize sized note");
        assert_eq!(sized_back.font_size, Some(11.0));
    }

    #[test]
    fn legacy_board_without_page_or_edge_label_keeps_canonical_hash() {
        let document = BoardDocument {
            id: "board".to_owned(),
            name: "Legacy".to_owned(),
            folder: None,
            revision: 9,
            view_mode: ViewMode::Linear,
            last_viewport: Viewport {
                x: 8.0,
                y: 9.0,
                zoom: 2.0,
            },
            last_active_node_id: Some("n1".to_owned()),
            created_at: 11,
            updated_at: 22,
            nodes: vec![note_node("n1", "hi")],
            edges: vec![edge(None)],
        };
        let expected = concat!(
            r#"{"name":"Legacy","folder":null,"nodes":[{"id":"n1","type":"note","position":{"x":1.0,"y":2.0},"data":{"kind":"note","markdown":"hi","size":"portrait","version":1}}],"#,
            r#""edges":[{"id":"e1","source":"n1","target":"n2"}]}"#
        );
        let hash = crate::sync::canonical_content_sha256(&document).expect("hash");
        let expected_hash = crate::security::sha256_hex(expected.as_bytes());
        assert_eq!(hash, expected_hash);
        let serialized = serde_json::to_string(&document.edges[0]).expect("edge");
        assert!(!serialized.contains("label"));
        assert!(!expected.contains("page"));
    }

    #[test]
    fn cli_agent_options_default_and_deserialize_backward_compatibly() {
        let claude = ClaudeCodeOptions::default();
        assert_eq!(claude.permission_mode, ClaudePermissionMode::Default);
        assert_eq!(claude.max_turns, DEFAULT_CLAUDE_MAX_TURNS);
        assert_eq!(claude.cli_path, None);
        let legacy_claude: ClaudeCodeOptions =
            serde_json::from_str("{}").expect("legacy claude options");
        assert_eq!(legacy_claude, claude);
        let explicit_claude: ClaudeCodeOptions = serde_json::from_str(
            r#"{"permissionMode":"acceptEdits","maxTurns":7,"cliPath":"/tmp/claude"}"#,
        )
        .expect("claude options");
        assert_eq!(
            explicit_claude.permission_mode,
            ClaudePermissionMode::AcceptEdits
        );
        assert_eq!(explicit_claude.max_turns, 7);
        assert_eq!(explicit_claude.cli_path.as_deref(), Some("/tmp/claude"));

        let codex = CodexOptions::default();
        assert_eq!(codex.approval_policy, CodexApprovalPolicy::OnRequest);
        assert_eq!(codex.sandbox_mode, CodexSandboxMode::WorkspaceWrite);
        assert_eq!(codex.cli_path, None);
        let legacy_codex: CodexOptions = serde_json::from_str("{}").expect("legacy codex options");
        assert_eq!(legacy_codex, codex);
        let explicit_codex: CodexOptions = serde_json::from_str(
            r#"{"approvalPolicy":"untrusted","sandboxMode":"read-only","cliPath":"/tmp/codex"}"#,
        )
        .expect("codex options");
        assert_eq!(
            explicit_codex.approval_policy,
            CodexApprovalPolicy::Untrusted
        );
        assert_eq!(explicit_codex.sandbox_mode, CodexSandboxMode::ReadOnly);
        assert_eq!(explicit_codex.cli_path.as_deref(), Some("/tmp/codex"));
    }

    #[test]
    fn cli_agent_option_enums_use_cli_string_spellings() {
        assert_eq!(
            serde_json::to_string(&ClaudePermissionMode::AcceptEdits).expect("claude mode"),
            r#""acceptEdits""#
        );
        assert_eq!(
            serde_json::to_string(&ClaudePermissionMode::Plan).expect("claude plan"),
            r#""plan""#
        );
        assert_eq!(
            serde_json::to_string(&CodexApprovalPolicy::OnRequest).expect("approval"),
            r#""on-request""#
        );
        assert_eq!(
            serde_json::to_string(&CodexApprovalPolicy::Never).expect("never"),
            r#""never""#
        );
        assert_eq!(
            serde_json::to_string(&CodexSandboxMode::WorkspaceWrite).expect("workspace"),
            r#""workspace-write""#
        );
        assert_eq!(
            serde_json::to_string(&CodexSandboxMode::ReadOnly).expect("read only"),
            r#""read-only""#
        );
        assert_eq!(
            serde_json::to_string(&CodexSandboxMode::DangerFullAccess).expect("full access"),
            r#""danger-full-access""#
        );
    }
}
