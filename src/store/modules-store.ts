import { create } from 'zustand';
import { listen } from '@tauri-apps/api/event';
import { api } from '../lib/api';
import { modulesApi, moduleId, type ModuleTable, type ModulePlan } from '../lib/modules-api';
import type { DrawerWidthMode, PageSummary, PageView, PageRestoreRequest, RelevanceIndex, StatusCatalog, StatusCatalogOp, StatusPatch, TableSchema, TableRow } from '../modules/vellote/types';
import { useCanvasFilterStore } from '../modules/vellote/canvas/filter-store';
import { applyRemotePageView, setPageStatus as queuePageStatus, setPageTags as queuePageTags, togglePageTask as queueTaskToggle } from '../modules/vellote/page-actions';
import { PendingQueue, type QueueItem, type LastTurnOutcome } from '../modules/chat/queue/pending-queue';
import { resolveChatModel } from '../modules/chat/model-resolution';
import { runCanvasPreset } from '../modules/chat/preset-runner';
import { buildAdvisorPreset, buildCommitteePreset, type PresetKind, type PresetParent } from '../modules/chat/presets';
import { useBoardStore } from './board-store';
import { useSettingsStore } from './settings-store';

export type ModuleModal = 'commandPalette' | null;
export const pendingQueue = new PendingQueue({ createId: moduleId });

export const DEFAULT_STATUS_CATALOG: StatusCatalog = {
  schemaVersion: 1,
  revision: 0,
  statuses: [
    { id: 'status-todo', name: '대기', color: 'stone' },
    { id: 'status-doing', name: '진행중', color: 'sky' },
    { id: 'status-done', name: '완료', color: 'sage' },
  ],
  removed: [],
};
export const EMPTY_RELEVANCE: RelevanceIndex = { edges: [], unresolved: [] };

const RELEVANCE_DEBOUNCE_MS = 250;
let relevanceSeq = 0;
let relevanceApplied = 0;
let relevanceTimer: ReturnType<typeof setTimeout> | null = null;
let relevanceBurst: Promise<void> | null = null;
let relevanceInflight: Promise<void> | null = null;
let relevanceTrailing = false;

export function resetRelevanceCoordinatorForTests(): void {
  if (relevanceTimer) clearTimeout(relevanceTimer);
  relevanceTimer = null;
  relevanceBurst = null;
  relevanceInflight = null;
  relevanceTrailing = false;
  relevanceSeq = 0;
  relevanceApplied = 0;
}

async function runRelevanceLoop(): Promise<void> {
  const loop = (async (): Promise<void> => {
    do {
      relevanceTrailing = false;
      const ticket = (relevanceSeq += 1);
      try {
        const index = await modulesApi.getRelevanceIndex();
        if (ticket > relevanceApplied) {
          relevanceApplied = ticket;
          useModulesStore.setState({ relevance: index });
        }
      } catch (error) {
        if (relevanceTrailing) continue;
        throw error;
      }
    } while (relevanceTrailing);
  })();
  relevanceInflight = loop;
  try {
    await loop;
  } finally {
    relevanceInflight = null;
  }
}

function queueRelevanceRefresh(): Promise<void> {
  if (relevanceInflight) {
    relevanceTrailing = true;
    return relevanceInflight;
  }
  if (relevanceBurst) return relevanceBurst;
  relevanceBurst = new Promise<void>((resolve, reject) => {
    if (relevanceTimer) clearTimeout(relevanceTimer);
    relevanceTimer = setTimeout(() => {
      relevanceTimer = null;
      relevanceBurst = null;
      void runRelevanceLoop().then(resolve, reject);
    }, RELEVANCE_DEBOUNCE_MS);
  });
  return relevanceBurst;
}

function refreshRelevanceAfterMutation(): void {
  void useModulesStore.getState().refreshRelevance().catch(reportModuleError);
}

