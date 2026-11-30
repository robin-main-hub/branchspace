import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardNode } from '../../../lib/bindings';
import { api } from '../../../lib/api';
import { modulesApi } from '../../../lib/modules-api';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { useModulesStore } from '../../../store/modules-store';
import { planRelatedExpansion } from '../canvas/expand-related';
import { useCanvasFilterStore } from '../canvas/filter-store';
import { getNodeFacets, isFilterActive, matchesFilter, type CanvasFilter } from '../canvas/facets';
import type { PageView, RelevanceEdge, RelevanceIndex, TaskItem } from '../types';

const idle: CanvasFilter = { statusIds: [], tags: [], onlyOpenTasks: false };

function task(index: number, checked: boolean): TaskItem {
  return { index, line: index + 1, depth: 0, checked, text: checked ? 'done' : 'open' };
}

function view(pageId: string, title: string, extra: Partial<PageView> = {}): PageView {
  return {
    markdown: '',
    revision: 1,
    author: null,
    tags: [],
    statusId: null,
    tasks: [],
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    contentSha256: pageId,
    provenance: null,
    history: [],
    ...extra,
    pageId,
    title,
  };
}

function pageNode(id: string, pageId: string, x: number, y: number, width = 340, height = 380, title?: string): BoardNode {
  return {
    id,
    type: 'page',
    position: { x, y },
    width,
    height,
    data: title ? { kind: 'page', pageId, title } : { kind: 'page', pageId },
  };
}

function noteNode(id: string, x: number, y: number, width: number, height: number): BoardNode {
  return {
    id,
    type: 'note',
    position: { x, y },
    width,
    height,
    data: { kind: 'note', markdown: 'block', size: 'portrait', version: 1 },
  };
}

function edge(a: string, b: string, score: number): RelevanceEdge {
  return { a, b, aLinksB: true, bLinksA: false, sharedTags: [], score };
}

function overlaps(left: { x: number; y: number; width: number; height: number }, right: { x: number; y: number; width: number; height: number }, gap: number): boolean {
  const separated =
    left.x + left.width + gap <= right.x ||
    right.x + right.width + gap <= left.x ||
    left.y + left.height + gap <= right.y ||
    right.y + right.height + gap <= left.y;
  return !separated;
}

async function install(nodes: BoardNode[]): Promise<void> {
  await useBoardStore.getState().loadInitial();
  const current = useBoardStore.getState().document;
  if (!current) throw new Error('missing board');
  const saved = await api.boardSave({ ...current, nodes, edges: [] }, current.revision);
  useBoardStore.getState().adoptReloadedBoard(saved);
}

