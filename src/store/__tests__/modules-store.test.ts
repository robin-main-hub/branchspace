import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { modulesApi } from '../../lib/modules-api';
import type { PageView } from '../../modules/vellote/types';
import { useModulesStore } from '../modules-store';
import { queueScopeKey } from '../../modules/chat/queue/pending-queue';

function page(pageId: string): PageView {
  return { pageId, title: pageId, markdown: 'Saved', revision: 1, author: null, tags: [], createdAt: '', updatedAt: '', contentSha256: '', provenance: null, history: [] };
}
beforeEach(() => {
  useModulesStore.setState({ pageDrafts: {}, pageDraftRevisions: {}, pageViews: {}, pages: [], activePageId: null });
  vi.spyOn(modulesApi, 'getPage').mockImplementation(async (id) => page(id));
});
afterEach(() => vi.restoreAllMocks());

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
