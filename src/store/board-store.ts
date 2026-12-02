import { create } from 'zustand';
import { uniqueBoardName } from '../lib/board-names';
import { collectAncestorEdgeIds } from '../lib/context-plan';
import { computeElkLayout } from '../lib/layout';
import { modulesApi } from '../lib/modules-api';
import { findFreeSpot, type Rect } from '../lib/placement';
import { planRelatedExpansion } from '../modules/vellote/canvas/expand-related';
import type { PageView, RelevanceIndex } from '../modules/vellote/types';
import {
  ApiError,
  api,
  type BoardChanged,
  type BoardSummary,
  type PendingApproval,
} from '../lib/api';
import type {
  ApprovalDecision,
  BoardDocument,
  BoardEdge,
  BoardNode,
  ChatMessage,
  ChatNodeData,
  NodeData,
  NodePosition,
  NodeType,
  ViewMode,
} from '../lib/bindings';
import { useSettingsStore, type UiSound } from './settings-store';

export const SETTINGS_TABS = [
  'personas',
  'skills',
  'subscription',
  'apiProviders',
  'ollama',
  'custom',
  'connectors',
  'models',
  'shortcuts',
  'system',
  'syncShare',
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

export type CanvasContextMenu =
  | {
      kind?: 'pane';
      x: number;
      y: number;
      nodeId?: string;
    }
  | {
      kind: 'node';
      x: number;
      y: number;
      nodeId: string;
    }
  | {
      kind: 'selection';
      x: number;
      y: number;
      nodeIds: string[];
    }
  | {
      kind: 'edge';
      x: number;
      y: number;
      edgeId: string;
      isRelevance?: boolean;
      sourceNodeId?: string;
      targetNodeId?: string;
      reason?: string;
      currentLabel?: string | null;
    };

export type ToastTone = 'info' | 'warning' | 'error';

type LiveViewport = { x: number; y: number; zoom: number };
type CanvasBounds = { width: number; height: number };

export type Toast = {
  id: string;
  message: string;
  tone: ToastTone;
};

type UndoFrame = {
  expectedRevision: number;
  snapshot: BoardDocument;
};

const UNDO_LIMIT = 100;
const BRANCH_WIDTH = 600;
const BRANCH_GAP = 64;

const NODE_SIZE: Record<NodeType, { width: number; height: number }> = {
  chat: { width: 520, height: 500 },
  image: { width: 360, height: 320 },
  document: { width: 280, height: 320 },
  note: { width: 320, height: 420 },
  webpage: { width: 360, height: 260 },
  mediaPost: { width: 360, height: 280 },
  sketch: { width: 440, height: 320 },
  group: { width: 480, height: 360 },
  deck: { width: 280, height: 340 },
  page: { width: 340, height: 380 },
};

const PAGE_GAP = 24;

type BoardState = {
  boards: BoardSummary[];
  folders: string[];
  document: BoardDocument | null;
  liveViewport: LiveViewport | null;
  canvasBounds: CanvasBounds | null;
  setLiveViewport: (viewport: LiveViewport, bounds?: CanvasBounds) => void;
  undoStack: UndoFrame[];
  redoStack: UndoFrame[];
  streamingNodeIds: string[];
  animatedEdgeIds: string[];
  selectedNodeIds: string[];
  viewMode: ViewMode;
  activeNoteId: string | null;
  pendingApprovals: PendingApproval[];
  activeApprovalIndex: number;
  focusNodeId: string | null;
  focusNodeRequestId: number;
  searchOpen: boolean;
  settingsOpen: boolean;
  activeSettingsTab: SettingsTab;
  replayOpen: boolean;
  shareOpen: boolean;
  remixOpen: boolean;
  contextMenu: CanvasContextMenu | null;
  toasts: Toast[];
  pushToast: (message: string, tone?: ToastTone) => void;
  dismissToast: (id: string) => void;
  sidebarOpen: boolean;
  loadInitial: () => Promise<void>;
  createBoard: (name?: string, folder?: string) => Promise<string | null>;
  selectBoard: (boardId: string) => Promise<void>;
  renameBoard: (boardId: string, name: string) => Promise<void>;
  duplicateBoard: (boardId: string) => Promise<string | null>;
  moveBoard: (boardId: string, folder: string | null) => Promise<void>;
  deleteBoard: (boardId: string) => Promise<void>;
  createFolder: (name: string) => Promise<void>;
  renameFolder: (name: string, nextName: string) => Promise<void>;
  deleteFolder: (name: string) => Promise<void>;
  addNode: (type: NodeType, at?: NodePosition) => Promise<string | null>;
  updateNodeData: (nodeId: string, data: NodeData) => Promise<void>;
  updateNoteMarkdownSafe: (boardId: string, nodeId: string, expectedMarkdown: string, nextMarkdown: string) => Promise<{ status: 'saved' } | { status: 'conflict'; remoteMarkdown: string }>;
  updateNodePosition: (nodeId: string, position: NodePosition) => Promise<void>;
  resizeNode: (nodeId: string, width: number, height: number, data?: NodeData, position?: NodePosition) => Promise<void>;
  setNodeColor: (nodeId: string, color: string | null) => Promise<void>;
  deleteNodes: (nodeIds: string[]) => Promise<void>;
  duplicateSelected: () => Promise<void>;
  copySelected: () => void;
  pasteNodes: () => Promise<void>;
  moveNodesAfterDrag: (moved: Array<{ id: string; position: NodePosition }>) => Promise<void>;
  connectNodes: (source: string, target: string, sourceHandle?: string, targetHandle?: string) => Promise<void>;
  deleteEdges: (edgeIds: string[]) => Promise<void>;
  createBranch: (sourceNodeId: string, branchFromMessageId?: string) => Promise<string | null>;
  createBranchFromSelection: (sourceNodeId: string, passage: string) => Promise<string | null>;
  alignTop: () => Promise<void>;
  distributeHorizontal: () => Promise<void>;
  distributeVertical: () => Promise<void>;
  groupSelected: () => Promise<void>;
  stackSelected: () => Promise<void>;
  ungroupNode: (nodeId: string) => Promise<void>;
  unstackDeck: (nodeId: string) => Promise<void>;
  toggleDeckExpanded: (nodeId: string) => Promise<void>;
  tidyUpLayout: (nodeIds?: string[]) => Promise<void>;
  pushPendingApproval: (approval: PendingApproval) => void;
  setPendingApprovals: (approvals: PendingApproval[]) => void;
  resolveApproval: (decision: ApprovalDecision) => Promise<void>;
  adoptReloadedBoard: (document: BoardDocument, preserveStreamingExceptNodeId?: string) => void;
  syncFromBackendChanged: (change: BoardChanged) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  setSelectedNodeIds: (nodeIds: string[]) => void;
  setViewMode: (mode: ViewMode) => Promise<void>;
  setActiveNoteId: (nodeId: string | null) => void;
  setSearchOpen: (open: boolean) => void;
  setSettingsOpen: (open: boolean, tab?: SettingsTab) => void;
  setActiveSettingsTab: (tab: SettingsTab) => void;
  setReplayOpen: (open: boolean) => void;
  setShareOpen: (open: boolean) => void;
  setRemixOpen: (open: boolean) => void;
  setSidebarOpen: (open: boolean) => void;
  openContextMenu: (menu: CanvasContextMenu) => void;
  closeContextMenu: () => void;
  focusNode: (nodeId: string, options?: { keepSearchOpen?: boolean }) => void;
  setNodeStreaming: (nodeId: string, streaming: boolean) => void;
  placePage: (pageId: string, position?: NodePosition) => Promise<string>;
  appendNodesAndEdges: (
    boardId: string,
    append: (current: BoardDocument) => { nodes: BoardNode[]; edges: BoardEdge[] } | null,
  ) => Promise<BoardDocument | null>;
  createAndPlacePage: (title?: string, markdown?: string, position?: NodePosition) => Promise<string>;
  expandRelatedPages: (sourceNodeId: string) => Promise<{ added: number; alreadyPlaced: number; remaining: number }>;
  setEdgeLabel: (edgeId: string, label: string | null) => Promise<void>;
  pinRelevanceEdge: (sourceNodeId: string, targetNodeId: string, label?: string) => Promise<void>;
  reverseEdge: (edgeId: string) => Promise<void>;
};

const initialData = {
  boards: [] as BoardSummary[],
  folders: [] as string[],
  document: null as BoardDocument | null,
  liveViewport: null as LiveViewport | null,
  canvasBounds: null as CanvasBounds | null,
  undoStack: [] as UndoFrame[],
  redoStack: [] as UndoFrame[],
  streamingNodeIds: [] as string[],
  animatedEdgeIds: [] as string[],
  selectedNodeIds: [] as string[],
  viewMode: 'canvas' as ViewMode,
  activeNoteId: null as string | null,
  pendingApprovals: [] as PendingApproval[],
  activeApprovalIndex: 0,
  focusNodeId: null as string | null,
  focusNodeRequestId: 0,
  searchOpen: false,
  settingsOpen: false,
  activeSettingsTab: 'system' as SettingsTab,
  replayOpen: false,
  shareOpen: false,
  remixOpen: false,
  contextMenu: null as CanvasContextMenu | null,
  toasts: [],
  sidebarOpen: true,
};

let boot: Promise<void> | null = null;
let stopChanged: (() => void) | null = null;
let stopRemoteUpdated: (() => void) | null = null;
let shortcutsBound = false;
let chain: Promise<void> = Promise.resolve();
const removedBoardIds = new Set<string>();
const pagePlacementFlights = new Map<string, Promise<string>>();

function missingBoard(error: unknown): boolean {
  return error instanceof ApiError && (error.code === 'notFound' || error.code === 'invalidId');
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function nodeOccupied(node: BoardNode): Rect {
  const fallback = NODE_SIZE[node.type];
  return {
    x: node.position.x,
    y: node.position.y,
    width: node.width ?? node.style?.width ?? fallback.width,
    height: node.height ?? node.style?.height ?? fallback.height,
  };
}

function lowestPageNode(nodes: readonly BoardNode[], pageId: string): BoardNode | null {
  let found: BoardNode | null = null;
  for (const node of nodes) {
    if (node.data.kind !== 'page' || node.data.pageId !== pageId) continue;
    if (!found || node.id < found.id) found = node;
  }
  return found;
}

function lowestPageNodeIds(nodes: readonly BoardNode[]): Map<string, string> {
  const placed = new Map<string, string>();
  for (const node of nodes) {
    if (node.data.kind !== 'page') continue;
    const current = placed.get(node.data.pageId);
    if (current === undefined || node.id < current) placed.set(node.data.pageId, node.id);
  }
  return placed;
}

function clampEdgeLabel(label: string | null): string | undefined {
  const trimmed = (label ?? '').trim();
  if (!trimmed) return undefined;
  const clamped = Array.from(trimmed).slice(0, 24).join('');
  return clamped || undefined;
}

function handleForRole(handle: string | undefined, role: 'source' | 'target'): string {
  if (role === 'target') return 'in';
  return handle === 'bottom' ? 'bottom' : 'out';
}

function reversedHandles(sourceHandle?: string, targetHandle?: string): { sourceHandle: string; targetHandle: string } {
  return {
    sourceHandle: handleForRole(targetHandle, 'source'),
    targetHandle: handleForRole(sourceHandle, 'target'),
  };
}

function sameDirectedConnection(
  edge: BoardEdge,
  source: string,
  target: string,
  sourceHandle: string,
  targetHandle: string,
): boolean {
  return edge.source === source
    && edge.target === target
    && handleForRole(edge.sourceHandle, 'source') === sourceHandle
    && handleForRole(edge.targetHandle, 'target') === targetHandle;
}

export type ReverseEdgePlan =
  | { kind: 'missing' }
  | { kind: 'duplicate' }
  | { kind: 'cycle' }
  | { kind: 'reverse'; source: string; target: string; sourceHandle: string; targetHandle: string };

export function planReverseEdge(document: BoardDocument, edgeId: string): ReverseEdgePlan {
  const edge = document.edges.find((item) => item.id === edgeId);
  if (!edge) return { kind: 'missing' };
  const source = edge.target;
  const target = edge.source;
  const handles = reversedHandles(edge.sourceHandle, edge.targetHandle);
  if (document.edges.some((item) => item.id !== edge.id && sameDirectedConnection(item, source, target, handles.sourceHandle, handles.targetHandle))) {
    return { kind: 'duplicate' };
  }
  if (reaches(document.edges, edge.id, target, source)) return { kind: 'cycle' };
  return { kind: 'reverse', source, target, sourceHandle: handles.sourceHandle, targetHandle: handles.targetHandle };
}

function reaches(edges: readonly BoardEdge[], excludeId: string, from: string, to: string): boolean {
  if (from === to) return true;
  const next = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.id === excludeId) continue;
    const list = next.get(edge.source);
    if (list) list.push(edge.target);
    else next.set(edge.source, [edge.target]);
  }
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    for (const child of next.get(node) ?? []) {
      if (child === to) return true;
      stack.push(child);
    }
  }
  return false;
}

