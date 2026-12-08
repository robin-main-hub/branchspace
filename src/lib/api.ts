import { Channel, convertFileSrc, invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  AppConfig,
  ApprovalDecision,
  BoardDocument,
  BoardNode,
  BridgeRequest,
  BridgeResult,
  ChatStreamRequest,
  ChatToolHints,
  CliAgentKind,
  CliAgentStatus,
  CoreErrorPayload,
  EditPreset,
  EditTextAiRequest,
  FileGrantId,
  GenerateImageRequest,
  HistoryEntry,
  LocalRelayStatus,
  LocalSkillInfo,
  McpServerConfig,
  MediaPostNodeData,
  MediaPostPlatform,
  ModelConfig,
  NodeType,
  PersonaPrompt,
  ProviderConfig,
  ProviderKind,
  ProviderSummary,
  RemoteBoardEntry,
  RemoteSyncList,
  ShareAssetAudit,
  ShareChoices,
  ShareExportResult,
  SharePrepared,
  SharePublished,
  ShareStatus,
  StreamEvent,
  SyncConfig,
  SyncConnectionState,
  SyncResult,
  SyncStatusSnapshot,
  ToolApprovalRequest,
  WebpageNodeData,
  DeckNodeData,
  ImageNodeData,
} from './bindings';

/** Snake_case names are the Tauri commands. Browser preview mirrors them in localStorage. */

export class ApiError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
  }
}

export type BoardSummary = {
  id: string;
  name: string;
  folder?: string;
  createdAt: number;
  updatedAt: number;
};

export type BoardChanged = { boardId: string; revision: number };

export type BoardSearchHit = {
  boardId: string;
  boardName: string;
  folder?: string;
  nodeId: string;
  nodeType: NodeType;
  label: string;
  snippet: string;
};

export type FileGrant = {
  grant: FileGrantId;
  displayName: string;
  mime?: string;
  kind: 'file' | 'directory';
};

export type ActiveTurn = { turnId: string; boardId: string; nodeId: string };

export type PendingApproval = ToolApprovalRequest & { nodeId?: string; boardId?: string };

export type QuickWindowMode = 'compose' | 'answer' | 'saved';

export type QuickWindowState = { visible: boolean; mode: QuickWindowMode };

export type QuickSaveResult = { boardId: string; nodeId: string };

export type AppPaths = { dataDir: string; configDir: string; workspacesDir: string };

export type ModelGroupKind = ProviderKind | 'claudeCode' | 'codex';

export type CatalogModel = { providerId: string; modelId: string; displayName: string };

export type ModelGroup = {
  id: string;
  label: string;
  kind: ModelGroupKind;
  models: CatalogModel[];
};

export type GenerateTitleRequest = {
  boardId: string;
  nodeId: string;
  text: string;
  baseRevision: number;
  model?: ModelConfig;
};

export type TranscribeAudioRequest = {
  boardId: string;
  nodeId: string;
  baseRevision: number;
  grant?: FileGrantId;
  audioBase64?: string;
  mimeType?: string;
};

export type StreamHandler = (event: StreamEvent) => void;

export type McpSecretKind = 'env' | 'headers';

const STORAGE_KEY = 'branchspace.preview.v1';

type PreviewPublished = {
  boardId: string;
  slug: string;
  title: string;
  allowRemix: boolean;
  shareUrl: string;
  remixUrl?: string;
  publishedAt: number;
  document: BoardDocument;
};

type PreviewSyncState = {
  config: SyncConfig;
  relay: LocalRelayStatus;
  connection: SyncConnectionState;
  lastSyncedAt?: number;
  lastError?: string;
  remoteDocs: BoardDocument[];
  published: PreviewPublished[];
};

type PreviewDb = {
  boards: BoardDocument[];
  folders: string[];
  config: AppConfig;
  history: Record<string, HistoryEntry[]>;
  approvals: PendingApproval[];
  turns: ActiveTurn[];
  quick: QuickWindowState;
  sync: PreviewSyncState;
};

const grants = new Map<string, FileGrant>();
const secrets = new Map<string, string>();
const aborts = new Map<string, AbortController>();
const bus = new Map<string, Set<(payload: unknown) => void>>();

