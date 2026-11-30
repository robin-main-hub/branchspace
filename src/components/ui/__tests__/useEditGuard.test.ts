/**
 * @vitest-environment jsdom
 */
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EditLockRegistry,
  reconcileRemoteSnapshot,
  useEditGuard,
  type EditGuard,
} from '../useEditGuard';

type HarnessProps = {
  resourceKey: string;
  remoteValue: string;
  remoteRevision: number;
  ownerId: string;
  registry: EditLockRegistry;
};

const latest: { guard: EditGuard<string> | null } = { guard: null };

function Harness(props: HarnessProps): ReactElement {
  const guard = useEditGuard({
    resourceKey: props.resourceKey,
    remoteValue: props.remoteValue,
    remoteRevision: props.remoteRevision,
    ownerId: props.ownerId,
    registry: props.registry,
    now: () => 100,
  });
  latest.guard = guard;
  return createElement(
    'div',
    null,
    createElement('span', { 'data-field': 'draft' }, guard.draft),
    createElement('span', { 'data-field': 'dirty' }, String(guard.dirty)),
    createElement('span', { 'data-field': 'conflict' }, String(guard.conflict)),
    createElement('span', { 'data-field': 'candidate' }, guard.remoteCandidate ?? ''),
    createElement('span', { 'data-field': 'locked' }, String(guard.isLocked)),
  );
}

function text(host: HTMLElement, field: string): string {
  return host.querySelector(`[data-field="${field}"]`)?.textContent ?? '';
}

describe('EditLockRegistry', () => {
  it('never lets another owner acquire or release a lock, and ignores a stale handle', () => {
    const registry = new EditLockRegistry();
    const first = registry.acquire({ resourceKey: 'note:1', ownerId: 'session-a', baseRevision: 3, acquiredAt: 10 });
    expect(first).not.toBeNull();
    expect(registry.acquire({ resourceKey: 'note:1', ownerId: 'session-b', baseRevision: 3 })).toBeNull();
    expect(registry.release('note:1', 'session-b')).toBe(false);
    expect(registry.holds('note:1', 'session-a')).toBe(true);

    expect(first?.release()).toBe(true);
    const second = registry.acquire({ resourceKey: 'note:1', ownerId: 'session-a', baseRevision: 4, acquiredAt: 11 });
    expect(first?.release()).toBe(false);
    expect(registry.holder('note:1')?.baseRevision).toBe(4);

    registry.acquire({ resourceKey: 'board:2', ownerId: 'session-b', baseRevision: 1, acquiredAt: 12 });
    expect(registry.releaseOwner('session-a')).toEqual(['note:1']);
    expect(registry.isHeld('note:1')).toBe(false);
    expect(registry.holds('board:2', 'session-b')).toBe(true);
    expect(second?.release()).toBe(false);
  });
});

describe('reconcileRemoteSnapshot', () => {
  it('treats our own committed echo as immune and defers a foreign dirty snapshot', () => {
    const equal = (left: string, right: string): boolean => left === right;
    const editing = {
      draft: 'mine',
      baseValue: 'base',
      lastCommittedValue: 'base',
      lastCommittedRevision: null,
      baselineRevision: 1,
      dirty: true,
      conflict: false,
      remoteCandidate: null,
      remoteCandidateRevision: null,
      suppressed: null,
    };
    const deferred = reconcileRemoteSnapshot(editing, 'theirs', 2, equal);
    expect(deferred.conflict).toBe(true);
    expect(deferred.remoteCandidate).toBe('theirs');
    expect(deferred.draft).toBe('mine');

    const stale = reconcileRemoteSnapshot(deferred, 'older', 0, equal);
    expect(stale).toBe(deferred);

    const committed = {
      ...editing,
      draft: 'mine',
      baseValue: 'mine',
      lastCommittedValue: 'mine',
      lastCommittedRevision: 4,
      baselineRevision: 4,
      dirty: false,
    };
    const echo = reconcileRemoteSnapshot(committed, 'mine', 4, equal);
    expect(echo.conflict).toBe(false);
    expect(echo.draft).toBe('mine');
  });
});

