import { useCallback, useEffect, useRef, useState } from 'react';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import {
  Background,
  BackgroundVariant,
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
import {
  FileText,
  Frame,
  Globe,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  MessageSquare,
  PenLine,
  Clapperboard,
  StickyNote,
  Group,
} from 'lucide-react';
import type { BoardDocument, BoardEdge, BoardNode, BridgeRequest, BridgeResult, ModelConfig, NodeData, NodeType } from '../../lib/bindings';
import { api, type BoardSummary, type FileGrant } from '../../lib/api';
import { personaIdFromNode } from '../../lib/chat-persona';
import { collectAncestorEdgeIds } from '../../lib/context-plan';
import { useBoardStore } from '../../store/board-store';
import { resolvedTheme, useSettingsStore } from '../../store/settings-store';
import { nodeTypes } from '../nodes';
import { CustomEdge } from './CustomEdge';
import { reportModuleError, useModulesStore } from '../../store/modules-store';
import { CanvasFilterBar } from '../../modules/vellote/canvas/CanvasFilterBar';
import { RelevanceEdge } from '../../modules/vellote/canvas/RelevanceEdge';
import { useCanvasFilterStore } from '../../modules/vellote/canvas/filter-store';
import { getNodeFacets, isFilterActive, matchesFilter, type CanvasFilter } from '../../modules/vellote/canvas/facets';
import { buildRelevanceOverlayEdges } from '../../modules/vellote/canvas/relevance-overlay';
import type { PageView } from '../../modules/vellote/types';

const icon = { strokeWidth: 1.75, size: 14 } as const;
const dropPositionRef: { current: { x: number; y: number } | null } = { current: null };

const DEFAULT_EDGE_OPTIONS = { type: 'custom' } as const;
const PRO_OPTIONS = { hideAttribution: true } as const;
const CANVAS_STYLE = { background: 'transparent' } as const;
const isValidConnection = (connection: Connection | Edge): boolean => connection.source !== connection.target;

const ADDABLE: Array<{ type: NodeType; label: string; icon: typeof MessageSquare }> = [
  { type: 'chat', label: 'Chat', icon: MessageSquare },
  { type: 'image', label: 'Image', icon: ImageIcon },
  { type: 'note', label: 'Note', icon: StickyNote },
  { type: 'document', label: 'Document', icon: FileText },
  { type: 'webpage', label: 'Web page', icon: Globe },
  { type: 'mediaPost', label: 'Media', icon: Clapperboard },
  { type: 'sketch', label: 'Sketch', icon: PenLine },
  { type: 'group', label: 'Group', icon: Group },
  { type: 'deck', label: 'Deck', icon: Layers },
];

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
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable) return true;
  return target.closest('[contenteditable="true"]') !== null;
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
      message: `Expected revision ${expected}, board is ${actual}`,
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
      error: { code: 'invalidId', message: 'Board is not open' },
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
        error: { code: 'invalidId', message: 'Document does not match the board' },
      };
    }
    const saved = await api.boardSave(request.document, request.baseRevision);
    adoptSaved(saved);
    return { requestId: request.requestId, ok: true, revision: saved.revision };
  }

  if (request.kind === 'noteEdit') {
    const node = document.nodes.find((item) => item.id === request.nodeId);
    if (!node || node.data.kind !== 'note') {
      return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'Note not found' } };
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
      return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'Chat node not found' } };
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
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'Parent node not found' } };
  }
  const createdId = await state.createBranchFromSelection(request.parentNodeId, request.prompt);
  if (!createdId) {
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'Subagent was not created' } };
  }
  const created = useBoardStore.getState().document?.nodes.find((item) => item.id === createdId);
  if (created && created.data.kind === 'chat') {
    await useBoardStore.getState().updateNodeData(createdId, {
      ...created.data,
      title: `Subagent ${request.depth}`,
    });
  }
  const child = useBoardStore.getState().document?.nodes.find((item) => item.id === createdId);
  if (!child || child.data.kind !== 'chat') {
    return { requestId: request.requestId, ok: false, error: { code: 'invalidId', message: 'Subagent was not created' } };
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
  for (const grant of grants) {
    const state = useBoardStore.getState();
    const document = state.document;
    if (!document) return;
    if (grant.kind === 'directory') {
      const selected = new Set(state.selectedNodeIds);
      const chat = document.nodes.find((node) => selected.has(node.id) && node.data.kind === 'chat');
      if (!chat) continue;
      const current = useBoardStore.getState().document;
      if (!current) return;
      const saved = await api.importNodeFiles(current.id, chat.id, [grant.grant], current.revision);
      useBoardStore.getState().adoptReloadedBoard(saved);
      continue;
    }
    const createdId = await useBoardStore.getState().addNode(
      grant.mime?.startsWith('image/') ? 'image' : 'document',
      dropPosition ?? undefined,
    );
    if (!createdId) continue;
    const current = useBoardStore.getState().document;
    if (!current) return;
    const saved = await api.importNodeFiles(current.id, createdId, [grant.grant], current.revision);
    useBoardStore.getState().adoptReloadedBoard(saved);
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
  const updateNodePosition = useBoardStore((state) => state.updateNodePosition);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const deleteEdges = useBoardStore((state) => state.deleteEdges);
  const connectNodes = useBoardStore((state) => state.connectNodes);
  const setSelectedNodeIds = useBoardStore((state) => state.setSelectedNodeIds);
  const addNode = useBoardStore((state) => state.addNode);
  const tidyUpLayout = useBoardStore((state) => state.tidyUpLayout);
  const openContextMenu = useBoardStore((state) => state.openContextMenu);
  const closeContextMenu = useBoardStore((state) => state.closeContextMenu);
  const setLiveViewport = useBoardStore((state) => state.setLiveViewport);

  const [initialGraph] = useState(() => ({
    nodes: toFlowNodes(useBoardStore.getState().document?.nodes ?? [], useBoardStore.getState().selectedNodeIds),
    edges: toFlowEdges(useBoardStore.getState().document?.edges ?? [], useBoardStore.getState().animatedEdgeIds),
  }));
  const [nodes, setNodes, applyNodeChanges] = useNodesState<Node>(initialGraph.nodes);
  const [edges, setEdges, applyEdgeChanges] = useEdgesState<Edge>(initialGraph.edges);
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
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
  }, [document, animatedKey, setNodes, setEdges, pageViews, relevance, filter]);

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
      if (isTypingTarget(event.target)) return;
      const ui = useBoardStore.getState();
      if (ui.settingsOpen || ui.replayOpen || ui.searchOpen || ui.activeNoteId) return;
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
      for (const node of dragged) {
        void updateNodePosition(node.id, { x: node.position.x, y: node.position.y });
      }
    },
    [updateNodePosition],
  );

  const onNodeDragStart = useCallback(() => {
    dragRef.current = true;
  }, []);

  const onNodeDragStop = useCallback(
    (_event: unknown, node: Node) => {
      stopDrag([node]);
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
      openContextMenu({ x: event.clientX, y: event.clientY });
    },
    [openContextMenu],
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

  const trackViewport = useCallback((viewport: { x: number; y: number; zoom: number }) => {
    const bounds = canvasRef.current?.getBoundingClientRect();
    setLiveViewport(viewport, bounds ? { width: bounds.width, height: bounds.height } : undefined);
  }, [setLiveViewport]);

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
      const scale = window.devicePixelRatio || 1;
      dropPositionRef.current = flow.screenToFlowPosition({
        x: payload.position.x / scale,
        y: payload.position.y / scale,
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

  const activeColorMode = resolvedTheme(theme);
  const menuLeft = contextMenu ? Math.min(contextMenu.x, window.innerWidth - 220) : 0;
  const menuTop = contextMenu ? Math.min(contextMenu.y, window.innerHeight - 360) : 0;

  return (
    <div
      ref={canvasRef}
      className="relative h-full w-full"
      aria-label="Infinite canvas"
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
        if (isTypingTarget(event.target)) return;
        event.preventDefault();
        if (
          event.target instanceof Element &&
          event.target.closest('.react-flow__pane') &&
          !event.target.closest('.react-flow__node')
        ) return;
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
        zoomOnPinch={trackpad}
        zoomOnScroll={!trackpad}
        panOnDrag={!trackpad}
        selectionOnDrag={trackpad}
        minZoom={0.15}
        maxZoom={2}
        style={CANVAS_STYLE}
        isValidConnection={isValidConnection}
        onNodeDragStart={onNodeDragStart}
        onNodeDragStop={onNodeDragStop}
        onSelectionDragStart={onNodeDragStart}
        onSelectionDragStop={onSelectionDragStop}
        onPaneClick={closeContextMenu}
        onMoveStart={closeContextMenu}
        onInit={(instance) => trackViewport(instance.getViewport())}
        onMove={(_event, viewport) => trackViewport(viewport)}
        onMoveEnd={(_event, viewport) => trackViewport(viewport)}
        onPaneContextMenu={onPaneContextMenu}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.2} color="var(--bs-dot)" />
      </ReactFlow>
      {contextMenu && !settingsOpen && !replayOpen && !searchOpen ? (
        <div
          role="menu"
          aria-label="Canvas menu"
          className="fixed z-50 w-52 p-1.5"
          style={{
            top: menuTop,
            left: menuLeft,
            background: 'var(--bs-card)',
            border: '1px solid var(--bs-border)',
            borderRadius: 12,
            boxShadow: 'var(--bs-node-shadow)',
            color: 'var(--bs-ink)',
          }}
        >
          {ADDABLE.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.type}
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10"
                onClick={() => {
                  const position = flow.screenToFlowPosition({ x: contextMenu.x, y: contextMenu.y });
                  void addNode(item.type, position);
                  closeContextMenu();
                }}
              >
                <Icon {...icon} />
                {item.label}
              </button>
            );
          })}
          <div className="my-1 h-px" style={{ background: 'var(--bs-border)' }} />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            onClick={() => {
              void tidyUpLayout();
              closeContextMenu();
            }}
          >
            <LayoutGrid {...icon} />
            Tidy up
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-black/5 dark:hover:bg-white/10"
            onClick={() => {
              void flow.fitView({ duration: 350, padding: 0.2 });
              closeContextMenu();
            }}
          >
            <Frame {...icon} />
            Fit view
          </button>
        </div>
      ) : null}
    </div>
  );
}