let memory: PreviewDb | null = null;
let relayToken = '';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function defaultModelGroups(): ModelGroup[] {
  const group = (
    id: string,
    label: string,
    kind: ModelGroupKind,
    models: Array<[string, string]>,
  ): ModelGroup => ({
    id,
    label,
    kind,
    models: models.map(([modelId, displayName]) => ({ providerId: id, modelId, displayName })),
  });
  return [
    group('anthropic', 'Anthropic', 'anthropic', [
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['claude-fable-5-2', 'Claude Fable 5.2'],
    ]),
    group('openai', 'OpenAI', 'openAi', [
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra'],
      ['gpt-6-luna', 'GPT-6 Luna'],
    ]),
    group('google', 'Google', 'google', [
      ['gemini-3.5-pro', 'Gemini 3.5 Pro'],
      ['gemini-3.5-flash', 'Gemini 3.5 Flash'],
    ]),
    group('xai', 'xAI', 'xAi', [['grok-4.7', 'Grok 4.7']]),
    group('deepseek', 'DeepSeek', 'deepSeek', [
      ['deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
      ['deepseek-reasoner', 'DeepSeek Reasoner'],
    ]),
    group('groq', 'Groq', 'groq', [
      ['llama-3.3-70b-versatile', 'Llama 3.3 70B'],
      ['whisper-large-v3', 'Whisper Large v3'],
    ]),
    group('openrouter', 'OpenRouter', 'openRouter', [
      ['anthropic/claude-opus-5-5', 'Claude Opus 5.5'],
      ['openai/gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['deepseek/deepseek-v4.1-flash', 'DeepSeek V4.1 Flash'],
    ]),
    group('perplexity', 'Perplexity', 'perplexity', [
      ['sonar', 'Sonar'],
      ['sonar-pro', 'Sonar Pro'],
    ]),
    group('fal', 'Fal', 'fal', [
      ['fal-ai/flux/dev', 'FLUX.1 dev'],
      ['fal-ai/flux/schnell', 'FLUX.1 schnell'],
    ]),
    group('ollama', 'Ollama', 'ollama', [
      ['llama3.2', 'Llama 3.2'],
      ['qwen2.5', 'Qwen 2.5'],
    ]),
    group('custom', 'Custom', 'custom', [['custom-default', 'Custom model']]),
    group('claude-code', 'Claude Code', 'claudeCode', [
      ['claude-opus-5-5', 'Claude Opus 5.5'],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5'],
      ['claude-fable-5-2', 'Claude Fable 5.2'],
    ]),
    group('codex', 'Codex', 'codex', [
      ['gpt-6.2-sol', 'GPT-6.2 Sol'],
      ['gpt-6.2-astra', 'GPT-6.2 Astra'],
      ['gpt-6.1-terra', 'GPT-6.1 Terra'],
      ['gpt-6-luna', 'GPT-6 Luna'],
    ]),
  ];
}

export function defaultAppConfig(): AppConfig {
  const providers: ProviderConfig[] = [
    { id: 'anthropic', kind: 'anthropic', displayName: 'Anthropic', enabled: true },
    { id: 'openai', kind: 'openAi', displayName: 'OpenAI', enabled: true },
    { id: 'google', kind: 'google', displayName: 'Google', enabled: true },
    { id: 'xai', kind: 'xAi', displayName: 'xAI', enabled: true },
    { id: 'openrouter', kind: 'openRouter', displayName: 'OpenRouter', enabled: true },
    { id: 'deepseek', kind: 'deepSeek', displayName: 'DeepSeek', enabled: true },
    { id: 'groq', kind: 'groq', displayName: 'Groq', enabled: true },
    { id: 'perplexity', kind: 'perplexity', displayName: 'Perplexity', enabled: true },
    { id: 'fal', kind: 'fal', displayName: 'Fal', enabled: true },
    { id: 'ollama', kind: 'ollama', displayName: 'Ollama', enabled: true, baseUrl: 'http://127.0.0.1:11434' },
    { id: 'custom', kind: 'custom', displayName: 'Custom', enabled: true },
  ];
  return {
    theme: 'system',
    navigation: { gesturePreset: 'trackpad', pinchZoomSensitivity: 8 },
    edgeStyle: 'default',
    uiSounds: false,
    recordHistory: true,
    globalShortcut: 'Alt+/',
    providers,
    providerSummaries: providers.map((provider) => summaryFor(provider)),
    personas: [],
    mcpServers: [],
    skills: [],
    cliAgents: [
      { agent: 'claudeCode', installed: false, authenticated: false },
      { agent: 'codex', installed: false, authenticated: false },
    ],
    defaultChatModel: {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
    },
    defaultTitleModel: {
      providerId: 'anthropic',
      modelId: 'claude-haiku-4-5',
      displayName: 'Claude Haiku 4.5',
    },
    defaultOrchestratorModel: {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-5-5',
      displayName: 'Claude Sonnet 5.5',
    },
  };
}

function summaryFor(provider: ProviderConfig): ProviderSummary {
  return {
    id: provider.id,
    kind: provider.kind,
    displayName: provider.displayName,
    enabled: provider.enabled,
    hasCredential: secrets.has(`provider:${provider.id}`),
  };
}

function syncSummaries(config: AppConfig): AppConfig {
  return {
    ...config,
    providerSummaries: config.providers.map((provider) => summaryFor(provider)),
  };
}

function defaultDeviceId(): string {
  return `dev_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);
}

function defaultSyncConfig(deviceId = defaultDeviceId()): SyncConfig {
  return {
    mode: 'off',
    deviceId,
    deviceName: 'This Mac',
    autoSync: true,
    hasRelayToken: false,
    hasFolderTarget: false,
    syncedBoardIds: [],
    syncedFolders: [],
    localRelayPort: 47840,
    localRelayLan: false,
  };
}

function defaultSyncState(): PreviewSyncState {
  return {
    config: defaultSyncConfig(),
    relay: { running: false, hasToken: false },
    connection: 'off',
    remoteDocs: [],
    published: [],
  };
}

function emptyDb(): PreviewDb {
  return {
    boards: [],
    folders: [],
    config: defaultAppConfig(),
    history: {},
    approvals: [],
    turns: [],
    quick: { visible: false, mode: 'compose' },
    sync: defaultSyncState(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (typeof error === 'string') return new ApiError('ioError', error);
  if (isRecord(error)) {
    const code = typeof error.code === 'string' && error.code.length > 0 ? error.code : 'ioError';
    const message = typeof error.message === 'string' && error.message.length > 0 ? error.message : 'Request failed';
    return new ApiError(code, message);
  }
  if (error instanceof Error && error.message.length > 0) return new ApiError('ioError', error.message);
  return new ApiError('ioError', 'Request failed');
}

function storage(): Storage | null {
  if (typeof localStorage === 'undefined') return null;
  if (
    typeof localStorage.getItem !== 'function' ||
    typeof localStorage.setItem !== 'function' ||
    typeof localStorage.removeItem !== 'function'
  ) {
    return null;
  }
  return localStorage;
}

function db(): PreviewDb {
  if (memory) return memory;
  memory = emptyDb();
  const shelf = storage();
  if (!shelf) return memory;
  try {
    const raw = shelf.getItem(STORAGE_KEY);
    if (!raw) return memory;
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Array.isArray(parsed.boards) || !Array.isArray(parsed.folders) || !isRecord(parsed.config)) {
      return memory;
    }
    const folders = parsed.folders.filter((folder): folder is string => typeof folder === 'string');
    const history = isRecord(parsed.history) ? (parsed.history as PreviewDb['history']) : {};
    memory = {
      boards: parsed.boards as BoardDocument[],
      folders,
      config: syncSummaries(parsed.config as AppConfig),
      history,
      approvals: Array.isArray(parsed.approvals) ? (parsed.approvals as PendingApproval[]) : [],
      turns: Array.isArray(parsed.turns) ? (parsed.turns as ActiveTurn[]) : [],
      quick:
        isRecord(parsed.quick) && typeof parsed.quick.visible === 'boolean'
          ? {
              visible: parsed.quick.visible,
              mode:
                parsed.quick.mode === 'answer' || parsed.quick.mode === 'saved' ? parsed.quick.mode : 'compose',
            }
          : { visible: false, mode: 'compose' },
      sync: readPreviewSync(parsed.sync),
    };
  } catch {
    memory = emptyDb();
  }
  return memory;
}

function persist(): void {
  const shelf = storage();
  if (!memory || !shelf) return;
  try {
    const { config, ...rest } = memory;
    const stored = {
      ...rest,
      config: {
        ...config,
        providerSummaries: config.providers.map((provider) => ({ ...summaryFor(provider), hasCredential: false })),
      },
    };
    shelf.setItem(STORAGE_KEY, JSON.stringify(stored));
  } catch {
    // The in-memory preview still serves this session if storage is unavailable.
  }
}

function emit(event: string, payload: unknown): void {
  queueMicrotask(() => {
    for (const handler of bus.get(event) ?? []) handler(payload);
  });
}

function previewListen(event: string, handler: (payload: unknown) => void): () => void {
  const set = bus.get(event) ?? new Set<(payload: unknown) => void>();
  set.add(handler);
  bus.set(event, set);
  return () => {
    set.delete(handler);
  };
}

export function resetBrowserPreview(): void {
  relayToken = '';
  memory = emptyDb();
  grants.clear();
  secrets.clear();
  aborts.clear();
  storage()?.removeItem(STORAGE_KEY);
  persist();
}

function ipc(values: object): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) payload[key] = value;
  return payload;
}

async function call<T>(command: string, values: object, preview: () => Promise<T> | T): Promise<T> {
  if (!isTauriRuntime()) return preview();
  try {
    return await invoke<T>(command, ipc(values));
  } catch (error) {
    throw toApiError(error);
  }
}

function newId(prefix: string): string {
  const body = crypto.randomUUID().replace(/-/g, '');
  return `${prefix}_${body}`.slice(0, 64);
}

function validateName(name: string): string {
  const normalized = name.normalize('NFC').trim();
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new ApiError('invalidId', 'Name is empty');
  }
  if (/[/:\u0000-\u001f]/.test(normalized)) {
    throw new ApiError('pathViolation', 'Name contains a reserved character');
  }
  if (new TextEncoder().encode(normalized).length > 255) {
    throw new ApiError('pathViolation', 'Name is too long');
  }
  return normalized;
}

function sameName(left: string, right: string): boolean {
  return left.normalize('NFC').toLocaleLowerCase() === right.normalize('NFC').toLocaleLowerCase();
}

function requireBoard(boardId: string): BoardDocument {
  const found = db().boards.find((board) => board.id === boardId);
  if (!found) throw new ApiError('invalidId', 'Board not found');
  return found;
}

function summaries(): BoardSummary[] {
  return db()
    .boards.map((board) => ({
      id: board.id,
      name: board.name,
      ...(board.folder ? { folder: board.folder } : {}),
      createdAt: board.createdAt,
      updatedAt: board.updatedAt,
    }))
    .sort((left, right) => right.updatedAt - left.updatedAt);
}

function rememberHistory(document: BoardDocument): void {
  if (!db().config.recordHistory) return;
  const list = db().history[document.id] ?? [];
  list.push({ v: 1, t: Date.now(), event: { op: 'baseline', document: structuredClone(document) } });
  db().history[document.id] = list.slice(-100);
}

function commitDocument(document: BoardDocument, baseRevision: number): BoardDocument {
  const store = db();
  const index = store.boards.findIndex((board) => board.id === document.id);
  if (index < 0) throw new ApiError('invalidId', 'Board not found');
  const current = store.boards[index];
  if (!current || current.revision !== baseRevision) {
    throw new ApiError('revisionConflict', 'The board changed somewhere else');
  }
  const saved: BoardDocument = {
    ...structuredClone(document),
    id: current.id,
    revision: current.revision + 1,
    updatedAt: Date.now(),
    createdAt: current.createdAt,
  };
  store.boards[index] = saved;
  rememberHistory(saved);
  persist();
  emit('board://changed', { boardId: saved.id, revision: saved.revision } satisfies BoardChanged);
  return saved;
}

function nodeLabel(node: BoardNode): string {
  const data = node.data;
  switch (data.kind) {
    case 'page':
      return data.title ?? data.pageId;
    case 'chat':
      return data.title?.trim() || 'Chat';
    case 'note':
      return data.markdown.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') || 'Note';
    case 'document':
      return data.meta.displayName || 'Document';
    case 'webpage':
      return data.title || data.url || 'Web';
    case 'mediaPost':
      return data.title || data.url || 'Media';
    case 'image':
      return data.alt || 'Image';
    case 'sketch':
      return 'Sketch';
    case 'group':
      return data.title || 'Group';
    case 'deck':
      return data.title || 'Deck';
    default: {
      const exhaustive: never = data;
      return exhaustive;
    }
  }
}

function nodeSnippet(node: BoardNode): string {
  const data = node.data;
  const text = (() => {
    switch (data.kind) {
      case 'page':
        return data.title ?? data.pageId;
      case 'chat':
        return data.messages
          .flatMap((message) => message.parts.filter((part) => part.kind === 'text').map((part) => part.text))
          .join(' ');
      case 'note':
        return data.markdown;
      case 'document':
        return data.text ?? data.meta.displayName;
      case 'webpage':
        return data.excerpt ?? data.markdown ?? data.url;
      case 'mediaPost':
        return data.transcript ?? data.title ?? data.url;
      case 'image':
        return data.generation?.prompt ?? data.alt ?? '';
      case 'sketch':
        return '';
      case 'group':
      case 'deck':
        return data.title;
      default: {
        const exhaustive: never = data;
        return exhaustive;
      }
    }
  })();
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 137)}...` : flat;
}

function replaceConfig(config: AppConfig): AppConfig {
  const next = syncSummaries(structuredClone(config));
  db().config = next;
  persist();
  return structuredClone(next);
}

async function previewStream(turnId: string | undefined, events: StreamEvent[], onEvent: StreamHandler): Promise<void> {
  const controller = new AbortController();
  if (turnId) aborts.set(turnId, controller);
  try {
    for (const event of events) {
      if (controller.signal.aborted) {
        onEvent({ type: 'done', finishReason: 'cancelled' });
        return;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 12);
      });
      if (controller.signal.aborted) {
        onEvent({ type: 'done', finishReason: 'cancelled' });
        return;
      }
      onEvent(event);
    }
  } finally {
    if (turnId) aborts.delete(turnId);
  }
}

function textEvents(text: string): StreamEvent[] {
  const parts: StreamEvent[] = [];
  const size = 24;
  for (let index = 0; index < text.length; index += size) {
    parts.push({ type: 'textDelta', text: text.slice(index, index + size) });
  }
  parts.push({ type: 'done', finishReason: 'stop' });
  return parts;
}

function platformFor(url: string): MediaPostPlatform {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '');
    if (host.includes('youtu')) return 'youtube';
    if (host.includes('tiktok')) return 'tiktok';
    if (host.includes('instagram')) return 'instagram';
    if (host.includes('facebook')) return 'facebook';
    if (host === 'x.com' || host.includes('twitter')) return 'x';
    if (host.includes('linkedin')) return 'linkedin';
  } catch {
    return 'youtube';
  }
  return 'youtube';
}

function assertExternalUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError('pathViolation', 'URL is invalid');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ApiError('pathViolation', 'URL scheme is not allowed');
  }
}

let cachedDataDir = '';

export function setAssetDataDir(dir: string): void {
  cachedDataDir = dir.replace(/\/+$/, '');
}

export function assetUrl(boardId: string, storageName: string, folder: 'files' | 'images' = 'files'): string {
  if (
    storageName.length === 0 ||
    /(^|[\\/])\.\.([\\/]|$)|[\\/]/.test(storageName) ||
    storageName.includes('\0')
  ) {
    throw new ApiError('pathViolation', 'Asset name is invalid');
  }
  if (!isTauriRuntime()) return '';
  const base = cachedDataDir
    ? `${cachedDataDir}/boards/${boardId}/${folder}/${storageName}`
    : `BranchSpaceData/boards/${boardId}/${folder}/${storageName}`;
  return convertFileSrc(base);
}

export async function listenBoardChanged(handler: (payload: BoardChanged) => void): Promise<() => void> {
  if (!isTauriRuntime()) return previewListen('board://changed', (payload) => handler(payload as BoardChanged));
  return listen<BoardChanged>('board://changed', (event) => handler(event.payload));
}

export async function listenBridgeRequests(handler: (payload: BridgeRequest) => void): Promise<() => void> {
  if (!isTauriRuntime()) return previewListen('bridge://request', (payload) => handler(payload as BridgeRequest));
  return listen<BridgeRequest>('bridge://request', (event) => handler(event.payload));
}

export async function listenApprovalsChanged(handler: () => void): Promise<() => void> {
  if (!isTauriRuntime()) return previewListen('approvals://changed', () => handler());
  return listen<unknown>('approvals://changed', () => handler());
}

export const onApprovalsChanged = listenApprovalsChanged;

