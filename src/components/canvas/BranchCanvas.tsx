import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  Background,
  BackgroundVariant,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type Node,
  type NodeChange,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import { Frame, ZoomIn, ZoomOut } from 'lucide-react';
import type { BoardDocument, BoardEdge, BoardNode, BridgeRequest, BridgeResult, ModelConfig, NodeData } from '../../lib/bindings';
import { api, type BoardSummary, type FileGrant } from '../../lib/api';
import { personaIdFromNode } from '../../lib/chat-persona';
import { collectAncestorEdgeIds } from '../../lib/context-plan';
import { useBoardStore } from '../../store/board-store';
import { resolvedTheme, useSettingsStore } from '../../store/settings-store';
import { nodeTypes } from '../nodes';
import { CustomEdge } from './CustomEdge';
import { CanvasContextMenus } from './CanvasContextMenus';
import { reportModuleError, useModulesStore } from '../../store/modules-store';
import { CanvasFilterBar } from '../../modules/vellote/canvas/CanvasFilterBar';
import { RelevanceEdge } from '../../modules/vellote/canvas/RelevanceEdge';
import { useCanvasFilterStore } from '../../modules/vellote/canvas/filter-store';
import { useCanvasPanGesture } from '../../modules/canvas/useCanvasPanGesture';
import { getNodeFacets, isFilterActive, matchesFilter, type CanvasFilter } from '../../modules/vellote/canvas/facets';
import { buildRelevanceOverlayEdges } from '../../modules/vellote/canvas/relevance-overlay';
import type { PageView } from '../../modules/vellote/types';

const dropPositionRef: { current: { x: number; y: number } | null } = { current: null };

const DEFAULT_EDGE_OPTIONS = { type: 'custom' } as const;
const PRO_OPTIONS = { hideAttribution: true } as const;
const CANVAS_STYLE = { background: 'transparent' } as const;
const isValidConnection = (connection: Connection | Edge): boolean => connection.source !== connection.target;

const edgeTypes = { custom: CustomEdge, relevance: RelevanceEdge };
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nodeRecord(data: NodeData): Record<string, unknown> {
  const parsed: unknown = JSON.parse(JSON.stringify(data));
  if (!isRecord(parsed)) return { kind: data.kind };
  return parsed;
}

function parentsFirst(nodes: BoardNode[]): BoardNode[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const ordered: BoardNode[] = [];
  const visit = (node: BoardNode, trail: Set<string>): void => {
    if (seen.has(node.id)) return;
    if (trail.has(node.id)) return;
    trail.add(node.id);
    if (node.parentId) {
      const parent = byId.get(node.parentId);
      if (parent) visit(parent, trail);
    }
    seen.add(node.id);
    ordered.push(node);
  };
  for (const node of nodes) visit(node, new Set());
  return ordered;
}

export function toFlowNodes(nodes: BoardNode[], selected: string[], pageViews: Readonly<Record<string, PageView>> = {}, filter: CanvasFilter = { statusIds: [], tags: [], onlyOpenTasks: false }): Node[] {
  const selectedSet = new Set(selected);
  const deckIds = new Set(nodes.filter((node) => node.type === 'deck').map((node) => node.id));
  return parentsFirst(nodes).map((node) => {
    const flow: Node = {
      id: node.id,
      type: node.type,
      position: { x: node.position.x, y: node.position.y },
      data: nodeRecord(node.data),
      selected: selectedSet.has(node.id),
      className: node.data.kind === 'page' && isFilterActive(filter) && !matchesFilter(getNodeFacets(node, pageViews), filter) ? 'bs-node-dimmed' : undefined,
    };
    if (node.width !== undefined) flow.width = node.width;
    if (node.height !== undefined) flow.height = node.height;
    if (node.width !== undefined || node.height !== undefined) {
      flow.style = {
        ...(node.width !== undefined ? { width: node.width } : {}),
        ...(node.height !== undefined ? { height: node.height } : {}),
      };
    }
    if (node.parentId) flow.parentId = node.parentId;
    if (node.parentId && deckIds.has(node.parentId)) flow.hidden = true;
    return flow;
  });
}

function edgeFlowData(edge: BoardEdge): { data?: Record<string, unknown> } {
  const record = edge as unknown as Record<string, unknown>;
  const data: Record<string, unknown> = isRecord(record.data) ? { ...record.data } : {};
  if (typeof record.color === 'string') data.color = record.color;
  if (typeof record.edgeStyle === 'string') data.edgeStyle = record.edgeStyle;
  return Object.keys(data).length > 0 ? { data } : {};
}

export function toFlowEdges(edges: BoardEdge[], animated: string[], dimmed: ReadonlySet<string> = new Set()): Edge[] {
  const animatedSet = new Set(animated);
  return edges.map((edge) => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: 'custom',
    animated: animatedSet.has(edge.id),
    label: edge.label,
    className: dimmed.has(edge.source) && dimmed.has(edge.target) ? 'bs-node-dimmed' : undefined,
    ...edgeFlowData(edge),
    ...(edge.sourceHandle ? { sourceHandle: edge.sourceHandle } : {}),
    ...(edge.targetHandle ? { targetHandle: edge.targetHandle } : {}),
  }));
}