describe('useEditGuard', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host?.remove();
    root = null;
    host = null;
    latest.guard = null;
  });

  function mount(props: HarnessProps): HTMLDivElement {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
      root?.render(createElement(Harness, props));
    });
    return host;
  }

  function render(props: HarnessProps): void {
    act(() => {
      root?.render(createElement(Harness, props));
    });
  }

  it('defers a foreign snapshot while dirty and does not treat our save echo as a conflict', () => {
    const registry = new EditLockRegistry();
    const props: HarnessProps = {
      resourceKey: 'cell:1',
      remoteValue: 'base',
      remoteRevision: 1,
      ownerId: 'owner-a',
      registry,
    };
    const node = mount(props);
    expect(text(node, 'draft')).toBe('base');

    let started = false;
    act(() => {
      started = latest.guard?.beginEdit('mine') ?? false;
    });
    expect(started).toBe(true);
    expect(text(node, 'dirty')).toBe('true');
    expect(text(node, 'locked')).toBe('true');
    expect(registry.holds('cell:1', 'owner-a')).toBe(true);

    render({ ...props, remoteValue: 'theirs', remoteRevision: 2 });
    expect(text(node, 'draft')).toBe('mine');
    expect(text(node, 'conflict')).toBe('true');
    expect(text(node, 'candidate')).toBe('theirs');

    act(() => {
      latest.guard?.keepLocal();
    });
    expect(text(node, 'conflict')).toBe('false');
    expect(text(node, 'draft')).toBe('mine');
    expect(text(node, 'candidate')).toBe('');

    act(() => {
      latest.guard?.commitLocal('mine', 3);
    });
    render({ ...props, remoteValue: 'mine', remoteRevision: 3 });
    expect(text(node, 'conflict')).toBe('false');
    expect(text(node, 'draft')).toBe('mine');
    expect(text(node, 'dirty')).toBe('false');
    expect(registry.isHeld('cell:1')).toBe(false);
  });

  it('refuses a second owner, releases only that owner on unmount, and accepts the deferred remote', () => {
    const registry = new EditLockRegistry();
    registry.acquire({ resourceKey: 'cell:2', ownerId: 'other', baseRevision: 1, acquiredAt: 1 });
    const props: HarnessProps = {
      resourceKey: 'cell:2',
      remoteValue: 'base',
      remoteRevision: 1,
      ownerId: 'owner-a',
      registry,
    };
    mount(props);
    let started = true;
    act(() => {
      started = latest.guard?.beginEdit('mine') ?? true;
    });
    expect(started).toBe(false);
    expect(registry.holds('cell:2', 'other')).toBe(true);

    registry.release('cell:2', 'other');
    act(() => {
      latest.guard?.beginEdit('mine');
    });
    render({ ...props, remoteValue: 'theirs', remoteRevision: 5 });
    act(() => {
      latest.guard?.acceptRemote();
    });
    expect(text(host as HTMLDivElement, 'draft')).toBe('theirs');
    expect(text(host as HTMLDivElement, 'conflict')).toBe('false');
    expect(registry.isHeld('cell:2')).toBe(false);
  });

  it('drops the previous session lock when the owner or resource changes', () => {
    const registry = new EditLockRegistry();
    const props: HarnessProps = {
      resourceKey: 'drawer:1',
      remoteValue: 'base',
      remoteRevision: 8,
      ownerId: 'session-a',
      registry,
    };
    mount(props);
    act(() => {
      latest.guard?.beginEdit('draft');
    });
    expect(registry.holds('drawer:1', 'session-a')).toBe(true);

    render({ ...props, ownerId: 'session-b' });
    expect(registry.holds('drawer:1', 'session-a')).toBe(false);
    expect(registry.isHeld('drawer:1')).toBe(false);

    act(() => {
      latest.guard?.beginEdit('next');
    });
    expect(registry.holds('drawer:1', 'session-b')).toBe(true);
    render({ ...props, ownerId: 'session-b', resourceKey: 'drawer:2', remoteValue: 'other', remoteRevision: 1 });
    expect(registry.isHeld('drawer:1')).toBe(false);
    expect(text(host as HTMLDivElement, 'draft')).toBe('other');
    expect(registry.isHeld('drawer:2')).toBe(false);
  });

  it('reset restores the live remote without keeping the lock', () => {
    const registry = new EditLockRegistry();
    const props: HarnessProps = {
      resourceKey: 'queue:1',
      remoteValue: 'live',
      remoteRevision: 2,
      ownerId: 'owner-a',
      registry,
    };
    mount(props);
    act(() => {
      latest.guard?.beginEdit('draft');
      latest.guard?.reset();
    });
    expect(text(host as HTMLDivElement, 'draft')).toBe('live');
    expect(registry.isHeld('queue:1')).toBe(false);
  });
});