export async function onFilesDropped(handler: (grants: FileGrant[]) => void): Promise<() => void> {
  if (!isTauriRuntime()) return previewListen('files://dropped', (payload) => handler(payload as FileGrant[]));
  return listen<FileGrant[]>('files://dropped', (event) => handler(event.payload));
}

export async function listenQuickOpen(handler: (payload: { boardId: string; nodeId?: string }) => void): Promise<() => void> {
  if (!isTauriRuntime()) {
    return previewListen('quick://open', (payload) => handler(payload as { boardId: string; nodeId?: string }));
  }
  return listen<{ boardId: string; nodeId?: string }>('quick://open', (event) => handler(event.payload));
}

export async function onOpenSettings(handler: (tab: string) => void): Promise<() => void> {
  if (!isTauriRuntime()) {
    return previewListen('branchspace://open-settings', (payload) => {
      if (typeof payload === 'string') handler(payload);
    });
  }
  return listen<unknown>('branchspace://open-settings', (event) => {
    if (typeof event.payload === 'string') handler(event.payload);
  });
}

export const appPing = (): Promise<string> => call('app_ping', {}, () => 'pong');

export const getAppPaths = async (): Promise<AppPaths> => {
  const paths = await call('get_app_paths', {}, () => ({
    dataDir: '~/BranchSpaceData',
    configDir: '~/Library/Application Support/BranchSpace/config',
    workspacesDir: '~/BranchSpaceWorkspaces',
  }));
  if (paths.dataDir && !paths.dataDir.startsWith('~')) {
    setAssetDataDir(paths.dataDir);
  }
  return paths;
};

export const boardList = (): Promise<BoardSummary[]> => call('board_list', {}, () => summaries());

export const boardLoad = (boardId: string): Promise<BoardDocument> =>
  call('board_load', { boardId }, () => structuredClone(requireBoard(boardId)));

export const folderList = (): Promise<string[]> =>
  call('folder_list', {}, () => [...db().folders].sort((left, right) => left.localeCompare(right)));

export const folderCreate = (name: string): Promise<string> =>
  call('folder_create', { name }, () => {
    const folder = validateName(name);
    if (db().folders.some((item) => sameName(item, folder))) {
      throw new ApiError('pathViolation', 'Folder already exists');
    }
    db().folders.push(folder);
    persist();
    return folder;
  });

export const folderRename = (name: string, nextName: string): Promise<void> =>
  call('folder_rename', { name, nextName }, () => {
    const current = validateName(name);
    const next = validateName(nextName);
    const index = db().folders.findIndex((folder) => sameName(folder, current));
    if (index < 0) throw new ApiError('invalidId', 'Folder not found');
    if (db().folders.some((folder) => sameName(folder, next) && !sameName(folder, current))) {
      throw new ApiError('pathViolation', 'Folder already exists');
    }
    db().folders[index] = next;
    for (const board of db().boards) {
      if (board.folder && sameName(board.folder, current)) board.folder = next;
    }
    persist();
  });

export const folderDelete = (name: string): Promise<void> =>
  call('folder_delete', { name }, () => {
    const folder = validateName(name);
    db().folders = db().folders.filter((item) => !sameName(item, folder));
    for (const board of db().boards) {
      if (board.folder && sameName(board.folder, folder)) delete board.folder;
    }
    persist();
  });

export const boardCreate = (input: { name: string; folder?: string }): Promise<BoardDocument> =>
  call('board_create', input, () => {
    const name = validateName(input.name);
    const folder = input.folder ? validateName(input.folder) : undefined;
    if (folder && !db().folders.some((item) => sameName(item, folder))) {
      throw new ApiError('invalidId', 'Folder not found');
    }
    const now = Date.now();
    const document: BoardDocument = {
      id: newId('b'),
      name,
      ...(folder ? { folder } : {}),
      revision: 1,
      viewMode: 'canvas',
      lastViewport: { x: 0, y: 0, zoom: 1 },
      createdAt: now,
      updatedAt: now,
      nodes: [],
      edges: [],
    };
    db().boards.push(document);
    rememberHistory(document);
    persist();
    emit('board://changed', { boardId: document.id, revision: document.revision } satisfies BoardChanged);
    return structuredClone(document);
  });

export const boardRename = (boardId: string, name: string, baseRevision: number): Promise<BoardDocument> =>
  call('board_rename', { boardId, name, baseRevision }, () => {
    const current = requireBoard(boardId);
    return commitDocument({ ...current, name: validateName(name) }, baseRevision);
  });

export const boardDuplicate = (boardId: string, name?: string): Promise<BoardDocument> =>
  call('board_duplicate', { boardId, name }, () => {
    const current = requireBoard(boardId);
    const now = Date.now();
    const copy: BoardDocument = {
      ...structuredClone(current),
      id: newId('b'),
      name: validateName(name ?? `${current.name} copy`),
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    db().boards.push(copy);
    rememberHistory(copy);
    persist();
    emit('board://changed', { boardId: copy.id, revision: copy.revision } satisfies BoardChanged);
    return structuredClone(copy);
  });

export const boardMove = (boardId: string, folder: string | null, baseRevision: number): Promise<BoardDocument> =>
  call('board_move', { boardId, folder, baseRevision }, () => {
    const current = requireBoard(boardId);
    const next = structuredClone(current);
    if (folder === null || folder.trim() === '') delete next.folder;
    else {
      const resolved = validateName(folder);
      if (!db().folders.some((item) => sameName(item, resolved))) throw new ApiError('invalidId', 'Folder not found');
      next.folder = resolved;
    }
    return commitDocument(next, baseRevision);
  });

export const boardDelete = (boardId: string): Promise<void> =>
  call('board_delete', { boardId }, () => {
    const before = db().boards.length;
    db().boards = db().boards.filter((board) => board.id !== boardId);
    if (db().boards.length === before) throw new ApiError('invalidId', 'Board not found');
    delete db().history[boardId];
    persist();
    emit('board://changed', { boardId, revision: 0 } satisfies BoardChanged);
  });

export const boardSave = (document: BoardDocument, baseRevision: number): Promise<BoardDocument> =>
  call('board_save', { boardId: document.id, baseRevision, document }, () =>
    structuredClone(commitDocument(document, baseRevision)),
  );

export const boardSearch = (query: string): Promise<BoardSearchHit[]> =>
  call('board_search', { query }, () => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return [];
    const hits: BoardSearchHit[] = [];
    for (const board of db().boards) {
      for (const node of board.nodes) {
        const label = nodeLabel(node);
        const snippet = nodeSnippet(node);
        if (!`${label} ${snippet}`.toLocaleLowerCase().includes(needle)) continue;
        hits.push({
          boardId: board.id,
          boardName: board.name,
          ...(board.folder ? { folder: board.folder } : {}),
          nodeId: node.id,
          nodeType: node.type,
          label,
          snippet,
        });
        if (hits.length >= 40) return hits;
      }
    }
    return hits;
  });

export const boardHistory = (boardId: string): Promise<HistoryEntry[]> =>
  call('board_history', { boardId }, () => {
    requireBoard(boardId);
    return structuredClone(db().history[boardId] ?? []);
  });

export const configGet = (): Promise<AppConfig> => call('config_get', {}, () => structuredClone(syncSummaries(db().config)));

export const configUpdate = (config: AppConfig): Promise<AppConfig> =>
  call('config_update', { config }, () => structuredClone(replaceConfig(config)));

export const providerUpsert = (provider: ProviderConfig): Promise<AppConfig> =>
  call('provider_upsert', { provider }, () => {
    const next = structuredClone(db().config);
    const index = next.providers.findIndex((item) => item.id === provider.id);
    if (index >= 0) next.providers[index] = provider;
    else next.providers.push(provider);
    return replaceConfig(next);
  });

export const providerDelete = (providerId: string): Promise<AppConfig> =>
  call('provider_delete', { providerId }, () => {
    secrets.delete(`provider:${providerId}`);
    const next = structuredClone(db().config);
    next.providers = next.providers.filter((provider) => provider.id !== providerId);
    return replaceConfig(next);
  });

export const providerSetCredential = (providerId: string, secret: string): Promise<ProviderSummary> =>
  call('provider_set_credential', { providerId, secret }, () => {
    const provider = db().config.providers.find((item) => item.id === providerId);
    if (!provider) throw new ApiError('invalidId', 'Provider not found');
    if (secret.trim()) secrets.set(`provider:${providerId}`, secret);
    else secrets.delete(`provider:${providerId}`);
    db().config = syncSummaries(db().config);
    persist();
    return summaryFor(provider);
  });

export const providerClearCredential = (providerId: string): Promise<ProviderSummary> =>
  providerSetCredential(providerId, '');

export const modelsList = (): Promise<ModelGroup[]> => call('models_list', {}, () => defaultModelGroups());

export const modelsRefresh = (providerId?: string): Promise<ModelGroup[]> =>
  call('models_refresh', { providerId }, () => {
    const groups = defaultModelGroups();
    return providerId ? groups.filter((group) => group.id === providerId) : groups;
  });

export const personaUpsert = (persona: PersonaPrompt): Promise<AppConfig> =>
  call('persona_upsert', { persona }, () => {
    const next = structuredClone(db().config);
    const index = next.personas.findIndex((item) => item.id === persona.id);
    if (index >= 0) next.personas[index] = persona;
    else next.personas.push(persona);
    return replaceConfig(next);
  });

export const personaDelete = (personaId: string): Promise<AppConfig> =>
  call('persona_delete', { personaId }, () => {
    const next = structuredClone(db().config);
    next.personas = next.personas.filter((persona) => persona.id !== personaId);
    return replaceConfig(next);
  });

export const skillsRefresh = (): Promise<LocalSkillInfo[]> =>
  call('skills_refresh', {}, () => structuredClone(db().config.skills));

export const cliRefresh = (): Promise<CliAgentStatus[]> =>
  call('cli_refresh', {}, () => structuredClone(db().config.cliAgents));

export const cliLogin = (agent: CliAgentKind): Promise<CliAgentStatus[]> =>
  call('cli_login', { agent }, () => structuredClone(db().config.cliAgents));

export const mcpUpsert = (server: McpServerConfig): Promise<AppConfig> =>
  call('mcp_upsert', { server }, () => {
    const next = structuredClone(db().config);
    const index = next.mcpServers.findIndex((item) => item.id === server.id);
    if (index >= 0) next.mcpServers[index] = server;
    else next.mcpServers.push(server);
    return replaceConfig(next);
  });

