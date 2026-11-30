import { create } from 'zustand';
import { api } from '../lib/api';
import { modulesApi, moduleId, type ModuleTable, type ModulePlan } from '../lib/modules-api';
import type { DrawerWidthMode, PageSummary, PageView, PageRestoreRequest, TableSchema, TableRow } from '../modules/vellote/types';
import { PendingQueue, type QueueItem, type LastTurnOutcome } from '../modules/chat/queue/pending-queue';
import { buildAdvisorPreset, buildCommitteePreset, type PresetKind } from '../modules/chat/presets';
import { useBoardStore } from './board-store';

export type ModuleModal = 'commandPalette' | null;
export const pendingQueue = new PendingQueue({ createId: moduleId });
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
  drawerWidthMode: DrawerWidthMode;
  openModal: ModuleModal;
  pendingQueues: Record<string, QueueItem[]>;
  turnOutcomes: Record<string, LastTurnOutcome>;
  error: string | null;
  setModal: (modal: ModuleModal) => void;
  cycleDrawerWidth: () => void;
  load: () => Promise<void>;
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

function summary(value: PageView): PageSummary {
  return { pageId: value.pageId, title: value.title, revision: value.revision, updatedAt: value.updatedAt };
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
  const nodes = plan.nodes.map((node) => ({ ...node, position: { x: node.position.x + maxX, y: node.position.y } }));
  const saved = await api.boardSave({ ...current, nodes: [...current.nodes, ...nodes], edges: [...current.edges, ...plan.edges] }, current.revision);
  if (useBoardStore.getState().document?.id === boardId) {
    useBoardStore.getState().adoptReloadedBoard(saved);
    const first = nodes[0];
    if (first) { useBoardStore.getState().setSelectedNodeIds([first.id]); useBoardStore.getState().focusNode(first.id); }
  }
}

export const useModulesStore = create<ModulesState>((set, get) => ({
  pages: [], pageViews: {}, pageDrafts: {}, pageDraftRevisions: {}, tables: [], activePageId: null, activeTableId: null,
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
  drawerWidthMode: 'drawer', openModal: null, pendingQueues: {}, turnOutcomes: {}, error: null,
  setModal: (openModal) => set({ openModal }),
  cycleDrawerWidth: () => set(({ drawerWidthMode }) => ({ drawerWidthMode: drawerWidthMode === 'drawer' ? 'half' : drawerWidthMode === 'half' ? 'full' : 'drawer' })),
  load: async () => {
    const [pages, tables] = await Promise.all([modulesApi.listPages(), modulesApi.listTables()]);
    const views = await Promise.all(pages.map((page) => modulesApi.getPage(page.pageId)));
    set({ pages, tables, pageViews: Object.fromEntries(views.map((page) => [page.pageId, page])) });
  },
  openPage: async (id) => {
    if (!id) { set({ activePageId: null }); return; }
    const page = await modulesApi.getPage(id);
    set((state) => ({ activePageId: id, pageViews: { ...state.pageViews, [id]: page } }));
  },
  createPage: async (title = '새 문서', markdown = '') => {
    const page = await modulesApi.createPage(title, markdown);
    set((state) => ({ pages: [...state.pages, summary(page)], pageViews: { ...state.pageViews, [page.pageId]: page }, activePageId: page.pageId }));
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
    set((state) => ({ pages: [...state.pages, summary(page)], pageViews: { ...state.pageViews, [page.pageId]: page }, activePageId: page.pageId }));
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
    set((state) => ({ pages: state.pages.map((entry) => entry.pageId === id ? summary(value) : entry), pageViews: { ...state.pageViews, [id]: value } }));
    const draft = get().pageDrafts[id];
    if (draft?.markdown === markdown && draft.title === value.title) get().clearPageDraft(id);
    else if (draft) set((state) => ({ pageDraftRevisions: { ...state.pageDraftRevisions, [id]: value.revision } }));
    return value;
  },
  restorePage: async (request) => {
    const value = await modulesApi.restorePage(request);
    get().clearPageDraft(value.pageId);
    set((state) => ({ pages: state.pages.map((entry) => entry.pageId === value.pageId ? summary(value) : entry), pageViews: { ...state.pageViews, [value.pageId]: value } }));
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
    const input = { parent, locale: 'ko' as const, now: Date.now(), idFor: moduleId };
    const preset = kind === 'advisor' ? buildAdvisorPreset(input) : buildCommitteePreset(input);
    preset.edges = preset.edges.map((edge) => ({ ...edge, id: moduleId() }));
    preset.nodes = preset.nodes.map((node) => node.data.kind === 'chat' ? { ...node, data: { ...node.data, messages: node.data.messages.map((message) => ({ ...message, id: moduleId() })), ...(preset.edges.some((edge) => edge.source === parentId && edge.target === node.id) ? { branchFromMessageId: messageId } : {}) } } : node);
    await appendPlan(preset, board.id);
  },
  refreshQueue: (nodeId) => set((state) => ({ pendingQueues: { ...state.pendingQueues, [nodeId]: pendingQueue.list(nodeId) } })),
  setOutcome: (nodeId, outcome) => set((state) => ({ turnOutcomes: { ...state.turnOutcomes, [nodeId]: outcome } })),
}));