type ModulesState = {
  pages: PageSummary[];
  pageViews: Record<string, PageView>;
  pageDrafts: Record<string, { title: string; markdown: string }>;
  pageDraftRevisions: Record<string, number>;
  setPageDraft: (pageId: string, draft: { title: string; markdown: string }) => void;
  clearPageDraft: (pageId: string) => void;
  tables: ModuleTable[];
  activePageId: string | null;
  activeTableId: string | null;
  statusCatalog: StatusCatalog;
  relevance: RelevanceIndex;
  drawerWidthMode: DrawerWidthMode;
  openModal: ModuleModal;
  pendingQueues: Record<string, QueueItem[]>;
  turnOutcomes: Record<string, LastTurnOutcome>;
  error: string | null;
  pagesLoaded: boolean;
  loadError: string | null;
  setModal: (modal: ModuleModal) => void;
  cycleDrawerWidth: () => void;
  load: () => Promise<void>;
  refreshStatusCatalog: () => Promise<void>;
  refreshRelevance: () => Promise<void>;
  refreshPages: () => Promise<void>;
  applyStatusOp: (op: StatusCatalogOp) => Promise<StatusCatalog>;
  togglePageTask: (pageId: string, taskIndex: number, expectedText: string, checked: boolean) => Promise<void>;
  setPageStatus: (pageId: string, status: StatusPatch) => Promise<void>;
  setPageTags: (pageId: string, tags: readonly string[]) => Promise<void>;
  subscribeNativeEvents: () => () => void;
  openPage: (id: string | null) => Promise<void>;
  createPage: (title?: string, markdown?: string) => Promise<void>;
  promoteNote: (nodeId: string, markdown: string) => Promise<void>;
  savePage: (id: string, markdown: string, revision: number, title?: string) => Promise<PageView>;
  restorePage: (request: PageRestoreRequest) => Promise<PageView>;
  createTable: () => Promise<void>;
  saveTable: (id: string, schema?: TableSchema, rows?: readonly TableRow[]) => Promise<void>;
  spawnPreset: (parentId: string, messageId: string, kind: PresetKind) => Promise<void>;
  refreshQueue: (nodeId: string) => void;
  setOutcome: (nodeId: string, outcome: LastTurnOutcome) => void;
};

export function pageSummary(value: PageView): PageSummary {
  const tasks = value.tasks ?? [];
  return {
    pageId: value.pageId,
    title: value.title,
    revision: value.revision,
    updatedAt: value.updatedAt,
    tags: value.tags ?? [],
    statusId: value.statusId ?? null,
    taskDone: tasks.filter((task) => task.checked).length,
    taskTotal: tasks.length,
  };
}

function readChanged(value: unknown): { pageId: string; revision: number } | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { pageId?: unknown; page_id?: unknown; revision?: unknown };
  const pageId = typeof record.pageId === 'string' ? record.pageId : typeof record.page_id === 'string' ? record.page_id : null;
  if (!pageId || typeof record.revision !== 'number' || !Number.isFinite(record.revision)) return null;
  return { pageId, revision: record.revision };
}

function describeFailure(reason: unknown, what: string): string {
  const detail = reason instanceof Error ? reason.message : String(reason);
  return `${what}: ${detail}`;
}

export function reportModuleError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  useModulesStore.setState({ error: message });
  useBoardStore.getState().pushToast(message, 'error');
}
async function appendPlan(plan: ModulePlan, boardId: string): Promise<void> {
  const current = useBoardStore.getState().document;
  if (!current || current.id !== boardId) throw new Error('보드가 변경되었습니다. 원래 보드에서 다시 실행해주세요.');
  const maxX = Math.max(0, ...current.nodes.map((node) => node.position.x + (node.width ?? 400)));
  // Preset coordinates already include the parent offset (parent.x + width + gap),
  // so normalize to the preset origin before shifting past the board edge.
  const minPresetX = plan.nodes.length > 0 ? Math.min(...plan.nodes.map((node) => node.position.x)) : 0;
  const nodes = plan.nodes.map((node) => ({ ...node, position: { x: node.position.x - minPresetX + maxX + 64, y: node.position.y } }));
  const saved = await api.boardSave({ ...current, nodes: [...current.nodes, ...nodes], edges: [...current.edges, ...plan.edges] }, current.revision);
  if (useBoardStore.getState().document?.id === boardId) {
    useBoardStore.getState().adoptReloadedBoard(saved);
    const first = nodes[0];
    if (first) { useBoardStore.getState().setSelectedNodeIds([first.id]); useBoardStore.getState().focusNode(first.id); }
  }
}

