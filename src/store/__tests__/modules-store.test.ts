import { listen } from '@tauri-apps/api/event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { api } from '../../lib/api';
import { modulesApi } from '../../lib/modules-api';
import { queueScopeKey } from '../../modules/chat/queue/pending-queue';
import { useCanvasFilterStore } from '../../modules/vellote/canvas/filter-store';
import { applyTaskChanges, parseTasks } from '../../modules/vellote/links';
import { applyRemotePageView, resetPageActionsForTests } from '../../modules/vellote/page-actions';
import type { PageView } from '../../modules/vellote/types';
import { pageSummary, resetRelevanceCoordinatorForTests, useModulesStore } from '../modules-store';

vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }));

function page(pageId: string): PageView {
  return { pageId, title: pageId, markdown: 'Saved', revision: 1, author: null, tags: [], statusId: null, tasks: [], createdAt: '', updatedAt: '', contentSha256: '', provenance: null, history: [] };
}
beforeEach(() => {
  resetPageActionsForTests();
  resetRelevanceCoordinatorForTests();
  useModulesStore.setState({ pageDrafts: {}, pageDraftRevisions: {}, pageViews: {}, pages: [], activePageId: null, error: null, relevance: { edges: [], unresolved: [] }, pagesLoaded: false, loadError: null });
  vi.spyOn(modulesApi, 'getPage').mockImplementation(async (id) => page(id));
});
afterEach(() => {
  resetPageActionsForTests();
  resetRelevanceCoordinatorForTests();
  vi.restoreAllMocks();
});

function conflict(): Error {
  return Object.assign(new Error('revision conflict: expected 1, actual 2'), { code: 'revisionConflict' });
}

it('preserves an unsaved page A draft through switching and creating pages', async () => {
  await useModulesStore.getState().openPage('A');
  useModulesStore.getState().setPageDraft('A', { title: 'Draft title', markdown: 'Unsaved A' });
  await useModulesStore.getState().openPage('B');
  vi.spyOn(modulesApi, 'createPage').mockResolvedValue(page('C'));
  await useModulesStore.getState().createPage();
  await useModulesStore.getState().openPage('A');
  expect(useModulesStore.getState().pageDrafts.A).toEqual({ title: 'Draft title', markdown: 'Unsaved A' });
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(1);
});

it('clears only the successfully saved draft, retaining edits made during save', async () => {
  await useModulesStore.getState().openPage('A');
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'First' });
  let finish!: (value: PageView) => void;
  vi.spyOn(modulesApi, 'savePage').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const saving = useModulesStore.getState().savePage('A', 'First', 1, 'A');
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'Second' });
  finish({ ...page('A'), markdown: 'First', revision: 2 });
  await saving;
  expect(useModulesStore.getState().pageDrafts.A?.markdown).toBe('Second');
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(2);
  useModulesStore.getState().clearPageDraft('A');
  expect(useModulesStore.getState().pageDrafts.A).toBeUndefined();
});

it('keeps a failed draft and its original revision after loading a remote revision', async () => {
  await useModulesStore.getState().openPage('A');
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'Local' });
  vi.mocked(modulesApi.getPage).mockResolvedValue({ ...page('A'), markdown: 'Remote', revision: 2 });
  vi.spyOn(modulesApi, 'savePage').mockRejectedValue(new Error('Conflict'));
  await expect(useModulesStore.getState().savePage('A', 'Local', 1, 'A')).rejects.toThrow('Conflict');
  expect(useModulesStore.getState().pageDrafts.A?.markdown).toBe('Local');
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(1);
  expect(useModulesStore.getState().pageViews.A?.revision).toBe(2);
});

it('clears a draft after successful persistence', async () => {
  await useModulesStore.getState().openPage('A');
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'Local' });
  vi.spyOn(modulesApi, 'savePage').mockResolvedValue({ ...page('A'), markdown: 'Local', revision: 2 });
  await useModulesStore.getState().savePage('A', 'Local', 1, 'A');
  expect(useModulesStore.getState().pageDrafts.A).toBeUndefined();
});

