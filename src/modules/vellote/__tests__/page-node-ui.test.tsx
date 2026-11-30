/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Position, type Edge, type Node } from '@xyflow/react';
import { BranchCanvas } from '../../../components/canvas/BranchCanvas';
import { RightDocumentDrawer } from '../../../components/editor/RightDocumentDrawer';
import { PageNode } from '../../../components/nodes/PageNode';
import { useModulesStore } from '../../../store/modules-store';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { modulesApi } from '../../../lib/modules-api';
import type { BoardNode } from '../../../lib/bindings';
import type { PageView } from '../types';
import { useCanvasFilterStore } from '../canvas/filter-store';
import { resetPageActionsForTests } from '../page-actions';

const flow = vi.hoisted(() => ({
  fitView: vi.fn().mockResolvedValue(undefined), getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
  screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }), getEdges: () => [],
}));
vi.mock('@xyflow/react', async () => {
  const actual = await vi.importActual<typeof import('@xyflow/react')>('@xyflow/react');
  return { ...actual, useReactFlow: () => flow, useViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    EdgeLabelRenderer: ({ children }: { children?: ReactNode }) => createPortal(children, host),
    ReactFlow: ({ nodes, edges }: { nodes: Node[]; edges: Edge[] }) => <div data-testid="flow">
      {nodes.map((node) => <div key={node.id} data-node={node.id} className={node.className} />)}
      {edges.map((edge) => <div key={edge.id} data-edge={edge.id} data-label={typeof edge.label === 'string' ? edge.label : ''} className={edge.className} />)}
    </div>,
  };
});
vi.mock('../../../components/nodes/NodeShell', async () => {
  const actual = await vi.importActual<typeof import('../../../components/nodes/NodeShell')>('../../../components/nodes/NodeShell');
  return { ...actual, NodeShell: ({ children, headerExtra, title }: { children?: ReactNode; headerExtra?: ReactNode; title: string }) => <section aria-label={title}>{headerExtra}{children}</section> };
});
vi.mock('../../../components/chat/MessageItem', () => ({ SafeMarkdown: ({ text }: { text: string }) => <p>{text}</p> }));
vi.mock('../../../modules/vellote/BacklinksPanel', () => ({ BacklinksPanel: () => null }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  resetBoardSessionForTests();
  resetPageActionsForTests();
  useCanvasFilterStore.setState({ open: false, statusIds: [], tags: [], onlyOpenTasks: false, showRelevanceOverlay: false });
  useModulesStore.setState({ activePageId: null, pageDrafts: {}, pageDraftRevisions: {}, pageViews: {} });
  await useBoardStore.getState().loadInitial();
  await useModulesStore.getState().load();
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
function button(text: string, scope: ParentNode = host): HTMLButtonElement {
  const found = [...scope.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === text || entry.getAttribute('aria-label') === text);
  if (!found) throw new Error(`Missing button ${text}`);
  return found;
}
async function click(text: string, scope: ParentNode = host) { await act(async () => button(text, scope).click()); }
async function input(label: string, value: string) {
  const field = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!field) throw new Error(`Missing input ${label}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return field;
}
async function page(title: string, markdown = ''): Promise<PageView> {
  const value = await modulesApi.createPage(title, markdown);
  await useModulesStore.getState().refreshPages();
  return value;
}
function card(value: PageView, id = value.pageId): BoardNode {
  return { id, type: 'page', position: { x: 0, y: 0 }, data: { kind: 'page', pageId: value.pageId, title: value.title } };
}

it('adds, renames, deletes and restores a custom status through the drawer StatusPopover', async () => {
  const value = await page('Status test');
  useModulesStore.setState({ activePageId: value.pageId });
  await act(async () => root.render(<RightDocumentDrawer />));
  await click('상태 없음');
  await input('상태 추가', '검토 UI');
  await click('추가');
  const added = useModulesStore.getState().statusCatalog.statuses.find((entry) => entry.name === '검토 UI');
  expect(added).toBeDefined();
  await click('편집');
  const renamed = await input('검토 UI 이름', '검토 완료 UI');
  await act(async () => renamed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(useModulesStore.getState().statusCatalog.statuses.find((entry) => entry.id === added?.id)?.name).toBe('검토 완료 UI');
  const row = host.querySelector<HTMLInputElement>('input[aria-label="검토 완료 UI 이름"]')?.parentElement;
  if (!row) throw new Error('Missing custom status row');
  await click('삭제', row); await click('삭제', row);
  expect(useModulesStore.getState().statusCatalog.statuses.some((entry) => entry.id === added?.id)).toBe(false);
  await click('되돌리기');
  expect(useModulesStore.getState().statusCatalog.statuses.find((entry) => entry.id === added?.id)?.name).toBe('검토 완료 UI');
});

it('toggles PageCardBody tasks and updates the actual PageNode progress bar', async () => {
  const value = await page('Task test', '- [ ] first\n- [x] second');
  await act(async () => root.render(<PageNode id="page-task" data={{ kind: 'page', pageId: value.pageId }} selected={false} type="page" dragging={false} zIndex={0} isConnectable selectable deletable draggable positionAbsoluteX={0} positionAbsoluteY={0} />));
  expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('1');
  const checkbox = host.querySelector<HTMLButtonElement>('[role="checkbox"]');
  await act(async () => checkbox?.click());
  await act(async () => { await vi.waitFor(() => expect(useModulesStore.getState().pageViews[value.pageId]?.tasks[0]?.checked).toBe(true)); });
  expect(host.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('2');
  expect((await modulesApi.getPage(value.pageId)).tasks[0]?.checked).toBe(true);
  await act(async () => checkbox?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
  expect(useModulesStore.getState().activePageId).toBeNull();
});

it('filters the real canvas projection, dims only both-endpoint edges, clears with Escape and releases its listener', async () => {
  const a = await page('A', '- [ ] open'); const b = await page('B'); const c = await page('C');
  await useModulesStore.getState().setPageTags(a.pageId, ['important']);
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({ document: { ...board, nodes: [card(a, 'a'), card(b, 'b'), card(c, 'c')], edges: [{ id: 'ab', source: 'a', target: 'b', label: '참고' }, { id: 'bc', source: 'b', target: 'c' }] }, selectedNodeIds: [] });
  const remove = vi.spyOn(window, 'removeEventListener');
  await act(async () => root.render(<BranchCanvas />));
  await click('필터'); await click('important');
  expect(host.querySelector('output')?.textContent).toBe('1/3');
  expect(host.querySelector('[data-node="a"]')?.className).not.toContain('bs-node-dimmed');
  expect(host.querySelector('[data-node="b"]')?.className).toContain('bs-node-dimmed');
  expect(host.querySelector('[data-edge="ab"]')?.className).not.toContain('bs-node-dimmed');
  expect(host.querySelector('[data-edge="bc"]')?.className).toContain('bs-node-dimmed');
  expect(host.querySelector('[data-edge="ab"]')?.getAttribute('data-label')).toBe('참고');
  await click('지우기'); await click('미완료 있음');
  expect(host.querySelector('output')?.textContent).toBe('1/3');
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  expect(host.querySelectorAll('.bs-node-dimmed')).toHaveLength(0);
  expect(useCanvasFilterStore.getState().open).toBe(false);
  await act(async () => root.render(<div />));
  expect(remove.mock.calls.some(([name]) => name === 'keydown')).toBe(true);
  useCanvasFilterStore.getState().toggleTag('after-unmount');
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(useCanvasFilterStore.getState().tags).toEqual(['after-unmount']);
});

it('hides filters without page nodes and never persists derived relevance overlays', async () => {
  const a = await page('Overlay A'); const b = await page('Overlay B');
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({ document: { ...board, nodes: [], edges: [] }, selectedNodeIds: [] });
  await act(async () => root.render(<BranchCanvas />));
  expect(host.querySelector('[aria-label="필터"]')).toBeNull();
  await act(async () => {
    useBoardStore.setState({ document: { ...board, nodes: [card(a, 'a'), card(b, 'b')], edges: [] } });
    useModulesStore.setState({ relevance: { ...useModulesStore.getState().relevance, edges: [{ a: a.pageId, b: b.pageId, score: 1, aLinksB: true, bLinksA: false, sharedTags: [] }] } });
    useCanvasFilterStore.getState().toggleRelevanceOverlay();
  });
  expect(host.querySelectorAll('[data-edge]')).toHaveLength(1);
  expect(useBoardStore.getState().document?.edges).toEqual([]);
  await act(async () => useCanvasFilterStore.getState().toggleRelevanceOverlay());
  expect(host.querySelectorAll('[data-edge]')).toHaveLength(0);
});

it('places a dragged page at the flow position and prevents keyboard duplication', async () => {
  const value = await page('Dragged page');
  const board = useBoardStore.getState().document!;
  // Persist the board before exercising actions that save through the preview API.
  await act(async () => root.render(<BranchCanvas />));
  const place = vi.spyOn(useBoardStore.getState(), 'placePage');
  const transfer = { types: ['application/x-branchspace-page-id'], getData: () => value.pageId, dropEffect: 'none' };
  const canvas = host.querySelector('[aria-label="Infinite canvas"]')!;
  const drop = new MouseEvent('drop', { bubbles: true, cancelable: true, clientX: 120, clientY: 180 });
  Object.defineProperty(drop, 'dataTransfer', { value: transfer });
  await act(async () => { canvas.dispatchEvent(drop); });
  expect(place).toHaveBeenCalledWith(value.pageId, { x: 120, y: 180 });
  await act(async () => {
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes.some((node) => node.data.kind === 'page' && node.data.pageId === value.pageId)).toBe(true));
  });
  const placed = useBoardStore.getState().document?.nodes.find((node) => node.data.kind === 'page' && node.data.pageId === value.pageId);
  expect(placed).toBeDefined();
  await act(async () => {
    useBoardStore.getState().setSelectedNodeIds([placed!.id]);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'd', code: 'KeyD', metaKey: true, bubbles: true }));
  });
  expect(useBoardStore.getState().document?.nodes.filter((node) => node.data.kind === 'page' && node.data.pageId === value.pageId)).toHaveLength(1);
  const ordinary = board.nodes.find((node) => node.data.kind !== 'page')!;
  await act(async () => {
    useBoardStore.getState().setSelectedNodeIds([placed!.id, ordinary.id]);
    await useBoardStore.getState().duplicateSelected();
  });
  expect(useBoardStore.getState().document?.nodes.filter((node) => node.data.kind === 'page' && node.data.pageId === value.pageId)).toHaveLength(1);
  expect(useBoardStore.getState().document?.nodes).toHaveLength(board.nodes.length + 2);
});

it('shows loading, error with retry, and only then the missing card', async () => {
  useModulesStore.setState({ pageViews: {}, pagesLoaded: false, loadError: null });
  await act(async () => root.render(<PageNode id="n1" data={{ kind: 'page', pageId: 'gone', title: 'Gone' }} selected={false} type="page" dragging={false} zIndex={0} isConnectable selectable deletable draggable positionAbsoluteX={0} positionAbsoluteY={0} />));
  expect(host.textContent).toContain('문서를 불러오는 중...');
  expect(host.textContent).not.toContain('카드 제거');
  await act(async () => useModulesStore.setState({ loadError: 'down' }));
  expect(host.textContent).toContain('문서를 불러오지 못했습니다');
  const load = vi.spyOn(useModulesStore.getState(), 'load').mockResolvedValue(undefined);
  await click('다시 시도');
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => useModulesStore.setState({ pagesLoaded: true, loadError: null }));
  expect(host.textContent).toContain('카드 제거');
});

it('ignores IME Enter in TagEditor and StatusPopover', async () => {
  const { TagEditor } = await import('../tags/TagEditor');
  const changed: string[][] = [];
  await act(async () => root.render(<TagEditor tags={[]} onChange={(next) => changed.push(next)} />));
  const field = await input('태그', '검토');
  const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  Object.defineProperty(ime, 'keyCode', { value: 229 });
  await act(async () => { field.dispatchEvent(ime); });
  expect(changed).toHaveLength(0);
  await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(changed).toEqual([['검토']]);

  const { StatusPopover } = await import('../status/StatusPopover');
  const picked: unknown[] = [];
  const catalogOp = vi.fn();
  const catalog = { schemaVersion: 1, revision: 0, statuses: [{ id: 's1', name: 'One', color: 'stone' as const }], removed: [] };
  await act(async () => root.render(<StatusPopover catalog={catalog} selectedStatusId={null} affectedCountByStatusId={{}} onSelect={(patch) => picked.push(patch)} onCatalogOp={catalogOp} onClose={() => {}} />));
  const add = await input('상태 추가', '검토');
  const imeAdd = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true });
  await act(async () => { add.dispatchEvent(imeAdd); });
  expect(catalogOp).not.toHaveBeenCalled();
  await act(async () => add.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(catalogOp).toHaveBeenCalledWith({ op: 'add', name: '검토', color: 'stone' });
  catalogOp.mockClear();
  await click('편집');
  const rename = await input('One 이름', '이름 변경');
  await act(async () => rename.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })));
  expect(catalogOp).not.toHaveBeenCalled();
  await act(async () => rename.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
  expect(catalogOp).toHaveBeenCalledWith({ op: 'rename', id: 's1', name: '이름 변경' });
});

it('keeps filters when Escape fires while closed and clears only when open', async () => {
  const a = await page('Esc A');
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({ document: { ...board, nodes: [card(a, 'a')], edges: [] }, selectedNodeIds: [] });
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => useCanvasFilterStore.setState({ open: false, tags: ['after-unmount'] }));
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(useCanvasFilterStore.getState().tags).toEqual(['after-unmount']);
  await act(async () => useCanvasFilterStore.setState({ open: true, tags: ['after-unmount'] }));
  await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); });
  expect(useCanvasFilterStore.getState().open).toBe(false);
  expect(useCanvasFilterStore.getState().tags).toEqual([]);
});

it.each(['wiki', 'typed'] as const)('refreshes saved %s links through expansion and the visible related overlay', async (kind) => {
  const a = await page(`Rel A ${kind}`);
  const b = await page(`Rel B ${kind}`);
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({ document: { ...board, nodes: [card(a, 'a1')], edges: [] }, selectedNodeIds: [] });
  useModulesStore.setState({ relevance: { edges: [], unresolved: [] } });
  await act(async () => root.render(<><BranchCanvas /><PageNode id="a1" data={{ kind: 'page', pageId: a.pageId }} selected={false} type="page" dragging={false} zIndex={0} isConnectable selectable deletable draggable positionAbsoluteX={0} positionAbsoluteY={0} /></>));
  expect(button('연결 문서 펼치기')).toBeDefined();
  const markdown = kind === 'wiki' ? `See [[${b.title}]]` : `See [document](page://${b.pageId})`;
  await act(async () => {
    await useModulesStore.getState().savePage(a.pageId, markdown, a.revision);
    await vi.waitFor(() => expect(useModulesStore.getState().relevance.edges.some((edge) =>
      (edge.a === a.pageId && edge.b === b.pageId) || (edge.a === b.pageId && edge.b === a.pageId),
    )).toBe(true));
  });
  await click('연결 문서 펼치기 · 1');
  expect(useBoardStore.getState().document?.nodes.some((node) => node.data.kind === 'page' && node.data.pageId === b.pageId)).toBe(true);
  await act(async () => useCanvasFilterStore.getState().toggleRelevanceOverlay());
  expect(host.querySelectorAll('[data-edge]')).toHaveLength(1);
  expect(useBoardStore.getState().document?.edges).toEqual([]);
});

it('ignores IME Enter in EdgeLabel and reports edge label failures', async () => {
  const { EdgeLabel } = await import('../../../components/canvas/EdgeLabel');
  const saved: unknown[] = [];
  await act(async () => root.render(<EdgeLabel x={0} y={0} label="a" selected onSave={(next) => saved.push(next)} />));
  const field = host.querySelector('input[aria-label="연결 라벨"]')!;
  const ime = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  Object.defineProperty(ime, 'keyCode', { value: 229 });
  await act(async () => { field.dispatchEvent(ime); });
  expect(saved).toHaveLength(0);
  const { CustomEdge } = await import('../../../components/canvas/CustomEdge');
  const failure = new Error('edge down');
  const setEdgeLabel = vi.spyOn(useBoardStore.getState(), 'setEdgeLabel').mockRejectedValue(failure);
  await act(async () => root.render(<svg><CustomEdge id="e1" source="s" target="t" sourceX={0} sourceY={0} targetX={10} targetY={10} sourcePosition={Position.Right} targetPosition={Position.Left} data={{}} selected /></svg>));
  const edgeField = host.querySelector('input[aria-label="연결 라벨"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(edgeField, 'next');
    edgeField.dispatchEvent(new Event('input', { bubbles: true }));
    edgeField.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  await vi.waitFor(() => expect(useModulesStore.getState().error).toBe('edge down'));
  expect(setEdgeLabel).toHaveBeenCalled();
});
