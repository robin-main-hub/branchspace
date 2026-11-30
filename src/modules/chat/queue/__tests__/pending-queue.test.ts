/**
 * @vitest-environment jsdom
 */
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditLockRegistry } from '../../../../components/ui/useEditGuard';
import { PendingQueueBar, type PendingQueueBarProps } from '../PendingQueueBar';
import {
  AUTO_DRAIN_DELAY_MS,
  PendingQueue,
  autoDrainHaltCopy,
  queueItemLockKey,
  queueScopeKey,
  shouldAutoDrain,
  type LastTurnOutcome,
  type QueueItem,
} from '../pending-queue';

const completedGate = {
  nodeId: 'node-1',
  streaming: false,
  pendingToolApprovals: 0,
  lastTurnOutcome: 'completed' as const,
};

function queueWith(registry = new EditLockRegistry()): PendingQueue {
  let clock = 1_000;
  let sequence = 0;
  return new PendingQueue({
    registry,
    now: () => clock,
    createId: () => {
      sequence += 1;
      return `item-${sequence}`;
    },
    scheduler: {
      schedule(callback, delayMs) {
        return globalThis.setTimeout(callback, delayMs);
      },
      cancel(handle) {
        globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
      },
    },
  });
}

describe('shouldAutoDrain', () => {
  it('isolates cloned node queues, edit locks, and drain handlers by board', () => {
    vi.useFakeTimers();
    const queue = queueWith();
    try {
      const a = queueScopeKey('board-a', 'same-node');
      const b = queueScopeKey('board-b', 'same-node');
      const first = queue.enqueue(a, 'A draft')!;
      queue.enqueue(b, 'B draft');
      queue.startEdit(first.id, 'owner-a');
      const drainA = vi.fn();
      const drainB = vi.fn();
      queue.armAutoDrain({ ...completedGate, nodeId: a }, drainA);
      queue.armAutoDrain({ ...completedGate, nodeId: b }, drainB);
      vi.advanceTimersByTime(AUTO_DRAIN_DELAY_MS);
      expect(drainA).not.toHaveBeenCalled();
      expect(drainB).toHaveBeenCalledWith(expect.objectContaining({ text: 'B draft' }));
      expect(queue.list(a)).toHaveLength(1);
      expect(queue.list(b)).toEqual([]);
      queue.cancelEdit(first.id, 'owner-a');
      vi.advanceTimersByTime(AUTO_DRAIN_DELAY_MS);
      expect(drainA).toHaveBeenCalledWith(expect.objectContaining({ text: 'A draft' }));
    } finally { queue.dispose(); vi.useRealTimers(); }
  });
  it('opens only when every safety gate is clear', () => {
    expect(
      shouldAutoDrain({
        headStatus: 'queued',
        streaming: false,
        pendingToolApprovals: 0,
        lastTurnOutcome: 'completed',
        editLockHeld: false,
      }),
    ).toBe(true);

    const blocked: Array<Parameters<typeof shouldAutoDrain>[0]> = [
      { headStatus: 'editing', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'completed', editLockHeld: false },
      { headStatus: 'paused', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'completed', editLockHeld: false },
      { headStatus: null, streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'completed', editLockHeld: false },
      { headStatus: 'queued', streaming: true, pendingToolApprovals: 0, lastTurnOutcome: 'completed', editLockHeld: false },
      { headStatus: 'queued', streaming: false, pendingToolApprovals: 1, lastTurnOutcome: 'completed', editLockHeld: false },
      { headStatus: 'queued', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'error', editLockHeld: false },
      { headStatus: 'queued', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'cancelled', editLockHeld: false },
      { headStatus: 'queued', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'incomplete', editLockHeld: false },
      { headStatus: 'queued', streaming: false, pendingToolApprovals: 0, lastTurnOutcome: 'completed', editLockHeld: true },
    ];
    for (const input of blocked) expect(shouldAutoDrain(input)).toBe(false);
    expect(AUTO_DRAIN_DELAY_MS).toBe(350);
  });
});

