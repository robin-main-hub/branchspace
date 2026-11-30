import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export type LockHandle = {
  ownerId: string;
  resourceKey: string;
  baseRevision: number;
  acquiredAt: number;
  release: () => boolean;
};

export type LockSnapshot = {
  ownerId: string;
  resourceKey: string;
  baseRevision: number;
  acquiredAt: number;
};

export type LockAcquireInput = {
  resourceKey: string;
  ownerId: string;
  baseRevision: number;
  acquiredAt?: number;
};

type LockRecord = LockSnapshot & { generation: number };

/**
 * Owner-scoped edit locks.
 * A handle, or release(resource, owner), succeeds only for the owner that acquired it.
 * releaseOwner drops one session without touching any other owner's locks.
 */
export class EditLockRegistry {
  private readonly locks = new Map<string, LockRecord>();
  private readonly listeners = new Set<() => void>();
  private generation = 0;

  acquire(input: LockAcquireInput): LockHandle | null {
    const resourceKey = input.resourceKey.trim();
    const ownerId = input.ownerId.trim();
    if (resourceKey.length === 0 || ownerId.length === 0) return null;
    const existing = this.locks.get(resourceKey);
    if (existing && existing.ownerId !== ownerId) return null;
    const generation = this.generation + 1;
    this.generation = generation;
    const acquiredAt = input.acquiredAt ?? Date.now();
    const record: LockRecord = {
      resourceKey,
      ownerId,
      baseRevision: input.baseRevision,
      acquiredAt,
      generation,
    };
    this.locks.set(resourceKey, record);
    this.emit();
    return {
      resourceKey,
      ownerId,
      baseRevision: input.baseRevision,
      acquiredAt,
      release: () => this.releaseGeneration(resourceKey, ownerId, generation),
    };
  }

  release(resourceKey: string, ownerId: string): boolean {
    const current = this.locks.get(resourceKey);
    if (!current || current.ownerId !== ownerId) return false;
    this.locks.delete(resourceKey);
    this.emit();
    return true;
  }

  releaseOwner(ownerId: string): string[] {
    const released: string[] = [];
    for (const [resourceKey, lock] of this.locks) {
      if (lock.ownerId !== ownerId) continue;
      this.locks.delete(resourceKey);
      released.push(resourceKey);
    }
    if (released.length > 0) this.emit();
    return released;
  }

  holds(resourceKey: string, ownerId: string): boolean {
    return this.locks.get(resourceKey)?.ownerId === ownerId;
  }

  isHeld(resourceKey: string): boolean {
    return this.locks.has(resourceKey);
  }

  holder(resourceKey: string): LockSnapshot | null {
    const lock = this.locks.get(resourceKey);
    if (!lock) return null;
    return {
      ownerId: lock.ownerId,
      resourceKey: lock.resourceKey,
      baseRevision: lock.baseRevision,
      acquiredAt: lock.acquiredAt,
    };
  }

  lockToken(resourceKey: string, ownerId: string): string {
    const lock = this.locks.get(resourceKey);
    if (!lock || lock.ownerId !== ownerId) return '';
    return `${lock.generation}:${lock.baseRevision}:${lock.acquiredAt}`;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    if (this.locks.size === 0) return;
    this.locks.clear();
    this.emit();
  }

