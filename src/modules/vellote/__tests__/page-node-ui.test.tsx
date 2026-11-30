/** @vitest-environment jsdom */
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createPortal } from 'react-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Position, type Node, type ReactFlowProps } from '@xyflow/react';
import { CustomEdge } from '../../../components/canvas/CustomEdge';
import { CanvasSidebar } from '../../../components/canvas/CanvasSidebar';
import { BranchCanvas, toFlowEdges } from '../../../components/canvas/BranchCanvas';
import { RightDocumentDrawer } from '../../../components/editor/RightDocumentDrawer';
import { PageNode } from '../../../components/nodes/PageNode';
import { useModulesStore } from '../../../store/modules-store';
import { useSettingsStore } from '../../../store/settings-store';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { api } from '../../../lib/api';
import { modulesApi } from '../../../lib/modules-api';
import type { BoardNode } from '../../../lib/bindings';
import type { PageView } from '../types';
import { useCanvasFilterStore } from '../canvas/filter-store';
import { resetPageActionsForTests } from '../page-actions';

const handlers = vi.hoisted(() => ({ dragStop: undefined as ReactFlowProps['onNodeDragStop'], paneClick: undefined as ReactFlowProps['onPaneClick'], multiSelection: undefined as ReactFlowProps['multiSelectionKeyCode'], pinch: undefined as boolean | undefined }));
const flow = vi.hoisted(() => ({
  fitView: vi.fn().mockResolvedValue(undefined), getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
  screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }), getEdges: () => [],
  zoomIn: vi.fn().mockResolvedValue(undefined), zoomOut: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@xyflow/react', async () => {
  const actual = await vi.importActual<typeof import('@xyflow/react')>('@xyflow/react');
  return { ...actual, useReactFlow: () => flow, useViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    MiniMap: () => <div data-testid="minimap" />,
    EdgeLabelRenderer: ({ children }: { children?: ReactNode }) => createPortal(children, host),
    ReactFlow: ({ nodes = [], edges = [], onEdgeContextMenu, onNodeContextMenu, onPaneContextMenu, onSelectionContextMenu, onNodeDragStop, onPaneClick, multiSelectionKeyCode, zoomOnPinch }: ReactFlowProps) => {
      handlers.dragStop = onNodeDragStop; handlers.paneClick = onPaneClick;
      handlers.multiSelection = multiSelectionKeyCode; handlers.pinch = zoomOnPinch;
      return <div data-testid="flow" onClick={onPaneClick} onContextMenu={(event) => {
      const target = event.target as HTMLElement | null;
      if (target && target.closest('[data-node]')) return;
      if (target && target.closest('[data-selection]')) { onSelectionContextMenu?.(event, nodes.filter((node) => node.selected)); return; }
      onPaneContextMenu?.(event);
    }}>
      {nodes.map((node) => <div key={node.id} data-node={node.id} className={['react-flow__node', node.className].filter(Boolean).join(' ')} onContextMenu={(event) => { onNodeContextMenu?.(event, node); }} />)}
      {edges.map((edge) => <div key={edge.id} data-edge={edge.id} data-label={typeof edge.label === 'string' ? edge.label : ''} className={['react-flow__edge', edge.className].filter(Boolean).join(' ')} onContextMenu={(event) => { event.stopPropagation(); onEdgeContextMenu?.(event, edge); }} />)}
      <div data-selection="strip" className="react-flow__nodesselection" onContextMenu={(event) => { event.stopPropagation(); onSelectionContextMenu?.(event, nodes.filter((node) => node.selected)); }} />
    </div>;
    },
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
  useModulesStore.setState({ openModal: null, activePageId: null, pageDrafts: {}, pageDraftRevisions: {}, pageViews: {} });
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

it('filters the real canvas projection, dims only both-endpoint edges, closes the panel with Escape without clearing and releases its listener', async () => {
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
  expect(useCanvasFilterStore.getState().open).toBe(false);
  expect(useCanvasFilterStore.getState().onlyOpenTasks).toBe(true);
  expect(host.querySelectorAll('.bs-node-dimmed').length).toBeGreaterThan(0);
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

it('keeps filters when Escape fires whether closed or open', async () => {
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
  expect(useCanvasFilterStore.getState().tags).toEqual(['after-unmount']);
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

it('reverses an edge in one undo step and uses the edge menu for labels and deletion', async () => {
  const board = useBoardStore.getState().document!;
  const nodes: BoardNode[] = [
    { id: 'a', type: 'note', position: { x: 0, y: 0 }, data: { kind: 'note', markdown: '', size: 'portrait', version: 1 } },
    { id: 'b', type: 'note', position: { x: 200, y: 0 }, data: { kind: 'note', markdown: '', size: 'portrait', version: 1 } },
    { id: 'c', type: 'note', position: { x: 100, y: 180 }, data: { kind: 'note', markdown: '', size: 'portrait', version: 1 } },
  ];
  useBoardStore.setState({ document: { ...board, nodes, edges: [{ id: 'plain', source: 'a', target: 'b' }] }, undoStack: [], selectedNodeIds: [] });
  await useBoardStore.getState().reverseEdge('plain');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'plain')).toMatchObject({ source: 'b', target: 'a', sourceHandle: 'out', targetHandle: 'in' });
  expect(useBoardStore.getState().undoStack).toHaveLength(1);
  await useBoardStore.getState().undo();
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'plain')).toMatchObject({ source: 'a', target: 'b' });

  useBoardStore.setState({ document: { ...useBoardStore.getState().document!, nodes, edges: [{ id: 'custom', source: 'a', target: 'b', sourceHandle: 'alpha', targetHandle: 'beta' }] }, undoStack: [] });
  await useBoardStore.getState().reverseEdge('custom');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'custom')).toMatchObject({ source: 'b', target: 'a', sourceHandle: 'out', targetHandle: 'in' });

  useBoardStore.setState({ document: { ...useBoardStore.getState().document!, nodes, edges: [{ id: 'bottom', source: 'a', target: 'b', sourceHandle: 'bottom' }] }, undoStack: [] });
  await useBoardStore.getState().reverseEdge('bottom');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'bottom')).toMatchObject({ source: 'b', target: 'a', sourceHandle: 'out', targetHandle: 'in' });

  useBoardStore.setState({ document: { ...useBoardStore.getState().document!, nodes, edges: [{ id: 'sink-bottom', source: 'a', target: 'b', targetHandle: 'bottom' }] }, undoStack: [] });
  await useBoardStore.getState().reverseEdge('sink-bottom');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'sink-bottom')).toMatchObject({ source: 'b', target: 'a', sourceHandle: 'bottom', targetHandle: 'in' });

  useBoardStore.setState({ document: { ...useBoardStore.getState().document!, nodes, edges: [{ id: 'plain', source: 'a', target: 'b' }, { id: 'mirror', source: 'b', target: 'a' }] } });
  await expect(useBoardStore.getState().reverseEdge('plain')).rejects.toThrow('이미 같은 연결이 있습니다.');
  expect(useBoardStore.getState().toasts.at(-1)?.tone).toBe('warning');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'plain')).toMatchObject({ source: 'a', target: 'b' });

  useBoardStore.setState({
    document: {
      ...useBoardStore.getState().document!,
      nodes,
      edges: [{ id: 'cycle', source: 'a', target: 'b' }, { id: 'via', source: 'a', target: 'c' }, { id: 'back', source: 'c', target: 'b' }],
    },
    toasts: [],
  });
  await expect(useBoardStore.getState().reverseEdge('cycle')).rejects.toThrow('방향을 뒤집으면 순환이 생깁니다.');
  expect(useBoardStore.getState().document?.edges.find((edge) => edge.id === 'cycle')).toMatchObject({ source: 'a', target: 'b' });

  useBoardStore.setState({
    document: { ...useBoardStore.getState().document!, nodes, edges: [{ id: 'menu', source: 'a', target: 'b', sourceHandle: 'out', targetHandle: 'in' }] },
    contextMenu: null,
    toasts: [],
  });
  await act(async () => root.render(<BranchCanvas />));
  const edge = host.querySelector<HTMLElement>('[data-edge="menu"]');
  if (!edge) throw new Error('Missing edge');
  await act(async () => {
    edge.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 48, clientY: 64 }));
  });
  expect(host.querySelector('[aria-label="연결선 메뉴"]')).not.toBeNull();
  expect(useBoardStore.getState().contextMenu).toMatchObject({ kind: 'edge', edgeId: 'menu', isRelevance: false, currentLabel: null });
  await click('참고');
  await vi.waitFor(() => expect(useBoardStore.getState().document?.edges.find((item) => item.id === 'menu')?.label).toBe('참고'));
  expect(useBoardStore.getState().contextMenu).toBeNull();
  await act(async () => {
    host.querySelector<HTMLElement>('[data-edge="menu"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 48, clientY: 64 }));
  });
  expect(button('라벨 지우기')).toBeDefined();
  await click('방향 뒤집기');
  await vi.waitFor(() => expect(useBoardStore.getState().document?.edges.find((item) => item.id === 'menu')).toMatchObject({ source: 'b', target: 'a', label: '참고' }));
  await act(async () => {
    host.querySelector<HTMLElement>('[data-edge="menu"]')?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 48, clientY: 64 }));
  });
  await click('연결선 삭제');
  await vi.waitFor(() => expect(useBoardStore.getState().document?.edges.some((item) => item.id === 'menu')).toBe(false));
  expect(useBoardStore.getState().contextMenu).toBeNull();
});

