import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PageMetaPatchRequest, PageRestoreRequest, StatusCatalogOp, TaskSetRequest } from '../types';

vi.mock('@tauri-apps/api/core', async () => {
  const actual = await vi.importActual<typeof import('@tauri-apps/api/core')>('@tauri-apps/api/core');
  return { ...actual, invoke: vi.fn() };
});

type ModulesApiModule = typeof import('../../../lib/modules-api');

let api: ModulesApiModule;

async function loadApi(): Promise<ModulesApiModule> {
  vi.resetModules();
  return import('../../../lib/modules-api');
}

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.mocked(invoke).mockReset();
  api = await loadApi();
});

function taskRequest(pageId: string, expectedRevision: number, operationId: string, expectedText = 'alpha', checked = true): TaskSetRequest {
  return { pageId, expectedRevision, operationId, changes: [{ taskIndex: 0, expectedText, checked }] };
}

describe('status catalog preview', () => {
  it('starts from the default catalog and applies compare-and-swap edits', async () => {
    const initial = await api.modulesApi.getStatusCatalog();
    expect(initial).toMatchObject({ schemaVersion: 1, revision: 0, removed: [] });
    expect(initial.statuses.map((status) => [status.id, status.name, status.color])).toEqual([
      ['status-todo', '대기', 'stone'],
      ['status-doing', '진행중', 'sky'],
      ['status-done', '완료', 'sage'],
    ]);

    const added = await api.modulesApi.applyStatusCatalog(0, { op: 'add', name: '  검토  ', color: 'warm' });
    expect(added.revision).toBe(1);
    expect(added.statuses[3]).toMatchObject({ name: '검토', color: 'warm' });
    expect(added.statuses[3]?.id.startsWith('status-')).toBe(true);
    const id = added.statuses[3]?.id ?? '';

    const renamed = await api.modulesApi.applyStatusCatalog(1, { op: 'rename', id, name: 'Review' });
    expect(renamed.statuses.find((status) => status.id === id)?.name).toBe('Review');
    const recolored = await api.modulesApi.applyStatusCatalog(2, { op: 'recolor', id, color: 'rose' });
    expect(recolored.statuses.find((status) => status.id === id)?.color).toBe('rose');
    const reordered = await api.modulesApi.applyStatusCatalog(3, { op: 'reorder', ids: [id, 'status-todo', 'status-doing', 'status-done'] });
    expect(reordered.statuses.map((status) => status.id)).toEqual([id, 'status-todo', 'status-doing', 'status-done']);

    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'remove', id })).rejects.toMatchObject({
      code: 'revisionConflict',
      message: 'revision conflict: expected 1, actual 4',
    });
    expect((await api.modulesApi.getStatusCatalog()).revision).toBe(4);

    const removed = await api.modulesApi.applyStatusCatalog(4, { op: 'remove', id });
    expect(removed.statuses.some((status) => status.id === id)).toBe(false);
    expect(removed.removed.at(-1)?.id).toBe(id);
    const restored = await api.modulesApi.applyStatusCatalog(5, { op: 'restore', id });
    expect(restored.statuses.at(-1)).toMatchObject({ id, name: 'Review', color: 'rose' });
    expect(restored.removed.some((status) => status.id === id)).toBe(false);
  });

  it('rejects invalid names, colors, duplicates, reorder, and caps', async () => {
    await expect(api.modulesApi.applyStatusCatalog(0, { op: 'add', name: '   ', color: 'stone' })).rejects.toMatchObject({ code: 'invalidName' });
    await expect(api.modulesApi.applyStatusCatalog(0, { op: 'rename', id: 'status-todo', name: '가'.repeat(25) })).rejects.toMatchObject({ code: 'invalidName' });
    const unicode = await api.modulesApi.applyStatusCatalog(0, { op: 'add', name: '가'.repeat(24), color: 'paper' });
    expect(unicode.statuses.at(-1)?.name).toHaveLength(24);
    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'add', name: '가'.repeat(24).toUpperCase(), color: 'sage' })).rejects.toMatchObject({ code: 'duplicateName' });
    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'add', name: 'review', color: 'blue' } as unknown as StatusCatalogOp)).rejects.toMatchObject({ code: 'invalidColor', message: 'invalid status color: blue' });
    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'reorder', ids: ['status-todo', 'status-todo', 'status-doing'] })).rejects.toMatchObject({ code: 'invalidReorder' });
    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'restore', id: 'status-todo' })).rejects.toMatchObject({ code: 'notFound' });
    await expect(api.modulesApi.applyStatusCatalog(1, { op: 'restore', id: 'missing' })).rejects.toMatchObject({ code: 'notFound' });
    expect((await api.modulesApi.getStatusCatalog()).revision).toBe(1);

    let revision = 1;
    for (let index = unicode.statuses.length; index < 32; index += 1) {
      revision += 1;
      await api.modulesApi.applyStatusCatalog(revision - 1, { op: 'add', name: `상태${index}`, color: 'lavender' });
    }
    await expect(api.modulesApi.applyStatusCatalog(revision, { op: 'add', name: '하나더', color: 'warm' })).rejects.toMatchObject({ code: 'limitExceeded' });
    const full = await api.modulesApi.getStatusCatalog();
    expect(full.statuses).toHaveLength(32);
    const retired = full.statuses[0]?.id ?? '';
    const opened = await api.modulesApi.applyStatusCatalog(revision, { op: 'remove', id: retired });
    const refilled = await api.modulesApi.applyStatusCatalog(opened.revision, { op: 'add', name: '채움', color: 'warm' });
    expect(refilled.statuses).toHaveLength(32);
    await expect(api.modulesApi.applyStatusCatalog(refilled.revision, { op: 'restore', id: retired })).rejects.toMatchObject({ code: 'limitExceeded' });

    let cursor = refilled.revision;
    const removedIds = [retired];
    for (const status of refilled.statuses) {
      cursor += 1;
      await api.modulesApi.applyStatusCatalog(cursor - 1, { op: 'remove', id: status.id });
      removedIds.push(status.id);
    }
    const empty = await api.modulesApi.getStatusCatalog();
    expect(empty.statuses).toHaveLength(0);
    expect(empty.removed).toHaveLength(32);
    const added = await api.modulesApi.applyStatusCatalog(empty.revision, { op: 'add', name: '새상태', color: 'sky' });
    const newest = added.statuses[0]?.id ?? '';
    const capped = await api.modulesApi.applyStatusCatalog(added.revision, { op: 'remove', id: newest });
    expect(capped.removed).toHaveLength(32);
    expect(capped.removed.some((status) => status.id === removedIds[0])).toBe(false);
    expect(capped.removed.at(-1)?.id).toBe(newest);
  });

  it('falls unknown stored colors back to stone without writing', async () => {
    const bucket = new Map<string, string>([[
      'branchspace.modules.v1',
      JSON.stringify({ pages: [], tables: [], catalog: { schemaVersion: 1, revision: 3, statuses: [{ id: 'status-todo', name: '대기', color: 'nope' }], removed: [{ id: 'status-old', name: '옛', color: 'nope' }] } }),
    ]]);
    let writes = 0;
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => bucket.get(key) ?? null,
      setItem: (key: string, value: string) => { writes += 1; bucket.set(key, value); },
      removeItem: (key: string) => bucket.delete(key),
      clear: () => bucket.clear(),
    });
    const fresh = await loadApi();
    const catalog = await fresh.modulesApi.getStatusCatalog();
    expect(catalog.revision).toBe(3);
    expect(catalog.statuses[0]?.color).toBe('stone');
    expect(catalog.removed[0]?.color).toBe('stone');
    expect(writes).toBe(0);
  });
});