describe('canvas filter and related planner', () => {
  const openFilter: CanvasFilter = { statusIds: ['doing'], tags: ['research'], onlyOpenTasks: true };
  const page = pageNode('n_page', 'live', 0, 0);
  const views = {
    live: view('live', 'Live', { statusId: 'doing', tags: ['research', 'canvas'], tasks: [task(0, false), task(1, true)] }),
  };

  it('matches only live page facets that satisfy every active clause', () => {
    expect(isFilterActive(idle)).toBe(false);
    expect(matchesFilter(null, openFilter)).toBe(true);
    expect(matchesFilter(getNodeFacets(noteNode('n_note', 0, 0, 40, 40), views), openFilter)).toBe(true);
    const facets = getNodeFacets(page, views);
    expect(facets).toEqual({ statusId: 'doing', tags: ['research', 'canvas'], tasksOpen: 1, tasksTotal: 2 });
    expect(matchesFilter(facets, openFilter)).toBe(true);
    expect(matchesFilter(facets, { ...openFilter, statusIds: ['later'] })).toBe(false);
    expect(matchesFilter(facets, { ...openFilter, tags: ['missing'] })).toBe(false);
    expect(matchesFilter(getNodeFacets(page, { live: view('live', 'Live', { statusId: 'doing', tags: ['research'], tasks: [task(0, true)] }) }), openFilter)).toBe(false);
    expect(getNodeFacets(pageNode('n_missing', 'gone', 0, 0), {})).toEqual({ statusId: null, tags: [], tasksOpen: 0, tasksTotal: 0 });
    expect(matchesFilter(getNodeFacets(pageNode('n_missing', 'gone', 0, 0), {}), { ...idle, statusIds: ['doing'] })).toBe(false);
  });

  it('plans at most eight unplaced pages and keeps planner coordinates separate from already placed cards', () => {
    const nodes = [pageNode('n_src', 'src', 0, 0), pageNode('n_old', 'placed', 900, 0)];
    const relevance: RelevanceIndex = {
      edges: [edge('src', 'placed', 50), ...Array.from({ length: 9 }, (_, index) => edge('src', `new-${index}`, 100 - index))],
      unresolved: [],
    };
    const pageViews = Object.fromEntries(['src', 'placed', ...Array.from({ length: 9 }, (_, index) => `new-${index}`)].map((pageId) => [pageId, view(pageId, `Title ${pageId}`)]));
    const plan = planRelatedExpansion(nodes[0]!, nodes, relevance, pageViews, 8);
    expect(plan.alreadyPlacedIds).toEqual(['placed']);
    expect(plan.placements).toHaveLength(8);
    expect(plan.placements.map((item) => item.pageId)).toEqual(Array.from({ length: 8 }, (_, index) => `new-${index}`));
    expect(plan.remainingCount).toBe(1);
    expect(plan.placements[0]).toMatchObject({ title: 'Title new-0', x: 436, y: 0 });
    expect(plan.placements[1]?.x).toBeGreaterThan(plan.placements[0]?.x ?? 0);
  });
});