import { App } from '../../../App';
import { SearchPalette } from '../../../components/canvas/SearchPalette';
import type { BoardEdge } from '../../../lib/bindings';

function contextmenu(target: Element): void {
  target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 60 }));
}

function chatNode(id: string, text: string, position = { x: 0, y: 0 }): BoardNode {
  return {
    id,
    type: 'chat',
    position,
    width: 320,
    height: 200,
    data: {
      kind: 'chat',
      chatMode: 'agent',
      contextMode: 'smart',
      isStreaming: false,
      messages: [{ id: `m-${id}`, role: 'user', parts: [{ kind: 'text', text }], createdAt: 0, isStreaming: false }],
    },
  };
}

function noteNode(id: string, markdown: string, position = { x: 0, y: 0 }): BoardNode {
  return {
    id,
    type: 'note',
    position,
    width: 200,
    height: 120,
    data: { kind: 'note', markdown, size: 'portrait', version: 1 },
  };
}

function seed(nodes: BoardNode[], edges: BoardEdge[] = []): void {
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({ document: { ...board, nodes, edges }, selectedNodeIds: [], contextMenu: null });
}

function navButton(name: 'prev' | 'next'): HTMLButtonElement {
  const found = [...host.querySelectorAll('button')].find((entry) => (entry.textContent ?? '').toLowerCase().includes(name));
  if (!found) throw new Error(`Missing ${name} button`);
  return found as HTMLButtonElement;
}