async function liveModules(): Promise<{ pageViews: Record<string, PageView>; relevance: RelevanceIndex; publishPage: (page: PageView) => void }> {
  const { useModulesStore, pageSummary } = await import('./modules-store');
  const state = useModulesStore.getState();
  return {
    pageViews: state.pageViews,
    relevance: state.relevance,
    publishPage(page) {
      useModulesStore.setState((current) => ({
        pages: current.pages.some((entry) => entry.pageId === page.pageId)
          ? current.pages.map((entry) => (entry.pageId === page.pageId ? pageSummary(page) : entry))
          : [...current.pages, pageSummary(page)],
        pageViews: { ...current.pageViews, [page.pageId]: page },
      }));
    },
  };
}

function focusPlaced(nodeId: string): void {
  const state = useBoardStore.getState();
  useBoardStore.setState({
    selectedNodeIds: [nodeId],
    focusNodeId: nodeId,
    focusNodeRequestId: state.focusNodeRequestId + 1,
  });
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function clampApprovalIndex(index: number, length: number): number {
  if (length === 0) return 0;
  return Math.min(index, length - 1);
}

function animatedFor(document: BoardDocument | null, streamingNodeIds: string[]): string[] {
  if (!document) return [];
  const ids = new Set<string>();
  for (const nodeId of streamingNodeIds) {
    for (const edgeId of collectAncestorEdgeIds(document.edges, nodeId)) ids.add(edgeId);
  }
  return [...ids];
}

function preserveActiveStreamingNodes(
  state: { document: BoardDocument | null; streamingNodeIds: string[] },
  incoming: BoardDocument,
  preserveStreamingExceptNodeId?: string,
): BoardDocument {
  const live = state.document;
  if (!live || live.id !== incoming.id) return incoming;
  const preserveIds = new Set(
    state.streamingNodeIds.filter((nodeId) => nodeId !== preserveStreamingExceptNodeId),
  );
  if (preserveIds.size === 0) return incoming;
  const liveById = new Map(live.nodes.map((node) => [node.id, node] as const));
  return {
    ...incoming,
    nodes: incoming.nodes.map((node) => {
      if (!preserveIds.has(node.id) || node.data.kind !== 'chat') return node;
      const liveNode = liveById.get(node.id);
      if (!liveNode || liveNode.data.kind !== 'chat' || !liveNode.data.isStreaming) return node;
      return {
        ...node,
        data: { ...node.data, messages: liveNode.data.messages, isStreaming: true },
      };
    }),
  };
}

function toSummary(document: BoardDocument): BoardSummary {
  return {
    id: document.id,
    name: document.name,
    ...(document.folder ? { folder: document.folder } : {}),
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

function signature(document: BoardDocument): string {
  return JSON.stringify({
    name: document.name,
    folder: document.folder ?? null,
    viewMode: document.viewMode,
    nodes: document.nodes,
    edges: document.edges,
  });
}

function mergeRustOwnedNodeFields(target: BoardNode, source: BoardNode): void {
  const targetData = target.data;
  const sourceData = source.data;
  if (targetData.kind === 'chat' && sourceData.kind === 'chat') {
    targetData.messages = clone(sourceData.messages);
    targetData.isStreaming = sourceData.isStreaming;
    return;
  }
  if (targetData.kind === 'image' && sourceData.kind === 'image') {
    if (sourceData.storageName !== undefined) targetData.storageName = sourceData.storageName;
    if (sourceData.generation !== undefined) targetData.generation = clone(sourceData.generation);
    return;
  }
  if (targetData.kind === 'document' && sourceData.kind === 'document') {
    targetData.meta = clone(sourceData.meta);
    if (sourceData.text !== undefined) targetData.text = sourceData.text;
    else delete targetData.text;
    if (sourceData.spreadsheet !== undefined) targetData.spreadsheet = clone(sourceData.spreadsheet);
    else delete targetData.spreadsheet;
    return;
  }
  if (targetData.kind === 'webpage' && sourceData.kind === 'webpage') {
    if (sourceData.excerpt !== undefined) targetData.excerpt = sourceData.excerpt;
    else delete targetData.excerpt;
    if (sourceData.markdown !== undefined) targetData.markdown = sourceData.markdown;
    else delete targetData.markdown;
    return;
  }
  if (targetData.kind === 'mediaPost' && sourceData.kind === 'mediaPost') {
    if (sourceData.transcript !== undefined) targetData.transcript = sourceData.transcript;
    else delete targetData.transcript;
    if (sourceData.thumbnailStorageName !== undefined) targetData.thumbnailStorageName = sourceData.thumbnailStorageName;
    else delete targetData.thumbnailStorageName;
  }
}

function mergeRustOwnedSnapshot(snapshot: BoardDocument, reloaded: BoardDocument): BoardDocument {
  const next = clone(snapshot);
  const latest = new Map(reloaded.nodes.map((node) => [node.id, node] as const));
  for (const node of next.nodes) {
    const source = latest.get(node.id);
    if (source) mergeRustOwnedNodeFields(node, source);
  }
  return next;
}

function viewportCenter(document: BoardDocument, width: number, height: number): NodePosition {
  const state = useBoardStore.getState();
  const viewport = (state.document?.id === document.id ? state.liveViewport : null) ?? document.lastViewport;
  const zoom = viewport.zoom || 1;
  const viewWidth = state.canvasBounds?.width ?? (typeof window !== 'undefined' ? window.innerWidth : 1280);
  const viewHeight = state.canvasBounds?.height ?? (typeof window !== 'undefined' ? window.innerHeight : 800);
  return {
    x: (viewWidth / 2 - viewport.x) / zoom - width / 2,
    y: (viewHeight / 2 - viewport.y) / zoom - height / 2,
  };
}

function defaultData(type: NodeType): NodeData {
  switch (type) {
    case 'chat':
      return { kind: 'chat', chatMode: 'agent', contextMode: 'smart', messages: [], isStreaming: false };
    case 'image':
      return { kind: 'image' };
    case 'document':
      return { kind: 'document', meta: { displayName: 'Untitled document' } };
    case 'note':
      return { kind: 'note', markdown: '', size: 'portrait', version: 1 };
    case 'webpage':
      return { kind: 'webpage', url: '' };
    case 'mediaPost':
      return { kind: 'mediaPost', platform: 'youtube', url: '' };
    case 'sketch':
      return { kind: 'sketch', strokes: [] };
    case 'group':
      return { kind: 'group', title: 'Untitled group' };
    case 'deck':
      return { kind: 'deck', title: 'Deck', memberOrder: [], expanded: false };
    case 'page':
      return { kind: 'page', pageId: '' };
    default: {
      const exhaustive: never = type;
      return exhaustive;
    }
  }
}

function makeNode(type: NodeType, position: NodePosition, size = NODE_SIZE[type]): BoardNode {
  return {
    id: newId('n'),
    type,
    position,
    width: size.width,
    height: size.height,
    data: defaultData(type),
  };
}

function message(role: ChatMessage['role'], text: string): ChatMessage {
  return {
    id: newId('m'),
    role,
    parts: [{ kind: 'text', text }],
    createdAt: Date.now(),
    isStreaming: false,
  };
}

function chatSettings(data: ChatNodeData): Pick<ChatNodeData, 'chatMode' | 'contextMode' | 'providerId' | 'modelId' | 'reasoningEffort'> {
  return {
    chatMode: data.chatMode,
    contextMode: data.contextMode,
    ...(data.providerId ? { providerId: data.providerId } : {}),
    ...(data.modelId ? { modelId: data.modelId } : {}),
    ...(data.reasoningEffort ? { reasoningEffort: data.reasoningEffort } : {}),
  };
}

function sliceTranscript(messages: ChatMessage[], branchFromMessageId: string | undefined): ChatMessage[] {
  if (!branchFromMessageId) return clone(messages);
  const index = messages.findIndex((item) => item.id === branchFromMessageId);
  return clone(index >= 0 ? messages.slice(0, index + 1) : messages);
}

function detachChildren(document: BoardDocument, parentId: string): void {
  const parent = document.nodes.find((node) => node.id === parentId);
  if (!parent) return;
  for (const node of document.nodes) {
    if (node.parentId !== parentId) continue;
    node.position = { x: parent.position.x + node.position.x, y: parent.position.y + node.position.y };
    delete node.parentId;
  }
}

function selectedNodes(document: BoardDocument, selected: string[]): BoardNode[] {
  const ids = new Set(selected);
  return document.nodes.filter((node) => ids.has(node.id));
}

function play(kind: UiSound): void {
  useSettingsStore.getState().playUiSound(kind);
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return target.closest('input, textarea, select, [contenteditable="true"]') !== null;
}

function onShortcut(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
  const meta = event.metaKey || event.ctrlKey;
  if (!meta) return;
  if (event.code === 'KeyK' && !event.shiftKey) {
    event.preventDefault();
    useBoardStore.getState().setSearchOpen(true);
    return;
  }
  if (event.code === 'KeyZ' && !isTypingTarget(event.target)) {
    event.preventDefault();
    if (event.shiftKey) void useBoardStore.getState().redo();
    else void useBoardStore.getState().undo();
  }
}

function bindShortcuts(): void {
  if (shortcutsBound || typeof window === 'undefined') return;
  shortcutsBound = true;
  window.addEventListener('keydown', onShortcut);
}

export function unbindBoardShortcuts(): void {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onShortcut);
  shortcutsBound = false;
}

function nextToastId(): string {
  return `t-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function publish(
  recipe: (draft: BoardDocument) => void,
  sound?: UiSound,
  after?: (saved: BoardDocument) => Partial<BoardState>,
  expectedBoardId?: string,
): Promise<BoardDocument | null> {
  return enqueue(() => applyBoardChange(recipe, sound, after, expectedBoardId));
}

async function applyBoardChange(
  recipe: (draft: BoardDocument) => void,
  sound?: UiSound,
  after?: (saved: BoardDocument) => Partial<BoardState>,
  expectedBoardId?: string,
): Promise<BoardDocument | null> {
  const current = useBoardStore.getState().document;
  if (!current) return null;
  if (expectedBoardId && current.id !== expectedBoardId) return null;
  let snapshot = clone(current);
  const draft = clone(current);
  recipe(draft);
  if (signature(draft) === signature(snapshot)) return current;
  let saved: BoardDocument;
  try {
    saved = await api.boardSave(draft, current.revision);
  } catch (saveError) {
    if (!(saveError instanceof ApiError) || saveError.code !== 'revisionConflict' || useBoardStore.getState().document?.id !== current.id) throw saveError;
    useBoardStore.setState({ undoStack: [], redoStack: [] });
    useBoardStore.getState().pushToast('다른 곳에서 보드가 변경되었습니다. 최신 버전에 변경 사항을 적용하는 중입니다.', 'warning');
    try {
      const latest = await api.boardLoad(current.id);
      snapshot = clone(latest);
      const rebase = clone(latest);
      recipe(rebase);
      if (signature(rebase) === signature(latest)) {
        useBoardStore.getState().adoptReloadedBoard(latest);
        return latest;
      }
      saved = await api.boardSave(rebase, latest.revision);
    } catch {
      useBoardStore.getState().pushToast('다른 업데이트와 충돌해 변경 사항을 저장하지 못했습니다. 보드를 새로고침한 뒤 다시 시도해 주세요.', 'error');
      throw new Error('Board save conflict');
    }
  }
  const state = useBoardStore.getState();
  if (state.document?.id !== saved.id) {
    useBoardStore.setState({ boards: state.boards.map((board) => board.id === saved.id ? toSummary(saved) : board) });
    return saved;
  }
  const undoStack = [...state.undoStack, { expectedRevision: saved.revision, snapshot }];
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  useBoardStore.setState({
    document: saved,
    boards: state.boards.map((board) => (board.id === saved.id ? toSummary(saved) : board)),
    undoStack,
    redoStack: [],
    viewMode: saved.viewMode,
    animatedEdgeIds: animatedFor(saved, state.streamingNodeIds),
    ...after?.(saved),
  });
  if (sound) play(sound);
  return saved;
}

async function restore(from: 'undoStack' | 'redoStack', to: 'undoStack' | 'redoStack'): Promise<void> {
  await enqueue(async () => {
    const state = useBoardStore.getState();
    const document = state.document;
    const stack = state[from];
    const frame = stack[stack.length - 1];
    if (!document || !frame) return;
    if (document.revision !== frame.expectedRevision) {
      const fresh = await api.boardLoad(document.id);
      const streaming = state.streamingNodeIds.length > 0;
      useBoardStore.setState({
        document: fresh,
        ...(streaming ? {} : { undoStack: [], redoStack: [] }),
        viewMode: fresh.viewMode,
        animatedEdgeIds: animatedFor(fresh, state.streamingNodeIds),
        boards: state.boards.map((board) => (board.id === fresh.id ? toSummary(fresh) : board)),
      });
      return;
    }
    const restored = clone(frame.snapshot);
    restored.revision = document.revision;
    const saved = await api.boardSave(restored, document.revision);
    const remaining = stack.slice(0, -1);
    if (remaining.length > 0) {
      const last = remaining[remaining.length - 1];
      if (last) remaining[remaining.length - 1] = { ...last, expectedRevision: saved.revision };
    }
    const opposite = [...state[to]];
    if (opposite.length > 0) {
      const last = opposite[opposite.length - 1];
      if (last) opposite[opposite.length - 1] = { ...last, expectedRevision: saved.revision };
    }
    opposite.push({ expectedRevision: saved.revision, snapshot: clone(document) });
    useBoardStore.setState({
      document: saved,
      [from]: remaining,
      [to]: opposite,
      boards: state.boards.map((board) => (board.id === saved.id ? toSummary(saved) : board)),
      viewMode: saved.viewMode,
      animatedEdgeIds: animatedFor(saved, state.streamingNodeIds),
    });
  });
}

function seedDocument(blank: BoardDocument): BoardDocument {
  const center = viewportCenter(blank, 0, 0);
  const note = makeNode('note', { x: center.x - 760, y: center.y - 330 });
  note.data = {
    kind: 'note',
    markdown:
      '## 리서치 브리프\n\n- 캔버스 중심 도구의 스튜디오 워크플로를 비교합니다.\n- 시각적 위계, 모션, 인터랙션 밀도를 정리합니다.\n- AI 결과를 바로 편집할 수 있는 시스템을 찾습니다.\n- 참고 자료는 작업 대화 옆에 둡니다.',
    size: 'portrait',
    version: 1,
  };
  const document = makeNode('document', { x: center.x - 760, y: center.y + 230 });
  document.data = {
    kind: 'document',
    meta: { displayName: '채널_가이드.pdf', extension: 'pdf', mime: 'application/pdf' },
    text: '톤, 타이포그래피, 여백, 스튜디오가 선호하는 프레젠테이션 리듬을 다룬 간결한 채널 가이드입니다.',
  };
  const chat = makeNode('chat', { x: center.x - 270, y: center.y - 250 }, { width: 540, height: 500 });
  chat.data = {
    kind: 'chat',
    chatMode: 'agent',
    contextMode: 'smart',
    isStreaming: false,
    title: '경쟁사 · 스튜디오 리서치',
    messages: [
      message('user', '참고 스튜디오를 비교하고, 그들의 리서치 캔버스가 세련되게 느껴지는 이유를 정리해 주세요.'),
      message(
        'assistant',
        '1. **명확성 우선** — 원본 카드는 읽기 좋게 유지하고 진행 중인 작업이 캔버스를 주도합니다.\n2. **차분한 연결** — 넉넉한 간격 덕분에 관계를 따라가기 쉽습니다.\n3. **편집 가능한 결과** — 리서치, 문서, 대화가 하나의 작업 공간으로 이어집니다.',
      ),
    ],
  };
  const webpage = makeNode('webpage', { x: center.x + 400, y: center.y - 170 });
  webpage.data = {
    kind: 'webpage',
    url: 'https://example.com/design-reference',
  };
  if (webpage.data.kind === 'webpage') webpage.data.title = '디자인 레퍼런스';
  if (webpage.data.kind === 'webpage') webpage.data.markdown = '절제된 종이 표면, 넉넉한 가장자리 여백, 나란히 집중할 수 있는 편집 구조를 보여 주는 미니멀 공간 캔버스 패턴입니다.';
  return {
    ...blank,
    nodes: [note, document, chat, webpage],
    edges: [
      { id: newId('e'), source: note.id, target: chat.id },
      { id: newId('e'), source: document.id, target: chat.id },
      { id: newId('e'), source: chat.id, target: webpage.id },
    ],
  };
}

async function settleMissingBoard(boardId: string): Promise<void> {
  const boards = (await api.boardList()).filter((board) => board.id !== boardId);
  const folders = await api.folderList();
  const document = useBoardStore.getState().document;
  if (!document || document.id !== boardId) {
    useBoardStore.setState({ boards, folders });
    return;
  }
  const next = boards[0];
  if (!next) {
    useBoardStore.setState({
      boards,
      folders,
      document: null,
      undoStack: [],
      redoStack: [],
      animatedEdgeIds: [],
      selectedNodeIds: [],
    });
    return;
  }
  useBoardStore.setState({ boards, folders });
  await openDocument(next.id);
}

async function openDocument(boardId: string): Promise<void> {
  const document = await api.boardLoad(boardId);
  writeSavedBoardId(document.id);
  nodeClipboard = null;
  const state = useBoardStore.getState();
  useBoardStore.setState({
    document,
    liveViewport: null,
    canvasBounds: null,
    viewMode: document.viewMode,
    undoStack: [],
    redoStack: [],
    selectedNodeIds: [],
    streamingNodeIds: [],
    animatedEdgeIds: [],
    contextMenu: null,
    activeNoteId: null,
    focusNodeId: null,
    boards: state.boards.some((board) => board.id === document.id)
      ? state.boards.map((board) => (board.id === document.id ? toSummary(document) : board))
      : [toSummary(document), ...state.boards],
  });
}

async function bootOnce(): Promise<void> {
  bindShortcuts();
  stopChanged?.();
  stopChanged = await api.listenBoardChanged((change) => {
    void useBoardStore.getState().syncFromBackendChanged(change);
  });
  stopRemoteUpdated?.();
  stopRemoteUpdated = await api.onSyncRemoteUpdated((payload) => {
    if (payload.action === 'removed_remotely') {
      const board = useBoardStore.getState().boards.find((item) => item.id === payload.boardId);
      useBoardStore.getState().pushToast(
        `${board?.name ?? 'This board'} was removed from remote sync. Your local board has been kept.`,
        'warning',
      );
      void Promise.all([api.boardList(), api.folderList()]).then(([boards, folders]) => {
        useBoardStore.setState({ boards, folders });
      });
    }
  });
  let boards = await api.boardList();
  let folders = await api.folderList();
  if (boards.length === 0) {
    if (!folders.some((folder) => folder.toLocaleLowerCase() === 'studio')) {
      await api.folderCreate('Studio');
    }
    folders = await api.folderList();
    const created = await api.boardCreate({ name: 'Research Canvas', folder: 'Studio' });
    await api.boardSave(seedDocument(created), created.revision);
    boards = await api.boardList();
  }
  const pending = await api.approvalsListPending();
  useBoardStore.setState({
    boards,
    folders,
    pendingApprovals: pending,
    activeApprovalIndex: 0,
  });
  const savedId = readSavedBoardId();
  const saved = savedId ? boards.find((board) => board.id === savedId) : undefined;
  const first = saved ?? boards[0];
  if (first) await openDocument(first.id);
}

const LAST_BOARD_KEY = 'branchspace.lastBoardId';

type ClipboardPayload = { nodes: BoardNode[]; edges: BoardEdge[] };
let nodeClipboard: ClipboardPayload | null = null;
let pasteCount = 0;

function absolutePosition(node: BoardNode, byId: ReadonlyMap<string, BoardNode>): NodePosition {
  const position = { ...node.position };
  const visited = new Set([node.id]);
  let parentId = node.parentId;
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    position.x += parent.position.x;
    position.y += parent.position.y;
    parentId = parent.parentId;
  }
  return position;
}

function copyPayload(document: BoardDocument, selected: readonly string[]): ClipboardPayload {
  // Pages have one placement per board; copying must not bypass that invariant.
  const ids = new Set(selected.filter((id) => document.nodes.some((node) => node.id === id && node.type !== 'page')));
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const nodes = document.nodes.filter((node) => ids.has(node.id)).map((node) => {
    const copy = clone(node);
    if (node.parentId && !ids.has(node.parentId)) {
      copy.position = absolutePosition(node, byId);
      delete copy.parentId;
    }
    return copy;
  });
  return { nodes, edges: clone(document.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target))) };
}

async function pastePayload(payload: ClipboardPayload, boardId: string, rootOffset = 32): Promise<void> {
  if (!payload.nodes.length) return;
  const idMap = new Map(payload.nodes.map((node) => [node.id, newId('n')]));
  const nodes = payload.nodes.map((node) => {
    const copy = clone(node);
    copy.id = idMap.get(node.id)!;
    const parent = node.parentId ? idMap.get(node.parentId) : undefined;
    if (parent) copy.parentId = parent;
    else {
      delete copy.parentId;
      copy.position = { x: node.position.x + rootOffset, y: node.position.y + rootOffset };
    }
    if (copy.data.kind === 'chat') {
      copy.data.isStreaming = false;
      for (const message of copy.data.messages) message.isStreaming = false;
    }
    if (copy.data.kind === 'deck') {
      copy.data.memberOrder = copy.data.memberOrder.flatMap((id) => {
        const mapped = idMap.get(id);
        return mapped ? [mapped] : [];
      });
    }
    return copy;
  });
  const edges = payload.edges.flatMap((edge) => {
    const source = idMap.get(edge.source);
    const target = idMap.get(edge.target);
    return source && target ? [{ ...edge, id: newId('e'), source, target }] : [];
  });
  await publish((draft) => {
    draft.nodes.push(...clone(nodes));
    draft.edges.push(...clone(edges));
  }, undefined, () => ({ selectedNodeIds: nodes.map((node) => node.id) }), boardId);
}

function readSavedBoardId(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(LAST_BOARD_KEY);
  } catch {
    return null;
  }
}

function writeSavedBoardId(boardId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(LAST_BOARD_KEY, boardId);
  } catch {
    // Private-mode or unavailable storage must not break board switching.
  }
}

export function resetBoardSessionForTests(): void {
  unbindBoardShortcuts();
  stopChanged?.();
  stopChanged = null;
  stopRemoteUpdated?.();
  stopRemoteUpdated = null;
  boot = null;
  chain = Promise.resolve();
  removedBoardIds.clear();
  pagePlacementFlights.clear();
  nodeClipboard = null;
  api.resetBrowserPreview();
  useBoardStore.setState(initialData);
}

export const useBoardStore = create<BoardState>((set, get) => ({
  ...initialData,
  setLiveViewport: (viewport, bounds) => {
    set({ liveViewport: { ...viewport }, ...(bounds ? { canvasBounds: { ...bounds } } : {}) });
  },
  loadInitial: () => {
    bindShortcuts();
    boot ??= bootOnce();
    return boot;
  },
  createBoard: async (name, folder) => {
    const requested = name?.trim() ? name.trim() : 'Untitled board';
    const resolved =
      requested.normalize('NFC').toLocaleLowerCase() === 'untitled board'
        ? uniqueBoardName('Untitled board', folder, get().boards)
        : requested;
    const created = await api.boardCreate({ name: resolved, ...(folder ? { folder } : {}) });
    const boards = await api.boardList();
    set({ boards });
    await openDocument(created.id);
    return created.id;
  },
  selectBoard: async (boardId) => {
    if (get().document?.id === boardId) {
      writeSavedBoardId(boardId);
      return;
    }
    await openDocument(boardId);
  },
  renameBoard: async (boardId, name) => {
    const document = get().document;
    if (document?.id === boardId) {
      await publish((draft) => {
        draft.name = name;
      }, undefined, undefined, boardId);
      return;
    }
    const loaded = await api.boardLoad(boardId);
    const saved = await api.boardRename(boardId, name, loaded.revision);
    set({ boards: get().boards.map((board) => (board.id === saved.id ? toSummary(saved) : board)) });
  },
  duplicateBoard: async (boardId) => {
    const copy = await api.boardDuplicate(boardId);
    set({ boards: await api.boardList() });
    await openDocument(copy.id);
    return copy.id;
  },
  moveBoard: async (boardId, folder) => {
    const trimmed = folder?.trim() ?? '';
    const resolved = trimmed
      ? (get().folders.find((item) => item.toLocaleLowerCase() === trimmed.toLocaleLowerCase()) ??
        (await api.folderCreate(trimmed)))
      : null;
    if (resolved) set({ folders: await api.folderList() });
    const document = get().document;
    if (document?.id === boardId) {
      await publish((draft) => {
        if (resolved) draft.folder = resolved;
        else delete draft.folder;
      }, undefined, undefined, boardId);
      return;
    }
    const loaded = await api.boardLoad(boardId);
    const saved = await api.boardMove(boardId, resolved, loaded.revision);
    set({ boards: get().boards.map((board) => (board.id === saved.id ? toSummary(saved) : board)) });
  },
  deleteBoard: async (boardId) => {
    const previousDocument = get().document;
    const previousBoards = get().boards;
    const previousSession = {
      viewMode: get().viewMode,
      undoStack: get().undoStack,
      redoStack: get().redoStack,
      selectedNodeIds: get().selectedNodeIds,
      streamingNodeIds: get().streamingNodeIds,
      animatedEdgeIds: get().animatedEdgeIds,
      activeNoteId: get().activeNoteId,
      focusNodeId: get().focusNodeId,
    };
    let deleted = false;
    try {
      removedBoardIds.add(boardId);
      const viewing = previousDocument?.id === boardId;
      if (viewing) {
        const fallback = previousBoards.find((board) => board.id !== boardId);
        if (fallback) await openDocument(fallback.id);
        else {
          set({
            document: null,
            undoStack: [],
            redoStack: [],
            animatedEdgeIds: [],
            selectedNodeIds: [],
          });
        }
      }
      await api.boardDelete(boardId);
      deleted = true;
      const boards = await api.boardList();
      const folders = await api.folderList();
      set({ boards, folders });
      if (get().document?.id !== boardId) return;
      await settleMissingBoard(boardId);
    } catch (error) {
      if (!deleted) {
        removedBoardIds.delete(boardId);
        set({ document: previousDocument, boards: previousBoards, ...previousSession });
      }
      throw error;
    }
  },
  createFolder: async (name) => {
    await api.folderCreate(name);
    set({ folders: await api.folderList() });
  },
  renameFolder: async (name, nextName) => {
    await api.folderRename(name, nextName);
    const document = get().document;
    set({
      folders: await api.folderList(),
      boards: await api.boardList(),
      ...(document?.folder === name && document ? { document: { ...document, folder: nextName } } : {}),
    });
  },
  deleteFolder: async (name) => {
    await api.folderDelete(name);
    const document = get().document;
    const nextDocument = document?.folder === name ? { ...document, folder: undefined } : document;
    if (nextDocument && document?.folder === name) delete nextDocument.folder;
    set({
      folders: await api.folderList(),
      boards: await api.boardList(),
      ...(nextDocument ? { document: nextDocument } : {}),
    });
  },
  addNode: async (type, at) => {
    const boardId = get().document?.id;
    if (!boardId) return null;
    const created = { id: '' };
    await publish(
      (draft) => {
        const size = NODE_SIZE[type];
        const base = at ?? viewportCenter(draft, size.width, size.height);
        let position = base;
        if (!at) {
          const overlaps = (x: number, y: number) => draft.nodes.some((existing) => {
            const width = existing.width ?? NODE_SIZE[existing.type].width;
            const height = existing.height ?? NODE_SIZE[existing.type].height;
            return x < existing.position.x + width + 40 &&
              x + size.width > existing.position.x - 40 &&
              y < existing.position.y + height + 40 &&
              y + size.height > existing.position.y - 40;
          });
          let candidate = { ...base };
          for (let step = 0; step < 32; step += 1) {
            if (!overlaps(candidate.x, candidate.y)) break;
            candidate = { x: base.x + (step + 1) * 56, y: base.y + (step + 1) * 56 };
          }
          position = candidate;
        }
        while (!at && draft.nodes.some((existing) => existing.position.x === position.x && existing.position.y === position.y)) {
          position = { x: position.x + 44, y: position.y + 44 };
        }
        const node = makeNode(type, position);
        draft.nodes.push(node);
        created.id = node.id;
      },
      'addNode',
      () => ({ selectedNodeIds: created.id ? [created.id] : [] }),
      boardId,
    );
    return created.id || null;
  },
  updateNoteMarkdownSafe: (boardId, nodeId, expectedMarkdown, nextMarkdown) => enqueue(async () => {
    const active = get().document;
    let current = active?.id === boardId ? clone(active) : await api.boardLoad(boardId);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const draft = clone(current);
      const note = draft.nodes.find((node) => node.id === nodeId);
      if (!note || note.data.kind !== 'note') throw new Error('The note no longer exists.');
      if (note.data.markdown !== expectedMarkdown) {
        get().adoptReloadedBoard(current);
        return { status: 'conflict', remoteMarkdown: note.data.markdown };
      }
      if (note.data.markdown === nextMarkdown) return { status: 'saved' };
      note.data = { ...note.data, markdown: nextMarkdown, version: note.data.version + 1 };
      try {
        const saved = await api.boardSave(draft, current.revision);
        if (get().document?.id === boardId) {
          set((state) => ({ undoStack: [...state.undoStack, { expectedRevision: saved.revision, snapshot: current }].slice(-UNDO_LIMIT), redoStack: [] }));
        }
        get().adoptReloadedBoard(saved);
        return { status: 'saved' };
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'revisionConflict') throw error;
        current = await api.boardLoad(boardId);
        get().adoptReloadedBoard(current);
        const remote = current.nodes.find((node) => node.id === nodeId);
        if (!remote || remote.data.kind !== 'note') throw new Error('The note no longer exists.');
        if (remote.data.markdown !== expectedMarkdown) return { status: 'conflict', remoteMarkdown: remote.data.markdown };
      }
    }
    throw new Error('Board save conflict');
  }),
  updateNodeData: async (nodeId, data) => {
    const boardId = get().document?.id;
    await publish((draft) => {
      const node = draft.nodes.find((item) => item.id === nodeId);
      if (!node) return;
      node.data = data;
      node.type = data.kind;
    }, undefined, undefined, boardId);
  },
  updateNodePosition: async (nodeId, position) => {
    await publish((draft) => {
      const node = draft.nodes.find((item) => item.id === nodeId);
      if (node) node.position = position;
    });
  },
  resizeNode: async (nodeId, width, height, data, position) => {
    await publish((draft) => {
      const node = draft.nodes.find((item) => item.id === nodeId);
      if (!node) return;
      if (data) node.data = data;
      if (position) node.position = { ...position };
      node.width = width;
      node.height = height;
    });
  },
  setNodeColor: async (nodeId, color) => {
    const boardId = get().document?.id;
    if (!boardId) return;
    await publish(
      (draft) => {
        const node = draft.nodes.find((item) => item.id === nodeId);
        if (!node) return;
        if (color) node.style = { ...node.style, tint: color };
        else if (node.style?.width !== undefined || node.style?.height !== undefined) {
          node.style = { ...node.style, tint: undefined };
        } else delete node.style;
      },
      undefined,
      undefined,
      boardId,
    );
  },
  deleteNodes: async (nodeIds) => {
    const removing = new Set(nodeIds);
    await publish((draft) => {
      for (const nodeId of removing) {
        const node = draft.nodes.find((item) => item.id === nodeId);
        if (node && (node.type === 'group' || node.type === 'deck')) detachChildren(draft, nodeId);
      }
      draft.nodes = draft.nodes.filter((node) => !removing.has(node.id));
      draft.edges = draft.edges.filter((edge) => !removing.has(edge.source) && !removing.has(edge.target));
      for (const node of draft.nodes) {
        if (node.data.kind === 'deck') {
          node.data = { ...node.data, memberOrder: node.data.memberOrder.filter((id) => !removing.has(id)) };
        }
      }
    }, 'deleteNode');
    set({
      selectedNodeIds: get().selectedNodeIds.filter((id) => !removing.has(id)),
      streamingNodeIds: get().streamingNodeIds.filter((id) => !removing.has(id)),
      activeNoteId: get().activeNoteId && removing.has(get().activeNoteId ?? '') ? null : get().activeNoteId,
      animatedEdgeIds: animatedFor(get().document, get().streamingNodeIds),
    });
  },
  duplicateSelected: async () => {
    const { document, selectedNodeIds } = get();
    if (document) await pastePayload(copyPayload(document, selectedNodeIds), document.id);
  },
  copySelected: () => {
    const { document, selectedNodeIds } = get();
    nodeClipboard = document ? copyPayload(document, selectedNodeIds) : null;
    pasteCount = 0;
  },
  pasteNodes: async () => {
    const boardId = get().document?.id;
    if (!nodeClipboard || !boardId) return;
    pasteCount += 1;
    const offset = 32 * pasteCount;
    await pastePayload(clone(nodeClipboard), boardId, offset);
  },
  moveNodesAfterDrag: async (moved) => {
    if (!moved.length) return;
    const boardId = get().document?.id;
    const positions = new Map(moved.map((entry) => [entry.id, entry.position]));
    await publish((draft) => {
      // Resolve all moved positions before reparenting so selection order cannot
      // change the coordinate space of a later node in the same transaction.
      const projected = draft.nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position }));
      const byId = new Map(projected.map((node) => [node.id, node]));
      const groups = projected.filter((node) => node.type === 'group');
      for (const node of draft.nodes) {
        const next = positions.get(node.id);
        if (!next) continue;
        const source = byId.get(node.id)!;
        const parent = source.parentId ? byId.get(source.parentId) : undefined;
        if (node.type === 'group' || node.type === 'deck' || parent?.type === 'deck') {
          node.position = { ...next };
          continue;
        }
        const absolute = absolutePosition(source, byId);
        const size = nodeOccupied(source);
        const center = { x: absolute.x + size.width / 2, y: absolute.y + size.height / 2 };
        const target = groups
          .filter((group) => {
            const origin = absolutePosition(group, byId);
            const bounds = nodeOccupied(group);
            return center.x >= origin.x && center.x <= origin.x + bounds.width &&
              center.y >= origin.y && center.y <= origin.y + bounds.height;
          })
          .sort((a, b) => {
            const left = nodeOccupied(a); const right = nodeOccupied(b);
            return left.width * left.height - right.width * right.height || a.id.localeCompare(b.id);
          })[0];
        if (target) {
          const origin = absolutePosition(target, byId);
          node.parentId = target.id;
          node.position = { x: absolute.x - origin.x, y: absolute.y - origin.y };
        } else {
          delete node.parentId;
          node.position = absolute;
        }
      }
    }, undefined, undefined, boardId);
  },
  connectNodes: async (source, target, sourceHandle, targetHandle) => {
    await publish((draft) => {
      if (source === target) return;
      if (!draft.nodes.some((node) => node.id === source) || !draft.nodes.some((node) => node.id === target)) return;
      const exists = draft.edges.some(
        (edge) =>
          edge.source === source &&
          edge.target === target &&
          edge.sourceHandle === sourceHandle &&
          edge.targetHandle === targetHandle,
      );
      if (exists) return;
      const edge: BoardEdge = {
        id: newId('e'),
        source,
        target,
        ...(sourceHandle ? { sourceHandle } : {}),
        ...(targetHandle ? { targetHandle } : {}),
      };
      draft.edges.push(edge);
    }, 'connect');
  },
  deleteEdges: async (edgeIds) => {
    const removing = new Set(edgeIds);
    await publish((draft) => {
      draft.edges = draft.edges.filter((edge) => !removing.has(edge.id));
    });
  },
  createBranch: async (sourceNodeId, branchFromMessageId) => {
    const created = { id: '' };
    await publish((draft) => {
      const source = draft.nodes.find((node) => node.id === sourceNodeId);
      if (!source) return;
      const width = source.width ?? NODE_SIZE.chat.width;
      const node = makeNode('chat', { x: source.position.x + width + BRANCH_GAP, y: source.position.y }, { width: BRANCH_WIDTH, height: NODE_SIZE.chat.height });
      const settings = source.data.kind === 'chat' ? chatSettings(source.data) : { chatMode: 'agent' as const, contextMode: 'smart' as const };
      const messages = source.data.kind === 'chat' ? sliceTranscript(source.data.messages, branchFromMessageId) : [];
      const copiedFromMessageId = branchFromMessageId ?? messages[messages.length - 1]?.id;
      node.data = {
        kind: 'chat',
        ...settings,
        messages,
        isStreaming: false,
        ...(copiedFromMessageId ? { branchFromMessageId: copiedFromMessageId } : {}),
      };
      draft.nodes.push(node);
      draft.edges.push({ id: newId('e'), source: source.id, target: node.id });
      created.id = node.id;
    }, 'addNode');
    if (created.id) set({ selectedNodeIds: [created.id] });
    return created.id || null;
  },
  createBranchFromSelection: async (sourceNodeId, passage) => {
    const created = { id: '' };
    await publish((draft) => {
      const source = draft.nodes.find((node) => node.id === sourceNodeId);
      if (!source) return;
      const width = source.width ?? NODE_SIZE.chat.width;
      const node = makeNode('chat', { x: source.position.x + width + BRANCH_GAP, y: source.position.y }, { width: BRANCH_WIDTH, height: NODE_SIZE.chat.height });
      const settings = source.data.kind === 'chat' ? chatSettings(source.data) : { chatMode: 'agent' as const, contextMode: 'smart' as const };
      node.data = {
        kind: 'chat',
        ...settings,
        messages: [message('user', passage)],
        isStreaming: false,
      };
      draft.nodes.push(node);
      draft.edges.push({ id: newId('e'), source: source.id, target: node.id });
      created.id = node.id;
    }, 'addNode');
    if (created.id) set({ selectedNodeIds: [created.id] });
    return created.id || null;
  },
  alignTop: async () => {
    await publish((draft) => {
      const nodes = selectedNodes(draft, get().selectedNodeIds);
      if (nodes.length < 2) return;
      const top = Math.min(...nodes.map((node) => node.position.y));
      for (const node of nodes) node.position = { ...node.position, y: top };
    });
  },
  distributeHorizontal: async () => {
    await publish((draft) => {
      const nodes = selectedNodes(draft, get().selectedNodeIds).sort((left, right) => left.position.x - right.position.x);
      if (nodes.length < 3) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      const step = (last.position.x - first.position.x) / (nodes.length - 1);
      nodes.forEach((node, index) => {
        node.position = { ...node.position, x: first.position.x + step * index };
      });
    });
  },
  distributeVertical: async () => {
    await publish((draft) => {
      const nodes = selectedNodes(draft, get().selectedNodeIds).sort((left, right) => left.position.y - right.position.y);
      if (nodes.length < 3) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      const step = (last.position.y - first.position.y) / (nodes.length - 1);
      nodes.forEach((node, index) => {
        node.position = { ...node.position, y: first.position.y + step * index };
      });
    });
  },
  groupSelected: async () => {
    const created = { id: '' };
    await publish((draft) => {
      const members = selectedNodes(draft, get().selectedNodeIds).filter((node) => !node.parentId);
      if (members.length < 2) return;
      const minX = Math.min(...members.map((node) => node.position.x));
      const minY = Math.min(...members.map((node) => node.position.y));
      const maxX = Math.max(...members.map((node) => node.position.x + (node.width ?? 200)));
      const maxY = Math.max(...members.map((node) => node.position.y + (node.height ?? 120)));
      const pad = 28;
      const group = makeNode('group', { x: minX - pad, y: minY - pad - 24 }, {
        width: maxX - minX + pad * 2,
        height: maxY - minY + pad * 2 + 24,
      });
      for (const member of members) {
        member.parentId = group.id;
        member.position = { x: member.position.x - group.position.x, y: member.position.y - group.position.y };
      }
      draft.nodes.push(group);
      created.id = group.id;
    });
    if (created.id) set({ selectedNodeIds: [created.id] });
  },
  stackSelected: async () => {
    const created = { id: '' };
    await publish((draft) => {
      const members = selectedNodes(draft, get().selectedNodeIds).filter((node) => node.type !== 'deck' && node.type !== 'group');
      if (members.length < 2) return;
      const x = Math.min(...members.map((node) => node.position.x));
      const y = Math.min(...members.map((node) => node.position.y));
      const deck = makeNode('deck', { x, y });
      if (deck.data.kind === 'deck') {
        deck.data = { ...deck.data, memberOrder: members.map((node) => node.id), expanded: false };
      }
      members.forEach((member, index) => {
        member.parentId = deck.id;
        member.position = { x: 12 + index * 8, y: 12 + index * 6 };
      });
      draft.nodes.push(deck);
      created.id = deck.id;
    }, 'addNode');
    if (created.id) set({ selectedNodeIds: [created.id] });
  },
  ungroupNode: async (nodeId) => {
    await publish((draft) => {
      const group = draft.nodes.find((node) => node.id === nodeId && node.type === 'group');
      if (!group) return;
      detachChildren(draft, nodeId);
      draft.nodes = draft.nodes.filter((node) => node.id !== nodeId);
      draft.edges = draft.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId);
    });
  },
  unstackDeck: async (nodeId) => {
    await publish((draft) => {
      const deck = draft.nodes.find((node) => node.id === nodeId && node.type === 'deck');
      if (!deck) return;
      detachChildren(draft, nodeId);
      draft.nodes = draft.nodes.filter((node) => node.id !== nodeId);
      draft.edges = draft.edges.filter((edge) => edge.source !== nodeId && edge.target !== nodeId);
    });
  },
  toggleDeckExpanded: async (nodeId) => {
    await publish((draft) => {
      const node = draft.nodes.find((item) => item.id === nodeId);
      if (!node || node.data.kind !== 'deck') return;
      node.data = { ...node.data, expanded: !node.data.expanded };
    });
  },
  tidyUpLayout: async (nodeIds) => {
    const document = get().document;
    if (!document) return;
    const scope = nodeIds && nodeIds.length > 0 ? new Set(nodeIds) : null;
    const targets = document.nodes.filter((node) => !scope || scope.has(node.id));
    if (targets.length === 0) return;
    const positions = await computeElkLayout(
      targets.map((node) => ({
        id: node.id,
        width: node.width ?? NODE_SIZE[node.type].width,
        height: node.height ?? NODE_SIZE[node.type].height,
        ...(node.parentId && (!scope || scope.has(node.parentId)) ? { parentId: node.parentId } : {}),
      })),
      document.edges
        .filter((edge) => targets.some((node) => node.id === edge.source) && targets.some((node) => node.id === edge.target))
        .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target })),
      'RIGHT',
    );
    await publish((draft) => {
      const nextPositions = new Map<string, NodePosition>();
      for (const node of targets) {
        const position = positions.get(node.id);
        if (!position) continue;
        const parentInLayout = node.parentId && (!scope || scope.has(node.parentId));
        if (node.parentId && parentInLayout) {
          const parentPosition = positions.get(node.parentId);
          if (parentPosition) {
            nextPositions.set(node.id, { x: position.x - parentPosition.x, y: position.y - parentPosition.y });
            continue;
          }
        }
        nextPositions.set(node.id, { x: position.x, y: position.y });
      }
      for (const node of draft.nodes) {
        if (scope && !scope.has(node.id)) continue;
        const position = nextPositions.get(node.id);
        if (position) node.position = position;
      }
      // Keep groups wrapped around their final child layout so cards cannot
      // escape the frame after a scoped or group-level tidy.
      for (const group of draft.nodes) {
        if (group.type !== 'group') continue;
        const children = draft.nodes.filter((node) => node.parentId === group.id);
        if (children.length === 0) continue;
        if (scope && !scope.has(group.id) && !children.some((child) => scope.has(child.id))) continue;
        let right = 0;
        let bottom = 0;
        for (const child of children) {
          const bounds = nodeOccupied(child);
          right = Math.max(right, bounds.x + bounds.width);
          bottom = Math.max(bottom, bounds.y + bounds.height);
        }
        group.width = Math.max(NODE_SIZE.group.width, Math.ceil(right + 32));
        group.height = Math.max(NODE_SIZE.group.height, Math.ceil(bottom + 32));
      }
    }, undefined, undefined, document.id);
  },
  pushPendingApproval: (approval) => {
    api.stageApproval(approval);
    const current = get().pendingApprovals;
    const existing = current.findIndex((item) => item.approvalId === approval.approvalId);
    const pendingApprovals =
      existing >= 0 ? current.map((item, index) => (index === existing ? approval : item)) : [...current, approval];
    const activeApprovalIndex =
      existing >= 0 ? clampApprovalIndex(get().activeApprovalIndex, pendingApprovals.length) : pendingApprovals.length - 1;
    set({
      pendingApprovals,
      activeApprovalIndex,
      ...(approval.nodeId ? { focusNodeId: approval.nodeId, focusNodeRequestId: get().focusNodeRequestId + 1 } : {}),
    });
  },
  setPendingApprovals: (pendingApprovals) => {
    set({
      pendingApprovals,
      activeApprovalIndex: clampApprovalIndex(get().activeApprovalIndex, pendingApprovals.length),
    });
  },
  resolveApproval: async (decision) => {
    const { pendingApprovals, activeApprovalIndex } = get();
    const approval = pendingApprovals[activeApprovalIndex];
    if (!approval) return;
    await api.approvalsResolve(approval.approvalId, decision, approval.inputSha256);
    const next = pendingApprovals.filter((item) => item.approvalId !== approval.approvalId);
    set({
      pendingApprovals: next,
      activeApprovalIndex: clampApprovalIndex(activeApprovalIndex, next.length),
    });
  },
  adoptReloadedBoard: (document, preserveStreamingExceptNodeId) => {
    const state = get();
    const activeBoard = Boolean(state.document && state.document.id === document.id);
    if (activeBoard && state.document && document.revision < state.document.revision) {
      // A late, older reload must never regress the live document.
      return;
    }
    let nextDocument = document;
    if (activeBoard) {
      nextDocument = preserveActiveStreamingNodes(
        { document: state.document, streamingNodeIds: state.streamingNodeIds },
        document,
        preserveStreamingExceptNodeId,
      );
    }
    let undoStack = state.undoStack;
    let redoStack = state.redoStack;
    let rebaseConflict = false;
    if (activeBoard && state.document && state.document.revision !== document.revision && undoStack.length > 0) {
      const top = undoStack[undoStack.length - 1];
      if (top && top.expectedRevision === state.document.revision) {
        // Native chat/import saves advance the backend revision without changing
        // the canvas snapshot. Rebase the top undo frame so Cmd+Z still works,
        // and refresh Rust-owned fields in every stored snapshot so undo cannot
        // wipe AI answers, generated images, extracts, or transcripts.
        undoStack = undoStack.map((frame) => ({ ...frame, snapshot: mergeRustOwnedSnapshot(frame.snapshot, nextDocument) }));
        undoStack[undoStack.length - 1] = {
          ...undoStack[undoStack.length - 1]!,
          expectedRevision: nextDocument.revision,
        };
        redoStack = redoStack.map((frame) => ({ ...frame, snapshot: mergeRustOwnedSnapshot(frame.snapshot, nextDocument) }));
      } else {
        undoStack = [];
        redoStack = [];
        rebaseConflict = true;
      }
    }
    set({
      ...(activeBoard ? {
        document: nextDocument,
        viewMode: nextDocument.viewMode,
        animatedEdgeIds: animatedFor(nextDocument, state.streamingNodeIds),
        undoStack,
        redoStack,
      } : {}),
      boards: state.boards.some((board) => board.id === nextDocument.id)
        ? state.boards.map((board) => (board.id === nextDocument.id ? toSummary(nextDocument) : board))
        : [toSummary(nextDocument), ...state.boards],
    });
    if (rebaseConflict) {
      get().pushToast('다른 곳에서 보드가 변경되어 이 보드의 실행 취소 기록을 초기화했습니다.', 'warning');
    }
  },
  syncFromBackendChanged: async (change) => {
    if (removedBoardIds.has(change.boardId)) {
      await settleMissingBoard(change.boardId);
      return;
    }
    const document = get().document;
    if (!document || document.id !== change.boardId) {
      set({ boards: await api.boardList(), folders: await api.folderList() });
      return;
    }
    if (document.revision === change.revision) return;
    try {
      const fresh = await api.boardLoad(change.boardId);
      if (get().document?.id !== change.boardId) return;
      if (get().document?.revision === fresh.revision) return;
      const streaming = get().streamingNodeIds.length > 0;
      const nextDocument = preserveActiveStreamingNodes(
        { document: get().document, streamingNodeIds: get().streamingNodeIds },
        fresh,
      );
      set({
        document: nextDocument,
        viewMode: nextDocument.viewMode,
        ...(streaming ? {} : { undoStack: [], redoStack: [] }),
        animatedEdgeIds: animatedFor(nextDocument, get().streamingNodeIds),
        boards: get().boards.map((board) => (board.id === nextDocument.id ? toSummary(nextDocument) : board)),
      });
    } catch (error) {
      if (!missingBoard(error)) throw error;
      removedBoardIds.add(change.boardId);
      await settleMissingBoard(change.boardId);
    }
  },
  undo: () => restore('undoStack', 'redoStack'),
  redo: () => restore('redoStack', 'undoStack'),
  setSelectedNodeIds: (nodeIds) => set({ selectedNodeIds: nodeIds }),
  setViewMode: async (mode) => {
    set({ viewMode: mode });
    await publish((draft) => {
      draft.viewMode = mode;
    });
  },
  setActiveNoteId: (nodeId) => set({ activeNoteId: nodeId }),
  setSearchOpen: (open) => set({ searchOpen: open }),
  setSettingsOpen: (open, tab) =>
    set({ settingsOpen: open, ...(tab ? { activeSettingsTab: tab } : {}) }),
  setActiveSettingsTab: (tab) => set({ activeSettingsTab: tab }),
  setReplayOpen: (open) => set({ replayOpen: open }),
  setShareOpen: (open) => set({ shareOpen: open }),
  setRemixOpen: (open) => set({ remixOpen: open }),
  setSidebarOpen: (open) => set({ sidebarOpen: open }),
  openContextMenu: (menu) => set({ contextMenu: menu }),
  closeContextMenu: () => set({ contextMenu: null }),
  pushToast: (message, tone = 'info') => {
    const toast: Toast = { id: nextToastId(), message, tone };
    set((state) => ({ toasts: [...state.toasts.slice(-3), toast] }));
  },
  dismissToast: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  focusNode: (nodeId, options) => set({ focusNodeId: nodeId, focusNodeRequestId: get().focusNodeRequestId + 1, searchOpen: options?.keepSearchOpen === true && get().searchOpen }),
  appendNodesAndEdges: (boardId, append) => publish((draft) => {
    const addition = append(draft);
    if (!addition) return;
    draft.nodes.push(...addition.nodes);
    draft.edges.push(...addition.edges);
  }, undefined, undefined, boardId),
  placePage: (pageId, position) => {
    const boardId = get().document?.id;
    if (!boardId) return Promise.reject(new Error('Board switched'));
    const key = `${boardId}:${pageId}`;
    const inflight = pagePlacementFlights.get(key);
    if (inflight) return inflight;
    const flight = enqueue(async () => {
      const current = useBoardStore.getState().document;
      if (!current || current.id !== boardId) throw new Error('Board switched');
      const existing = lowestPageNode(current.nodes, pageId);
      if (existing) {
        if (useBoardStore.getState().document?.id !== boardId) throw new Error('Board switched');
        focusPlaced(existing.id);
        return existing.id;
      }
      const modules = await liveModules();
      const size = NODE_SIZE.page;
      const explicit = position;
      const desired = explicit ?? viewportCenter(current, size.width, size.height);
      const cachedTitle = modules.pageViews[pageId]?.title.trim();
      const created = { id: '' };
      const saved = await applyBoardChange((draft) => {
        const again = lowestPageNode(draft.nodes, pageId);
        if (again) {
          created.id = again.id;
          return;
        }
        const spot = explicit ?? findFreeSpot(draft.nodes.map(nodeOccupied), desired, size.width, size.height, PAGE_GAP);
        const node = makeNode('page', spot, size);
        node.data = cachedTitle ? { kind: 'page', pageId, title: cachedTitle } : { kind: 'page', pageId };
        draft.nodes.push(node);
        created.id = node.id;
      }, 'addNode', () => ({ selectedNodeIds: created.id ? [created.id] : [] }), boardId);
      if (useBoardStore.getState().document?.id !== boardId) {
        if (saved && created.id && saved.nodes.some((node) => node.id === created.id)) return created.id;
        throw new Error('Board switched');
      }
      if (!created.id) throw new Error('Board switched');
      focusPlaced(created.id);
      return created.id;
    }).finally(() => {
      if (pagePlacementFlights.get(key) === flight) pagePlacementFlights.delete(key);
    });
    pagePlacementFlights.set(key, flight);
    return flight;
  },
  createAndPlacePage: async (title, markdown, position) => {
    const boardId = get().document?.id;
    if (!boardId) throw new Error('Board switched');
    const resolved = title?.trim() ? title.trim() : 'Untitled';
    const page = await modulesApi.createPage(resolved, markdown ?? '');
    const modules = await liveModules();
    modules.publishPage(page);
    if (get().document?.id !== boardId) throw new Error('Board switched');
    return get().placePage(page.pageId, position);
  },
  expandRelatedPages: (sourceNodeId) => {
    const boardId = get().document?.id;
    return enqueue(async () => {
      const current = useBoardStore.getState().document;
      if (!boardId || !current || current.id !== boardId) return { added: 0, alreadyPlaced: 0, remaining: 0 };
      const source = current.nodes.find((node) => node.id === sourceNodeId);
      if (!source || source.data.kind !== 'page') return { added: 0, alreadyPlaced: 0, remaining: 0 };
      const modules = await liveModules();
      const plan = planRelatedExpansion(source, current.nodes, modules.relevance, modules.pageViews, 8);
      const placedIds = lowestPageNodeIds(current.nodes);
      const alreadyNodeIds = [...new Set(plan.alreadyPlacedIds)].flatMap((pageId) => {
        const nodeId = placedIds.get(pageId);
        return nodeId ? [nodeId] : [];
      });
      const added: string[] = [];
      const size = NODE_SIZE.page;
      await applyBoardChange((draft) => {
        const occupied = draft.nodes.map(nodeOccupied);
        const placedNow = new Set(draft.nodes.flatMap((node) => (node.data.kind === 'page' ? [node.data.pageId] : [])));
        for (const placement of plan.placements) {
          if (placedNow.has(placement.pageId)) continue;
          const desired = { x: placement.x, y: placement.y };
          const spot = findFreeSpot(occupied, desired, size.width, size.height, PAGE_GAP);
          const liveTitle = modules.pageViews[placement.pageId]?.title.trim() || placement.title.trim();
          const node = makeNode('page', spot, size);
          node.data = liveTitle ? { kind: 'page', pageId: placement.pageId, title: liveTitle } : { kind: 'page', pageId: placement.pageId };
          draft.nodes.push(node);
          occupied.push({ x: spot.x, y: spot.y, width: size.width, height: size.height });
          placedNow.add(placement.pageId);
          added.push(node.id);
        }
      }, 'addNode', undefined, boardId);
      if (useBoardStore.getState().document?.id === boardId && (added.length > 0 || alreadyNodeIds.length > 0)) {
        set({ selectedNodeIds: [...added, ...alreadyNodeIds] });
      }
      return { added: added.length, alreadyPlaced: alreadyNodeIds.length, remaining: plan.remainingCount };
    });
  },
  setEdgeLabel: async (edgeId, label) => {
    const boardId = get().document?.id;
    await publish((draft) => {
      const edge = draft.edges.find((item) => item.id === edgeId);
      if (!edge) return;
      const next = clampEdgeLabel(label);
      if (next) edge.label = next;
      else delete edge.label;
    }, undefined, undefined, boardId);
  },
  reverseEdge: async (edgeId) => {
    const document = get().document;
    if (!document) return;
    const plan = planReverseEdge(document, edgeId);
    if (plan.kind === 'missing') return;
    if (plan.kind === 'duplicate' || plan.kind === 'cycle') {
      const rejected = plan.kind === 'duplicate' ? '이미 같은 연결이 있습니다.' : '방향을 뒤집으면 순환이 생깁니다.';
      get().pushToast(rejected, 'warning');
      throw new Error(rejected);
    }
    await publish((draft) => {
      const edge = draft.edges.find((item) => item.id === edgeId);
      if (!edge) return;
      edge.source = plan.source;
      edge.target = plan.target;
      edge.sourceHandle = plan.sourceHandle;
      edge.targetHandle = plan.targetHandle;
    }, undefined, undefined, document.id);
  },
  pinRelevanceEdge: (sourceNodeId, targetNodeId, label) => {
    const boardId = get().document?.id;
    return publish((draft) => {
      if (sourceNodeId === targetNodeId) return;
      if (!draft.nodes.some((node) => node.id === sourceNodeId) || !draft.nodes.some((node) => node.id === targetNodeId)) return;
      const exists = draft.edges.some(
        (edge) =>
          (edge.source === sourceNodeId && edge.target === targetNodeId) ||
          (edge.source === targetNodeId && edge.target === sourceNodeId),
      );
      if (exists) return;
      const next = label === undefined ? undefined : clampEdgeLabel(label);
      const edge: BoardEdge = {
        id: newId('e'),
        source: sourceNodeId,
        target: targetNodeId,
        ...(next ? { label: next } : {}),
      };
      draft.edges.push(edge);
    }, 'connect', undefined, boardId).then(() => undefined);
  },
  setNodeStreaming: (nodeId, streaming) => {
    const streamingNodeIds = streaming
      ? [...new Set([...get().streamingNodeIds, nodeId])]
      : get().streamingNodeIds.filter((id) => id !== nodeId);
    set({ streamingNodeIds, animatedEdgeIds: animatedFor(get().document, streamingNodeIds) });
  },
}));