function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const values = new Set(left);
  return right.every((id) => values.has(id));
}

function selectionSignature(ids: readonly string[]): string {
  return [...ids].sort().join('|');
}

function sameFlowNodes(prev: Node[], next: Node[]): boolean {
  if (prev.length !== next.length) return false;
  for (let index = 0; index < prev.length; index += 1) {
    const left = prev[index];
    const right = next[index];
    if (!left || !right) return false;
    if (left.id !== right.id || left.type !== right.type || left.parentId !== right.parentId) return false;
    if (Boolean(left.hidden) !== Boolean(right.hidden)) return false;
    if (Boolean(left.selected) !== Boolean(right.selected)) return false;
    if (left.className !== right.className) return false;
    if (left.position.x !== right.position.x || left.position.y !== right.position.y) return false;
    if (left.width !== right.width || left.height !== right.height) return false;
    if (JSON.stringify(left.data) !== JSON.stringify(right.data)) return false;
  }
  return true;
}

function sameFlowEdges(prev: Edge[], next: Edge[]): boolean {
  if (prev.length !== next.length) return false;
  for (let index = 0; index < prev.length; index += 1) {
    const left = prev[index];
    const right = next[index];
    if (!left || !right) return false;
    if (left.id !== right.id || left.source !== right.source || left.target !== right.target) return false;
    if (Boolean(left.animated) !== Boolean(right.animated)) return false;
    if (left.className !== right.className || left.label !== right.label || left.type !== right.type) return false;
    if (JSON.stringify(left.data) !== JSON.stringify(right.data)) return false;
    if (left.sourceHandle !== right.sourceHandle || left.targetHandle !== right.targetHandle) return false;
  }
  return true;
}

function isTypingTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]') !== null;
}

export function isBlockedCanvasShortcut(target: EventTarget | null): boolean {
  const ui = useBoardStore.getState();
  const modules = useModulesStore.getState();
  return (
    isTypingTarget(target) ||
    Boolean(typeof window !== 'undefined' ? window.getSelection()?.toString() : '') ||
    ui.searchOpen ||
    ui.settingsOpen ||
    ui.replayOpen ||
    ui.shareOpen ||
    ui.remixOpen ||
    Boolean(ui.activeNoteId) ||
    modules.openModal !== null ||
    modules.activePageId !== null ||
    modules.activeTableId !== null ||
    (target instanceof Element && target.closest('[role="dialog"], [role="menu"]') !== null)
  );
}