it('opens the node menu from the real node handler with chat actions', async () => {
  seed([chatNode('chat1', 'quarterly planning review session notes')]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="chat1"]')!);
  });
  expect(host.querySelector('[aria-label="Node menu"]')).not.toBeNull();
  expect(button('New branch')).toBeDefined();
  expect(button('Generate title')).toBeDefined();
  const before = useBoardStore.getState().document!.nodes.length;
  await click('New branch');
  await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.length).toBe(before + 1));
  expect(useBoardStore.getState().contextMenu).toBeNull();
});

it('generates chat titles from the node menu', async () => {
  seed([chatNode('chat1', 'quarterly planning review session')]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="chat1"]')!);
  });
  await click('Generate title');
  await act(async () => { await vi.waitFor(() => {
    const node = useBoardStore.getState().document!.nodes.find((entry) => entry.id === 'chat1');
    if (!node || node.data.kind !== 'chat') throw new Error('Missing chat node');
    expect(node.data.title).toContain('quarterly');
  }); });
  expect(useBoardStore.getState().contextMenu).toBeNull();
});

it('opens the selection menu when the node belongs to a multiselection', async () => {
  seed([chatNode('a', 'alpha'), chatNode('b', 'beta')]);
  useBoardStore.setState({ selectedNodeIds: ['a', 'b'] });
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="a"]')!);
  });
  expect(host.querySelector('[aria-label="Selection menu"]')).not.toBeNull();
  expect(button('Group')).toBeDefined();
  expect(button('선택 삭제')).toBeDefined();
});

it('opens the selection menu from the selection handler with inline delete confirmation', async () => {
  seed([chatNode('a', 'alpha'), chatNode('b', 'beta')]);
  useBoardStore.setState({ selectedNodeIds: ['a', 'b'] });
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-selection="strip"]')!);
  });
  expect(host.querySelector('[aria-label="Selection menu"]')).not.toBeNull();
  expect(button('Align Top')).toBeDefined();
  expect(button('Distribute Horizontal')).toBeDefined();
  expect(button('Tidy up')).toBeDefined();
  await click('선택 삭제');
  expect(button('삭제')).toBeDefined();
  await click('취소');
  expect(useBoardStore.getState().document!.nodes).toHaveLength(2);
  await click('선택 삭제');
  await click('삭제');
  await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes).toHaveLength(0));
  expect(useBoardStore.getState().contextMenu).toBeNull();
});