it('isolates turn outcomes for cloned node IDs', () => {
  const a = queueScopeKey('A', 'same-node');
  const b = queueScopeKey('B', 'same-node');
  useModulesStore.getState().setOutcome(a, 'completed');
  useModulesStore.getState().setOutcome(b, 'error');
  expect(useModulesStore.getState().turnOutcomes[a]).toBe('completed');
  expect(useModulesStore.getState().turnOutcomes[b]).toBe('error');
});

it('delegates the page mutation signatures and stores relevance', () => {
  const state = useModulesStore.getState();
  expect(state.togglePageTask).toHaveLength(4);
  expect(state.setPageStatus).toHaveLength(2);
  expect(state.setPageTags).toHaveLength(2);
  expect(state).not.toHaveProperty('relevanceIndex');
  expect(state.relevance).toEqual({ edges: [], unresolved: [] });
});

it('advances a dirty draft revision on unchanged metadata without a false conflict', async () => {
  const source = { ...page('A'), revision: 4, title: 'Saved', markdown: 'Saved' };
  useModulesStore.setState({ pageViews: { A: source } });
  useModulesStore.getState().setPageDraft('A', { title: 'Dirty', markdown: 'Unsaved' });
  const save = vi.spyOn(modulesApi, 'savePage');
  vi.spyOn(modulesApi, 'patchPageMeta').mockResolvedValue({ ...source, revision: 5, statusId: 'status-doing' });
  await useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'status-doing' });
  expect(save).not.toHaveBeenCalled();
  expect(useModulesStore.getState().error).toBeNull();
  expect(useModulesStore.getState().pageDrafts.A).toEqual({ title: 'Dirty', markdown: 'Unsaved' });
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(5);
});

it('does not advance a draft whose base is older than the pre-commit revision', async () => {
  const source = { ...page('A'), revision: 5 };
  useModulesStore.setState({ pageViews: { A: source }, pageDrafts: { A: { title: 'Dirty', markdown: 'Unsaved' } }, pageDraftRevisions: { A: 3 } });
  vi.spyOn(modulesApi, 'patchPageMeta').mockResolvedValue({ ...source, revision: 6, statusId: 'status-doing' });
  await useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'status-doing' });
  expect(useModulesStore.getState().pageDrafts.A).toEqual({ title: 'Dirty', markdown: 'Unsaved' });
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(3);
});

it('toggles quoted tasks and leaves fenced tasks to the canonical parser', async () => {
  const markdown = '```\n- [ ] fenced\n```\n> - [ ] "quoted"\n';
  const source = { ...page('A'), markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source } });
  let finish!: (value: PageView) => void;
  const setTasks = vi.spyOn(modulesApi, 'setPageTasks').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const pending = useModulesStore.getState().togglePageTask('A', 0, '"quoted"', true);
  await vi.waitFor(() => expect(setTasks).toHaveBeenCalled());
  const change = { taskIndex: 0, expectedText: '"quoted"', checked: true };
  const expected = applyTaskChanges(markdown, [change]);
  expect(setTasks).toHaveBeenCalledWith(expect.objectContaining({ pageId: 'A', expectedRevision: 1, changes: [change] }));
  expect(useModulesStore.getState().pageViews.A?.markdown).toBe(expected);
  expect(useModulesStore.getState().pageViews.A?.tasks).toEqual(parseTasks(expected));
  finish({ ...source, markdown: expected, revision: 2, tasks: parseTasks(expected) });
  await pending;
});