describe('page tasks, meta, and restore', () => {
  it('checks task idempotency before revision and keeps anchors, history, and counts', async () => {
    const created = await api.modulesApi.createPage('Tasks', '- [ ] alpha\n- [x] beta\n');
    const request = taskRequest(created.pageId, 1, 'op-task');
    const first = await api.modulesApi.setPageTasks(request);
    expect(first.revision).toBe(2);
    expect(first.tasks.map((task) => task.checked)).toEqual([true, true]);
    expect(first.history).toHaveLength(1);
    const replay = await api.modulesApi.setPageTasks(request);
    expect(replay.revision).toBe(2);
    expect(replay.history).toHaveLength(1);
    await expect(api.modulesApi.setPageTasks({ ...request, expectedRevision: 9, changes: [{ taskIndex: 0, expectedText: 'other', checked: false }] })).rejects.toMatchObject({ code: 'idempotencyConflict' });
    await expect(api.modulesApi.setPageTasks(taskRequest(created.pageId, 1, 'op-stale'))).rejects.toMatchObject({ code: 'revisionConflict' });
    await expect(api.modulesApi.setPageTasks(taskRequest(created.pageId, 2, 'op-bad', 'nope', false))).rejects.toMatchObject({ code: 'taskAnchorMismatch' });
    await expect(api.modulesApi.setPageTasks({ pageId: created.pageId, expectedRevision: 2, operationId: 'op-empty', changes: [] })).rejects.toMatchObject({ code: 'invalidTaskBatch' });
    expect((await api.modulesApi.getPage(created.pageId)).revision).toBe(2);
    const listed = await api.modulesApi.listPages();
    expect(listed[0]).toMatchObject({ pageId: created.pageId, taskDone: 2, taskTotal: 2, statusId: null, tags: [] });
  });

  it('normalizes meta, resolves inactive status only on read, and restores raw workflow status', async () => {
    const created = await api.modulesApi.createPage('Status', 'one');
    const patch: PageMetaPatchRequest = {
      pageId: created.pageId,
      expectedRevision: 1,
      operationId: 'op-meta',
      status: { op: 'set', statusId: ' status-doing ' },
      tags: [' #Alpha ', 'alpha', 'Beta  One'],
    };
    const patched = await api.modulesApi.patchPageMeta(patch);
    expect(patched.revision).toBe(2);
    expect(patched.statusId).toBe('status-doing');
    expect(patched.tags).toEqual(['Alpha', 'Beta One']);
    expect(patched.history).toHaveLength(1);
    expect((await api.modulesApi.patchPageMeta(patch)).revision).toBe(2);
    const saved = await api.modulesApi.savePage({ pageId: created.pageId, expectedRevision: 2, operationId: 'op-save', title: null, markdown: 'two', author: null, tags: null });
    expect(saved.markdown).toBe('two');
    expect(saved.statusId).toBe('status-doing');

    await expect(api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 3, operationId: 'op-unknown', status: { op: 'set', statusId: 'status-missing' }, tags: ['ok'] })).rejects.toMatchObject({ code: 'unknownStatus' });
    await expect(api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 3, operationId: 'op-tag', status: { op: 'set', statusId: 'status-todo' }, tags: ['has,comma'] })).rejects.toMatchObject({ code: 'invalidTag' });
    expect((await api.modulesApi.getPage(created.pageId)).revision).toBe(3);

    await api.modulesApi.applyStatusCatalog(0, { op: 'remove', id: 'status-doing' });
    expect((await api.modulesApi.getPage(created.pageId)).statusId).toBeNull();
    expect((await api.modulesApi.listPages())[0]?.statusId).toBeNull();
    const restored = await api.modulesApi.restorePage({ pageId: created.pageId, targetRevision: 1, expectedRevision: 3, operationId: 'op-restore', createsNewRevision: true, overwritesHistory: false });
    expect(restored.markdown).toBe('one');
    expect(restored.revision).toBe(4);
    expect(restored.statusId).toBeNull();
    expect(restored.tags).toEqual([]);
    await api.modulesApi.applyStatusCatalog(1, { op: 'restore', id: 'status-doing' });
    const after = await api.modulesApi.getPage(created.pageId);
    expect(after.markdown).toBe('one');
    expect(after.statusId).toBe('status-doing');
    const cleared = await api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 4, operationId: 'op-clear', status: { op: 'clear' } });
    expect(cleared.statusId).toBeNull();
    expect(cleared.tags).toEqual([]);
  });

  it('builds relevance from every preview page', async () => {
    const left = await api.modulesApi.createPage('Left', 'See [[Right]]');
    await api.modulesApi.createPage('Right', 'See [[Left]]');
    await api.modulesApi.patchPageMeta({ pageId: left.pageId, expectedRevision: 1, operationId: 'op-rel', tags: ['shared'] });
    const right = (await api.modulesApi.listPages()).find((page) => page.title === 'Right');
    await api.modulesApi.patchPageMeta({ pageId: right?.pageId ?? '', expectedRevision: 1, operationId: 'op-rel-right', tags: ['shared'] });
    const index = await api.modulesApi.getRelevanceIndex();
    expect(index.edges.some((edge) => edge.score >= 100)).toBe(true);
  });

  it('retains the latest 50 history entries and replays only the latest 200 receipts', async () => {
    const created = await api.modulesApi.createPage('Cap', '- [ ] alpha\n');
    for (let index = 0; index < 201; index += 1) {
      await api.modulesApi.setPageTasks(taskRequest(created.pageId, index + 1, `op-${index}`, 'alpha', index % 2 === 0));
    }
    const capped = await api.modulesApi.getPage(created.pageId);
    expect(capped.revision).toBe(202);
    expect(capped.history).toHaveLength(50);
    expect(capped.history[0]?.operationId).toBe('op-151');
    expect(capped.history.at(-1)?.operationId).toBe('op-200');
    const replayed = await api.modulesApi.setPageTasks(taskRequest(created.pageId, 201, 'op-200', 'alpha', true));
    expect(replayed.revision).toBe(202);
    expect(replayed.history).toHaveLength(50);
    await expect(api.modulesApi.setPageTasks(taskRequest(created.pageId, 1, 'op-0', 'alpha', true))).rejects.toMatchObject({ code: 'revisionConflict' });
    expect((await api.modulesApi.getPage(created.pageId)).revision).toBe(202);

    const saved = await api.modulesApi.savePage({ pageId: created.pageId, expectedRevision: 202, operationId: 'op-save-cap', title: null, markdown: 'kept', author: null, tags: null });
    expect(saved.history).toHaveLength(50);
    expect(saved.history.at(-1)?.operationId).toBe('op-save-cap');
    expect(saved.history.some((entry) => entry.operationId === 'op-151')).toBe(false);
    const target = saved.history[0]?.revision ?? 0;
    const restored = await api.modulesApi.restorePage({ pageId: created.pageId, targetRevision: target, expectedRevision: 203, operationId: 'op-restore-cap', createsNewRevision: true, overwritesHistory: false });
    expect(restored.history).toHaveLength(50);
    expect(restored.history.at(-1)?.operationId).toBe('op-restore-cap');
  });

  it('reports save and restore conflicts as revisionConflict', async () => {
    const created = await api.modulesApi.createPage('Conflict', 'body');
    const save = { pageId: created.pageId, expectedRevision: 0, operationId: 'op-save-conflict', title: null, markdown: 'next', author: null, tags: null };
    await expect(api.modulesApi.savePage(save)).rejects.toBeInstanceOf(api.ModuleApiError);
    await expect(api.modulesApi.savePage(save)).rejects.toMatchObject({ code: 'revisionConflict', message: 'revision conflict: expected 0, actual 1' });
    const restore: PageRestoreRequest = { pageId: created.pageId, targetRevision: 1, expectedRevision: 9, operationId: 'op-restore-conflict', createsNewRevision: true, overwritesHistory: false };
    await expect(api.modulesApi.restorePage(restore)).rejects.toMatchObject({ code: 'revisionConflict', message: 'revision conflict: expected 9, actual 1' });
    expect((await api.modulesApi.getPage(created.pageId)).revision).toBe(1);
  });

  it('rejects unsafe task and meta operation ids before replay', async () => {
    const created = await api.modulesApi.createPage('Ops', '- [ ] alpha\n');
    const rejected = ['', 'a/b', 'a\\b', 'line\n', 'nul\u0000', 'del\u007f', '가'.repeat(67), 'x'.repeat(201)];
    for (const operationId of rejected) {
      await expect(api.modulesApi.setPageTasks({ pageId: created.pageId, expectedRevision: 9, operationId, changes: [] })).rejects.toMatchObject({ code: 'invalidId' });
      await expect(api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 9, operationId, status: { op: 'set', statusId: 'missing' } })).rejects.toMatchObject({ code: 'invalidId' });
    }
    expect((await api.modulesApi.getPage(created.pageId)).revision).toBe(1);
    const boundary = '가'.repeat(66);
    const accepted = await api.modulesApi.setPageTasks(taskRequest(created.pageId, 1, boundary));
    expect(accepted.revision).toBe(2);
    expect((await api.modulesApi.setPageTasks(taskRequest(created.pageId, 1, boundary))).revision).toBe(2);
    const exact = 'x'.repeat(200);
    const patched = await api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 2, operationId: exact, tags: ['ok'] });
    expect(patched.revision).toBe(3);
    expect((await api.modulesApi.patchPageMeta({ pageId: created.pageId, expectedRevision: 2, operationId: exact, tags: ['ok'] })).revision).toBe(3);
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
    vi.mocked(invoke).mockResolvedValue({ page_id: 'should-not' });
    await expect(api.modulesApi.setPageTasks(taskRequest('page-1', 1, 'bad/id'))).rejects.toMatchObject({ code: 'invalidId' });
    await expect(api.modulesApi.patchPageMeta({ pageId: 'page-1', expectedRevision: 1, operationId: 'bad\\id', tags: ['ok'] })).rejects.toMatchObject({ code: 'invalidId' });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('native command payload and error code', () => {
  it('invokes snake_case payloads, refetches, and preserves native code/message', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
    const fresh = await loadApi();
    const seen: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      seen.push([command, args]);
      if (command === 'vellote_page_set_tasks') return { page_id: 'page-1' };
      if (command === 'vellote_page_patch_meta') return { page_id: 'page-1' };
      if (command === 'vellote_page_get') {
        return {
          page_id: 'page-1', title: 'Native', markdown: '- [x] alpha', revision: 4, author: null,
          tags: ['Alpha'], status_id: 'status-doing', tasks: [{ index: 0, line: 1, depth: 0, checked: true, text: 'alpha' }],
          created_at: 't', updated_at: 't', content_sha256: 'abc', provenance: null, history: [],
        };
      }
      if (command === 'vellote_status_catalog_get') return { schema_version: 1, revision: 2, statuses: [], removed: [] };
      if (command === 'vellote_status_catalog_apply') return { schema_version: 1, revision: 3, statuses: [{ id: 'status-todo', name: 'Hold', color: 'stone' }], removed: [] };
      if (command === 'vellote_relevance_index') return { edges: [{ a: 'a', b: 'b', a_links_b: true, b_links_a: false, shared_tags: ['Alpha'], score: 110 }], unresolved: [] };
      throw { code: 'notFound', message: 'missing command' };
    });
    const request = taskRequest('page-1', 3, 'op-native');
    const page = await fresh.modulesApi.setPageTasks(request);
    expect(page).toMatchObject({ pageId: 'page-1', statusId: 'status-doing', revision: 4 });
    expect(seen).toContainEqual(['vellote_page_set_tasks', {
      request: { page_id: 'page-1', expected_revision: 3, operation_id: 'op-native', changes: [{ task_index: 0, expected_text: 'alpha', checked: true }] },
    }]);
    expect(seen).toContainEqual(['vellote_page_get', { pageId: 'page-1' }]);
    const op: StatusCatalogOp = { op: 'rename', id: 'status-todo', name: 'Hold' };
    const catalog = await fresh.modulesApi.applyStatusCatalog(2, op);
    expect(catalog.schemaVersion).toBe(1);
    expect(seen).toContainEqual(['vellote_status_catalog_apply', { expectedRevision: 2, op: { op: 'rename', id: 'status-todo', name: 'Hold' } }]);
    const marker = seen.length;
    const relevance = await fresh.modulesApi.getRelevanceIndex();
    expect(seen.slice(marker)).toEqual([['vellote_relevance_index', {}]]);
    expect(relevance.edges[0]).toMatchObject({ aLinksB: true, sharedTags: ['Alpha'], score: 110 });
    vi.mocked(invoke).mockRejectedValue({ code: 'unknownStatus', message: 'unknown status: missing' });
    await expect(fresh.modulesApi.patchPageMeta({ pageId: 'page-1', expectedRevision: 4, operationId: 'op-fail', status: { op: 'set', statusId: 'missing' } })).rejects.toBeInstanceOf(fresh.ModuleApiError);
    await expect(fresh.modulesApi.getStatusCatalog()).rejects.toMatchObject({ code: 'unknownStatus', message: 'unknown status: missing' });
    vi.mocked(invoke).mockRejectedValue({ message: 'disk full' });
    await expect(fresh.modulesApi.getStatusCatalog()).rejects.toThrow('disk full');
    await expect(fresh.modulesApi.getStatusCatalog()).rejects.not.toBeInstanceOf(fresh.ModuleApiError);
  });

  it('passes complete native snake_case relevance through without page list/get', async () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
    const fresh = await loadApi();
    const seen: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      seen.push([command, args]);
      if (command === 'vellote_relevance_index') {
        return {
          edges: [{ a: 'a', b: 'b', a_links_b: true, b_links_a: false, shared_tags: ['Alpha'], score: 110 }],
          unresolved: [{ source_page_id: 'a', raw: '[[Gone]]', reason: 'missing', candidates: [] }],
        };
      }
      throw { code: 'notFound', message: command };
    });
    const index = await fresh.modulesApi.getRelevanceIndex();
    expect(seen).toEqual([['vellote_relevance_index', {}]]);
    expect(index).toEqual({
      edges: [{ a: 'a', b: 'b', aLinksB: true, bLinksA: false, sharedTags: ['Alpha'], score: 110 }],
      unresolved: [{ sourcePageId: 'a', raw: '[[Gone]]', reason: 'missing', candidates: [] }],
    });
  });
});