it('confirms node deletion inline before removing', async () => {
  seed([chatNode('n1', 'keep me')]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="n1"]')!);
  });
  await click('Delete');
  expect(button('삭제')).toBeDefined();
  await click('취소');
  expect(useBoardStore.getState().document!.nodes.some((node) => node.id === 'n1')).toBe(true);
  await click('Delete');
  await click('삭제');
  await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.some((node) => node.id === 'n1')).toBe(false));
});

it('skips the node menu for typing targets and active text selection', async () => {
  seed([chatNode('a', 'alpha')]);
  await act(async () => root.render(<BranchCanvas />));
  const node = host.querySelector('[data-node="a"]') as HTMLElement;
  const field = document.createElement('textarea');
  node.appendChild(field);
  await act(async () => {
    contextmenu(field);
  });
  expect(host.querySelector('[aria-label="Node menu"]')).toBeNull();
  expect(useBoardStore.getState().contextMenu).toBeNull();
  field.remove();
  node.textContent = 'hello selectable';
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  await act(async () => {
    contextmenu(node);
  });
  expect(host.querySelector('[aria-label="Node menu"]')).toBeNull();
  expect(useBoardStore.getState().contextMenu).toBeNull();
  selection?.removeAllRanges();
});

it('keeps node menus open when the node contextmenu bubbles to the canvas', async () => {
  seed([chatNode('a', 'alpha')]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="a"]')!);
  });
  expect(host.querySelector('[aria-label="Node menu"]')).not.toBeNull();
  await act(async () => {
    contextmenu(host.querySelector('[data-node="a"]')!);
  });
  expect(host.querySelector('[aria-label="Node menu"]')).not.toBeNull();
});

it('opens external links from the webpage node menu and reveals local files', async () => {
  const opened = vi.spyOn(window, 'open').mockImplementation(() => null);
  seed([
    { id: 'w1', type: 'webpage', position: { x: 0, y: 0 }, data: { kind: 'webpage', url: 'https://example.com/page' } },
    { id: 'd1', type: 'document', position: { x: 400, y: 0 }, data: { kind: 'document', meta: { displayName: 'Spec', storageName: 'spec.pdf' } } },
  ]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="w1"]')!);
  });
  await click('Open link');
  expect(opened).toHaveBeenCalledWith('https://example.com/page', '_blank', 'noopener,noreferrer');
  await act(async () => {
    contextmenu(host.querySelector('[data-node="d1"]')!);
  });
  expect(button('Reveal in folder')).toBeDefined();
  await click('Reveal in folder');
  expect(useBoardStore.getState().contextMenu).toBeNull();
  opened.mockRestore();
});

it('unstacks decks and ungroups groups from the node menu', async () => {
  const member = { ...chatNode('m1', 'hello'), parentId: 'd1', position: { x: 12, y: 12 } };
  const child = { ...chatNode('c1', 'hi'), parentId: 'g1', position: { x: 10, y: 10 } };
  seed([
    { id: 'd1', type: 'deck', position: { x: 0, y: 0 }, data: { kind: 'deck', title: 'Deck', memberOrder: ['m1'], expanded: false } },
    member,
    { id: 'g1', type: 'group', position: { x: 400, y: 0 }, width: 300, height: 200, data: { kind: 'group', title: 'G' } },
    child,
  ]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="d1"]')!);
  });
  expect(button('Open deck')).toBeDefined();
  await click('Unstack');
  await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.some((node) => node.id === 'd1')).toBe(false));
  expect(useBoardStore.getState().document!.nodes.find((node) => node.id === 'm1')?.parentId).toBeUndefined();
  await act(async () => {
    contextmenu(host.querySelector('[data-node="g1"]')!);
  });
  await click('Ungroup');
  await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.some((node) => node.id === 'g1')).toBe(false));
  expect(useBoardStore.getState().document!.nodes.find((node) => node.id === 'c1')?.position).toEqual({ x: 410, y: 10 });
});