it('keeps each queued meta patch and rolls back only the failed field', async () => {
  const source = page('A');
  useModulesStore.setState({ pageViews: { A: source } });
  vi.mocked(modulesApi.getPage).mockResolvedValue(source);
  vi.spyOn(modulesApi, 'getRelevanceIndex').mockResolvedValue({ edges: [], unresolved: [] });
  const seen: string[] = [];
  let releaseTags!: (value: PageView) => void;
  vi.spyOn(modulesApi, 'patchPageMeta').mockImplementation((request) => {
    if (request.status?.op === 'set') seen.push(request.status.statusId);
    if (request.tags) seen.push(request.tags.join(','));
    if (request.status) return Promise.reject(conflict());
    return new Promise((resolve) => { releaseTags = resolve; });
  });
  const status = useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'old' });
  const tags = useModulesStore.getState().setPageTags('A', ['later']);
  await expect(status).rejects.toMatchObject({ code: 'revisionConflict' });
  expect(useModulesStore.getState().pageViews.A?.statusId).toBeNull();
  expect(useModulesStore.getState().pageViews.A?.tags).toEqual(['later']);
  releaseTags({ ...source, revision: 2, tags: ['later'] });
  await tags;
  expect(seen).toEqual(['old', 'later']);
  expect(useModulesStore.getState().pageViews.A?.statusId).toBeNull();
  expect(useModulesStore.getState().pageViews.A?.tags).toEqual(['later']);
});

it('sends the patch captured by the older meta operation', async () => {
  useModulesStore.setState({ pageViews: { A: page('A') } });
  const seen: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.spyOn(modulesApi, 'patchPageMeta').mockImplementation(async (request) => {
    const statusId = request.status?.op === 'set' ? request.status.statusId : '';
    seen.push(statusId);
    if (seen.length === 1) await gate;
    return { ...page('A'), revision: seen.length + 1, statusId };
  });
  const first = useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'old' });
  const second = useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'new' });
  await vi.waitFor(() => expect(seen).toHaveLength(1));
  expect(seen[0]).toBe('old');
  release();
  await first;
  await second;
  expect(seen).toEqual(['old', 'new']);
  expect(useModulesStore.getState().pageViews.A?.statusId).toBe('new');
});

it('retains revisionConflict when a dirty draft save fails', async () => {
  const markdown = '- [ ] alpha\n';
  const source = { ...page('A'), markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source } });
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'dirty\n- [ ] alpha\n' });
  const save = vi.spyOn(modulesApi, 'savePage').mockRejectedValue(conflict());
  const tasks = vi.spyOn(modulesApi, 'setPageTasks');
  await expect(useModulesStore.getState().togglePageTask('A', 0, 'alpha', true)).rejects.toMatchObject({ code: 'revisionConflict' });
  expect(save).toHaveBeenCalled();
  expect(tasks).not.toHaveBeenCalled();
  expect(useModulesStore.getState().pageDrafts.A).toEqual({ title: 'A', markdown: 'dirty\n- [ ] alpha\n' });
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(1);
});

it('rolls back an optimistic task when the task save fails', async () => {
  const markdown = '- [ ] alpha\n';
  const source = { ...page('A'), markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source } });
  vi.mocked(modulesApi.getPage).mockResolvedValue(source);
  vi.spyOn(modulesApi, 'setPageTasks').mockRejectedValue(conflict());
  await expect(useModulesStore.getState().togglePageTask('A', 0, 'alpha', true)).rejects.toMatchObject({ code: 'revisionConflict' });
  expect(useModulesStore.getState().pageViews.A?.markdown).toBe(markdown);
  expect(useModulesStore.getState().pageViews.A?.tasks).toEqual(parseTasks(markdown));
});

it('clears a clean draft so its revision cannot stay stale', async () => {
  const markdown = '- [ ] alpha\n';
  const source = { ...page('A'), revision: 4, markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source }, pageDrafts: { A: { title: 'A', markdown } }, pageDraftRevisions: { A: 1 } });
  const next = '- [x] alpha\n';
  vi.spyOn(modulesApi, 'setPageTasks').mockResolvedValue({ ...source, revision: 5, markdown: next, tasks: parseTasks(next) });
  await useModulesStore.getState().togglePageTask('A', 0, 'alpha', true);
  expect(useModulesStore.getState().pageDrafts.A).toBeUndefined();
  expect(useModulesStore.getState().pageDraftRevisions.A).toBeUndefined();
});