  private releaseGeneration(resourceKey: string, ownerId: string, generation: number): boolean {
    const current = this.locks.get(resourceKey);
    if (!current || current.ownerId !== ownerId || current.generation !== generation) return false;
    this.locks.delete(resourceKey);
    this.emit();
    return true;
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const editLockRegistry = new EditLockRegistry();

export type Equality<T> = (left: T, right: T) => boolean;

export function structuralEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!structuralEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!structuralEqual(left[key], right[key])) return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

type SuppressedRemote<T> = { revision: number; value: T };

type GuardState<T> = {
  draft: T;
  baseValue: T;
  lastCommittedValue: T;
  lastCommittedRevision: number | null;
  baselineRevision: number;
  dirty: boolean;
  conflict: boolean;
  remoteCandidate: T | null;
  remoteCandidateRevision: number | null;
  suppressed: SuppressedRemote<T> | null;
};

export type UseEditGuardOptions<T> = {
  resourceKey: string;
  remoteValue: T;
  remoteRevision: number;
  isEqual?: Equality<T>;
  registry?: EditLockRegistry;
  ownerId?: string;
  now?: () => number;
};

export type EditGuard<T> = {
  draft: T;
  dirty: boolean;
  conflict: boolean;
  remoteCandidate: T | null;
  isLocked: boolean;
  beginEdit: (nextDraft: T) => boolean;
  commitLocal: (savedValue: T, savedRevision: number) => void;
  acceptRemote: () => void;
  keepLocal: () => void;
  reset: () => void;
};

function createState<T>(remoteValue: T, remoteRevision: number): GuardState<T> {
  return {
    draft: remoteValue,
    baseValue: remoteValue,
    lastCommittedValue: remoteValue,
    lastCommittedRevision: null,
    baselineRevision: remoteRevision,
    dirty: false,
    conflict: false,
    remoteCandidate: null,
    remoteCandidateRevision: null,
    suppressed: null,
  };
}

function isSuppressed<T>(state: GuardState<T>, remoteValue: T, remoteRevision: number, equal: Equality<T>): boolean {
  return state.suppressed !== null && state.suppressed.revision === remoteRevision && equal(state.suppressed.value, remoteValue);
}

function clearCandidate<T>(): Pick<GuardState<T>, 'conflict' | 'remoteCandidate' | 'remoteCandidateRevision'> {
  return { conflict: false, remoteCandidate: null, remoteCandidateRevision: null };
}

export function reconcileRemoteSnapshot<T>(
  state: GuardState<T>,
  remoteValue: T,
  remoteRevision: number,
  equal: Equality<T>,
): GuardState<T> {
  if (remoteRevision < state.baselineRevision) return state;
  if (isSuppressed(state, remoteValue, remoteRevision, equal)) {
    return { ...state, ...clearCandidate() };
  }

  const matchesBase = equal(remoteValue, state.baseValue);
  const matchesCommitted = equal(remoteValue, state.lastCommittedValue);
  const selfEcho =
    state.lastCommittedRevision !== null &&
    remoteRevision === state.lastCommittedRevision &&
    matchesCommitted;

  if (!state.dirty && !state.conflict) {
    if (matchesBase && equal(state.draft, remoteValue)) {
      return state.baselineRevision === remoteRevision ? state : { ...state, baselineRevision: remoteRevision };
    }
    return {
      ...createState(remoteValue, remoteRevision),
      lastCommittedValue: remoteValue,
    };
  }

  if (selfEcho || matchesBase || matchesCommitted) {
    const baseValue = matchesCommitted || selfEcho ? remoteValue : state.baseValue;
    const dirty = !equal(state.draft, baseValue);
    return {
      ...state,
      baseValue,
      baselineRevision: Math.max(state.baselineRevision, remoteRevision),
      dirty,
      ...clearCandidate(),
    };
  }

  return {
    ...state,
    conflict: true,
    remoteCandidate: remoteValue,
    remoteCandidateRevision: remoteRevision,
    baselineRevision: Math.max(state.baselineRevision, remoteRevision),
  };
}

let ownerSequence = 0;

function nextOwnerId(): string {
  ownerSequence += 1;
  return `edit-owner-${ownerSequence}`;
}

export function useEditGuard<T>(options: UseEditGuardOptions<T>): EditGuard<T> {
  const registry = options.registry ?? editLockRegistry;
  const ownerRef = useRef(options.ownerId ?? nextOwnerId());
  if (options.ownerId !== undefined) ownerRef.current = options.ownerId;
  const ownerId = ownerRef.current;
  const equalRef = useRef<Equality<T>>(options.isEqual ?? structuralEqual);
  equalRef.current = options.isEqual ?? structuralEqual;
  const nowRef = useRef(options.now ?? Date.now);
  nowRef.current = options.now ?? Date.now;
  const remoteRef = useRef({ value: options.remoteValue, revision: options.remoteRevision });
  remoteRef.current = { value: options.remoteValue, revision: options.remoteRevision };

  const [activeKey, setActiveKey] = useState(options.resourceKey);
  const [state, setState] = useState<GuardState<T>>(() => createState(options.remoteValue, options.remoteRevision));
  if (activeKey !== options.resourceKey) {
    setActiveKey(options.resourceKey);
    setState(createState(options.remoteValue, options.remoteRevision));
  }

  const stateRef = useRef(state);
  stateRef.current = state;

  const resourceKey = options.resourceKey;
  const remoteValue = options.remoteValue;
  const remoteRevision = options.remoteRevision;

  useEffect(() => {
    setState((current) => reconcileRemoteSnapshot(current, remoteValue, remoteRevision, equalRef.current));
  }, [remoteValue, remoteRevision, resourceKey]);

  useEffect(() => {
    return () => {
      registry.release(resourceKey, ownerId);
    };
  }, [ownerId, registry, resourceKey]);

  const lockToken = useSyncExternalStore(
    (listener) => registry.subscribe(listener),
    () => registry.lockToken(resourceKey, ownerId),
    () => registry.lockToken(resourceKey, ownerId),
  );
  const isLocked = lockToken.length > 0;

  const beginEdit = useCallback(
    (nextDraft: T): boolean => {
      const acquired = registry.acquire({
        resourceKey,
        ownerId,
        baseRevision: remoteRef.current.revision,
        acquiredAt: nowRef.current(),
      });
      if (!acquired) return false;
      const equal = equalRef.current;
      setState((current) => ({
        ...current,
        draft: nextDraft,
        dirty: !equal(nextDraft, current.baseValue),
      }));
      return true;
    },
    [ownerId, registry, resourceKey],
  );

  const commitLocal = useCallback(
    (savedValue: T, savedRevision: number): void => {
      const equal = equalRef.current;
      const previous = stateRef.current;
      const candidateIsForeign =
        previous.remoteCandidate !== null &&
        previous.remoteCandidateRevision !== null &&
        previous.remoteCandidateRevision >= savedRevision &&
        !equal(previous.remoteCandidate, savedValue);
      const liveRemote = remoteRef.current;
      const liveIsForeign =
        liveRemote.revision >= savedRevision &&
        !equal(liveRemote.value, savedValue) &&
        !equal(liveRemote.value, previous.baseValue) &&
        !equal(liveRemote.value, previous.lastCommittedValue);
      const foreign = candidateIsForeign || (previous.conflict && liveIsForeign && !equal(liveRemote.value, savedValue));
      const dirty = !equal(previous.draft, savedValue);
      setState((current) => ({
        ...current,
        baseValue: savedValue,
        lastCommittedValue: savedValue,
        lastCommittedRevision: savedRevision,
        baselineRevision: Math.max(current.baselineRevision, savedRevision),
        dirty,
        conflict: foreign,
        remoteCandidate: foreign ? (current.remoteCandidate ?? liveRemote.value) : null,
        remoteCandidateRevision: foreign ? (current.remoteCandidateRevision ?? liveRemote.revision) : null,
      }));
      if (!dirty && !foreign) registry.release(resourceKey, ownerId);
    },
    [ownerId, registry, resourceKey],
  );

  const acceptRemote = useCallback((): void => {
    const equal = equalRef.current;
    const current = stateRef.current;
    const live = remoteRef.current;
    const hasCandidate = current.remoteCandidate !== null && current.remoteCandidateRevision !== null;
    const nextValue = hasCandidate ? current.remoteCandidate ?? live.value : live.value;
    const nextRevision = hasCandidate ? current.remoteCandidateRevision ?? live.revision : live.revision;
    setState((snapshot) => ({
      ...createState(nextValue, nextRevision),
      lastCommittedValue: equal(snapshot.lastCommittedValue, nextValue) ? nextValue : snapshot.lastCommittedValue,
      lastCommittedRevision: snapshot.lastCommittedRevision,
    }));
    registry.release(resourceKey, ownerId);
  }, [ownerId, registry, resourceKey]);

  const keepLocal = useCallback((): void => {
    const live = remoteRef.current;
    const current = stateRef.current;
    const revision = current.remoteCandidateRevision ?? live.revision;
    const value = current.remoteCandidate ?? live.value;
    setState((snapshot) => ({
      ...snapshot,
      ...clearCandidate(),
      suppressed: { revision, value },
    }));
  }, []);

  const reset = useCallback((): void => {
    const live = remoteRef.current;
    setState(createState(live.value, live.revision));
    registry.release(resourceKey, ownerId);
  }, [ownerId, registry, resourceKey]);

  return {
    draft: state.draft,
    dirty: state.dirty,
    conflict: state.conflict,
    remoteCandidate: state.conflict ? state.remoteCandidate : null,
    isLocked,
    beginEdit,
    commitLocal,
    acceptRemote,
    keepLocal,
    reset,
  };
}