it('tints and duplicates non-page nodes while hiding duplicate for pages', async () => {
  const value = await page('Tinted page doc');
  seed([chatNode('n1', 'tint me'), card(value, 'p1')]);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    contextmenu(host.querySelector('[data-node="n1"]')!);
  });
  await click('Sky');
  expect(useBoardStore.getState().document!.nodes.find((node) => node.id === 'n1')?.style?.tint).toBe('#E0F2FE');
  await act(async () => {
    contextmenu(host.querySelector('[data-node="n1"]')!);
  });
  const before = useBoardStore.getState().document!.nodes.length;
  await click('Duplicate');
  await act(async () => { await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.length).toBe(before + 1)); });
  await act(async () => {
    contextmenu(host.querySelector('[data-node="p1"]')!);
  });
  expect(button('Open')).toBeDefined();
  expect(button('연결 문서 펼치기')).toBeDefined();
  const labels = [...host.querySelectorAll('[role="menuitem"]')].map((entry) => entry.textContent);
  expect(labels).not.toContain('Duplicate');
  await click('Open');
  await vi.waitFor(() => expect(useModulesStore.getState().activePageId).toBe(value.pageId));
});

it('searches full node and page text with match count and next/prev', async () => {
  const long = `lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ${'filler word '.repeat(20)}needle-middle-text ${'trailing words '.repeat(20)}`;
  const value = await page('Long doc', `intro prologue ${'padding '.repeat(30)}needle-page-text`);
  const board = useBoardStore.getState().document!;
  useBoardStore.setState({
    document: { ...board, nodes: [card(value, 'p1'), chatNode('chat1', long)] },
    selectedNodeIds: [],
    searchOpen: true,
  });
  await act(async () => root.render(<SearchPalette />));
  expect(host.querySelector('[aria-label="Search the canvas"]')).not.toBeNull();
  await input('Search nodes and messages', 'needle');
  await vi.waitFor(() => expect(host.textContent).toMatch(/1\s*\/\s*2\s*matches/));
  expect(host.textContent).toContain('needle-middle-text');
  await act(async () => {
    navButton('next').click();
  });
  expect(host.textContent).toMatch(/2\s*\/\s*2\s*matches/);
  await act(async () => {
    navButton('prev').click();
  });
  expect(host.textContent).toMatch(/1\s*\/\s*2\s*matches/);
  const field = host.querySelector('input[aria-label="Search nodes and messages"]')!;
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(useBoardStore.getState().focusNodeId).toBe('p1');
  expect(useBoardStore.getState().searchOpen).toBe(true);
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
  });
  expect(host.textContent).toMatch(/2\s*\/\s*2\s*matches/);
  expect(useBoardStore.getState().focusNodeId).toBe('p1');
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  });
  expect(useBoardStore.getState().focusNodeId).toBe('chat1');
  expect(useBoardStore.getState().searchOpen).toBe(true);
  await act(async () => field.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
  expect(host.textContent).toMatch(/1\s*\/\s*2\s*matches/);
  expect(useBoardStore.getState().focusNodeId).toBe('chat1');
});

it('opens search on Cmd+K and the command palette on Cmd+Shift+K', async () => {
  await act(async () => root.render(<App />));
  expect(button('⌘⇧K 작업대')).toBeDefined();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyK', metaKey: true, bubbles: true, cancelable: true }));
  });
  expect(useBoardStore.getState().searchOpen).toBe(true);
  expect(host.querySelector('[aria-label="Search the canvas"]')).not.toBeNull();
  expect(useModulesStore.getState().openModal).toBeNull();
  await act(async () => {
    host.querySelector('input[aria-label="Search nodes and messages"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(useBoardStore.getState().searchOpen).toBe(false);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyK', metaKey: true, shiftKey: true, bubbles: true, cancelable: true }));
  });
  expect(useModulesStore.getState().openModal).toBe('commandPalette');
  expect(useBoardStore.getState().searchOpen).toBe(false);
});

it('persists the selected board and restores it on the next boot', async () => {
  const secondId = await useBoardStore.getState().createBoard('Wave1A Second');
  expect(secondId).not.toBeNull();
  expect(localStorage.getItem('branchspace.lastBoardId')).toBe(secondId);
  const boards = await api.boardList();
  const saved = await api.boardLoad(secondId!);
  resetBoardSessionForTests(); // Resets the preview database, so model the persisted backend explicitly.
  vi.spyOn(api, 'boardList').mockResolvedValue(boards);
  vi.spyOn(api, 'boardLoad').mockResolvedValue(saved);
  await useBoardStore.getState().loadInitial();
  expect(api.boardLoad).toHaveBeenCalledWith(secondId);
  expect(useBoardStore.getState().document?.id).toBe(secondId);
});