it('rebases a draft edited while the task commit is in flight', async () => {
  const markdown = '- [ ] alpha\n';
  const source = { ...page('A'), markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source } });
  let finish!: (value: PageView) => void;
  vi.spyOn(modulesApi, 'setPageTasks').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const pending = useModulesStore.getState().togglePageTask('A', 0, 'alpha', true);
  await vi.waitFor(() => expect(modulesApi.setPageTasks).toHaveBeenCalled());
  useModulesStore.getState().setPageDraft('A', { title: 'A', markdown: 'note\n- [ ] alpha\n' });
  const next = '- [x] alpha\n';
  finish({ ...source, revision: 2, markdown: next, tasks: parseTasks(next) });
  await pending;
  expect(useModulesStore.getState().pageDrafts.A).toEqual({ title: 'A', markdown: 'note\n- [x] alpha\n' });
  expect(useModulesStore.getState().pageDraftRevisions.A).toBe(2);
});

it('does not reuse a released confirmed revision for the next meta operation', async () => {
  useModulesStore.setState({ pageViews: { A: page('A') } });
  const seen: number[] = [];
  vi.spyOn(modulesApi, 'patchPageMeta').mockImplementation(async (request) => {
    seen.push(request.expectedRevision);
    return { ...page('A'), revision: request.expectedRevision + 1, statusId: request.status?.op === 'set' ? request.status.statusId : null, tags: request.tags ? [...request.tags] : [] };
  });
  vi.spyOn(modulesApi, 'getRelevanceIndex').mockResolvedValue({ edges: [], unresolved: [] });
  await useModulesStore.getState().setPageStatus('A', { op: 'set', statusId: 'status-doing' });
  await useModulesStore.getState().setPageTags('A', ['kept']);
  expect(seen).toEqual([1, 2]);
});

it('unlistens native listeners if stop runs before listen resolves', async () => {
  const pending: Array<(unlisten: () => void) => void> = [];
  vi.mocked(listen).mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
  vi.spyOn(api, 'isTauriRuntime').mockReturnValue(true);
  const stop = useModulesStore.getState().subscribeNativeEvents();
  expect(listen).toHaveBeenCalledTimes(2);
  const unlistens = [vi.fn(), vi.fn()];
  stop();
  pending[0]?.(() => unlistens[0]?.());
  pending[1]?.(() => unlistens[1]?.());
  await vi.waitFor(() => expect(unlistens[0]).toHaveBeenCalledTimes(1));
  expect(unlistens[1]).toHaveBeenCalledTimes(1);
});