describe('PendingQueue', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps owner edits isolated and recalls only the latest queued item', () => {
    const registry = new EditLockRegistry();
    const queue = queueWith(registry);
    expect(queue.enqueue('node-1', '   ')).toBeNull();
    const first = queue.enqueue('node-1', ' first ');
    const second = queue.enqueue('node-1', 'second');
    expect(first?.text).toBe('first');
    expect(second).not.toBeNull();
    expect(queue.startEdit(second?.id ?? '', 'owner-b')).toBe(true);
    expect(queue.startEdit(second?.id ?? '', 'owner-a')).toBe(false);
    expect(queue.saveEdit(second?.id ?? '', 'owner-a', 'stolen')).toBe(false);
    expect(queue.cancelEdit(second?.id ?? '', 'owner-a')).toBe(false);
    expect(queue.list('node-1').find((item) => item.id === second?.id)?.text).toBe('second');

    expect(queue.recallLatest('node-1')?.text).toBe('first');
    expect(queue.list('node-1').map((item) => item.text)).toEqual(['second']);
    expect(queue.recallLatest('node-1')).toBeNull();

    expect(queue.saveEdit(second?.id ?? '', 'owner-b', 'kept')).toBe(true);
    expect(registry.isHeld(queueItemLockKey(second?.id ?? ''))).toBe(false);
    expect(queue.list('node-1')[0]?.text).toBe('kept');
  });

  it('pauses only queued items and cancels edits for the leaving owner', () => {
    const registry = new EditLockRegistry();
    const queue = queueWith(registry);
    const editing = queue.enqueue('node-1', 'editing');
    const waiting = queue.enqueue('node-1', 'waiting');
    const other = queue.enqueue('node-2', 'other');
    expect(queue.startEdit(editing?.id ?? '', 'owner-a')).toBe(true);
    expect(queue.startEdit(other?.id ?? '', 'owner-b')).toBe(true);
    queue.pause('node-1');
    expect(queue.list('node-1').map((item) => item.status)).toEqual(['editing', 'paused']);
    expect(queue.releaseOwner('owner-a')).toEqual([editing?.id]);
    expect(queue.list('node-1').find((item) => item.id === editing?.id)?.status).toBe('paused');
    expect(registry.holds(queueItemLockKey(other?.id ?? ''), 'owner-b')).toBe(true);
    expect(queue.releaseNode('node-2', 'owner-a')).toEqual([]);
    expect(queue.releaseNode('node-2', 'owner-b')).toEqual([other?.id]);
    queue.resume('node-1');
    expect(queue.list('node-1').every((item) => item.status === 'queued')).toBe(true);
    expect(queue.moveUp(waiting?.id ?? '')).toBe(true);
    expect(queue.list('node-1').map((item) => item.id)).toEqual([waiting?.id, editing?.id]);
    queue.clear('node-1');
    expect(queue.list('node-1')).toEqual([]);
    expect(queue.list('node-2').map((item) => item.text)).toEqual(['other']);
  });

  it('drains a clean head after 350ms and does not rearm inside the drain callback', () => {
    vi.useFakeTimers();
    const queue = queueWith();
    const drained: string[] = [];
    queue.armAutoDrain(completedGate, (item) => {
      drained.push(item.text);
    });
    queue.enqueue('node-1', 'one');
    queue.enqueue('node-1', 'two');
    vi.advanceTimersByTime(349);
    expect(drained).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(drained).toEqual(['one']);
    vi.advanceTimersByTime(350);
    expect(drained).toEqual(['one']);
    expect(queue.head('node-1')?.text).toBe('two');
  });

  it('cancels the timer when a gate closes and never drains after an unclean turn', () => {
    vi.useFakeTimers();
    const queue = queueWith();
    const drained: QueueItem[] = [];
    queue.armAutoDrain(completedGate, (item) => {
      drained.push(item);
    });
    queue.enqueue('node-1', 'held');
    vi.advanceTimersByTime(100);
    queue.pause('node-1');
    vi.advanceTimersByTime(500);
    expect(drained).toEqual([]);

    const outcomes: LastTurnOutcome[] = ['error', 'cancelled', 'incomplete'];
    for (const lastTurnOutcome of outcomes) {
      queue.armAutoDrain({ ...completedGate, lastTurnOutcome }, () => {
        drained.push(queue.head('node-1') as QueueItem);
      });
      vi.advanceTimersByTime(350);
    }
    expect(drained).toEqual([]);
    expect(queue.shouldAutoDrain({ ...completedGate, streaming: true })).toBe(false);
    expect(queue.shouldAutoDrain({ ...completedGate, pendingToolApprovals: 2 })).toBe(false);

    queue.resume('node-1');
    const item = queue.head('node-1');
    expect(queue.startEdit(item?.id ?? '', 'owner-a')).toBe(true);
    queue.armAutoDrain(completedGate, (next) => {
      drained.push(next);
    });
    vi.advanceTimersByTime(350);
    expect(drained).toEqual([]);
    expect(queue.cancelEdit(item?.id ?? '', 'owner-a')).toBe(true);
    vi.advanceTimersByTime(350);
    expect(drained.map((entry) => entry.text)).toEqual(['held']);
  });
});