it('falls back to the first board when the saved board is gone', async () => {
  localStorage.setItem('branchspace.lastBoardId', 'board-missing');
  resetBoardSessionForTests();
  await useBoardStore.getState().loadInitial();
  const boards = useBoardStore.getState().boards;
  expect(boards.length).toBeGreaterThan(0);
  expect(useBoardStore.getState().document?.id).toBe(boards[0]?.id);
});

it('reparents drags into a group bbox and out again in a single save', async () => {
  seed([
    { id: 'g1', type: 'group', position: { x: 0, y: 0 }, width: 400, height: 400, data: { kind: 'group', title: 'G' } },
    chatNode('n1', 'hello', { x: 500, y: 500 }),
  ]);
  const undoBefore = useBoardStore.getState().undoStack.length;
  await useBoardStore.getState().moveNodesAfterDrag([{ id: 'n1', position: { x: 100, y: 100 } }]);
  const moved = useBoardStore.getState().document!.nodes.find((node) => node.id === 'n1')!;
  expect(moved.parentId).toBe('g1');
  expect(moved.position).toEqual({ x: 100, y: 100 });
  expect(useBoardStore.getState().undoStack.length).toBe(undoBefore + 1);
  await useBoardStore.getState().moveNodesAfterDrag([{ id: 'n1', position: { x: 600, y: 600 } }]);
  const out = useBoardStore.getState().document!.nodes.find((node) => node.id === 'n1')!;
  expect(out.parentId).toBeUndefined();
  expect(out.position).toEqual({ x: 600, y: 600 });
  expect(useBoardStore.getState().undoStack.length).toBe(undoBefore + 2);
});

it('moves a dragged selection together without losing movement', async () => {
  seed([chatNode('n1', 'a', { x: 0, y: 0 }), chatNode('n2', 'b', { x: 300, y: 0 })]);
  const undoBefore = useBoardStore.getState().undoStack.length;
  await useBoardStore.getState().moveNodesAfterDrag([
    { id: 'n1', position: { x: 50, y: 60 } },
    { id: 'n2', position: { x: 350, y: 60 } },
  ]);
  const document = useBoardStore.getState().document!;
  expect(document.nodes.find((node) => node.id === 'n1')?.position).toEqual({ x: 50, y: 60 });
  expect(document.nodes.find((node) => node.id === 'n2')?.position).toEqual({ x: 350, y: 60 });
  expect(useBoardStore.getState().undoStack.length).toBe(undoBefore + 1);
});

it('copies internal edges and pastes with a +32 offset', async () => {
  seed(
    [chatNode('a', 'a', { x: 0, y: 0 }), noteNode('b', 'bee', { x: 300, y: 0 }), chatNode('c', 'cee', { x: 600, y: 0 })],
    [
      { id: 'eab', source: 'a', target: 'b' },
      { id: 'ebc', source: 'b', target: 'c' },
    ],
  );
  useBoardStore.setState({ selectedNodeIds: ['a', 'b'] });
  const beforeNodes = new Set(useBoardStore.getState().document!.nodes.map((node) => node.id));
  const beforeEdges = new Set(useBoardStore.getState().document!.edges.map((edge) => edge.id));
  const undoBefore = useBoardStore.getState().undoStack.length;
  useBoardStore.getState().copySelected();
  await useBoardStore.getState().pasteNodes();
  const document = useBoardStore.getState().document!;
  const freshNodes = document.nodes.filter((node) => !beforeNodes.has(node.id));
  expect(freshNodes).toHaveLength(2);
  expect(freshNodes.map((node) => node.position)).toContainEqual({ x: 32, y: 32 });
  expect(freshNodes.map((node) => node.position)).toContainEqual({ x: 332, y: 32 });
  const freshEdges = document.edges.filter((edge) => !beforeEdges.has(edge.id));
  expect(freshEdges).toHaveLength(1);
  const fresh = freshEdges[0]!;
  const freshIds = freshNodes.map((node) => node.id);
  expect(freshIds).toContain(fresh.source);
  expect(freshIds).toContain(fresh.target);
  expect(useBoardStore.getState().selectedNodeIds).toHaveLength(2);
  expect(useBoardStore.getState().undoStack.length).toBe(undoBefore + 1);
});