export const mcpDelete = (serverId: string): Promise<AppConfig> =>
  call('mcp_delete', { serverId }, () => {
    secrets.delete(`mcp:${serverId}:env`);
    secrets.delete(`mcp:${serverId}:headers`);
    const next = structuredClone(db().config);
    next.mcpServers = next.mcpServers.filter((server) => server.id !== serverId);
    return replaceConfig(next);
  });

export const mcpSetSecret = (serverId: string, kind: McpSecretKind, secret: string): Promise<void> =>
  call('mcp_set_secret', { serverId, kind, secret }, () => {
    if (!db().config.mcpServers.some((server) => server.id === serverId)) {
      throw new ApiError('invalidId', 'Connector not found');
    }
    const key = `mcp:${serverId}:${kind}`;
    if (secret.trim()) secrets.set(key, secret);
    else secrets.delete(key);
  });

function issueGrant(displayName: string, kind: FileGrant['kind'], mime?: string): FileGrant {
  const grant: FileGrant = {
    grant: newId('g'),
    displayName,
    kind,
    ...(mime ? { mime } : {}),
  };
  grants.set(grant.grant, grant);
  return grant;
}

let activeFilePicker: Promise<FileGrant[]> | null = null;
let activeDirPicker: Promise<FileGrant | null> | null = null;

export function pickFiles(): Promise<FileGrant[]> {
  if (activeFilePicker) return Promise.resolve([]);
  activeFilePicker = call('pick_files', {}, () => [issueGrant('Preview.txt', 'file', 'text/plain')]);
  return activeFilePicker.finally(() => {
    activeFilePicker = null;
  });
}

export function pickDirectory(): Promise<FileGrant | null> {
  if (activeDirPicker) return Promise.resolve(null);
  activeDirPicker = call('pick_directory', {}, () => issueGrant('Preview workspace', 'directory'));
  return activeDirPicker.finally(() => {
    activeDirPicker = null;
  });
}

export const importNodeFiles = (boardId: string, nodeId: string, grantIds: FileGrantId[], baseRevision: number): Promise<BoardDocument> =>
  call('import_node_files', { boardId, nodeId, grantIds, baseRevision }, () => {
    const current = requireBoard(boardId);
    const next = structuredClone(current);
    const node = next.nodes.find((item) => item.id === nodeId);
    if (!node) throw new ApiError('invalidId', 'Node not found');
    const picked = grantIds.map((id) => grants.get(id)).filter((grant): grant is FileGrant => grant !== undefined);
    for (const id of grantIds) grants.delete(id);
    const first = picked[0];
    if (node.data.kind === 'document' && first) {
      node.data = {
        ...node.data,
        meta: { ...node.data.meta, displayName: first.displayName, ...(first.mime ? { mime: first.mime } : {}) },
        text: `Imported ${first.displayName}`,
      };
    } else if (node.data.kind === 'image' && first) {
      node.data = { ...node.data, alt: first.displayName, storageName: `${nodeId}.png` };
    } else if (node.data.kind === 'chat' && first) {
      node.data = { ...node.data, workspaceGrant: first.kind === 'directory' ? first.grant : node.data.workspaceGrant };
    }
    return commitDocument(next, baseRevision);
  });

export const webScrape = (boardId: string, nodeId: string, url: string, baseRevision: number): Promise<BoardDocument> =>
  call('web_scrape', { boardId, nodeId, url, baseRevision }, () => {
    assertExternalUrl(url);
    const current = requireBoard(boardId);
    const next = structuredClone(current);
    const node = next.nodes.find((item) => item.id === nodeId);
    if (!node || node.data.kind !== 'webpage') throw new ApiError('invalidId', 'Web node not found');
    const host = new URL(url).hostname;
    const page: WebpageNodeData = {
      url,
      title: host,
      excerpt: `Local preview of ${url}`,
      markdown: `# ${host}\n\nCaptured for the canvas.`,
    };
    node.data = { ...node.data, ...page };
    return commitDocument(next, baseRevision);
  });

export const mediaPostResolve = (boardId: string, nodeId: string, url: string, baseRevision: number): Promise<BoardDocument> =>
  call('media_post_resolve', { boardId, nodeId, url, baseRevision }, () => {
    assertExternalUrl(url);
    const current = requireBoard(boardId);
    const next = structuredClone(current);
    const node = next.nodes.find((item) => item.id === nodeId);
    if (!node || node.data.kind !== 'mediaPost') throw new ApiError('invalidId', 'Media node not found');
    const media: MediaPostNodeData = {
      platform: platformFor(url),
      url,
      title: 'Resolved post',
      transcript: '[00:00] Resolved preview transcript for canvas context.',
      transcriptStatus: 'ready',
      transcriptLanguage: 'en',
    };
    node.data = { kind: 'mediaPost', ...media };
    return commitDocument(next, baseRevision);
  });

const PREVIEW_STILL_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

export const mediaExtractStills = (boardId: string, nodeId: string, baseRevision: number): Promise<BoardDocument> =>
  call('media_extract_stills', { boardId, nodeId, baseRevision }, () => {
    const current = requireBoard(boardId);
    const next = structuredClone(current);
    const media = next.nodes.find((item) => item.id === nodeId);
    if (!media || media.data.kind !== 'mediaPost') throw new ApiError('invalidId', 'Media node not found');
    const mediaTitle = media.data.title?.trim() || 'Media';
    const deckId = newId('deck');
    const origin = { x: media.position.x, y: media.position.y + (media.height ?? 260) + 48 };
    const stills: BoardNode[] = Array.from({ length: 3 }, (_, index) => {
      const data: ImageNodeData = {
        alt: `${mediaTitle} still ${index + 1}`,
        storageName: PREVIEW_STILL_DATA_URL,
      };
      return {
        id: newId('img'),
        type: 'image' as const,
        parentId: deckId,
        position: { x: 16 + index * 20, y: 16 + index * 20 },
        width: 240,
        height: 135,
        data: { kind: 'image' as const, ...data },
      };
    });
    const deck: BoardNode = {
      id: deckId,
      type: 'deck',
      position: origin,
      width: 240,
      height: 240,
      data: { kind: 'deck', title: `${mediaTitle} stills`, memberOrder: stills.map((still) => still.id), expanded: false } satisfies DeckNodeData & { kind: 'deck' },
    };
    next.nodes.push(deck, ...stills);
    next.edges.push({ id: newId('edge'), source: nodeId, target: deck.id });
    return commitDocument(next, baseRevision);
  });

export const openExternalUrl = (url: string): Promise<void> =>
  call('open_external_url', { url }, () => {
    assertExternalUrl(url);
    if (typeof window !== 'undefined') window.open(url, '_blank', 'noopener,noreferrer');
  });

export const revealNodeFile = (boardId: string, nodeId: string): Promise<void> =>
  call('reveal_node_file', { boardId, nodeId }, () => {
    const board = requireBoard(boardId);
    if (!board.nodes.some((node) => node.id === nodeId)) throw new ApiError('invalidId', 'Node not found');
  });

export type TextExportResult = { fileName: string; byteLen: number };

/**
 * Open (reveal) the stored file for a node on desktop. Web preview has no
 * local files, so this resolves false there.
 */
export const openNodeFile = async (boardId: string, nodeId: string): Promise<boolean> => {
  if (!isTauriRuntime()) return false;
  await invoke('open_node_file', ipc({ boardId, nodeId }));
  return true;
};

/**
 * Persist a text export (Markdown/CSV). Desktop asks the backend for a save
 * dialog first (`save_text_export`) and falls back to a browser download when
 * the backend predates that command; web always uses the download fallback.
 * Resolves null when the user cancels the dialog.
 */
export const saveTextExport = async (suggestedName: string, mime: string, body: string): Promise<TextExportResult | null> => {
  if (isTauriRuntime()) {
    const saved = await invoke<ShareExportResult | null>('save_text_export', ipc({ suggestedName, mime, body }));
    return saved ? { fileName: saved.fileName, byteLen: saved.byteLen } : null;
  }
  const byteLen = downloadText(suggestedName, mime, body);
  return { fileName: suggestedName, byteLen };
};

/**
 * Export a node's attached asset file on desktop. Resolves null on web or
 * when the backend cannot provide the asset (including user cancellation).
 */
export const exportNodeAsset = async (boardId: string, nodeId: string, suggestedName: string): Promise<string | null> => {
  if (!isTauriRuntime()) return null;
  return await invoke<string | null>('export_node_asset', ipc({ boardId, nodeId, suggestedName }));
};

export type ReaderMode = 'os-ocr' | 'ai';

export type NodeReaderResult = { text: string; byteLen: number; readerLabel: string; cached: boolean };

export type NodeExtractWithReaderParams = {
  boardId: string;
  nodeId: string;
  readerMode: ReaderMode;
  providerId?: string;
  modelId?: string;
  force?: boolean;
};

/**
 * Extract a document/image node's text with the chosen reader. Desktop runs
 * the `node_extract_with_reader` command and caches Markdown in hidden board
 * document storage; the browser preview mirrors it with a local placeholder.
 */
export const nodeExtractWithReader = (params: NodeExtractWithReaderParams): Promise<NodeReaderResult> =>
  call('node_extract_with_reader', params, () => {
    const text = 'Browser preview: text extraction runs in the desktop app.';
    return { text, byteLen: new TextEncoder().encode(text).length, readerLabel: 'preview', cached: false };
  });

export function stageApproval(approval: PendingApproval): void {
  if (isTauriRuntime()) return;
  if (db().approvals.some((item) => item.approvalId === approval.approvalId)) return;
  db().approvals.push(structuredClone(approval));
  persist();
}

export const approvalsListPending = (): Promise<PendingApproval[]> =>
  call('approvals_list_pending', {}, () => structuredClone(db().approvals));

export const approvalsResolve = (approvalId: string, decision: ApprovalDecision, inputSha256: string): Promise<void> =>
  call('approvals_resolve', { approvalId, decision, inputSha256 }, () => {
    const current = db().approvals.find((item) => item.approvalId === approvalId);
    if (!current) throw new ApiError('approvalMismatch', 'Approval is no longer pending');
    if (current.inputSha256 !== inputSha256) throw new ApiError('approvalMismatch', 'Approval hash does not match');
    db().approvals = db().approvals.filter((item) => item.approvalId !== approvalId);
    persist();
  });

export const turnsListActive = (): Promise<ActiveTurn[]> =>
  call('turns_list_active', {}, () => structuredClone(db().turns));