describe('board page actions', () => {
  beforeEach(() => {
    resetBoardSessionForTests();
    useModulesStore.setState({ pages: [], pageViews: {}, relevance: { edges: [], unresolved: [] } });
  });

  it('dedupes sequential and concurrent placement and honors an explicit position', async () => {
    await install([]);
    const saves = vi.spyOn(api, 'boardSave');
    const before = saves.mock.calls.length;
    const first = await useBoardStore.getState().placePage('same', { x: 12, y: 34 });
    const second = await useBoardStore.getState().placePage('same');
    const [left, right] = await Promise.all([
      useBoardStore.getState().placePage('same'),
      useBoardStore.getState().placePage('same'),
    ]);
    expect([first, second, left, right].every((id) => id === first)).toBe(true);
    const placed = useBoardStore.getState().document?.nodes.filter((node) => node.data.kind === 'page' && node.data.pageId === 'same') ?? [];
    expect(placed).toHaveLength(1);
    expect(placed[0]?.position).toEqual({ x: 12, y: 34 });
    expect(placed[0]?.width).toBe(340);
    expect(placed[0]?.height).toBe(380);
    expect(saves.mock.calls.length - before).toBe(1);
    saves.mockRestore();
  });

  it('publishes a created page and places one 340 by 380 card', async () => {
    await install([]);
    const created = view('created', 'Created title', { markdown: 'Body' });
    vi.spyOn(modulesApi, 'createPage').mockResolvedValue(created);
    const nodeId = await useBoardStore.getState().createAndPlacePage('Created title', 'Body');
    expect(useModulesStore.getState().pageViews.created).toEqual(created);
    expect(useModulesStore.getState().pages.map((page) => page.pageId)).toContain('created');
    const node = useBoardStore.getState().document?.nodes.find((item) => item.id === nodeId);
    expect(node?.width).toBe(340);
    expect(node?.height).toBe(380);
    expect(node?.data).toEqual({ kind: 'page', pageId: 'created', title: 'Created title' });
  });

  it('expands related pages in one save and one undo, using actual card size and live labels', async () => {
    const source = pageNode('n_src', 'src', 0, 0, 340, 380, 'Source');
    const obstacle = noteNode('n_block', 720, 200, 40, 40);
    const existing = pageNode('n_old', 'placed', 1200, 0, 340, 380, 'Old');
    await install([source, obstacle, existing]);
    useModulesStore.setState({
      pageViews: {
        src: view('src', 'Source'),
        placed: view('placed', 'Already'),
        rel: view('rel', 'Related title'),
        extra: view('extra', 'Extra title'),
      },
      relevance: { edges: [edge('src', 'placed', 90), edge('src', 'rel', 80), edge('src', 'extra', 70)], unresolved: [] },
    });
    const saves = vi.spyOn(api, 'boardSave');
    const beforeSaves = saves.mock.calls.length;
    const beforeUndo = useBoardStore.getState().undoStack.length;
    const result = await useBoardStore.getState().expandRelatedPages('n_src');
    expect(result).toEqual({ added: 2, alreadyPlaced: 1, remaining: 0 });
    expect(saves.mock.calls.length - beforeSaves).toBe(1);
    expect(useBoardStore.getState().undoStack.length).toBe(beforeUndo + 1);
    const nodes = useBoardStore.getState().document?.nodes ?? [];
    const added = nodes.filter((node) => node.data.kind === 'page' && (node.data.pageId === 'rel' || node.data.pageId === 'extra'));
    expect(added.map((node) => node.data)).toEqual([
      { kind: 'page', pageId: 'rel', title: 'Related title' },
      { kind: 'page', pageId: 'extra', title: 'Extra title' },
    ]);
    expect(added.every((node) => node.width === 340 && node.height === 380)).toBe(true);
    const related = added[0];
    if (!related) throw new Error('missing related card');
    expect(related.position).not.toEqual({ x: 436, y: 0 });
    expect(overlaps(
      { x: related.position.x, y: related.position.y, width: 340, height: 380 },
      { x: 720, y: 200, width: 40, height: 40 },
      24,
    )).toBe(false);
    const selected = useBoardStore.getState().selectedNodeIds;
    expect(selected).toEqual([...added.map((node) => node.id), 'n_old']);
    expect(selected).not.toContain('placed');
    await useBoardStore.getState().undo();
    expect(useBoardStore.getState().document?.nodes.some((node) => node.data.kind === 'page' && node.data.pageId === 'rel')).toBe(false);
    expect(useBoardStore.getState().undoStack.length).toBe(beforeUndo);
    saves.mockRestore();
  });

  it('clamps relevance labels and does not duplicate an edge', async () => {
    const left = pageNode('n_a', 'a', 0, 0);
    const right = pageNode('n_b', 'b', 800, 0);
    await install([left, right]);
    await useBoardStore.getState().pinRelevanceEdge('n_a', 'n_b', `  ${'라벨'.repeat(20)}  `);
    await useBoardStore.getState().pinRelevanceEdge('n_a', 'n_b', 'again');
    await useBoardStore.getState().pinRelevanceEdge('n_a', 'n_a', 'self');
    const edges = useBoardStore.getState().document?.edges ?? [];
    expect(edges).toHaveLength(1);
    expect(edges[0]?.label).toBe('라벨'.repeat(12));
    expect([...(edges[0]?.label ?? '')]).toHaveLength(24);
    const blankLeft = pageNode('n_c', 'c', 0, 500);
    const current = useBoardStore.getState().document;
    if (!current) throw new Error('missing board');
    const saved = await api.boardSave({ ...current, nodes: [...current.nodes, blankLeft] }, current.revision);
    useBoardStore.getState().adoptReloadedBoard(saved);
    await useBoardStore.getState().pinRelevanceEdge('n_a', 'n_c', '   ');
    const blank = useBoardStore.getState().document?.edges.find((item) => item.source === 'n_a' && item.target === 'n_c');
    expect(blank?.label).toBeUndefined();
  });

  it('trims an edge label and deletes the property for null or blank', async () => {
    await install([pageNode('n_a', 'a', 0, 0), pageNode('n_b', 'b', 800, 0)]);
    await useBoardStore.getState().pinRelevanceEdge('n_a', 'n_b');
    const edgeId = useBoardStore.getState().document?.edges[0]?.id;
    if (!edgeId) throw new Error('missing edge');
    await useBoardStore.getState().setEdgeLabel(edgeId, ' trimmed ');
    const trimmed = useBoardStore.getState().document?.edges.find((item) => item.id === edgeId);
    expect(trimmed?.label).toBe('trimmed');
    expect(Object.hasOwn(trimmed ?? {}, 'label')).toBe(true);
    await useBoardStore.getState().setEdgeLabel(edgeId, null);
    const cleared = useBoardStore.getState().document?.edges.find((item) => item.id === edgeId);
    expect(Object.hasOwn(cleared ?? {}, 'label')).toBe(false);
    await useBoardStore.getState().setEdgeLabel(edgeId, '   ');
    const blanked = useBoardStore.getState().document?.edges.find((item) => item.id === edgeId);
    expect(Object.hasOwn(blanked ?? {}, 'label')).toBe(false);
  });

  it('keeps a call-time board id from writing onto a board selected before the queue runs', async () => {
    await install([pageNode('n_src', 'src', 0, 0, 340, 380, 'Source'), pageNode('n_other', 'other', 800, 0)]);
    const boardA = useBoardStore.getState().document?.id;
    if (!boardA) throw new Error('missing board');
    useModulesStore.setState({
      pageViews: { src: view('src', 'Source'), rel: view('rel', 'Related') },
      relevance: { edges: [edge('src', 'rel', 100)], unresolved: [] },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = api.boardSave.bind(api);
    const held = vi.spyOn(api, 'boardSave').mockImplementation((document, revision) => gate.then(() => original(document, revision)));
    try {
      const holding = useBoardStore.getState().setViewMode('linear');
      const placing = useBoardStore.getState().placePage('late-page', { x: 3, y: 4 });
      const pinning = useBoardStore.getState().pinRelevanceEdge('n_src', 'n_other', 'late edge');
      const expanding = useBoardStore.getState().expandRelatedPages('n_src');
      const boardB = await useBoardStore.getState().createBoard('Other canvas');
      release();
      await holding;
      await placing.catch(() => undefined);
      await pinning;
      const expanded = await expanding;
      expect(useBoardStore.getState().document?.id).toBe(boardB);
      const active = useBoardStore.getState().document;
      expect(active?.nodes.some((node) => node.data.kind === 'page' && node.data.pageId === 'late-page')).toBe(false);
      expect(active?.nodes.some((node) => node.data.kind === 'page' && node.data.pageId === 'rel')).toBe(false);
      expect(active?.edges.some((item) => item.label === 'late edge')).toBe(false);
      expect(expanded.added + expanded.alreadyPlaced + expanded.remaining).toBe(0);
    } finally {
      release();
      held.mockRestore();
    }
  });
});

describe('canvas filter store', () => {
  it('prunes statuses that are no longer valid and leaves other filters alone', () => {
    const previous = useCanvasFilterStore.getState();
    useCanvasFilterStore.setState({ statusIds: ['doing', 'gone'], tags: ['keep'], onlyOpenTasks: true, open: true });
    try {
      useCanvasFilterStore.getState().pruneStatuses(['doing', 'later']);
      const next = useCanvasFilterStore.getState();
      expect(next.statusIds).toEqual(['doing']);
      expect(next.tags).toEqual(['keep']);
      expect(next.onlyOpenTasks).toBe(true);
      expect(next.open).toBe(true);
    } finally {
      useCanvasFilterStore.setState({
        statusIds: previous.statusIds,
        tags: previous.tags,
        onlyOpenTasks: previous.onlyOpenTasks,
        open: previous.open,
      });
    }
  });
});