it('pastes native image files and https urls as canvas nodes', async () => {
  seed([chatNode('a', 'a')]);
  await act(async () => root.render(<BranchCanvas />));
  const canvas = host.querySelector('[aria-label="Infinite canvas"]')!;
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 800, 600));
  const imagePaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(imagePaste, 'clipboardData', { value: { files: [new File([new Uint8Array([137, 80, 78, 71])], 'pasted.png', { type: 'image/png' })], getData: () => '' } });
  const before = useBoardStore.getState().document!.nodes.length;
  await act(async () => {
    canvas.dispatchEvent(imagePaste);
    await vi.waitFor(() => expect(useBoardStore.getState().document!.nodes.at(-1)?.data).toMatchObject({ kind: 'image', storageName: expect.stringMatching(/^data:image\/png;base64,/) }));
  });
  expect(useBoardStore.getState().document!.nodes.length).toBe(before + 1);
  expect(useBoardStore.getState().document!.nodes.at(-1)?.position).toEqual({ x: 420, y: 330 });
  const urlPaste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(urlPaste, 'clipboardData', { value: { files: [], getData: () => 'https://example.com/pasted' } });
  await act(async () => {
    canvas.dispatchEvent(urlPaste);
  });
  await act(async () => { await vi.waitFor(() =>
    expect(
      useBoardStore.getState().document!.nodes.some((node) => node.data.kind === 'webpage' && node.data.url === 'https://example.com/pasted'),
    ).toBe(true),
  ); });
});

it('toggles the minimap and zooms from the compact controls', async () => {
  seed([chatNode('a', 'a')]);
  await act(async () => root.render(<BranchCanvas />));
  expect(host.querySelector('[aria-label="Canvas zoom controls"]')).not.toBeNull();
  await click('Zoom in');
  expect(flow.zoomIn).toHaveBeenCalled();
  await click('Show minimap');
  expect(host.querySelector('[data-testid="minimap"]')).not.toBeNull();
});

it('uses the drag-stop callback for group-relative coordinates and saves each move once', async () => {
  seed([
    { id: 'group', type: 'group', position: { x: 500, y: 300 }, width: 600, height: 500, data: { kind: 'group', title: 'Group' } },
    noteNode('child', 'content', { x: 0, y: 0 }),
  ]);
  await act(async () => root.render(<BranchCanvas />));
  const save = vi.spyOn(api, 'boardSave');
  const entering: Node = { id: 'child', position: { x: 550, y: 350 }, data: {} };
  await act(async () => {
    handlers.dragStop?.(new MouseEvent('mouseup'), entering, [entering]);
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes.find(node => node.id === 'child')?.parentId).toBe('group'));
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(useBoardStore.getState().document?.nodes.find(node => node.id === 'child')?.position).toEqual({ x: 50, y: 50 });
  const leaving: Node = { ...entering, parentId: 'group', position: { x: 700, y: 600 } };
  await act(async () => {
    handlers.dragStop?.(new MouseEvent('mouseup'), leaving, [leaving]);
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes.find(node => node.id === 'child')?.parentId).toBeUndefined());
  });
  expect(save).toHaveBeenCalledTimes(2);
  expect(useBoardStore.getState().document?.nodes.find(node => node.id === 'child')?.position).toEqual({ x: 1200, y: 900 });
});

it('keeps nested clipboard coordinates and filters page placements', async () => {
  const value = await page('Do not duplicate');
  seed([
    { id: 'group', type: 'group', position: { x: 500, y: 300 }, data: { kind: 'group', title: 'Group' } },
    { ...noteNode('child', 'nested', { x: 20, y: 40 }), parentId: 'group' },
    card(value, 'page'),
  ]);
  useBoardStore.getState().setSelectedNodeIds(['group', 'child', 'page']);
  useBoardStore.getState().copySelected();
  await useBoardStore.getState().pasteNodes();
  const copies = useBoardStore.getState().document!.nodes.filter(node => useBoardStore.getState().selectedNodeIds.includes(node.id));
  expect(copies).toHaveLength(2);
  const group = copies.find(node => node.type === 'group')!;
  const child = copies.find(node => node.type === 'note')!;
  expect(group.position).toEqual({ x: 532, y: 332 });
  expect(child.position).toEqual({ x: 20, y: 40 });
  expect(child.parentId).toBe(group.id);
  useBoardStore.getState().setSelectedNodeIds(['child']);
  useBoardStore.getState().copySelected();
  await useBoardStore.getState().pasteNodes();
  const detached = useBoardStore.getState().document!.nodes.find(node => useBoardStore.getState().selectedNodeIds.includes(node.id))!;
  expect(detached.parentId).toBeUndefined();
  expect(detached.position).toEqual({ x: 552, y: 372 });
});