function summaryOf(document: BoardDocument): BoardSummary {
  return {
    id: document.id,
    name: document.name,
    ...(document.folder ? { folder: document.folder } : {}),
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

function ancestorEdges(document: BoardDocument, streamingNodeIds: string[]): string[] {
  const ids = new Set<string>();
  for (const nodeId of streamingNodeIds) {
    for (const edgeId of collectAncestorEdgeIds(document.edges, nodeId)) ids.add(edgeId);
  }
  return [...ids];
}

function adoptSaved(saved: BoardDocument): void {
  const state = useBoardStore.getState();
  const streaming = state.streamingNodeIds.length > 0;
  useBoardStore.setState({
    document: saved,
    viewMode: saved.viewMode,
    ...(streaming ? {} : { undoStack: [], redoStack: [] }),
    animatedEdgeIds: ancestorEdges(saved, state.streamingNodeIds),
    boards: state.boards.some((board) => board.id === saved.id)
      ? state.boards.map((board) => (board.id === saved.id ? summaryOf(saved) : board))
      : [summaryOf(saved), ...state.boards],
  });
}

function revisionError(requestId: string, expected: number, actual: number): BridgeResult {
  return {
    requestId,
    ok: false,
    error: {
      code: 'revisionConflict',
      message: `예상 버전 ${expected}, 현재 보드는 ${actual}입니다`,
    },
  };
}

async function fulfillBridge(request: BridgeRequest): Promise<BridgeResult> {
  const state = useBoardStore.getState();
  const document = state.document;
  if (!document || document.id !== request.boardId) {
    return {
      requestId: request.requestId,
      ok: false,
      error: { code: 'invalidId', message: '보드가 열려 있지 않습니다' },
    };
  }
  if (request.kind === 'boardWrite' && document.revision !== request.baseRevision) {
    return revisionError(request.requestId, request.baseRevision, document.revision);
  }
  // A 2s stream checkpoint advances revision while note edits and mode switches
  // still name the pre-checkpoint base. Apply those to the open document.
  // boardWrite keeps the conflict; Rust reloads latest storage and broadcasts.
  if (
    (request.kind === 'noteEdit' || request.kind === 'modeSwitch') &&
    'baseRevision' in request &&
    document.revision !== request.baseRevision &&
    state.streamingNodeIds.length === 0
  ) {
    return revisionError(request.requestId, request.baseRevision, document.revision);
  }

  if (request.kind === 'boardWrite') {
    if (request.document.id !== request.boardId) {
      return {
        requestId: request.requestId,
        ok: false,
        error: { code: 'invalidId', message: '문서가 보드와 일치하지 않습니다' },
      };
    }
    const saved = await api.boardSave(request.document, request.baseRevision);
    adoptSaved(saved);
    return { requestId: request.requestId, ok: true, revision: saved.revision };
  }

  if (request.kind === 'noteEdit') {
    const node = document.nodes.find((item) => item.id === request.nodeId);
    if (!node || node.data.kind !== 'note') {
      return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: '노트를 찾을 수 없습니다' } };
    }
    await state.updateNodeData(node.id, {
      ...node.data,
      markdown: request.markdown,
      version: node.data.version + 1,
    });
    const revision = useBoardStore.getState().document?.revision;
    return { requestId: request.requestId, ok: true, ...(revision !== undefined ? { revision } : {}) };
  }

  if (request.kind === 'modeSwitch') {
    const node = document.nodes.find((item) => item.id === request.nodeId);
    if (!node || node.data.kind !== 'chat') {
      return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'AI 채팅 카드를 찾을 수 없습니다' } };
    }
    await state.updateNodeData(node.id, {
      ...node.data,
      priorMode: node.data.chatMode,
      modeSwitched: true,
      chatMode: request.mode,
    });
    const revision = useBoardStore.getState().document?.revision;
    return { requestId: request.requestId, ok: true, ...(revision !== undefined ? { revision } : {}) };
  }

  const parent = document.nodes.find((item) => item.id === request.parentNodeId);
  if (!parent) {
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: '상위 카드를 찾을 수 없습니다' } };
  }
  const createdId = await state.createBranchFromSelection(request.parentNodeId, request.prompt);
  if (!createdId) {
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: '하위 에이전트를 만들지 못했습니다' } };
  }
  const created = useBoardStore.getState().document?.nodes.find((item) => item.id === createdId);
  if (created && created.data.kind === 'chat') {
    await useBoardStore.getState().updateNodeData(createdId, {
      ...created.data,
      title: `하위 에이전트 ${request.depth}`,
    });
  }
  const child = useBoardStore.getState().document?.nodes.find((item) => item.id === createdId);
  if (!child || child.data.kind !== 'chat') {
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: '하위 에이전트를 만들지 못했습니다' } };
  }
  const settings = useSettingsStore.getState();
  const personaId = personaIdFromNode(child.data);
  const baseRevision = useBoardStore.getState().document?.revision ?? document.revision;
  let output = '';
  useBoardStore.getState().setNodeStreaming(createdId, true);
  try {
    const streamedRevision = await api.chatStream(
      {
        boardId: request.boardId,
        nodeId: createdId,
        text: request.prompt,
        model: modelForChat(child.data, settings.modelGroups, settings.config),
        chatMode: child.data.chatMode,
        contextMode: child.data.contextMode,
        baseRevision,
        subagentDepth: request.depth,
        ...(child.data.reasoningEffort ? { reasoningEffort: child.data.reasoningEffort } : {}),
        ...(personaId ? { personaId } : {}),
      },
      (event) => {
        if (event.type === 'textDelta') output += event.text;
      },
    );
    let revision = streamedRevision;
    if (api.isTauriRuntime()) {
      const reloaded = await api.boardLoad(request.boardId);
      useBoardStore.getState().adoptReloadedBoard(reloaded);
      revision = reloaded.revision;
    }
    return { requestId: request.requestId, ok: true, revision, output };
  } finally {
    useBoardStore.getState().setNodeStreaming(createdId, false);
  }
}

function modelForChat(
  chat: Extract<NodeData, { kind: 'chat' }>,
  groups: ReturnType<typeof useSettingsStore.getState>['modelGroups'],
  config: ReturnType<typeof useSettingsStore.getState>['config'],
): ModelConfig {
  if (chat.providerId && chat.modelId) {
    const displayName = groups
      .find((group) => group.id === chat.providerId)
      ?.models.find((model) => model.modelId === chat.modelId)?.displayName;
    return {
      providerId: chat.providerId,
      modelId: chat.modelId,
      ...(displayName ? { displayName } : {}),
    };
  }
  return (
    config.defaultChatModel ?? {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
    }
  );
}