export const useModulesStore = create<ModulesState>((set, get) => ({
  pages: [], pageViews: {}, pageDrafts: {}, pageDraftRevisions: {}, tables: [], activePageId: null, activeTableId: null,
  statusCatalog: DEFAULT_STATUS_CATALOG,
  relevance: EMPTY_RELEVANCE,
  setPageDraft: (id, draft) => set((state) => ({
    pageDrafts: { ...state.pageDrafts, [id]: draft },
    pageDraftRevisions: { ...state.pageDraftRevisions, [id]: state.pageDraftRevisions[id] ?? state.pageViews[id]?.revision ?? 0 },
  })),
  clearPageDraft: (id) => set((state) => {
    const pageDrafts = { ...state.pageDrafts };
    const pageDraftRevisions = { ...state.pageDraftRevisions };
    delete pageDrafts[id];
    delete pageDraftRevisions[id];
    return { pageDrafts, pageDraftRevisions };
  }),
  drawerWidthMode: 'drawer', openModal: null, pendingQueues: {}, turnOutcomes: {}, error: null, pagesLoaded: false, loadError: null,
  setModal: (openModal) => set({ openModal }),
  cycleDrawerWidth: () => set(({ drawerWidthMode }) => ({ drawerWidthMode: drawerWidthMode === 'drawer' ? 'half' : drawerWidthMode === 'half' ? 'full' : 'drawer' })),
  load: async () => {
    set({ loadError: null });
    const failures: string[] = [];
    const [pagesResult, tablesResult, catalogResult] = await Promise.allSettled([
      modulesApi.listPages(),
      modulesApi.listTables(),
      modulesApi.getStatusCatalog(),
    ]);
    const previous = get();
    const pages = pagesResult.status === 'fulfilled' ? pagesResult.value : previous.pages;
    if (pagesResult.status === 'rejected') failures.push(describeFailure(pagesResult.reason, 'pages'));
    const tables = tablesResult.status === 'fulfilled' ? tablesResult.value : previous.tables;
    if (tablesResult.status === 'rejected') failures.push(describeFailure(tablesResult.reason, 'tables'));
    const statusCatalog = catalogResult.status === 'fulfilled' ? catalogResult.value : previous.statusCatalog;
    if (catalogResult.status === 'rejected') failures.push(describeFailure(catalogResult.reason, 'status'));
    // One corrupt page must not wipe the whole Pages/sidebar list.
    const viewResults = await Promise.allSettled(pages.map((page) => modulesApi.getPage(page.pageId)));
    const nextViews: Record<string, PageView> = { ...previous.pageViews };
    for (const result of viewResults) {
      if (result.status === 'fulfilled') nextViews[result.value.pageId] = result.value;
      else failures.push(describeFailure(result.reason, 'page'));
    }
    const loadError = failures.length > 0 ? failures.join('; ') : null;
    set({ pages, tables, statusCatalog, pageViews: nextViews, pagesLoaded: true, loadError });
    const ticket = (relevanceSeq += 1);
    try {
      const relevance = await modulesApi.getRelevanceIndex();
      if (ticket > relevanceApplied) {
        relevanceApplied = ticket;
        set({ relevance });
      }
    } catch {
      if (ticket > relevanceApplied) {
        relevanceApplied = ticket;
        set({ relevance: EMPTY_RELEVANCE });
      }
    }
    if (loadError) throw new Error(loadError);
  },
  refreshStatusCatalog: async () => {
    set({ statusCatalog: await modulesApi.getStatusCatalog() });
  },
  refreshRelevance: () => queueRelevanceRefresh(),
  refreshPages: async () => {
    // One corrupt page must not wipe the whole Pages/sidebar list.
    const failures: string[] = [];
    let pages = get().pages;
    try {
      pages = await modulesApi.listPages();
    } catch (error) {
      failures.push(describeFailure(error, 'pages'));
    }
    const viewResults = await Promise.allSettled(pages.map((page) => modulesApi.getPage(page.pageId)));
    const direct: PageView[] = [];
    for (const result of viewResults) {
      if (result.status === 'fulfilled') {
        if (!applyRemotePageView(result.value)) direct.push(result.value);
      } else {
        failures.push(describeFailure(result.reason, 'page'));
      }
    }
    set((state) => ({ pages, pageViews: { ...state.pageViews, ...Object.fromEntries(direct.map((page) => [page.pageId, page])) } }));
    if (failures.length > 0) throw new Error(failures.join('; '));
  },
  applyStatusOp: async (op) => {
    let catalog: StatusCatalog;
    try {
      catalog = await modulesApi.applyStatusCatalog(get().statusCatalog.revision, op);
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'revisionConflict') {
        try {
          await get().refreshStatusCatalog();
        } catch {
          /* Reload is best-effort; the original conflict still owns the failure. */
        }
      }
      throw error;
    }
    set({ statusCatalog: catalog });
    if (op.op === 'remove') useCanvasFilterStore.getState().pruneStatuses(catalog.statuses.map((status) => status.id));
    if (op.op === 'remove' || op.op === 'restore') await get().refreshPages();
    return catalog;
  },
  togglePageTask: (pageId, taskIndex, expectedText, checked) => queueTaskToggle(pageId, taskIndex, expectedText, checked),
  setPageStatus: (pageId, status) => queuePageStatus(pageId, status),
  setPageTags: (pageId, tags) => queuePageTags(pageId, tags),
  subscribeNativeEvents: () => {
    if (!api.isTauriRuntime()) return () => undefined;
    let disposed = false;
    const unlistens: Array<() => void> = [];
    const track = (unlisten: () => void) => {
      if (disposed) {
        try { unlisten(); } catch (error) { reportModuleError(error); }
        return;
      }
      unlistens.push(unlisten);
    };
    const stop = () => {
      disposed = true;
      while (unlistens.length > 0) {
        const unlisten = unlistens.pop();
        try { unlisten?.(); } catch (error) { reportModuleError(error); }
      }
    };
    const applyChanged = (page: PageView) => {
      if (disposed || applyRemotePageView(page)) return;
      const current = get().pageViews[page.pageId];
      if (current && current.revision > page.revision) return;
      set((state) => ({
        pageViews: { ...state.pageViews, [page.pageId]: page },
        pages: state.pages.some((entry) => entry.pageId === page.pageId)
          ? state.pages.map((entry) => entry.pageId === page.pageId ? pageSummary(page) : entry)
          : [...state.pages, pageSummary(page)],
      }));
    };
    void listen('vellote://changed', (event) => {
      if (disposed) return;
      const payload = readChanged(event.payload);
      if (!payload) return;
      void get().refreshRelevance().catch((error: unknown) => { if (!disposed) reportModuleError(error); });
      const local = get().pageViews[payload.pageId];
      if (local && local.revision >= payload.revision) return;
      void modulesApi.getPage(payload.pageId).then(applyChanged).catch((error: unknown) => { if (!disposed) reportModuleError(error); });
    }).then(track, reportModuleError);
    void listen('vellote://catalog-changed', () => {
      if (disposed) return;
      void (async () => {
        try {
          await get().refreshStatusCatalog();
          if (disposed) return;
          useCanvasFilterStore.getState().pruneStatuses(get().statusCatalog.statuses.map((status) => status.id));
          await get().refreshPages();
        } catch (error) {
          if (!disposed) reportModuleError(error);
        }
      })();
    }).then(track, reportModuleError);
    return stop;
  },
  openPage: async (id) => {
    if (!id) { set({ activePageId: null }); return; }
    const page = await modulesApi.getPage(id);
    set((state) => ({ activePageId: id, pageViews: { ...state.pageViews, [id]: page } }));
  },
  createPage: async (title = '새 문서', markdown = '') => {
    const page = await modulesApi.createPage(title, markdown);
    set((state) => ({ pages: [...state.pages, pageSummary(page)], pageViews: { ...state.pageViews, [page.pageId]: page }, activePageId: page.pageId }));
    refreshRelevanceAfterMutation();
  },
  promoteNote: async (nodeId, markdown) => {
    const board = useBoardStore.getState().document;
    if (!board) throw new Error('보드를 먼저 열어주세요.');
    const existing = Object.values(get().pageViews).find((value) => value.provenance?.boardId === board.id && value.provenance.nodeId === nodeId);
    if (existing) { await get().openPage(existing.pageId); return; }
    const title = markdown.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '').slice(0, 100) || '새 문서';
    const note = board.nodes.find((node) => node.id === nodeId);
    if (note?.data.kind === 'note' && note.data.markdown !== markdown) await useBoardStore.getState().updateNodeData(nodeId, { ...note.data, markdown, version: note.data.version + 1 });
    const page = await modulesApi.createPage(title, markdown, { boardId: board.id, nodeId });
    set((state) => ({ pages: [...state.pages, pageSummary(page)], pageViews: { ...state.pageViews, [page.pageId]: page }, activePageId: page.pageId }));
    refreshRelevanceAfterMutation();
  },
  savePage: async (id, markdown, revision, title) => {
    let value: PageView;
    try { value = await modulesApi.savePage({ pageId: id, expectedRevision: revision, operationId: moduleId(), title: title ?? null, markdown, author: null, tags: null }); }
    catch (error) {
      try {
        const remote = await modulesApi.getPage(id);
    set((state) => ({ pageViews: { ...state.pageViews, [id]: remote } }));
      } catch { /* Retain the visible draft if the server cannot be reached. */ }
      throw error;
    }
    set((state) => ({ pages: state.pages.map((entry) => entry.pageId === id ? pageSummary(value) : entry), pageViews: { ...state.pageViews, [id]: value } }));
    refreshRelevanceAfterMutation();
    const draft = get().pageDrafts[id];
    if (draft?.markdown === markdown && draft.title === value.title) get().clearPageDraft(id);
    else if (draft) set((state) => ({ pageDraftRevisions: { ...state.pageDraftRevisions, [id]: value.revision } }));
    return value;
  },
  restorePage: async (request) => {
    const value = await modulesApi.restorePage(request);
    get().clearPageDraft(value.pageId);
    set((state) => ({ pages: state.pages.map((entry) => entry.pageId === value.pageId ? pageSummary(value) : entry), pageViews: { ...state.pageViews, [value.pageId]: value } }));
    refreshRelevanceAfterMutation();
    return value;
  },
  createTable: async () => {
    const stamp = new Date().toISOString();
    const schema: TableSchema = { id: moduleId(), title: '새 표', revision: 1, createdAt: stamp, updatedAt: stamp, columns: [{ id: moduleId(), title: '이름', columnType: 'text', options: [] }, { id: moduleId(), title: '상태', columnType: 'select', options: ['할 일', '진행 중', '완료'] }] };
    const table = await modulesApi.saveTable({ schema, rows: [] });
    set((state) => ({ tables: [...state.tables, table], activeTableId: table.schema.id }));
  },
  saveTable: async (id, schema, rows) => {
    const current = get().tables.find((table) => table.schema.id === id);
    if (!current) throw new Error('표를 찾을 수 없습니다.');
    const next = { schema: schema ?? current.schema, rows: rows ?? current.rows };
    // Publish immediately so rapid cell/schema edits compose rather than overwrite one another.
    set((state) => ({ tables: state.tables.map((table) => table.schema.id === id ? next : table) }));
    try {
      const saved = await modulesApi.saveTable(next);
      set((state) => ({ tables: state.tables.map((table) => table === next ? saved : table) }));
    } catch (error) {
      set((state) => ({ tables: state.tables.map((table) => table === next ? current : table) }));
      throw error;
    }
  },
  spawnPreset: async (parentId, messageId, kind) => {
    const board = useBoardStore.getState().document;
    const parent = board?.nodes.find((node) => node.id === parentId);
    if (!board || !parent) throw new Error('원본 노드를 찾을 수 없습니다.');
    const parentChat = parent.data.kind === 'chat' ? parent.data : null;
    const settings = useSettingsStore.getState();
    const presetParent: PresetParent = {
      id: parent.id,
      position: { x: parent.position.x, y: parent.position.y },
      ...(parent.width !== undefined ? { width: parent.width } : {}),
      ...(parent.height !== undefined ? { height: parent.height } : {}),
      ...(parentChat ? {
        model: resolveChatModel(parentChat, settings.modelGroups, settings.config),
        contextMode: parentChat.contextMode,
        ...(parentChat.reasoningEffort ? { reasoningEffort: parentChat.reasoningEffort } : {}),
      } : {}),
    };
    const input = { parent: presetParent, locale: 'ko' as const, now: Date.now(), idFor: moduleId };
    const preset = kind === 'advisor' ? buildAdvisorPreset(input) : buildCommitteePreset(input);
    preset.edges = preset.edges.map((edge) => ({ ...edge, id: moduleId() }));
    preset.nodes = preset.nodes.map((node) => node.data.kind === 'chat' ? { ...node, data: { ...node.data, messages: node.data.messages.map((message) => ({ ...message, id: moduleId() })), ...(preset.edges.some((edge) => edge.source === parentId && edge.target === node.id) ? { branchFromMessageId: messageId } : {}) } } : node);
    await appendPlan(preset, board.id);
    void runCanvasPreset(board.id, preset).catch(reportModuleError);
  },
  refreshQueue: (nodeId) => set((state) => ({ pendingQueues: { ...state.pendingQueues, [nodeId]: pendingQueue.list(nodeId) } })),
  setOutcome: (nodeId, outcome) => set((state) => ({ turnOutcomes: { ...state.turnOutcomes, [nodeId]: outcome } })),
}));