function commitPreviewReply(request: ChatStreamRequest, reply: string): number {
  const current = db().boards.find((board) => board.id === request.boardId);
  if (!current) return request.baseRevision;
  const next = structuredClone(current);
  const node = next.nodes.find((item) => item.id === request.nodeId);
  if (!node || node.data.kind !== 'chat') return current.revision;
  let matched = false;
  const messages = node.data.messages.map((message) => {
    if (message.role !== 'assistant' || !message.isStreaming) return message;
    matched = true;
    return { ...message, isStreaming: false, parts: [{ kind: 'text' as const, text: reply }] };
  });
  if (!matched) {
    messages.push({
      id: newId('m'),
      role: 'assistant',
      parts: [{ kind: 'text', text: reply }],
      createdAt: Date.now(),
      isStreaming: false,
    });
  }
  node.data = { ...node.data, isStreaming: false, messages };
  const index = db().boards.findIndex((board) => board.id === current.id);
  if (index < 0) return current.revision;
  const saved: BoardDocument = {
    ...next,
    revision: current.revision + 1,
    updatedAt: Date.now(),
    createdAt: current.createdAt,
  };
  db().boards[index] = saved;
  rememberHistory(saved);
  persist();
  return saved.revision;
}

export type { ChatToolHints };

export function hasActiveToolHints(hints: ChatToolHints | undefined): hints is ChatToolHints {
  if (!hints) return false;
  return hints.webSearch || hints.imageGen || hints.codeExec;
}

export async function chatStream(
  request: ChatStreamRequest & { toolHints?: ChatToolHints },
  onEvent: StreamHandler,
): Promise<number> {
  if (!isTauriRuntime()) {
    const turnId = newId('t');
    db().turns.push({ turnId, boardId: request.boardId, nodeId: request.nodeId });
    const reply = 'BranchSpace preview is listening. Connect a provider to stream a live model.';
    await previewStream(turnId, textEvents(reply), onEvent);
    db().turns = db().turns.filter((turn) => turn.turnId !== turnId);
    return commitPreviewReply(request, reply);
  }
  const channel = new Channel<StreamEvent>(onEvent);
  return call<number>('chat_stream', { request, channel }, () => request.baseRevision);
}

export async function chatCancel(turnId: string): Promise<void> {
  await call('chat_cancel', { turnId }, () => {
    aborts.get(turnId)?.abort();
    db().turns = db().turns.filter((turn) => turn.turnId !== turnId);
  });
}

export async function editTextAi(request: EditTextAiRequest, onEvent: StreamHandler): Promise<void> {
  if (!isTauriRuntime()) {
    const rewritten = rewriteSelection(request.preset, request.selection, request.instruction);
    await previewStream(undefined, textEvents(rewritten), onEvent);
    return;
  }
  const channel = new Channel<StreamEvent>(onEvent);
  await call<void>('edit_text_ai', { request, channel }, () => undefined);
}

export async function generateImage(request: GenerateImageRequest, onEvent: StreamHandler): Promise<void> {
  if (!isTauriRuntime()) {
    const storageName = `${request.nodeId}.png`;
    await previewStream(
      undefined,
      [
        { type: 'textDelta', text: request.prompt },
        { type: 'imageGenerated', nodeId: request.nodeId, storageName },
        { type: 'done', finishReason: 'stop' },
      ],
      onEvent,
    );
    return;
  }
  const channel = new Channel<StreamEvent>(onEvent);
  await call<void>('generate_image', { request, channel }, () => undefined);
}

export async function generateTitle(request: GenerateTitleRequest, onEvent: StreamHandler): Promise<void> {
  if (!isTauriRuntime()) {
    const title = request.text.trim().split(/\s+/).slice(0, 6).join(' ') || 'Untitled';
    await previewStream(undefined, textEvents(title), onEvent);
    return;
  }
  const channel = new Channel<StreamEvent>(onEvent);
  await call<void>('generate_title', { request, channel }, () => undefined);
}

export async function transcribeAudio(request: TranscribeAudioRequest, onEvent: StreamHandler): Promise<void> {
  if (!isTauriRuntime()) {
    await previewStream(undefined, textEvents('Preview transcript'), onEvent);
    return;
  }
  const channel = new Channel<StreamEvent>(onEvent);
  await call<void>('transcribe_audio', { request, channel }, () => undefined);
}

function rewriteSelection(preset: EditPreset | undefined, selection: string, instruction: string): string {
  const clean = selection.trim();
  if (preset === 'shorten') {
    const words = clean.split(/\s+/);
    return words.slice(0, Math.max(1, Math.ceil(words.length / 2))).join(' ');
  }
  if (preset === 'polish' || preset === 'refine') return clean;
  return instruction.trim() ? `${clean}\n\n${instruction.trim()}` : clean;
}

export const bridgeRespond = (result: BridgeResult): Promise<void> =>
  call('bridge_respond', { result }, () => {
    emit('bridge://result', result);
  });

export const quickWindowShow = (): Promise<QuickWindowState> =>
  call('quick_window_show', {}, () => {
    db().quick.visible = true;
    persist();
    return { ...db().quick };
  });

export const quickWindowHide = (): Promise<QuickWindowState> =>
  call('quick_window_hide', {}, () => {
    db().quick.visible = false;
    persist();
    return { ...db().quick };
  });

export const quickWindowToggle = (): Promise<QuickWindowState> =>
  call('quick_window_toggle', {}, () => {
    db().quick.visible = !db().quick.visible;
    persist();
    return { ...db().quick };
  });

export const quickWindowSetMode = (mode: QuickWindowMode): Promise<QuickWindowState> =>
  call('quick_window_set_mode', { mode }, () => {
    db().quick.mode = mode;
    db().quick.visible = true;
    persist();
    return { ...db().quick };
  });

export const quickSaveNote = (text: string): Promise<QuickSaveResult> =>
  call('quick_save_note', { text }, () => {
    let board = db().boards.find((item) => item.name === 'Quick captures');
    if (!board) {
      const now = Date.now();
      board = {
        id: newId('b'),
        name: 'Quick captures',
        revision: 1,
        viewMode: 'canvas',
        lastViewport: { x: 0, y: 0, zoom: 1 },
        createdAt: now,
        updatedAt: now,
        nodes: [],
        edges: [],
      };
      db().boards.push(board);
    }
    const nodeId = newId('n');
    const saved = commitDocument(
      {
        ...board,
        nodes: [
          ...board.nodes,
          {
            id: nodeId,
            type: 'note',
            position: { x: 120 + board.nodes.length * 24, y: 120 },
            width: 340,
            height: 460,
            data: { kind: 'note', markdown: text, size: 'portrait', version: 1 },
          },
        ],
      },
      board.revision,
    );
    return { boardId: saved.id, nodeId };
  });

export const quickOpenBoard = (boardId: string, nodeId?: string): Promise<void> =>
  call('quick_open_board', { boardId, nodeId }, () => {
    requireBoard(boardId);
    db().quick.visible = false;
    persist();
    emit('quick://open', { boardId, nodeId });
  });

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function isBoardDocument(value: unknown): value is BoardDocument {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.revision === 'number' &&
    Array.isArray(value.nodes) &&
    Array.isArray(value.edges)
  );
}

function folderLabel(name: string): string {
  const parts = name.split(/[/\\]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] || 'BranchSpaceSync';
}

function normalizePort(port: number): number {
  if (!Number.isFinite(port) || port < 1 || port > 65535) return 47840;
  return Math.round(port);
}

function readPreviewSync(value: unknown): PreviewSyncState {
  const sync = defaultSyncState();
  sync.config.hasRelayToken = false;
  if (!isRecord(value)) return sync;
  if (isRecord(value.config)) {
    const config = value.config;
    const mode = config.mode === 'relay' || config.mode === 'folder' || config.mode === 'off' ? config.mode : 'off';
    const deviceId = asString(config.deviceId).trim() || sync.config.deviceId;
    const relayUrl = asString(config.relayUrl).trim();
    const folderName = asString(config.folderDisplayName).trim();
    sync.config = {
      mode,
      deviceId,
      deviceName: asString(config.deviceName).trim() || 'This Mac',
      autoSync: asBool(config.autoSync, true),
      hasRelayToken: false,
      hasFolderTarget: folderName.length > 0,
      syncedBoardIds: asStringList(config.syncedBoardIds),
      syncedFolders: asStringList(config.syncedFolders),
      localRelayPort: normalizePort(asNumber(config.localRelayPort, 47840)),
      localRelayLan: asBool(config.localRelayLan),
    };
    if (relayUrl) sync.config.relayUrl = relayUrl;
    if (folderName) sync.config.folderDisplayName = folderLabel(folderName);
  }
  const connection = asString(value.connection);
  if (
    connection === 'off' ||
    connection === 'idle' ||
    connection === 'syncing' ||
    connection === 'live' ||
    connection === 'conflict' ||
    connection === 'offline' ||
    connection === 'error'
  ) {
    sync.connection = connection;
  }
  if (typeof value.lastSyncedAt === 'number') sync.lastSyncedAt = value.lastSyncedAt;
  if (typeof value.lastError === 'string' && value.lastError.length > 0) sync.lastError = value.lastError;
  if (Array.isArray(value.remoteDocs)) {
    sync.remoteDocs = value.remoteDocs.filter(isBoardDocument).map((document) => structuredClone(document));
  }
  if (Array.isArray(value.published)) {
    for (const item of value.published) {
      if (!isRecord(item) || typeof item.boardId !== 'string' || typeof item.slug !== 'string' || !isBoardDocument(item.document)) {
        continue;
      }
      const remixUrl = asString(item.remixUrl).trim();
      sync.published.push({
        boardId: item.boardId,
        slug: item.slug,
        title: asString(item.title),
        allowRemix: asBool(item.allowRemix, true),
        shareUrl: asString(item.shareUrl),
        ...(remixUrl ? { remixUrl } : {}),
        publishedAt: asNumber(item.publishedAt),
        document: structuredClone(item.document),
      });
    }
  }
  return sync;
}

function syncState(): PreviewSyncState {
  return db().sync;
}

function cloneSyncConfig(): SyncConfig {
  return structuredClone(syncState().config);
}

function currentSnapshot(): SyncStatusSnapshot {
  const sync = syncState();
  return {
    state: sync.connection,
    mode: sync.config.mode,
    ...(typeof sync.lastSyncedAt === 'number' ? { lastSyncedAt: sync.lastSyncedAt } : {}),
    pendingUploads: 0,
    ...(sync.lastError ? { lastError: sync.lastError } : {}),
    localRelay: structuredClone(sync.relay),
  };
}

function emitStatus(): SyncStatusSnapshot {
  const snapshot = currentSnapshot();
  emit('sync://status', snapshot);
  return structuredClone(snapshot);
}

function emitRemote(boardId: string, remoteRevision: number): void {
  emit('sync://remote-updated', {
    boardId,
    remoteRevision,
    deviceId: syncState().config.deviceId,
  });
}

