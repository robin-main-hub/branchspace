import type { PageView, TaskChange, TaskItem } from "./types";

export type TaskToggleRunner = {
  commit: (changes: readonly TaskChange[]) => Promise<PageView>;
  reload: () => Promise<PageView>;
  onBatchFail?: (changes: readonly TaskChange[], error: unknown) => void;
};

type ToggleWaiter = {
  change: TaskChange;
  resolve: (view: PageView) => void;
  reject: (error: unknown) => void;
};

type PageLane = {
  tail: Promise<void>;
  pending: ToggleWaiter[];
  flushQueued: boolean;
  runner: TaskToggleRunner | null;
  lastTasks: readonly TaskItem[] | null;
};

function isRetriableConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  const code: unknown = error.code;
  return code === "revisionConflict" || code === "taskAnchorMismatch";
}

function taskAnchorMismatch(): Error {
  return Object.assign(new Error("taskAnchorMismatch"), { code: "taskAnchorMismatch" });
}

function coalesceChanges(batch: readonly ToggleWaiter[]): TaskChange[] {
  const byIndex = new Map<number, TaskChange>();
  for (const waiter of batch) byIndex.set(waiter.change.taskIndex, waiter.change);
  return [...byIndex.entries()].sort((left, right) => left[0] - right[0]).map(([, change]) => change);
}

function occurrenceIn(tasks: readonly TaskItem[], taskIndex: number, expectedText: string): number | null {
  let occurrence = 0;
  for (const task of tasks) {
    if (task.text !== expectedText) continue;
    if (task.index === taskIndex) return occurrence;
    occurrence += 1;
  }
  return null;
}

function reanchorChanges(
  changes: readonly TaskChange[],
  fresh: readonly TaskItem[],
  previous: readonly TaskItem[] | null,
): TaskChange[] {
  const anchored = changes.map((change) => {
    const matches = fresh.filter((task) => task.text === change.expectedText);
    const occurrence = previous
      ? occurrenceIn(previous, change.taskIndex, change.expectedText)
      : occurrenceIn(fresh, change.taskIndex, change.expectedText);
    const resolved = occurrence === null ? (matches.length === 1 ? 0 : null) : occurrence;
    const match = resolved === null ? undefined : matches[resolved];
    if (!match) throw taskAnchorMismatch();
    return { taskIndex: match.index, expectedText: match.text, checked: change.checked };
  });
  const byIndex = new Map<number, TaskChange>();
  for (const change of anchored) byIndex.set(change.taskIndex, change);
  return [...byIndex.entries()].sort((left, right) => left[0] - right[0]).map(([, change]) => change);
}

export class PageMutationQueue {
  private readonly lanes = new Map<string, PageLane>();

  enqueueTaskToggle(pageId: string, change: TaskChange, runner: TaskToggleRunner): Promise<PageView> {
    const lane = this.laneFor(pageId);
    lane.runner = runner;
    return new Promise<PageView>((resolve, reject) => {
      lane.pending.push({ change, resolve, reject });
      this.scheduleToggleFlush(pageId);
    });
  }

  enqueue<T>(pageId: string, fn: () => Promise<T>): Promise<T> {
    const lane = this.laneFor(pageId);
    const run = lane.tail.then(fn, fn);
    lane.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  clear(pageId?: string): void {
    const lanes =
      pageId === undefined
        ? [...this.lanes.values()]
        : this.lanes.has(pageId)
          ? [this.lanes.get(pageId)].filter((lane): lane is PageLane => lane !== undefined)
          : [];
    for (const lane of lanes) {
      const pending = lane.pending.splice(0);
      lane.lastTasks = null;
      lane.runner = null;
      for (const waiter of pending) waiter.reject(new Error("queueCleared"));
    }
  }

  private laneFor(pageId: string): PageLane {
    const existing = this.lanes.get(pageId);
    if (existing) return existing;
    const created: PageLane = {
      tail: Promise.resolve(),
      pending: [],
      flushQueued: false,
      runner: null,
      lastTasks: null,
    };
    this.lanes.set(pageId, created);
    return created;
  }

  private scheduleToggleFlush(pageId: string): void {
    const lane = this.laneFor(pageId);
    if (lane.flushQueued) return;
    lane.flushQueued = true;
    void this.enqueue(pageId, () => this.drainToggles(pageId));
  }

  private async drainToggles(pageId: string): Promise<void> {
    const lane = this.lanes.get(pageId);
    if (!lane) return;
    try {
      while (lane.pending.length > 0) {
        const batch = lane.pending.splice(0);
        const runner = lane.runner;
        if (!runner) {
          const error = new Error("missingTaskRunner");
          for (const waiter of batch) waiter.reject(error);
          continue;
        }
        try {
          const view = await this.commitToggles(lane, runner, batch);
          for (const waiter of batch) waiter.resolve(view);
        } catch (error) {
          try {
            runner.onBatchFail?.(batch.map((waiter) => waiter.change), error);
          } catch {
            /* A reporting hook never blocks waiter settlement. */
          }
          for (const waiter of batch) waiter.reject(error);
        }
      }
    } finally {
      lane.flushQueued = false;
      if (lane.pending.length > 0) this.scheduleToggleFlush(pageId);
    }
  }

  private async commitToggles(
    lane: PageLane,
    runner: TaskToggleRunner,
    batch: readonly ToggleWaiter[],
  ): Promise<PageView> {
    const changes = coalesceChanges(batch);
    try {
      const view = await runner.commit(changes);
      lane.lastTasks = view.tasks;
      return view;
    } catch (error) {
      if (!isRetriableConflict(error)) throw error;
      const previous = lane.lastTasks;
      const fresh = await runner.reload();
      lane.lastTasks = fresh.tasks;
      const reanchored = reanchorChanges(changes, fresh.tasks, previous);
      const view = await runner.commit(reanchored);
      lane.lastTasks = view.tasks;
      return view;
    }
  }
}