it('refreshes relevance from snake_case or camelCase page events and reloads catalog surfaces', async () => {
  const handlers = new Map<string, (event: { payload: unknown }) => void>();
  vi.mocked(listen).mockImplementation(async (event, handler) => {
    handlers.set(String(event), handler as (event: { payload: unknown }) => void);
    return () => undefined;
  });
  vi.spyOn(api, 'isTauriRuntime').mockReturnValue(true);
  const stop = useModulesStore.getState().subscribeNativeEvents();
  await vi.waitFor(() => expect(handlers.size).toBe(2));
  useModulesStore.setState({ pageViews: { A: page('A') }, pages: [] });
  const relevance = vi.spyOn(modulesApi, 'getRelevanceIndex').mockResolvedValue({ edges: [{ a: 'A', b: 'B', aLinksB: true, bLinksA: false, sharedTags: [], score: 1 }], unresolved: [] });
  vi.mocked(modulesApi.getPage).mockResolvedValue({ ...page('A'), revision: 4, markdown: 'Remote' });
  handlers.get('vellote://changed')?.({ payload: { page_id: 'A', revision: 4, operation_id: 'op-1' } });
  await vi.waitFor(() => expect(useModulesStore.getState().pageViews.A?.revision).toBe(4));
  await vi.waitFor(() => expect(relevance).toHaveBeenCalledTimes(1));
  expect(useModulesStore.getState().relevance.edges).toHaveLength(1);
  handlers.get('vellote://changed')?.({ payload: { pageId: 'A', revision: 4 } });
  await vi.waitFor(() => expect(relevance).toHaveBeenCalledTimes(2));
  expect(modulesApi.getPage).toHaveBeenCalledTimes(1);
  vi.spyOn(modulesApi, 'getStatusCatalog').mockResolvedValue({ schemaVersion: 1, revision: 2, statuses: [{ id: 'status-todo', name: '대기', color: 'stone' }], removed: [] });
  vi.spyOn(modulesApi, 'listPages').mockResolvedValue([{ pageId: 'A', title: 'A', revision: 3, updatedAt: '', tags: [], statusId: 'status-todo', taskDone: 0, taskTotal: 0 }]);
  vi.mocked(modulesApi.getPage).mockResolvedValue({ ...page('A'), revision: 3, markdown: 'Catalog' });
  const prune = vi.spyOn(useCanvasFilterStore.getState(), 'pruneStatuses');
  handlers.get('vellote://catalog-changed')?.({ payload: { revision: 2 } });
  await vi.waitFor(() => expect(useModulesStore.getState().pageViews.A?.markdown).toBe('Catalog'));
  expect(prune).toHaveBeenCalledWith(['status-todo']);
  expect(useModulesStore.getState().statusCatalog.revision).toBe(2);
  expect(useModulesStore.getState().pages[0]?.revision).toBe(3);
  stop();
});

it('isolates load failures and publishes core independently of relevance', async () => {
  vi.spyOn(modulesApi, 'listPages').mockRejectedValueOnce(new Error('core down'));
  await expect(useModulesStore.getState().load()).rejects.toThrow('pages: core down');
  expect(useModulesStore.getState().loadError).toBe('pages: core down');
  expect(useModulesStore.getState().pagesLoaded).toBe(true);
  vi.spyOn(modulesApi, 'listPages').mockResolvedValue([pageSummary(page('kept'))]);
  vi.spyOn(modulesApi, 'listTables').mockResolvedValue([]);
  vi.spyOn(modulesApi, 'getStatusCatalog').mockResolvedValue({ schemaVersion: 1, revision: 0, statuses: [], removed: [] });
  vi.spyOn(modulesApi, 'getRelevanceIndex').mockRejectedValueOnce(new Error('rel down'));
  await useModulesStore.getState().load();
  expect(useModulesStore.getState().pagesLoaded).toBe(true);
  expect(useModulesStore.getState().loadError).toBeNull();
  expect(useModulesStore.getState().pages.map((entry) => entry.pageId)).toEqual(['kept']);
  expect(useModulesStore.getState().pageViews.kept).toEqual(page('kept'));
  expect(useModulesStore.getState().relevance).toEqual({ edges: [], unresolved: [] });
});

it('keeps canonical task metadata while applying optimistic checked overrides', async () => {
  const source = { ...page('A'), markdown: '- [ ] local parser text', tasks: [{ index: 3, line: 12, depth: 4, text: 'canonical text', checked: false }] };
  useModulesStore.setState({ pageViews: { A: source } });
  let finish!: (view: PageView) => void;
  const commit = vi.spyOn(modulesApi, 'setPageTasks').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const toggling = useModulesStore.getState().togglePageTask('A', 3, 'canonical text', true);
  expect(useModulesStore.getState().pageViews.A?.tasks).toEqual([{ ...source.tasks[0], checked: true }]);
  await vi.waitFor(() => expect(commit).toHaveBeenCalled());
  finish({ ...source, revision: 2, tasks: [{ ...source.tasks[0]!, checked: true }] });
  await toggling;
});