async function importDroppedGrants(grants: FileGrant[]): Promise<void> {
  const dropPosition = dropPositionRef.current;
  for (const [index, grant] of grants.entries()) {
    try {
      const state = useBoardStore.getState();
      const document = state.document;
      if (!document) return;
      if (grant.kind === 'directory') {
        const selected = new Set(state.selectedNodeIds);
        const chat = document.nodes.find((node) => selected.has(node.id) && node.data.kind === 'chat');
        if (!chat) {
          state.pushToast('폴더를 놓기 전에 AI 채팅 카드를 선택하세요.', 'warning');
          continue;
        }
        const current = useBoardStore.getState().document;
        if (!current) return;
        const saved = await api.importNodeFiles(current.id, chat.id, [grant.grant], current.revision);
        useBoardStore.getState().adoptReloadedBoard(saved);
        continue;
      }
      const position = dropPosition
        ? { x: dropPosition.x + index * 28, y: dropPosition.y + index * 28 }
        : undefined;
      const createdId = await useBoardStore.getState().addNode(
        grant.mime?.startsWith('image/') ? 'image' : 'document',
        position,
      );
      if (!createdId) continue;
      const current = useBoardStore.getState().document;
      if (!current) return;
      const saved = await api.importNodeFiles(current.id, createdId, [grant.grant], current.revision);
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (error) {
      useBoardStore.getState().pushToast(
        error instanceof Error ? error.message : '끌어다 놓은 파일을 가져오지 못했습니다.',
        'error',
      );
    }
  }
}

async function handleBridge(request: BridgeRequest): Promise<void> {
  let result: BridgeResult;
  try {
    result = await fulfillBridge(request);
  } catch (error) {
    result = { requestId: request.requestId, ok: false, error: api.errorPayload(error) };
  }
  try {
    await api.bridgeRespond(result);
  } catch {
    // The caller keeps the request pending if the reply channel is unavailable.
  }
}

export function useBridgeSubscription(): void {
  useEffect(() => {
    let stop = (): void => undefined;
    let alive = true;
    void api.listenBridgeRequests((request) => {
      void handleBridge(request);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);
}

export function BranchCanvas() {
  return (
    <ReactFlowProvider>
      <CanvasSurface />
    </ReactFlowProvider>
  );
}

function CanvasSurface() {
  const pageViews = useModulesStore((state) => state.pageViews);
  const relevance = useModulesStore((state) => state.relevance);
  const filter = useCanvasFilterStore();
  useBridgeSubscription();
  useEffect(() => {
    let stop = (): void => undefined;
    let alive = true;
    void api.onFilesDropped((grants) => {
      void importDroppedGrants(grants);
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    });
    return () => {
      alive = false;
      stop();
    };
  }, []);
  const document = useBoardStore((state) => state.document);
  const animatedEdgeIds = useBoardStore((state) => state.animatedEdgeIds);
  const selectedNodeIds = useBoardStore((state) => state.selectedNodeIds);
  const focusNodeId = useBoardStore((state) => state.focusNodeId);
  const focusNodeRequestId = useBoardStore((state) => state.focusNodeRequestId);
  const contextMenu = useBoardStore((state) => state.contextMenu);
  const settingsOpen = useBoardStore((state) => state.settingsOpen);
  const replayOpen = useBoardStore((state) => state.replayOpen);
  const searchOpen = useBoardStore((state) => state.searchOpen);
  const navigation = useSettingsStore((state) => state.config.navigation);
  const theme = useSettingsStore((state) => state.config.theme);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const deleteEdges = useBoardStore((state) => state.deleteEdges);
  const connectNodes = useBoardStore((state) => state.connectNodes);
  const setSelectedNodeIds = useBoardStore((state) => state.setSelectedNodeIds);
  const addNode = useBoardStore((state) => state.addNode);
  const tidyUpLayout = useBoardStore((state) => state.tidyUpLayout);
  const openContextMenu = useBoardStore((state) => state.openContextMenu);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  const setLiveViewport = useBoardStore((state) => state.setLiveViewport);
  const moveNodesAfterDrag = useBoardStore((state) => state.moveNodesAfterDrag);
  const copySelected = useBoardStore((state) => state.copySelected);
  const pasteNodes = useBoardStore((state) => state.pasteNodes);

  const [initialGraph] = useState(() => ({
    nodes: toFlowNodes(useBoardStore.getState().document?.nodes ?? [], useBoardStore.getState().selectedNodeIds),
    edges: toFlowEdges(useBoardStore.getState().document?.edges ?? [], useBoardStore.getState().animatedEdgeIds),
  }));
  const [nodes, setNodes, applyNodeChanges] = useNodesState<Node>(initialGraph.nodes);
  const [edges, setEdges, applyEdgeChanges] = useEdgesState<Edge>(initialGraph.edges);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const [showMiniMap, setShowMiniMap] = useState(false);
  const [contextMenuHeight, setContextMenuHeight] = useState(280);
  const flow = useReactFlow();
  const dragRef = useRef(false);
  const resizingRef = useRef<Set<string>>(new Set());
  const fittedBoard = useRef<string | null>(null);
  const appliedSelection = useRef(selectionSignature(useBoardStore.getState().selectedNodeIds));
  const trackpad = navigation.gesturePreset === 'trackpad';
  const boardId = document?.id ?? null;
  const nodeCount = document?.nodes.length ?? 0;
  const animatedKey = animatedEdgeIds.join('|');
  const selectedKey = selectedNodeIds.join('|');

  useEffect(() => {
    const resizing = resizingRef.current;
    if (dragRef.current) return;
    const current = useBoardStore.getState().document;
    if (!current) {
      appliedSelection.current = '';
      setNodes((prev) => (prev.length === 0 ? prev : []));
      setEdges((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const selected = useBoardStore.getState().selectedNodeIds;
    appliedSelection.current = selectionSignature(selected);
    const nextNodes = toFlowNodes(current.nodes, selected, pageViews, filter);
    const dimmed = new Set(nextNodes.filter((node) => node.className === 'bs-node-dimmed').map((node) => node.id));
    const nextEdges = toFlowEdges(current.edges, useBoardStore.getState().animatedEdgeIds, dimmed);
    if (filter.showRelevanceOverlay) nextEdges.push(...buildRelevanceOverlayEdges(current.nodes, relevance).map((edge) => ({
      ...edge, className: dimmed.has(edge.source) && dimmed.has(edge.target) ? 'bs-node-dimmed' : undefined,
    })));
    setNodes((prev) => {
      const prevById = new Map(prev.map((item) => [item.id, item]));
      const merged = nextNodes.map((nextNode) => {
        const existing = prevById.get(nextNode.id);
        const next = existing?.measured ? { ...nextNode, measured: existing.measured } : nextNode;
        if (resizing.size === 0 || !existing || !resizing.has(next.id)) return next;
        return {
          ...next,
          width: existing.width,
          height: existing.height,
          style: existing.style,
        };
      });
      if (sameFlowNodes(prev, merged)) return prev;
      return merged;
    });
    setEdges((prev) => (sameFlowEdges(prev, nextEdges) ? prev : nextEdges));
  }, [document, animatedKey, selectedKey, setNodes, setEdges, pageViews, relevance, filter]);

  useEffect(() => {
    const selectedIds = selectedKey.length > 0 ? selectedKey.split('|') : [];
    const signature = selectionSignature(selectedIds);
    if (appliedSelection.current === signature) return;
    appliedSelection.current = signature;
    const selected = new Set(selectedIds);
    setNodes((current) => {
      let changed = false;
      const next = current.map((node) => {
        const isSelected = selected.has(node.id);
        if (Boolean(node.selected) === isSelected) return node;
        changed = true;
        return { ...node, selected: isSelected };
      });
      return changed ? next : current;
    });
  }, [selectedKey, setNodes]);

  useEffect(() => {
    if (!boardId || nodeCount === 0) return;
    if (fittedBoard.current === boardId) return;
    const timer = window.setTimeout(() => {
      fittedBoard.current = boardId;
      void flow.fitView({ duration: 350, padding: 0.2 });
    }, 60);
    return () => window.clearTimeout(timer);
  }, [boardId, nodeCount, flow]);

  useEffect(() => {
    if (!focusNodeId) return;
    void flow.fitView({ nodes: [{ id: focusNodeId }], duration: 350, maxZoom: 1.05, padding: 0.35 });
  }, [focusNodeId, focusNodeRequestId, flow]);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (isBlockedCanvasShortcut(event.target)) return;
      const ui = useBoardStore.getState();
      const meta = event.metaKey || event.ctrlKey;
      if (meta && event.code === 'KeyD') {
        event.preventDefault();
        void ui.duplicateSelected();
        return;
      }
      if (meta || event.altKey) return;
      if (event.key !== 'Backspace' && event.key !== 'Delete') return;
      const nodeIds = ui.selectedNodeIds;
      const edgeIds = flow.getEdges().filter((edge) => edge.selected).map((edge) => edge.id);
      if (nodeIds.length === 0 && edgeIds.length === 0) return;
      event.preventDefault();
      if (nodeIds.length > 0) void ui.deleteNodes(nodeIds);
      if (edgeIds.length > 0) void ui.deleteEdges(edgeIds);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [flow]);

  useEffect(() => {
    if (!contextMenu) return;
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') closeContextMenu();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [contextMenu, closeContextMenu]);

  const onNodesChange = useCallback(
    (changes: NodeChange[]): void => {
      const removed = changes.flatMap((change) => (change.type === 'remove' ? [change.id] : []));
      const kept = changes.filter((change) => {
        if (change.type !== 'dimensions') return change.type !== 'remove';
        if (change.resizing) resizingRef.current.add(change.id);
        else resizingRef.current.delete(change.id);
        return true;
      });
      if (kept.length > 0) applyNodeChanges(kept);
      if (removed.length > 0) void deleteNodes(removed);
    },
    [applyNodeChanges, deleteNodes],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]): void => {
      const persisted = new Set(useBoardStore.getState().document?.edges.map((edge) => edge.id) ?? []);
      const removed = changes.flatMap((change) => (change.type === 'remove' && persisted.has(change.id) ? [change.id] : []));
      const kept = changes.filter((change) => change.type !== 'remove');
      if (kept.length > 0) applyEdgeChanges(kept);
      if (removed.length > 0) void deleteEdges(removed);
    },
    [applyEdgeChanges, deleteEdges],
  );

  const onConnect = useCallback(
    (connection: Connection): void => {
      if (!connection.source || !connection.target) return;
      void connectNodes(
        connection.source,
        connection.target,
        connection.sourceHandle ?? undefined,
        connection.targetHandle ?? undefined,
      );
    },
    [connectNodes],
  );

  const onSelectionChange = useCallback(
    ({ nodes: selectedNodes }: OnSelectionChangeParams): void => {
      const ids = selectedNodes.map((node) => node.id);
      const signature = selectionSignature(ids);
      if (appliedSelection.current === signature) return;
      const visible = nodesRef.current.flatMap((node) => (node.selected ? [node.id] : []));
      if (!sameSet(ids, visible)) return;
      appliedSelection.current = signature;
      if (sameSet(ids, useBoardStore.getState().selectedNodeIds)) return;
      setSelectedNodeIds(ids);
    },
    [setSelectedNodeIds],
  );

  const stopDrag = useCallback(
    (dragged: Node[]): void => {
      dragRef.current = false;
      if (dragged.length === 0) return;
      void moveNodesAfterDrag(
        dragged.map((node) => ({ id: node.id, position: { x: node.position.x, y: node.position.y } })),
      );
    },
    [moveNodesAfterDrag],
  );

  const onNodeDragStart = useCallback(() => {
    dragRef.current = true;
  }, []);

  const onNodeDragStop = useCallback(
    (_event: unknown, node: Node, dragged: Node[] = [node]) => {
      stopDrag(dragged);
    },
    [stopDrag],
  );

  const onSelectionDragStop = useCallback(
    (_event: unknown, dragged: Node[]) => {
      stopDrag(dragged);
    },
    [stopDrag],
  );

  const onPaneContextMenu = useCallback(
    (event: MouseEvent | React.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      openContextMenu({ kind: 'pane', x: event.clientX, y: event.clientY });
    },
    [openContextMenu],
  );

  const onEdgeContextMenu = useCallback(
    (event: React.MouseEvent, edge: Edge) => {
      event.preventDefault();
      event.stopPropagation();
      const data = isRecord(edge.data) ? edge.data : null;
      const isRelevance = edge.type === 'relevance';
      openContextMenu({
        kind: 'edge',
        x: event.clientX,
        y: event.clientY,
        edgeId: edge.id,
        isRelevance,
        ...(isRelevance
          ? {
              sourceNodeId: typeof data?.sourceNodeId === 'string' ? data.sourceNodeId : edge.source,
              targetNodeId: typeof data?.targetNodeId === 'string' ? data.targetNodeId : edge.target,
              ...(typeof data?.reason === 'string' ? { reason: data.reason } : {}),
            }
          : { currentLabel: typeof edge.label === 'string' ? edge.label : null }),
      });
    },
    [openContextMenu],
  );

  const onNodeContextMenu = useCallback(
    (event: React.MouseEvent, node: Node) => {
      if (isTypingTarget(event.target)) return;
      const activeSelection = typeof window === 'undefined' ? '' : (window.getSelection()?.toString() ?? '');
      if (activeSelection.trim()) return;
      event.preventDefault();
      event.stopPropagation();
      const selected = useBoardStore.getState().selectedNodeIds;
      if (selected.length > 1 && selected.includes(node.id)) {
        openContextMenu({ kind: 'selection', x: event.clientX, y: event.clientY, nodeIds: [...selected] });
        return;
      }
      setSelectedNodeIds([node.id]);
      openContextMenu({ kind: 'node', x: event.clientX, y: event.clientY, nodeId: node.id });
    },
    [openContextMenu, setSelectedNodeIds],
  );

  const onSelectionContextMenu = useCallback(
    (event: React.MouseEvent, selected: Node[]) => {
      if (isTypingTarget(event.target) || window.getSelection()?.toString()) return;
      event.preventDefault();
      event.stopPropagation();
      const nodeIds = selected.map((node) => node.id);
      setSelectedNodeIds(nodeIds);
      openContextMenu({ kind: 'selection', x: event.clientX, y: event.clientY, nodeIds });
    },
    [openContextMenu, setSelectedNodeIds],
  );

  const onPaneClick = useCallback(
    (event: React.MouseEvent) => {
      closeContextMenu();
      if (event.metaKey || event.ctrlKey) {
        const position = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
        void addNode('chat', position).catch(reportModuleError);
        return;
      }
    },
    [addNode, closeContextMenu, flow],
  );

  useEffect(() => {
    if (!contextMenu) return;
    function onPointerDown(event: PointerEvent): void {
      const menu = event.target instanceof Element ? event.target.closest('[role="menu"]') : null;
      if (!menu) closeContextMenu();
    }
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [closeContextMenu, contextMenu]);

  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    let fallback: number | undefined;
    const readers = new Set<FileReader>();
    const blocked = isBlockedCanvasShortcut;
    const current = () => alive && useBoardStore.getState().document?.id === boardId;
    const center = () => {
      const bounds = canvasRef.current?.getBoundingClientRect();
      return flow.screenToFlowPosition({
        x: (bounds?.left ?? 0) + (bounds?.width ?? window.innerWidth) / 2,
        y: (bounds?.top ?? 0) + (bounds?.height ?? window.innerHeight) / 2,
      });
    };
    const insert = async (data: Extract<NodeData, { kind: 'image' | 'webpage' }>, at: { x: number; y: number }) => {
      if (!current()) return;
      const id = await addNode(data.kind, at);
      if (!id || !current()) return;
      await useBoardStore.getState().updateNodeData(id, data);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.isComposing || event.defaultPrevented || blocked(event.target)) return;
      if (event.code === 'KeyC' || event.key.toLowerCase() === 'c') {
        if (!useBoardStore.getState().selectedNodeIds.length) return;
        event.preventDefault();
        copySelected();
      } else if (event.code === 'KeyV' || event.key.toLowerCase() === 'v') {
        // Let the native paste event inspect images/URLs first. The fallback
        // also supports in-memory copies when the browser emits no paste event.
        window.clearTimeout(fallback);
        fallback = window.setTimeout(() => { if (current()) void pasteNodes().catch(reportModuleError); }, 0);
      }
    };
    const onPaste = (event: ClipboardEvent) => {
      window.clearTimeout(fallback);
      if (blocked(event.target) || !current()) return;
      const clipboard = event.clipboardData;
      const file = Array.from(clipboard?.files ?? []).find((item) => item.type.startsWith('image/')) ??
        Array.from(clipboard?.items ?? []).find((item) => item.kind === 'file' && item.type.startsWith('image/'))?.getAsFile();
      if (file) {
        event.preventDefault();
        const at = center();
        const reader = new FileReader();
        readers.add(reader);
        const release = () => { readers.delete(reader); reader.onload = null; reader.onerror = null; reader.onabort = null; };
        reader.onload = () => {
          const result = reader.result;
          release();
          if (typeof result === 'string' && current()) void insert({ kind: 'image', storageName: result, alt: file.name }, at).catch(reportModuleError);
        };
        reader.onerror = () => { release(); if (current()) reportModuleError(new Error('붙여넣은 이미지를 읽지 못했습니다')); };
        reader.onabort = release;
        reader.readAsDataURL(file);
        return;
      }
      const text = clipboard?.getData('text/plain').trim() ?? '';
      if (/^https:\/\/\S+$/i.test(text)) {
        event.preventDefault();
        void insert({ kind: 'webpage', url: text }, center()).catch(reportModuleError);
      } else {
        event.preventDefault();
        void pasteNodes().catch(reportModuleError);
      }
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('paste', onPaste);
    return () => {
      alive = false;
      window.clearTimeout(fallback);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('paste', onPaste);
      for (const reader of readers) {
        reader.onload = null; reader.onerror = null; reader.onabort = null;
        if (reader.readyState === FileReader.LOADING) reader.abort();
      }
      readers.clear();
    };
  }, [addNode, boardId, copySelected, flow, pasteNodes]);

  const trackViewport = useCallback((viewport: { x: number; y: number; zoom: number }) => {
    const bounds = canvasRef.current?.getBoundingClientRect();
    setLiveViewport(viewport, bounds ? { width: bounds.width, height: bounds.height } : undefined);
  }, [setLiveViewport]);

  const panGesture = useCanvasPanGesture({ containerRef: canvasRef, flow, onPanEnd: trackViewport });

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const update = () => trackViewport(flow.getViewport());
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [boardId, flow, trackViewport]);

  useEffect(() => {
    if (!api.isTauriRuntime()) return;
    let alive = true;
    let stop = (): void => undefined;
    void getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!alive || payload.type === 'leave') return;
      dropPositionRef.current = flow.screenToFlowPosition({
        // macOS reports logical window coordinates here; React Flow already
        // applies the device pixel ratio. Dividing again would offset drops.
        x: payload.position.x,
        y: payload.position.y,
      });
    }).then((unlisten) => {
      if (!alive) unlisten();
      else stop = unlisten;
    }).catch(() => undefined);
    return () => {
      alive = false;
      stop();
      dropPositionRef.current = null;
    };
  }, [flow]);

  useEffect(() => {
    const element = canvasRef.current;
    if (!element) return;
    const handler = (event: WheelEvent) => {
      if (!event.altKey && !event.shiftKey) return;
      if (event.ctrlKey || event.metaKey) return;
      if (event.shiftKey && !event.altKey) {
        const target = event.target instanceof Element ? event.target.closest('.nowheel') : null;
        if (target instanceof HTMLElement && target.scrollWidth > target.clientWidth) return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      const viewport = flow.getViewport();
      flow.setViewport({ x: viewport.x - delta, y: viewport.y, zoom: viewport.zoom });
    };
    element.addEventListener('wheel', handler, { capture: true, passive: false });
    return () => element.removeEventListener('wheel', handler, { capture: true });
  }, [flow]);

  useEffect(() => {
    if (!contextMenu) {
      setContextMenuHeight(280);
      return;
    }
    const element = canvasRef.current?.querySelector('[role="menu"]');
    if (element instanceof HTMLElement) {
      const height = element.getBoundingClientRect().height;
      if (height > 0) setContextMenuHeight(height);
    }
  }, [contextMenu]);

  const activeColorMode = resolvedTheme(theme);
  const menuLeft = contextMenu ? Math.max(8, Math.min(contextMenu.x, window.innerWidth - 220)) : 0;
  const menuTop = contextMenu
    ? Math.max(8, Math.min(contextMenu.y, window.innerHeight - Math.min(contextMenuHeight, window.innerHeight - 16) - 8))
    : 0;

  return (
    <div
      ref={canvasRef}
      className={`bs-canvas-surface relative h-full w-full${panGesture.panning ? ' bs-canvas-panning' : ''}${panGesture.spaceHeld ? ' bs-canvas-space-pan' : ''}`}
      aria-label="무한 캔버스"
      onDragOverCapture={(event) => {
        event.preventDefault();
        if (event.dataTransfer.types.includes('application/x-branchspace-page-id')) event.dataTransfer.dropEffect = 'copy';
        dropPositionRef.current = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      }}
      onDropCapture={(event) => {
        event.preventDefault();
        dropPositionRef.current = flow.screenToFlowPosition({ x: event.clientX, y: event.clientY });
        if (event.dataTransfer.types.includes('application/x-branchspace-page-id')) {
          event.stopPropagation();
          const pageId = event.dataTransfer.getData('application/x-branchspace-page-id');
          if (pageId) void useBoardStore.getState().placePage(pageId, dropPositionRef.current).catch(reportModuleError);
        }
      }}
      onContextMenu={(event) => {
        if (isTypingTarget(event.target) || window.getSelection()?.toString()) return;
        if (!(event.target instanceof Element)) {
          closeContextMenu();
          return;
        }
        if (
          event.target.closest('.react-flow__edge') ||
          event.target.closest('.react-flow__node') ||
          event.target.closest('.react-flow__nodesselection') ||
          event.target.closest('.react-flow__edge-interaction') ||
          event.target.closest('[role="menu"]')
        ) return;
        if (event.target.closest('.react-flow__pane') && !event.target.closest('.react-flow__node')) return;
        event.preventDefault();
        closeContextMenu();
      }}
    >
      <CanvasFilterBar />
      <ReactFlow
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onSelectionChange={onSelectionChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultEdgeOptions={DEFAULT_EDGE_OPTIONS}
        proOptions={PRO_OPTIONS}
        deleteKeyCode={null}
        colorMode={activeColorMode}
        panOnScroll={trackpad}
        panOnScrollSpeed={Math.max(0.2, navigation.pinchZoomSensitivity / 10)}
        zoomOnPinch
        zoomOnScroll={!trackpad}
        panOnDrag={[0]}
        selectionOnDrag={false}
        selectionKeyCode="Shift"
        multiSelectionKeyCode="Shift"
        minZoom={0.15}
        maxZoom={2}
        style={CANVAS_STYLE}
        isValidConnection={isValidConnection}
        onNodeDragStart={onNodeDragStart}
        onNodeDragStop={onNodeDragStop}
        onSelectionDragStart={onNodeDragStart}
        onSelectionDragStop={onSelectionDragStop}
        onPaneClick={onPaneClick}
        onMoveStart={closeContextMenu}
        onInit={(instance) => trackViewport(instance.getViewport())}
        onMove={(_event, viewport) => trackViewport(viewport)}
        onMoveEnd={(_event, viewport) => trackViewport(viewport)}
        onPaneContextMenu={onPaneContextMenu}
        onEdgeContextMenu={onEdgeContextMenu}
        onNodeContextMenu={onNodeContextMenu}
        onSelectionContextMenu={onSelectionContextMenu}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--bs-dot)" />
      </ReactFlow>
      {contextMenu && !settingsOpen && !replayOpen && !searchOpen ? (
        <CanvasContextMenus menu={contextMenu} top={menuTop} left={menuLeft} />
      ) : null}
      <div
        className="absolute right-3 bottom-3 z-30 flex flex-col gap-1"
        role="toolbar"
        aria-label="캔버스 확대·축소"
      >
        <button
          type="button"
          aria-label="확대"
          title="확대"
          onClick={() => void flow.zoomIn({ duration: 200 })}
          className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
          style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', color: 'var(--bs-ink)' }}
        >
          <ZoomIn size={14} />
        </button>
        <button
          type="button"
          aria-label="축소"
          title="축소"
          onClick={() => void flow.zoomOut({ duration: 200 })}
          className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
          style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', color: 'var(--bs-ink)' }}
        >
          <ZoomOut size={14} />
        </button>
        <button
          type="button"
          aria-label="화면 맞춤"
          title="화면 맞춤"
          onClick={() => void flow.fitView({ duration: 350, padding: 0.2 })}
          className="flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
          style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', color: 'var(--bs-ink)' }}
        >
          <Frame size={14} />
        </button>
        <button
          type="button"
          aria-label="자동 정렬"
          title="자동 정렬"
          onClick={() => void tidyUpLayout()}
          className="flex h-7 items-center justify-center rounded-lg px-1 hover:bg-black/5 dark:hover:bg-white/10"
          style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', color: 'var(--bs-ink)', fontSize: 11 }}
        >
          정렬
        </button>
        <button
          type="button"
          aria-label={showMiniMap ? '미니맵 숨기기' : '미니맵 표시'}
          title={showMiniMap ? '미니맵 숨기기' : '미니맵 표시'}
          aria-pressed={showMiniMap}
          onClick={() => setShowMiniMap((visible) => !visible)}
          className="flex h-7 items-center justify-center rounded-lg px-1 hover:bg-black/5 dark:hover:bg-white/10"
          style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', color: 'var(--bs-ink)', fontSize: 11 }}
        >
          미니맵
        </button>
      </div>
      {showMiniMap ? (
        <MiniMap
          position="bottom-right"
          pannable
          zoomable
          style={{ right: 52, bottom: 0, width: 160, height: 110, background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12 }}
          nodeColor="var(--bs-muted)"
          maskColor="rgba(24, 24, 27, 0.25)"
        />
      ) : null}
    </div>
  );
}
