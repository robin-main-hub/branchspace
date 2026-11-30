import { moduleId, modulesApi } from '../../lib/modules-api';
import { reportModuleError, useModulesStore, pageSummary } from '../../store/modules-store';
import { applyTaskChanges } from './links';
import { PageMutationQueue, type TaskToggleRunner } from './page-queue';
import type { PageMetaPatchRequest, PageView, StatusPatch, TaskChange } from './types';

type PendingTask = { id: number; change: TaskChange };
type StatusEntry = { patch: StatusPatch; token: number };
type TagsEntry = { patch: readonly string[]; token: number };
type MetaOverlay = { status?: StatusEntry; tags?: TagsEntry };

const handledErrors = new WeakSet<object>();
const draftSaveConflict = Symbol('draftSaveConflict');
const confirmedPages = new Map<string, PageView>();
const pendingTasks = new Map<string, PendingTask[]>();
const metaOverlays = new Map<string, MetaOverlay>();
const inflightTaskIds = new Map<string, Set<number>>();
let pendingId = 0;
let metaToken = 0;

export const pageMutationQueue = new PageMutationQueue();

function markHandled(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  if (handledErrors.has(error)) return true;
  handledErrors.add(error);
  return false;
}

function wrapDraftSaveConflict(error: unknown): Error {
  return Object.assign(new Error('draftSaveConflict'), { [draftSaveConflict]: error });
}

function unwrapDraftSaveConflict(error: unknown): unknown {
  if (typeof error !== 'object' || error === null || !(draftSaveConflict in error)) return null;
  return (error as { [draftSaveConflict]: unknown })[draftSaveConflict];
}

export function resetPageActionsForTests(): void {
  pageMutationQueue.clear();
  confirmedPages.clear();
  pendingTasks.clear();
  metaOverlays.clear();
  inflightTaskIds.clear();
  pendingId = 0;
  metaToken = 0;
}

function requirePage(pageId: string): PageView {
  const view = useModulesStore.getState().pageViews[pageId];
  if (!view) throw new Error('문서를 찾을 수 없습니다.');
  return view;
}

function pendingCount(pageId: string): number {
  return pendingTasks.get(pageId)?.length ?? 0;
}

function hasPending(pageId: string): boolean {
  return pendingCount(pageId) > 0 || metaOverlays.has(pageId) || inflightTaskIds.has(pageId);
}

function releaseIfIdle(pageId: string): void {
  if (hasPending(pageId)) return;
  pendingTasks.delete(pageId);
  inflightTaskIds.delete(pageId);
  metaOverlays.delete(pageId);
  confirmedPages.delete(pageId);
}

function ensureConfirmed(pageId: string): PageView {
  const cached = confirmedPages.get(pageId);
  if (cached && hasPending(pageId)) return cached;
  const view = requirePage(pageId);
  confirmedPages.set(pageId, view);
  return view;
}

function coalesce(changes: readonly TaskChange[]): TaskChange[] {
  const byIndex = new Map<number, TaskChange>();
  for (const change of changes) byIndex.set(change.taskIndex, change);
  return [...byIndex.entries()].sort((left, right) => left[0] - right[0]).map(([, change]) => change);
}

function withTaskChanges(markdown: string, changes: readonly TaskChange[]): string {
  const next = coalesce(changes);
  if (next.length === 0) return markdown;
  try {
    return applyTaskChanges(markdown, next);
  } catch {
    return markdown;
  }
}

function overlayStatusId(base: string | null, overlay: MetaOverlay | undefined): string | null {
  if (!overlay?.status) return base;
  return overlay.status.patch.op === 'clear' ? null : overlay.status.patch.statusId;
}

function failTaskBatch(pageId: string, changes: readonly TaskChange[]): void {
  const pending = pendingTasks.get(pageId) ?? [];
  const failed = new Set<number>();
  for (const change of changes) {
    const match = pending.find((item) => item.change === change);
    if (match) failed.add(match.id);
  }
  dropPending(pageId, failed);
  inflightTaskIds.delete(pageId);
  publish(pageId);
}

function publish(pageId: string): void {
  const base = confirmedPages.get(pageId);
  if (!base) return;
  const pending = (pendingTasks.get(pageId) ?? []).map((item) => item.change);
  const markdown = withTaskChanges(base.markdown, pending);
  const overlay = metaOverlays.get(pageId);
  const overrides = new Map<number, boolean>();
  for (const change of coalesce(pending)) overrides.set(change.taskIndex, change.checked);
  const tasks = (base.tasks ?? []).map((task) =>
    overrides.has(task.index) ? { ...task, checked: overrides.get(task.index) ?? task.checked } : task,
  );
  const view: PageView = {
    ...base,
    markdown,
    tasks,
    statusId: overlayStatusId(base.statusId, overlay),
    tags: overlay?.tags ? [...overlay.tags.patch] : [...base.tags],
  };
  const state = useModulesStore.getState();
  useModulesStore.setState({
    pageViews: { ...state.pageViews, [pageId]: view },
    pages: state.pages.some((entry) => entry.pageId === pageId)
      ? state.pages.map((entry) => (entry.pageId === pageId ? pageSummary(view) : entry))
      : [...state.pages, pageSummary(view)],
  });
  releaseIfIdle(pageId);
}