it('shares one relevance promise per burst and runs a trailing rerun', async () => {
  vi.useFakeTimers();
  try {
    resetRelevanceCoordinatorForTests();
    let calls = 0;
    let release!: (value: { edges: []; unresolved: [] }) => void;
    vi.spyOn(modulesApi, 'getRelevanceIndex').mockImplementation(() => {
      calls += 1;
      if (calls === 1) return new Promise((resolve) => { release = resolve; });
      return Promise.resolve({ edges: [], unresolved: [] });
    });
    const first = useModulesStore.getState().refreshRelevance();
    const second = useModulesStore.getState().refreshRelevance();
    expect(second).toBe(first);
    const advance = vi.advanceTimersByTimeAsync(300);
    await advance;
    await vi.waitFor(() => expect(calls).toBe(1));
    const third = useModulesStore.getState().refreshRelevance();
    const fourth = useModulesStore.getState().refreshRelevance();
    expect(third).toBe(fourth);
    release({ edges: [], unresolved: [] });
    await first;
    await third;
    await fourth;
    expect(calls).toBe(2);
  } finally {
    vi.useRealTimers();
  }
});

it('drops stale relevance responses including load races', async () => {
  vi.useFakeTimers();
  try {
    resetRelevanceCoordinatorForTests();
    vi.spyOn(modulesApi, 'listPages').mockResolvedValue([]);
    vi.spyOn(modulesApi, 'listTables').mockResolvedValue([]);
    vi.spyOn(modulesApi, 'getStatusCatalog').mockResolvedValue({ schemaVersion: 1, revision: 0, statuses: [], removed: [] });
    let releaseSlow!: (value: { edges: { a: string; b: string; aLinksB: boolean; bLinksA: boolean; sharedTags: []; score: number }[]; unresolved: [] }) => void;
    const slow = new Promise((resolve) => { releaseSlow = resolve; });
    vi.spyOn(modulesApi, 'getRelevanceIndex').mockReturnValueOnce(slow as never).mockResolvedValueOnce({ edges: [], unresolved: [] });
    const loading = useModulesStore.getState().load();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    const refreshing = useModulesStore.getState().refreshRelevance();
    await vi.advanceTimersByTimeAsync(300);
    await refreshing;
    releaseSlow({ edges: [{ a: 's', b: 't', aLinksB: true, bLinksA: false, sharedTags: [], score: 1 }], unresolved: [] });
    await loading;
    expect(useModulesStore.getState().relevance).toEqual({ edges: [], unresolved: [] });
  } finally {
    vi.useRealTimers();
  }
});

it('reloads the catalog before rethrowing the original revisionConflict', async () => {
  useModulesStore.setState({ statusCatalog: { schemaVersion: 1, revision: 4, statuses: [], removed: [] } });
  const original = Object.assign(new Error('revision conflict'), { code: 'revisionConflict' });
  vi.spyOn(modulesApi, 'applyStatusCatalog').mockRejectedValue(original);
  vi.spyOn(modulesApi, 'getStatusCatalog').mockResolvedValue({ schemaVersion: 1, revision: 9, statuses: [], removed: [] });
  await expect(useModulesStore.getState().applyStatusOp({ op: 'add', name: 'n', color: 'stone' })).rejects.toBe(original);
  expect(useModulesStore.getState().statusCatalog.revision).toBe(9);
});