function previewUpdateConfig(next: SyncConfig): SyncConfig {
  const sync = syncState();
  const previousUrl = sync.config.relayUrl ?? '';
  const nextUrl = next.relayUrl?.trim() ?? '';
  if (previousUrl !== nextUrl) relayToken = '';
  const folderName = next.folderDisplayName?.trim() ?? '';
  const config: SyncConfig = {
    mode: next.mode === 'relay' || next.mode === 'folder' ? next.mode : 'off',
    deviceId: sync.config.deviceId || next.deviceId || defaultDeviceId(),
    deviceName: next.deviceName.trim() || 'This Mac',
    autoSync: next.autoSync,
    hasRelayToken: relayToken.length > 0,
    hasFolderTarget: folderName.length > 0,
    syncedBoardIds: [...next.syncedBoardIds],
    syncedFolders: [...next.syncedFolders],
    localRelayPort: normalizePort(next.localRelayPort),
    localRelayLan: next.localRelayLan,
  };
  if (nextUrl) config.relayUrl = nextUrl;
  if (folderName) config.folderDisplayName = folderLabel(folderName);
  sync.config = config;
  sync.relay.hasToken = relayToken.length > 0;
  if (config.mode === 'off') {
    sync.connection = 'off';
    delete sync.lastError;
  }
  persist();
  emitStatus();
  return structuredClone(config);
}

function trackedBoardIds(): string[] {
  const sync = syncState();
  const ids = new Set(sync.config.syncedBoardIds);
  for (const folder of sync.config.syncedFolders) {
    for (const board of db().boards) {
      if (board.folder === folder) ids.add(board.id);
    }
  }
  return [...ids];
}

function rememberRemote(document: BoardDocument): void {
  const sync = syncState();
  sync.remoteDocs = [...sync.remoteDocs.filter((item) => item.id !== document.id), structuredClone(document)];
}

function previewPush(boardId: string): SyncResult {
  const board = requireBoard(boardId);
  rememberRemote(board);
  persist();
  emitRemote(boardId, board.revision);
  return {
    boardId,
    action: 'pushed',
    localRevision: board.revision,
    remoteRevision: board.revision,
    uploadedBlobs: 0,
    downloadedBlobs: 0,
  };
}

function previewRemoteList(): RemoteSyncList {
  const sync = syncState();
  const locals = new Map(db().boards.map((board) => [board.id, board]));
  const remotes = new Map(sync.remoteDocs.map((board) => [board.id, board]));
  const ids = new Set<string>([...sync.config.syncedBoardIds, ...remotes.keys()]);
  for (const board of db().boards) {
    if (board.folder && sync.config.syncedFolders.includes(board.folder)) ids.add(board.id);
  }
  const boards: RemoteBoardEntry[] = [];
  for (const id of ids) {
    const local = locals.get(id);
    const remote = remotes.get(id);
    const source = remote ?? local;
    if (!source) continue;
    const folder = source.folder;
    const localSynced = sync.config.syncedBoardIds.includes(id) || (folder ? sync.config.syncedFolders.includes(folder) : false);
    boards.push({
      id,
      name: source.name,
      ...(folder ? { folder } : {}),
      remoteRevision: remote?.revision ?? local?.revision ?? source.revision,
      updatedAt: source.updatedAt,
      updatedByDevice: sync.config.deviceId,
      contentSha256: `${id}:${remote?.revision ?? source.revision}`.padEnd(64, '0').slice(0, 64),
      assetCount: imageCount(source),
      localPresent: Boolean(local),
      localSynced,
      inSync: !remote || !local ? Boolean(local) : local.revision === remote.revision,
    });
  }
  boards.sort((left, right) => right.updatedAt - left.updatedAt);
  return { boards, folders: [...sync.config.syncedFolders] };
}

function imageCount(document: BoardDocument): number {
  let count = 0;
  for (const node of document.nodes) {
    if (node.data.kind === 'image') count += 1;
    if (node.data.kind === 'chat') {
      for (const message of node.data.messages) {
        count += message.parts.filter((part) => part.kind === 'image').length;
      }
    }
  }
  return count;
}

function previewPull(boardId: string): SyncResult {
  const remote = syncState().remoteDocs.find((document) => document.id === boardId);
  const index = db().boards.findIndex((document) => document.id === boardId);
  if (index < 0) {
    if (!remote) throw new ApiError('invalidId', 'Remote board was not found');
    const copy = structuredClone(remote);
    copy.updatedAt = Date.now();
    db().boards.push(copy);
    if (!syncState().config.syncedBoardIds.includes(boardId)) {
      syncState().config.syncedBoardIds = [...syncState().config.syncedBoardIds, boardId];
    }
    rememberHistory(copy);
    persist();
    emit('board://changed', { boardId, revision: copy.revision } satisfies BoardChanged);
    emitRemote(boardId, remote.revision);
    return {
      boardId,
      action: 'pulled',
      localRevision: copy.revision,
      remoteRevision: remote.revision,
      uploadedBlobs: 0,
      downloadedBlobs: 1,
    };
  }
  const current = db().boards[index];
  if (!current) throw new ApiError('invalidId', 'Board not found');
  if (!remote) {
    return {
      boardId,
      action: 'pulled',
      localRevision: current.revision,
      remoteRevision: current.revision,
      uploadedBlobs: 0,
      downloadedBlobs: 0,
    };
  }
  const next = structuredClone(remote);
  next.revision = Math.max(current.revision, remote.revision);
  next.updatedAt = Date.now();
  db().boards[index] = next;
  persist();
  emit('board://changed', { boardId, revision: next.revision } satisfies BoardChanged);
  return {
    boardId,
    action: 'pulled',
    localRevision: next.revision,
    remoteRevision: remote.revision,
    uploadedBlobs: 0,
    downloadedBlobs: 1,
  };
}

const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;
const PATH_PATTERN = /(?:\/Users\/[^\s'"]+|\/home\/[^\s'"]+|[A-Za-z]:\\[^\s'"]+)/g;

function redactCopy(text: string, audit: ShareAssetAudit, fold: boolean): string {
  SECRET_PATTERN.lastIndex = 0;
  PATH_PATTERN.lastIndex = 0;
  const secrets = text.match(SECRET_PATTERN);
  const paths = text.match(PATH_PATTERN);
  if (secrets) audit.redactedSecrets += secrets.length;
  if (paths) audit.strippedPaths += paths.length;
  SECRET_PATTERN.lastIndex = 0;
  PATH_PATTERN.lastIndex = 0;
  let next = text.replace(SECRET_PATTERN, '[redacted]').replace(PATH_PATTERN, '[path]');
  if (fold && next.length > 1200) next = `${next.slice(0, 1200)}…`;
  return next;
}

function noteImage(present: boolean, hidden: boolean, audit: ShareAssetAudit): void {
  audit.totalImages += 1;
  if (hidden || !present) audit.skippedImages += 1;
  else audit.readyImages += 1;
}

function stageShare(board: BoardDocument, choices: ShareChoices): { document: BoardDocument; audit: ShareAssetAudit; choices: ShareChoices } {
  const audit: ShareAssetAudit = {
    totalImages: 0,
    readyImages: 0,
    skippedImages: 0,
    redactedSecrets: 0,
    strippedPaths: 0,
  };
  const hidden = new Set(choices.hiddenNodeIds);
  const fold = choices.foldLongMessages;
  const title = redactCopy(choices.title.trim() || board.name, audit, false);
  const nodes: BoardDocument['nodes'] = [];
  for (const node of board.nodes) {
    const isHidden = hidden.has(node.id);
    if (node.data.kind === 'image') noteImage(Boolean(node.data.storageName), isHidden, audit);
    if (node.data.kind === 'chat') {
      for (const message of node.data.messages) {
        for (const part of message.parts) {
          if (part.kind === 'image') noteImage(Boolean(part.storageName), isHidden, audit);
        }
      }
    }
    if (isHidden) continue;
    const copy = structuredClone(node);
    if (copy.data.kind === 'chat') {
      copy.data = {
        ...copy.data,
        ...(copy.data.title ? { title: redactCopy(copy.data.title, audit, false) } : {}),
        messages: copy.data.messages.map((message) => ({
          ...message,
          parts: message.parts.map((part) => {
            if (part.kind === 'text' || part.kind === 'reasoning') return { ...part, text: redactCopy(part.text, audit, fold) };
            return part;
          }),
        })),
      };
    } else if (copy.data.kind === 'note') {
      copy.data = { ...copy.data, markdown: redactCopy(copy.data.markdown, audit, fold) };
    } else if (copy.data.kind === 'document') {
      copy.data = {
        ...copy.data,
        meta: { ...copy.data.meta, displayName: redactCopy(copy.data.meta.displayName, audit, false) },
        ...(copy.data.text !== undefined ? { text: redactCopy(copy.data.text, audit, fold) } : {}),
      };
    } else if (copy.data.kind === 'webpage') {
      copy.data = {
        ...copy.data,
        ...(copy.data.title ? { title: redactCopy(copy.data.title, audit, false) } : {}),
        ...(copy.data.excerpt ? { excerpt: redactCopy(copy.data.excerpt, audit, fold) } : {}),
        ...(copy.data.markdown ? { markdown: redactCopy(copy.data.markdown, audit, fold) } : {}),
      };
    } else if (copy.data.kind === 'mediaPost') {
      copy.data = {
        ...copy.data,
        ...(copy.data.title ? { title: redactCopy(copy.data.title, audit, false) } : {}),
        ...(copy.data.transcript ? { transcript: redactCopy(copy.data.transcript, audit, fold) } : {}),
      };
    } else if (copy.data.kind === 'image') {
      copy.data = { ...copy.data, ...(copy.data.alt ? { alt: redactCopy(copy.data.alt, audit, false) } : {}) };
    } else if (copy.data.kind === 'group' || copy.data.kind === 'deck') {
      copy.data = { ...copy.data, title: redactCopy(copy.data.title, audit, false) };
    }
    nodes.push(copy);
  }
  const kept = new Set(nodes.map((node) => node.id));
  const document: BoardDocument = {
    ...structuredClone(board),
    name: title,
    nodes,
    edges: board.edges.filter((edge) => kept.has(edge.source) && kept.has(edge.target)),
  };
  return {
    document,
    audit,
    choices: { ...choices, title, hiddenNodeIds: [...choices.hiddenNodeIds] },
  };
}

function shareSlug(): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length] ?? 'a').join('');
}

function fileStem(title: string): string {
  const stem = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return stem.slice(0, 48) || 'branchspace-share';
}