function dropPending(pageId: string, ids: ReadonlySet<number>): void {
  if (ids.size === 0) return;
  const remaining = (pendingTasks.get(pageId) ?? []).filter((item) => !ids.has(item.id));
  if (remaining.length === 0) pendingTasks.delete(pageId);
  else pendingTasks.set(pageId, remaining);
}

function idsFor(pageId: string, changes: readonly TaskChange[]): Set<number> {
  const pending = pendingTasks.get(pageId) ?? [];
  const ids = new Set<number>();
  for (const change of changes) {
    const matchAt = pending.findIndex((item) => item.change === change);
    const matched = matchAt < 0 ? undefined : pending[matchAt];
    if (!matched) continue;
    for (const item of pending) {
      if (item.change.taskIndex === change.taskIndex && item.id <= matched.id) ids.add(item.id);
    }
  }
  return ids;
}

async function restoreConfirmed(pageId: string, dropIds: ReadonlySet<number>): Promise<void> {
  dropPending(pageId, dropIds);
  if (dropIds.size > 0) inflightTaskIds.delete(pageId);
  try {
    confirmedPages.set(pageId, await modulesApi.getPage(pageId));
  } catch {
    if (!confirmedPages.has(pageId)) return;
  }
  publish(pageId);
}

function draftOf(pageId: string): { title: string; markdown: string } | undefined {
  return useModulesStore.getState().pageDrafts[pageId];
}

function draftDiverges(pageId: string, view: PageView): boolean {
  const draft = draftOf(pageId);
  return draft !== undefined && (draft.title !== view.title || draft.markdown !== view.markdown);
}

function advanceUnchangedDraft(pageId: string, before: PageView, view: PageView): void {
  if (before.title !== view.title || before.markdown !== view.markdown) return;
  useModulesStore.setState((state) => {
    const draft = state.pageDrafts[pageId];
    const base = state.pageDraftRevisions[pageId];
    if (!draft || base === undefined || base < before.revision || base >= view.revision) return state;
    return { pageDraftRevisions: { ...state.pageDraftRevisions, [pageId]: view.revision } };
  });
}

function withoutDraft(state: { pageDrafts: Record<string, { title: string; markdown: string }>; pageDraftRevisions: Record<string, number> }, pageId: string): { pageDrafts: Record<string, { title: string; markdown: string }>; pageDraftRevisions: Record<string, number> } {
  const pageDrafts = { ...state.pageDrafts };
  const pageDraftRevisions = { ...state.pageDraftRevisions };
  delete pageDrafts[pageId];
  delete pageDraftRevisions[pageId];
  return { pageDrafts, pageDraftRevisions };
}

function syncDraftAfterTasks(view: PageView, changes: readonly TaskChange[], baseline: PageView): void {
  useModulesStore.setState((state) => {
    const latest = state.pageDrafts[view.pageId];
    if (!latest) return state;
    if (latest.title === baseline.title && latest.markdown === baseline.markdown) return withoutDraft(state, view.pageId);
    let markdown: string;
    try {
      markdown = applyTaskChanges(latest.markdown, changes);
    } catch {
      return state;
    }
    if (latest.title === view.title && markdown === view.markdown) return withoutDraft(state, view.pageId);
    return {
      pageDrafts: { ...state.pageDrafts, [view.pageId]: { title: latest.title, markdown } },
      pageDraftRevisions: { ...state.pageDraftRevisions, [view.pageId]: view.revision },
    };
  });
}

function runnerFor(pageId: string): TaskToggleRunner {
  return {
    onBatchFail: (changes) => failTaskBatch(pageId, changes),
    commit: (changes) => commitTasks(pageId, changes),
    reload: async () => {
      const fresh = await modulesApi.getPage(pageId);
      confirmedPages.set(pageId, fresh);
      publish(pageId);
      return fresh;
    },
  };
}

async function commitTasks(pageId: string, changes: readonly TaskChange[]): Promise<PageView> {
  if (!inflightTaskIds.has(pageId)) inflightTaskIds.set(pageId, idsFor(pageId, changes));
  const baseline = confirmedPages.get(pageId) ?? requirePage(pageId);
  if (draftDiverges(pageId, baseline)) {
    const state = useModulesStore.getState();
    const draft = state.pageDrafts[pageId];
    let saved: PageView;
    try {
      saved = await state.savePage(
        pageId,
        draft?.markdown ?? baseline.markdown,
        state.pageDraftRevisions[pageId] ?? baseline.revision,
        draft?.title ?? baseline.title,
      );
    } catch (error) {
      throw wrapDraftSaveConflict(error);
    }
    confirmedPages.set(pageId, saved);
    publish(pageId);
  }
  const expected = confirmedPages.get(pageId) ?? baseline;
  const view = await modulesApi.setPageTasks({
    pageId,
    expectedRevision: expected.revision,
    operationId: moduleId(),
    changes,
  });
  confirmedPages.set(pageId, view);
  dropPending(pageId, inflightTaskIds.get(pageId) ?? new Set());
  inflightTaskIds.delete(pageId);
  publish(pageId);
  syncDraftAfterTasks(view, changes, expected);
  releaseIfIdle(pageId);
  void useModulesStore.getState().refreshRelevance().catch(reportModuleError);
  return view;
}