function button(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll('button')].find((entry) => entry.textContent?.trim() === label);
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing ${label} button`);
  return match;
}

describe('PendingQueueBar', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  const calls: string[] = [];

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host?.remove();
    root = null;
    host = null;
    calls.length = 0;
  });

  function item(id: string, text: string, status: QueueItem['status'] = 'queued'): QueueItem {
    return { id, nodeId: 'node-1', text, createdAt: 1, updatedAt: 1, status };
  }

  function render(props: PendingQueueBarProps, parentKey?: (event: { key: string }) => void): void {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    const tree: ReactNode = parentKey
      ? createElement('div', { onKeyDown: parentKey }, createElement(PendingQueueBar, props))
      : createElement(PendingQueueBar, props);
    act(() => {
      root?.render(tree);
    });
  }

  function props(extra: Partial<PendingQueueBarProps> = {}): PendingQueueBarProps {
    return {
      nodeId: 'node-1',
      items: [item('a', 'alpha'), item('b', 'beta')],
      paused: false,
      haltReason: null,
      ownerId: 'owner-a',
      onStartEdit: (id, ownerId) => {
        calls.push(`start:${id}:${ownerId}`);
        return true;
      },
      onSaveEdit: (id, ownerId, text) => {
        calls.push(`save:${id}:${ownerId}:${text}`);
        return true;
      },
      onCancelEdit: (id, ownerId) => {
        calls.push(`cancel:${id}:${ownerId}`);
        return true;
      },
      onPause: (nodeId) => calls.push(`pause:${nodeId}`),
      onResume: (nodeId) => calls.push(`resume:${nodeId}`),
      onMoveUp: (id) => calls.push(`up:${id}`),
      onRemove: (id) => calls.push(`delete:${id}`),
      onClear: (nodeId) => calls.push(`clear:${nodeId}`),
      ...extra,
    };
  }

  it('guards IME confirm, keeps composer from seeing Enter, and exposes queue actions', () => {
    let bubbled = 0;
    render(props(), () => {
      bubbled += 1;
    });
    const region = document.querySelector('[aria-label="Queued prompts"]');
    expect(region?.className).toContain('nowheel');
    expect(region?.className).toContain('nopan');
    expect(region?.className).toContain('nodrag');
    expect(region?.textContent).not.toMatch(/#[0-9a-fA-F]{3,8}/);

    button('Pause').click();
    expect(calls).toContain('pause:node-1');
    button('Clear').click();
    expect(calls).toContain('clear:node-1');
    button('Delete').click();
    expect(calls).toContain('delete:a');
    const moveButtons = [...document.querySelectorAll('button')].filter((entry) => entry.textContent?.trim() === 'Move up');
    expect((moveButtons[0] as HTMLButtonElement).disabled).toBe(true);
    (moveButtons[1] as HTMLButtonElement).click();
    expect(calls).toContain('up:b');

    const editButtons = [...document.querySelectorAll('button')].filter((entry) => entry.textContent?.trim() === 'Edit');
    act(() => {
      (editButtons[0] as HTMLButtonElement).click();
    });
    const field = document.querySelector('textarea');
    if (!(field instanceof HTMLTextAreaElement)) throw new Error('Missing edit field');
    const editor: HTMLTextAreaElement = field;
    expect(document.activeElement).toBe(editor);

    function press(init: KeyboardEventInit, keyCode?: number): void {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      if (keyCode !== undefined) Object.defineProperty(event, 'keyCode', { configurable: true, value: keyCode });
      act(() => {
        editor.dispatchEvent(event);
      });
    }

    press({ isComposing: true });
    expect(calls.some((entry) => entry.startsWith('save:'))).toBe(false);
    expect(bubbled).toBe(0);

    press({}, 229);
    expect(calls.some((entry) => entry.startsWith('save:'))).toBe(false);
    expect(bubbled).toBe(0);

    press({});
    expect(calls).toContain('save:a:owner-a:alpha');
    expect(bubbled).toBe(0);
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('shows the halt banner only when auto-drain is halted and resumes a manual pause', () => {
    render(
      props({
        paused: true,
        haltReason: 'error',
        items: [item('a', 'alpha', 'paused')],
      }),
    );
    expect(document.querySelector('[role="status"]')?.textContent).toBe(autoDrainHaltCopy('error'));
    expect(document.body.textContent).not.toContain('auto-drain');
    button('Resume').click();
    expect(calls).toContain('resume:node-1');

    act(() => {
      root?.render(createElement(PendingQueueBar, props({ haltReason: null, paused: false, items: [] })));
    });
    expect(document.querySelector('[aria-label="Queued prompts"]')).toBeNull();
  });
});