function requireRelay(): { base: string } {
  const sync = syncState();
  if (sync.config.mode !== 'relay' || !sync.config.relayUrl || relayToken.length === 0) {
    throw new ApiError('bridgeUnavailable', 'Relay is not configured');
  }
  return { base: sync.config.relayUrl.replace(/\/+$/, '') };
}

function publishedRecord(boardId: string): PreviewPublished | undefined {
  return syncState().published.find((item) => item.boardId === boardId);
}

function slugFromShareUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ApiError('pathViolation', 'URL is invalid');
  }
  const parts = parsed.pathname.split('/').filter((part) => part.length > 0);
  const marker = parts.lastIndexOf('s');
  const slug = marker >= 0 ? parts[marker + 1] : parts[parts.length - 1];
  if (!slug || !/^[a-z0-9-]{4,80}$/i.test(slug)) throw new ApiError('invalidId', 'Share link was not found');
  return slug;
}

function downloadText(fileName: string, mime: string, body: string): number {
  const bytes = new TextEncoder().encode(body);
  if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
    const blob = new Blob([bytes], { type: mime });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }
  return bytes.byteLength;
}

function standaloneHtml(title: string, document: BoardDocument): string {
  const payload = JSON.stringify({ title, nodes: document.nodes, edges: document.edges }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #FAFAFA; color: #18181B; font-family: "IBM Plex Sans", sans-serif; }
  header, main { max-width: 760px; margin: 0 auto; padding: 24px; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  h1 { font-size: 18px; font-weight: 500; margin: 0; }
  button { border: 1px solid rgba(0,0,0,0.08); background: #fff; border-radius: 10px; padding: 6px 10px; font: inherit; }
  button.primary { background: #18181B; color: #fff; border-color: transparent; }
  .card { background: #fff; border: 1px solid rgba(0,0,0,0.07); border-radius: 16px; padding: 16px; box-shadow: 0 8px 28px rgba(0,0,0,0.055); }
  .meta { color: #71717A; font-size: 12px; margin-bottom: 8px; }
  input[type="range"] { width: 100%; }
</style>
</head>
<body>
<header>
  <h1 id="title"></h1>
  <div>
    <button type="button" id="prev">Prev</button>
    <button type="button" id="play" class="primary">Play</button>
    <button type="button" id="next">Next</button>
  </div>
</header>
<main>
  <input id="scrub" type="range" min="0" value="0">
  <article class="card">
    <p class="meta" id="meta"></p>
    <div id="body"></div>
  </article>
</main>
<script>
const payload = ${payload};
const nodes = payload.nodes || [];
let index = 0;
let timer = 0;
const title = document.getElementById('title');
const meta = document.getElementById('meta');
const body = document.getElementById('body');
const scrub = document.getElementById('scrub');
title.textContent = payload.title || 'Shared board';
scrub.max = String(Math.max(0, nodes.length - 1));
function label(node) {
  const data = node.data || {};
  if (data.title) return data.title;
  if (data.markdown) return String(data.markdown).slice(0, 180);
  if (data.meta && data.meta.displayName) return data.meta.displayName;
  return node.type || 'Node';
}
function render() {
  const node = nodes[index];
  scrub.value = String(index);
  meta.textContent = nodes.length ? 'Step ' + (index + 1) + ' of ' + nodes.length : 'Empty board';
  body.textContent = node ? label(node) : 'Nothing to replay';
}
function stop() { if (timer) { clearInterval(timer); timer = 0; } document.getElementById('play').textContent = 'Play'; }
document.getElementById('play').onclick = function () {
  if (timer) { stop(); return; }
  this.textContent = 'Pause';
  timer = setInterval(function () {
    index = nodes.length ? (index + 1) % nodes.length : 0;
    render();
  }, 900);
};
document.getElementById('prev').onclick = function () { stop(); index = Math.max(0, index - 1); render(); };
document.getElementById('next').onclick = function () { stop(); index = Math.min(Math.max(0, nodes.length - 1), index + 1); render(); };
scrub.oninput = function () { stop(); index = Number(scrub.value) || 0; render(); };
render();
</script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    if (char === '&') return '&amp;';
    if (char === '<') return '&lt;';
    if (char === '>') return '&gt;';
    if (char === '"') return '&quot;';
    return '&#39;';
  });
}

function adoptRemixed(title: string, source: BoardDocument): BoardDocument {
  const now = Date.now();
  const created: BoardDocument = {
    ...structuredClone(source),
    id: newId('b'),
    name: validateName(title),
    revision: 1,
    createdAt: now,
    updatedAt: now,
    viewMode: 'canvas',
    lastViewport: { x: 0, y: 0, zoom: 1 },
  };
  delete created.folder;
  db().boards.push(created);
  rememberHistory(created);
  persist();
  return structuredClone(created);
}

function remixTitle(title: string): string {
  const base = `${title.trim() || 'Shared board'} (Remix)`;
  return base.length > 180 ? `${base.slice(0, 177)}…` : base;
}

function readPortablePackage(raw: string): BoardDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ApiError('serializationError', 'Bundle could not be read');
  }
  const bundle = isRecord(parsed) && isRecord(parsed.bundle) ? parsed.bundle : parsed;
  if (!isRecord(bundle) || !isBoardDocument(bundle.document)) {
    throw new ApiError('serializationError', 'Bundle is missing a board');
  }
  if (bundle.allowRemix === false) throw new ApiError('providerError', 'Remix is turned off for this share');
  const title = asString(bundle.title) || bundle.document.name;
  return adoptRemixed(remixTitle(title), bundle.document);
}

function importShareFromFile(): Promise<BoardDocument | null> {
  if (typeof document === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.branchspace,application/json';
    let settled = false;
    const finish = (value: BoardDocument | null) => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(value);
    };
    input.addEventListener('cancel', () => finish(null));
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      if (!file) {
        finish(null);
        return;
      }
      const reader = new FileReader();
      reader.addEventListener('error', () => finish(null));
      reader.addEventListener('load', () => {
        try {
          finish(readPortablePackage(typeof reader.result === 'string' ? reader.result : ''));
        } catch {
          finish(null);
        }
      });
      reader.readAsText(file);
    });
    document.body.append(input);
    input.click();
  });
}

export const syncGetConfig = (): Promise<SyncConfig> => call('sync_get_config', {}, () => cloneSyncConfig());

export const syncUpdateConfig = (config: SyncConfig): Promise<SyncConfig> =>
  call('sync_update_config', { config }, () => previewUpdateConfig(config));

export const syncSetToken = (token: string): Promise<void> =>
  call('sync_set_token', { token }, () => {
    const trimmed = token.trim();
    if (!trimmed) throw new ApiError('invalidId', 'Token is empty');
    relayToken = trimmed;
    syncState().config.hasRelayToken = true;
    syncState().relay.hasToken = true;
    persist();
    emitStatus();
  });

export const syncClearToken = (): Promise<void> =>
  call('sync_clear_token', {}, () => {
    relayToken = '';
    syncState().config.hasRelayToken = false;
    syncState().relay.hasToken = false;
    persist();
    emitStatus();
  });

export const syncPickFolder = (): Promise<SyncConfig | null> =>
  call('sync_pick_folder', {}, () => previewUpdateConfig({ ...syncState().config, folderDisplayName: 'BranchSpaceSync' }));

export const syncStartLocalRelay = (port?: number, allowLan?: boolean): Promise<LocalRelayStatus> =>
  call('sync_start_local_relay', { port, allowLan }, () => {
    const sync = syncState();
    const chosen = normalizePort(port ?? sync.config.localRelayPort);
    const lan = allowLan ?? sync.config.localRelayLan;
    sync.config.localRelayPort = chosen;
    sync.config.localRelayLan = lan;
    sync.relay = {
      running: true,
      bindAddr: lan ? `0.0.0.0:${chosen}` : `127.0.0.1:${chosen}`,
      localUrl: `http://127.0.0.1:${chosen}`,
      ...(lan ? { tailscaleUrl: `http://100.64.1.1:${chosen}` } : {}),
      hasToken: relayToken.length > 0,
    };
    if (sync.config.mode === 'relay' && sync.config.relayUrl && relayToken) sync.connection = 'live';
    persist();
    emitStatus();
    return structuredClone(sync.relay);
  });

export const syncStopLocalRelay = (): Promise<LocalRelayStatus> =>
  call('sync_stop_local_relay', {}, () => {
    const sync = syncState();
    sync.relay = { running: false, hasToken: relayToken.length > 0 };
    if (sync.connection === 'live') sync.connection = sync.config.mode === 'off' ? 'off' : 'idle';
    persist();
    emitStatus();
    return structuredClone(sync.relay);
  });

export const syncTestConnection = (): Promise<SyncStatusSnapshot> =>
  call('sync_test_connection', {}, () => {
    const sync = syncState();
    delete sync.lastError;
    if (sync.config.mode === 'off') sync.connection = 'off';
    else if (sync.config.mode === 'relay') {
      if (!sync.config.relayUrl) {
        sync.connection = 'error';
        sync.lastError = 'Relay URL is not configured';
      } else if (!relayToken) {
        sync.connection = 'offline';
        sync.lastError = 'Sync token is not configured';
      } else sync.connection = 'live';
    } else if (!sync.config.hasFolderTarget) {
      sync.connection = 'error';
      sync.lastError = 'No sync folder is selected';
    } else sync.connection = 'idle';
    persist();
    return emitStatus();
  });

export const syncStatus = (): Promise<SyncStatusSnapshot> => call('sync_status', {}, () => currentSnapshot());

export const syncListRemote = (): Promise<RemoteSyncList> => call('sync_list_remote', {}, () => previewRemoteList());

export const syncBoardEnable = (boardId: string): Promise<SyncResult> =>
  call('sync_board_enable', { boardId }, () => {
    requireBoard(boardId);
    const sync = syncState();
    if (!sync.config.syncedBoardIds.includes(boardId)) {
      sync.config.syncedBoardIds = [...sync.config.syncedBoardIds, boardId];
    }
    const result = previewPush(boardId);
    return { ...result, action: 'enabled' };
  });

export const syncBoardDisable = (boardId: string, removeRemote?: boolean): Promise<SyncConfig> =>
  call('sync_board_disable', { boardId, removeRemote }, () => {
    const sync = syncState();
    sync.config.syncedBoardIds = sync.config.syncedBoardIds.filter((id) => id !== boardId);
    if (removeRemote) sync.remoteDocs = sync.remoteDocs.filter((document) => document.id !== boardId);
    persist();
    emitStatus();
    return cloneSyncConfig();
  });