export function applyRemotePageView(page: PageView): boolean {
  if (!hasPending(page.pageId)) {
    confirmedPages.delete(page.pageId);
    return false;
  }
  const cached = confirmedPages.get(page.pageId);
  if (cached && cached.revision > page.revision) return true;
  confirmedPages.set(page.pageId, page);
  publish(page.pageId);
  return true;
}

export async function togglePageTask(pageId: string, taskIndex: number, expectedText: string, checked: boolean): Promise<void> {
  ensureConfirmed(pageId);
  const change: TaskChange = { taskIndex, expectedText, checked };
  const pending = pendingTasks.get(pageId) ?? [];
  pendingTasks.set(pageId, [...pending, { id: ++pendingId, change }]);
  publish(pageId);
  try {
    await pageMutationQueue.enqueueTaskToggle(pageId, change, runnerFor(pageId));
  } catch (error) {
    const surfaced = unwrapDraftSaveConflict(error) ?? error;
    if (!markHandled(surfaced)) {
      try {
        const fresh = await modulesApi.getPage(pageId);
        const current = confirmedPages.get(pageId) ?? useModulesStore.getState().pageViews[pageId];
        if (!current || fresh.revision >= current.revision) confirmedPages.set(pageId, fresh);
      } catch {
        /* Keep the last confirmed view when the refresh fails. */
      }
      publish(pageId);
      reportModuleError(surfaced);
    }
    throw surfaced;
  }
}

function clearMatched(pageId: string, sent: MetaOverlay): void {
  const latest = metaOverlays.get(pageId);
  if (!latest) return;
  if (sent.status && latest.status?.token === sent.status.token) delete latest.status;
  if (sent.tags && latest.tags?.token === sent.tags.token) delete latest.tags;
  if (!latest.status && !latest.tags) metaOverlays.delete(pageId);
}

async function commitMeta(pageId: string, sent: MetaOverlay, refreshTags: boolean): Promise<void> {
  const before = confirmedPages.get(pageId) ?? requirePage(pageId);
  const request: PageMetaPatchRequest = {
    pageId,
    expectedRevision: before.revision,
    operationId: moduleId(),
    ...(sent.status ? { status: sent.status.patch } : {}),
    ...(sent.tags ? { tags: sent.tags.patch } : {}),
  };
  try {
    const view = await modulesApi.patchPageMeta(request);
    confirmedPages.set(pageId, view);
    clearMatched(pageId, sent);
    publish(pageId);
    advanceUnchangedDraft(pageId, before, view);
    releaseIfIdle(pageId);
    if (refreshTags) {
      try {
        await useModulesStore.getState().refreshRelevance();
      } catch (error) {
        reportModuleError(error);
      }
    }
  } catch (error) {
    clearMatched(pageId, sent);
    await restoreConfirmed(pageId, new Set());
    if (!markHandled(error)) reportModuleError(error);
    throw error;
  }
}

function copyStatus(patch: StatusPatch): StatusPatch {
  return patch.op === 'clear' ? { op: 'clear' } : { op: 'set', statusId: patch.statusId };
}

function queueMeta(pageId: string, patch: { status?: StatusPatch; tags?: readonly string[] }, refreshTags: boolean): Promise<void> {
  ensureConfirmed(pageId);
  const overlay: MetaOverlay = { ...(metaOverlays.get(pageId) ?? {}) };
  const captured: MetaOverlay = {};
  if (patch.status) {
    const token = ++metaToken;
    overlay.status = { patch: copyStatus(patch.status), token };
    captured.status = { patch: copyStatus(patch.status), token };
  }
  if (patch.tags) {
    const token = ++metaToken;
    overlay.tags = { patch: [...patch.tags], token };
    captured.tags = { patch: [...patch.tags], token };
  }
  metaOverlays.set(pageId, overlay);
  publish(pageId);
  return pageMutationQueue.enqueue(pageId, () => commitMeta(pageId, captured, refreshTags));
}

export function setPageStatus(pageId: string, status: StatusPatch): Promise<void> {
  return queueMeta(pageId, { status }, false);
}

export function setPageTags(pageId: string, tags: readonly string[]): Promise<void> {
  return queueMeta(pageId, { tags }, true);
}