it('refreshes relevance after create, save, and restore', async () => {
  vi.useFakeTimers();
  try {
    resetRelevanceCoordinatorForTests();
    const relevance = vi.spyOn(modulesApi, 'getRelevanceIndex').mockResolvedValue({ edges: [], unresolved: [] });
    vi.spyOn(modulesApi, 'createPage').mockResolvedValue(page('N'));
    await useModulesStore.getState().createPage('N');
    await vi.advanceTimersByTimeAsync(300);
    expect(relevance).toHaveBeenCalledTimes(1);
    vi.spyOn(modulesApi, 'savePage').mockResolvedValue({ ...page('N'), markdown: 'x', revision: 2 });
    useModulesStore.setState({ pageViews: { N: page('N') }, pages: [] });
    await useModulesStore.getState().savePage('N', 'x', 1);
    await vi.advanceTimersByTimeAsync(300);
    expect(relevance).toHaveBeenCalledTimes(2);
    vi.spyOn(modulesApi, 'restorePage').mockResolvedValue({ ...page('N'), revision: 3 });
    await useModulesStore.getState().restorePage({ pageId: 'N', targetRevision: 1, expectedRevision: 2, operationId: 'op-r', createsNewRevision: true, overwritesHistory: false });
    await vi.advanceTimersByTimeAsync(300);
    expect(relevance).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it('clears only the failed batch while a newer same-task batch is already queued', async () => {
  const markdown = '- [ ] alpha\n- [ ] beta\n';
  const source = { ...page('A'), markdown, tasks: parseTasks(markdown) };
  useModulesStore.setState({ pageViews: { A: source } });
  vi.mocked(modulesApi.getPage).mockImplementation(async () => source);
  let rejectFirst!: (error: Error) => void;
  let resolveSecond!: (view: PageView) => void;
  let resolveReload!: (view: PageView) => void;
  vi.mocked(modulesApi.getPage).mockImplementation(() => new Promise((resolve) => { resolveReload = resolve; }));
  const commits = vi.spyOn(modulesApi, 'setPageTasks')
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce(() => new Promise((resolve) => { resolveSecond = resolve; }));
  const first = useModulesStore.getState().togglePageTask('A', 0, 'alpha', true);
  const failed = expect(first).rejects.toThrow('batch1 down');
  await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(1));
  const second = useModulesStore.getState().togglePageTask('A', 0, 'alpha', false);
  rejectFirst(new Error('batch1 down'));
  await vi.waitFor(() => expect(commits).toHaveBeenCalledTimes(2));
  const latest = { ...source, revision: 2 };
  resolveSecond(latest);
  await second;
  resolveReload?.(source);
  await failed;
  expect(useModulesStore.getState().pageViews.A?.revision).toBe(2);
  expect(useModulesStore.getState().pageViews.A?.tasks.map((task) => task.checked)).toEqual([false, false]);
  expect(applyRemotePageView({ ...source, revision: 9 })).toBe(false);
});

it('does not erase newer relevance when an older load request fails late', async () => {
  vi.useFakeTimers();
  try {
    vi.spyOn(modulesApi, 'listPages').mockResolvedValue([]);
    vi.spyOn(modulesApi, 'listTables').mockResolvedValue([]);
    vi.spyOn(modulesApi, 'getStatusCatalog').mockResolvedValue({ schemaVersion: 1, revision: 0, statuses: [], removed: [] });
    let rejectLoad!: (error: Error) => void;
    const latest = { edges: [{ a: 'A', b: 'B', aLinksB: true, bLinksA: false, sharedTags: [], score: 100 }], unresolved: [] };
    vi.spyOn(modulesApi, 'getRelevanceIndex')
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectLoad = reject; }))
      .mockResolvedValueOnce(latest);
    const loading = useModulesStore.getState().load();
    await vi.advanceTimersByTimeAsync(0);
    const refresh = useModulesStore.getState().refreshRelevance();
    await vi.advanceTimersByTimeAsync(250);
    await refresh;
    rejectLoad(new Error('old relevance failed'));
    await loading;
    expect(useModulesStore.getState().relevance).toEqual(latest);
  } finally {
    resetRelevanceCoordinatorForTests();
    vi.useRealTimers();
  }
});