it('highlights the entire incoming ancestor chain and retains edge presentation data', async () => {
  seed([chatNode('a', 'a'), chatNode('b', 'b'), chatNode('c', 'c')], [
    { id: 'ab', source: 'a', target: 'b' }, { id: 'bc', source: 'b', target: 'c' },
  ]);
  useBoardStore.getState().setSelectedNodeIds(['c']);
  await act(async () => root.render(<svg><CustomEdge id="ab" source="a" target="b" sourceX={0} sourceY={0} targetX={100} targetY={100} sourcePosition={Position.Right} targetPosition={Position.Left} data={{ color: 'sky', edgeStyle: 'straight' }} /></svg>));
  const path = host.querySelector<SVGPathElement>('#ab')!;
  expect(path.style.strokeWidth).toBe('3');
  expect(path.getAttribute('data-color')).toBe('sky');
  expect(path.getAttribute('data-selected')).toBe('true');
  expect(host.querySelector('.react-flow__edge-interaction')?.getAttribute('stroke-width')).toBe('72');
  await act(async () => useBoardStore.getState().setSelectedNodeIds([]));
  expect(path.style.strokeWidth).toBe('2');
  const edge = { id: 'custom', source: 'a', target: 'b', data: { color: 'rose', edgeStyle: 'step' } };
  expect(toFlowEdges([edge], [edge.id])[0]).toMatchObject({ animated: true, data: edge.data });
});

it('releases canvas paste and keyboard listeners on unmount', async () => {
  seed([noteNode('a', 'copy')]);
  useBoardStore.getState().setSelectedNodeIds(['a']);
  await act(async () => root.render(<BranchCanvas />));
  const copy = vi.spyOn(useBoardStore.getState(), 'copySelected');
  const add = vi.spyOn(useBoardStore.getState(), 'addNode');
  await act(async () => root.render(<div />));
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', metaKey: true }));
  const paste = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [], getData: () => 'https://example.com/after-unmount' } });
  window.dispatchEvent(paste);
  expect(copy).not.toHaveBeenCalled();
  expect(add).not.toHaveBeenCalled();
});

it('creates a chat at modified pane-click coordinates and keeps pinch zoom in both presets', async () => {
  seed([]);
  const original = useSettingsStore.getState().config;
  await act(async () => root.render(<BranchCanvas />));
  expect(handlers.multiSelection).toBe('Shift');
  expect(handlers.pinch).toBe(true);
  await act(async () => {
    useSettingsStore.setState({ config: { ...original, navigation: { ...original.navigation, gesturePreset: 'mouse' } } });
    host.querySelector('[data-testid="flow"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, clientX: 180, clientY: 240 }));
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes).toHaveLength(1));
  });
  expect(handlers.pinch).toBe(true);
  expect(useBoardStore.getState().document?.nodes[0]).toMatchObject({ type: 'chat', position: { x: 180, y: 240 } });
  await act(async () => useSettingsStore.setState({ config: original }));
});

it('requires board-delete confirmation in the sidebar', async () => {
  const board = useBoardStore.getState().document!;
  const remove = vi.spyOn(useBoardStore.getState(), 'deleteBoard').mockResolvedValue();
  await act(async () => root.render(<CanvasSidebar />));
  await click(`Delete ${board.name}`);
  expect(remove).not.toHaveBeenCalled();
  expect(host.textContent).toContain('삭제할까요?');
  await click('취소');
  expect(host.textContent).not.toContain('삭제할까요?');
  await click(`Delete ${board.name}`);
  await click('삭제');
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith(board.id);
});

it('copies and pastes from keyboard shortcuts but lets native URL paste take precedence', async () => {
  seed([noteNode('a', 'copy')]);
  useBoardStore.getState().setSelectedNodeIds(['a']);
  await act(async () => root.render(<BranchCanvas />));
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', metaKey: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', metaKey: true, cancelable: true }));
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes).toHaveLength(2));
  });
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', metaKey: true, cancelable: true }));
    const paste = new Event('paste', { cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: { files: [], getData: () => 'https://example.com/native' } });
    window.dispatchEvent(paste);
    await vi.waitFor(() => expect(useBoardStore.getState().document?.nodes.at(-1)?.data).toMatchObject({ kind: 'webpage', url: 'https://example.com/native' }));
  });
  expect(useBoardStore.getState().document?.nodes).toHaveLength(3);
});
