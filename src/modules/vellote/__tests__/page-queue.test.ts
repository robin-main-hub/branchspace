import { expect, it, vi } from 'vitest';
import type { PageView, TaskChange, TaskItem } from '../types';
import { PageMutationQueue } from '../page-queue';

function task(index: number, text: string): TaskItem {
  return { index, line: index + 1, depth: 0, checked: false, text };
}

function view(revision: number, tasks: readonly TaskItem[]): PageView {
  return {
    pageId: 'page',
    title: 'Page',
    markdown: '',
    revision,
    author: null,
    tags: [],
    statusId: null,
    tasks,
    createdAt: '',
    updatedAt: '',
    contentSha256: '',
    provenance: null,
    history: [],
  };
}

it('runs same-page work in order and continues after a rejection', async () => {
  const queue = new PageMutationQueue();
  const order: string[] = [];
  const first = queue.enqueue('page', async () => {
    order.push('first');
    throw new Error('fail');
  });
  const second = queue.enqueue('page', async () => {
    order.push('second');
    return 2;
  });
  await expect(first).rejects.toThrow('fail');
  await expect(second).resolves.toBe(2);
  expect(order).toEqual(['first', 'second']);
});

it('continues a later task toggle after an earlier toggle fails', async () => {
  const queue = new PageMutationQueue();
  let calls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const runner = {
    commit: async (changes: readonly TaskChange[]) => {
      calls += 1;
      if (calls === 1) {
        await gate;
        throw new Error('boom');
      }
      return view(2, changes.map((change) => ({ ...task(change.taskIndex, change.expectedText), checked: change.checked })));
    },
    reload: async () => view(1, [task(0, 'alpha')]),
  };
  const first = queue.enqueueTaskToggle('page', { taskIndex: 0, expectedText: 'alpha', checked: true }, runner);
  await vi.waitFor(() => expect(calls).toBe(1));
  const second = queue.enqueueTaskToggle('page', { taskIndex: 1, expectedText: 'beta', checked: true }, runner);
  release();
  await expect(first).rejects.toThrow('boom');
  await expect(second).resolves.toMatchObject({ revision: 2 });
  expect(calls).toBe(2);
});

it('coalesces same-index toggles and retries one conflict with a reanchor', async () => {
  const queue = new PageMutationQueue();
  const commits: TaskChange[][] = [];
  let reloads = 0;
  const previous = [task(0, 'alpha')];
  const fresh = [task(2, 'alpha')];
  const runner = {
    commit: async (changes: readonly TaskChange[]) => {
      commits.push(changes.map((change) => ({ ...change })));
      if (commits.length === 1) throw Object.assign(new Error('revision conflict'), { code: 'revisionConflict' });
      return view(3, fresh.map((item) => ({ ...item, checked: true })));
    },
    reload: async () => {
      reloads += 1;
      return view(2, fresh);
    },
  };
  const change = { taskIndex: 0, expectedText: 'alpha', checked: true };
  await Promise.all([
    queue.enqueueTaskToggle('page', { ...change, checked: false }, runner),
    queue.enqueueTaskToggle('page', { ...change, checked: true }, runner),
    queue.enqueueTaskToggle('page', change, runner),
  ]);
  expect(commits[0]).toEqual([change]);
  expect(reloads).toBe(1);
  expect(commits[1]).toEqual([{ taskIndex: 2, expectedText: 'alpha', checked: true }]);
  expect(previous[0]?.text).toBe('alpha');
});

it('retries a task conflict only once', async () => {
  const queue = new PageMutationQueue();
  let commits = 0;
  let reloads = 0;
  const runner = {
    commit: async () => {
      commits += 1;
      throw Object.assign(new Error('revision conflict'), { code: 'revisionConflict' });
    },
    reload: async () => {
      reloads += 1;
      return view(2, [task(0, 'alpha')]);
    },
  };
  await expect(queue.enqueueTaskToggle('page', { taskIndex: 0, expectedText: 'alpha', checked: true }, runner)).rejects.toMatchObject({ code: 'revisionConflict' });
  expect(commits).toBe(2);
  expect(reloads).toBe(1);
});

it('fails only the first batch and keeps a later batch working', async () => {
  const queue = new PageMutationQueue();
  let calls = 0;
  const seen: string[][] = [];
  const runner = {
    onBatchFail: (changes: readonly TaskChange[]) => {
      seen.push(changes.map((change) => change.expectedText));
    },
    commit: async (changes: readonly TaskChange[]) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('first batch down'), { code: 'boom' });
      return view(2, changes.map((change) => ({ ...task(change.taskIndex, change.expectedText), checked: change.checked })));
    },
    reload: async () => view(1, [task(0, 'alpha')]),
  };
  const first = queue.enqueueTaskToggle('page', { taskIndex: 0, expectedText: 'alpha', checked: true }, runner);
  await expect(first).rejects.toThrow('first batch down');
  expect(seen).toEqual([['alpha']]);
  await expect(queue.enqueueTaskToggle('page', { taskIndex: 1, expectedText: 'beta', checked: true }, runner)).resolves.toMatchObject({ revision: 2 });
  expect(calls).toBe(2);
});