export const syncBoardPush = (boardId: string): Promise<SyncResult> =>
  call('sync_board_push', { boardId }, () => previewPush(boardId));

export const syncBoardPull = (boardId: string): Promise<SyncResult> =>
  call('sync_board_pull', { boardId }, () => previewPull(boardId));

export const syncNow = (): Promise<SyncResult[]> =>
  call('sync_now', {}, () => {
    const sync = syncState();
    if (sync.config.mode === 'off') {
      sync.connection = 'off';
      emitStatus();
      return [];
    }
    sync.connection = 'syncing';
    delete sync.lastError;
    emitStatus();
    const results = trackedBoardIds()
      .filter((boardId) => db().boards.some((board) => board.id === boardId))
      .map((boardId) => previewPush(boardId));
    sync.lastSyncedAt = Date.now();
    sync.connection = sync.config.mode === 'relay' && sync.config.relayUrl && relayToken ? 'live' : 'idle';
    persist();
    emitStatus();
    return results;
  });

export const sharePrepare = (boardId: string): Promise<SharePrepared> =>
  call('share_prepare', { boardId }, () => {
    const board = requireBoard(boardId);
    const staged = stageShare(board, {
      title: board.name,
      includeDeletedNodes: false,
      foldLongMessages: true,
      allowRemix: false,
      hiddenNodeIds: [],
    });
    const existing = publishedRecord(boardId);
    const historyLength = db().history[boardId]?.length ?? 0;
    const steps = historyLength > 0 ? historyLength : staged.document.nodes.length;
    return {
      boardId,
      defaultTitle: staged.choices.title,
      nodeCount: staged.document.nodes.length,
      stepCount: steps,
      audit: staged.audit,
      ...(existing
        ? {
            existingSlug: existing.slug,
            existingShareUrl: existing.shareUrl,
            ...(existing.remixUrl ? { existingRemixUrl: existing.remixUrl } : {}),
          }
        : {}),
      choices: staged.choices,
    };
  });

export const sharePublish = (boardId: string, choices: ShareChoices): Promise<SharePublished> =>
  call('share_publish', { boardId, choices }, () => {
    const board = requireBoard(boardId);
    const { base } = requireRelay();
    const staged = stageShare(board, choices);
    const existing = publishedRecord(boardId);
    const slug = existing?.slug ?? shareSlug();
    const shareUrl = `${base}/s/${slug}`;
    const published: PreviewPublished = {
      boardId,
      slug,
      title: staged.choices.title,
      allowRemix: choices.allowRemix,
      shareUrl,
      ...(choices.allowRemix ? { remixUrl: `${shareUrl}?remix=1` } : {}),
      publishedAt: Date.now(),
      document: staged.document,
    };
    syncState().published = [...syncState().published.filter((item) => item.boardId !== boardId), published];
    persist();
    return {
      boardId,
      slug,
      shareUrl,
      ...(published.remixUrl ? { remixUrl: published.remixUrl } : {}),
      publishedAt: published.publishedAt,
      title: published.title,
      allowRemix: published.allowRemix,
    };
  });

export const shareUnpublish = (boardId: string): Promise<ShareStatus> =>
  call('share_unpublish', { boardId }, () => {
    requireBoard(boardId);
    syncState().published = syncState().published.filter((item) => item.boardId !== boardId);
    persist();
    return { boardId, published: false, allowRemix: false };
  });

export const shareStatus = (boardId: string): Promise<ShareStatus> =>
  call('share_status', { boardId }, () => {
    const existing = publishedRecord(boardId);
    if (!existing) return { boardId, published: false, allowRemix: false };
    return {
      boardId,
      published: true,
      slug: existing.slug,
      shareUrl: existing.shareUrl,
      ...(existing.remixUrl ? { remixUrl: existing.remixUrl } : {}),
      publishedAt: existing.publishedAt,
      title: existing.title,
      allowRemix: existing.allowRemix,
    };
  });

export const shareExportHtml = (boardId: string, choices: ShareChoices): Promise<ShareExportResult | null> =>
  call('share_export_html', { boardId, choices }, () => {
    const board = requireBoard(boardId);
    const staged = stageShare(board, choices);
    const fileName = `${fileStem(staged.choices.title)}.html`;
    const byteLen = downloadText(fileName, 'text/html', standaloneHtml(staged.choices.title, staged.document));
    return { fileName, byteLen, audit: staged.audit };
  });

export const shareExportBundle = (boardId: string, choices: ShareChoices): Promise<ShareExportResult | null> =>
  call('share_export_bundle', { boardId, choices }, () => {
    const board = requireBoard(boardId);
    const staged = stageShare(board, choices);
    const fileName = `${fileStem(staged.choices.title)}.branchspace`;
    const body = JSON.stringify({
      bundle: {
        version: 1,
        title: staged.choices.title,
        publishedAt: Date.now(),
        allowRemix: choices.allowRemix,
        foldLongMessages: choices.foldLongMessages,
        includeDeletedNodes: choices.includeDeletedNodes,
        document: staged.document,
      },
    });
    const byteLen = downloadText(fileName, 'application/json', body);
    return { fileName, byteLen, audit: staged.audit };
  });

export const shareExportJsonCanvas = (boardId: string, choices: ShareChoices): Promise<ShareExportResult | null> =>
  call('share_export_json_canvas', { boardId, choices }, () => {
    const board = requireBoard(boardId);
    const staged = stageShare(board, choices);
    const fileName = `${fileStem(staged.choices.title)}.canvas`;
    const body = JSON.stringify(
      {
        nodes: staged.document.nodes.map((node) => ({
          id: node.id,
          type: node.data.kind === 'group' ? 'group' : 'text',
          x: Math.round(node.position.x),
          y: Math.round(node.position.y),
          width: Math.round(node.width ?? 360),
          height: Math.round(node.height ?? 240),
          ...(node.data.kind === 'group'
            ? { label: node.data.title }
            : { text: node.data.kind === 'note' ? node.data.markdown : node.id }),
        })),
        edges: staged.document.edges.map((edge) => ({
          id: edge.id,
          fromNode: edge.source,
          toNode: edge.target,
          toEnd: 'arrow',
          ...(edge.label ? { label: edge.label } : {}),
        })),
      },
      null,
      2,
    );
    const byteLen = downloadText(fileName, 'application/json', body);
    return { fileName, byteLen, audit: staged.audit };
  });

export const shareImportJsonCanvas = (rawJson: string, boardName: string): Promise<BoardDocument> =>
  call('share_import_json_canvas', { rawJson, boardName }, () => {
    throw new Error('JSON Canvas import requires the desktop runtime.');
  });

export const shareRemixFromUrl = (url: string): Promise<BoardDocument> =>
  call('share_remix_from_url', { url }, () => {
    const slug = slugFromShareUrl(url);
    const existing = syncState().published.find((item) => item.slug === slug);
    if (!existing) throw new ApiError('invalidId', 'Share link was not found');
    if (!existing.allowRemix) throw new ApiError('providerError', 'Remix is turned off for this share');
    return adoptRemixed(remixTitle(existing.title), existing.document);
  });

export const shareRemixFromFile = (): Promise<BoardDocument | null> =>
  call('share_remix_from_file', {}, () => importShareFromFile());

export async function onSyncStatus(handler: (snapshot: SyncStatusSnapshot) => void): Promise<() => void> {
  if (!isTauriRuntime()) return previewListen('sync://status', (payload) => handler(payload as SyncStatusSnapshot));
  return listen<SyncStatusSnapshot>('sync://status', (event) => handler(event.payload));
}

export async function onSyncRemoteUpdated(
  handler: (payload: { boardId: string; remoteRevision: number; deviceId: string; action?: string }) => void,
): Promise<() => void> {
  type SyncRemoteUpdated = { boardId: string; remoteRevision: number; deviceId: string; action?: string };
  if (!isTauriRuntime()) {
    return previewListen('sync://remote-updated', (payload) =>
      handler(payload as SyncRemoteUpdated),
    );
  }
  return listen<SyncRemoteUpdated>('sync://remote-updated', (event) =>
    handler(event.payload),
  );
}

export function errorPayload(error: unknown): CoreErrorPayload {
  if (error instanceof ApiError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: 'ioError', message: error.message };
  return { code: 'ioError', message: 'Unknown error' };
}

export const api = {
  isTauriRuntime,
  assetUrl,
  resetBrowserPreview,
  listenBoardChanged,
  listenBridgeRequests,
  listenApprovalsChanged,
  onApprovalsChanged,
  onFilesDropped,
  listenQuickOpen,
  onOpenSettings,
  appPing,
  getAppPaths,
  boardList,
  boardLoad,
  boardCreate,
  boardRename,
  boardDuplicate,
  boardMove,
  boardDelete,
  boardSave,
  boardSearch,
  boardHistory,
  folderList,
  folderCreate,
  folderRename,
  folderDelete,
  configGet,
  configUpdate,
  providerUpsert,
  providerDelete,
  providerSetCredential,
  providerClearCredential,
  modelsList,
  modelsRefresh,
  personaUpsert,
  personaDelete,
  skillsRefresh,
  cliRefresh,
  cliLogin,
  mcpUpsert,
  mcpDelete,
  mcpSetSecret,
  pickFiles,
  pickDirectory,
  importNodeFiles,
  webScrape,
  mediaPostResolve,
  mediaExtractStills,
  openExternalUrl,
  revealNodeFile,
  openNodeFile,
  saveTextExport,
  exportNodeAsset,
  nodeExtractWithReader,
  stageApproval,
  approvalsListPending,
  approvalsResolve,
  turnsListActive,
  chatStream,
  chatCancel,
  editTextAi,
  generateImage,
  generateTitle,
  transcribeAudio,
  bridgeRespond,
  quickWindowShow,
  quickWindowHide,
  quickWindowToggle,
  quickWindowSetMode,
  quickSaveNote,
  quickOpenBoard,
  syncGetConfig,
  syncUpdateConfig,
  syncSetToken,
  syncClearToken,
  syncPickFolder,
  syncStartLocalRelay,
  syncStopLocalRelay,
  syncTestConnection,
  syncStatus,
  syncListRemote,
  syncBoardEnable,
  syncBoardDisable,
  syncBoardPush,
  syncBoardPull,
  syncNow,
  sharePrepare,
  sharePublish,
  shareUnpublish,
  shareStatus,
  shareExportHtml,
  shareExportBundle,
  shareExportJsonCanvas,
  shareImportJsonCanvas,
  shareRemixFromUrl,
  shareRemixFromFile,
  onSyncStatus,
  onSyncRemoteUpdated,
  errorPayload,
  defaultAppConfig,
  defaultModelGroups,
};
