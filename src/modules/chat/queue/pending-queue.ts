import { EditLockRegistry, editLockRegistry } from '../../../components/ui/useEditGuard';

export const AUTO_DRAIN_DELAY_MS = 350;
export const PENDING_QUEUE_LOCK_PREFIX = 'pending-queue:';

/** Pass this scope wherever PendingQueue accepts a nodeId. */
export function queueScopeKey(boardId: string, nodeId: string): string {
  return `${boardId}:${nodeId}`;
}

export type QueueItemStatus = 'queued' | 'editing' | 'paused';

export type QueueItem = {
  id: string;
  nodeId: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  status: QueueItemStatus;
};

export type LastTurnOutcome = 'completed' | 'error' | 'cancelled' | 'incomplete';

export type DrainHaltReason = 'error' | 'cancelled' | 'incomplete';

export type AutoDrainGate = {
  nodeId: string;
  streaming: boolean;
  pendingToolApprovals: number;
  lastTurnOutcome: LastTurnOutcome;
};

export type AutoDrainDecisionInput = {
  headStatus: QueueItemStatus | null;
  streaming: boolean;
  pendingToolApprovals: number;
  lastTurnOutcome: LastTurnOutcome;
  editLockHeld: boolean;
};

export type DrainScheduler = {
  schedule: (callback: () => void, delayMs: number) => unknown;
  cancel: (handle: unknown) => void;
};

export type PendingQueueOptions = {
  now?: () => number;
  createId?: () => string;
  scheduler?: DrainScheduler;
  registry?: EditLockRegistry;
};

export function queueItemLockKey(itemId: string): string {
  return `${PENDING_QUEUE_LOCK_PREFIX}${itemId}`;
}

export function createDrainScheduler(): DrainScheduler {
  return {
    schedule(callback, delayMs) {
      return globalThis.setTimeout(callback, delayMs);
    },
    cancel(handle) {
      const clear = globalThis.clearTimeout as (scheduled: unknown) => void;
      clear(handle);
    },
  };
}

/**
 * Auto-drain is allowed only when every safety gate is open.
 * A paused, editing, streaming, approval-blocked, unclean, or locked head never drains.
 */
export function shouldAutoDrain(input: AutoDrainDecisionInput): boolean {
  if (input.headStatus !== 'queued') return false;
  if (input.streaming) return false;
  if (!Number.isFinite(input.pendingToolApprovals) || input.pendingToolApprovals > 0) return false;
  if (input.lastTurnOutcome !== 'completed') return false;
  if (input.editLockHeld) return false;
  return true;
}

export function autoDrainHaltReason(outcome: LastTurnOutcome): DrainHaltReason | null {
  if (outcome === 'completed') return null;
  return outcome;
}

export function autoDrainHaltCopy(reason: DrainHaltReason): string {
  switch (reason) {
    case 'error':
      return 'Last reply failed, so queued prompts are waiting.';
    case 'cancelled':
      return 'Last reply was cancelled, so queued prompts are waiting.';
    case 'incomplete':
      return 'Last reply did not finish, so queued prompts are waiting.';
    default: {
      const exhaustive: never = reason;
      return exhaustive;
    }
  }
}

function cloneItem(item: QueueItem): QueueItem {
  return { ...item };
}

export class PendingQueue {
  private readonly items: QueueItem[] = [];
  private readonly editors = new Map<string, string>();
  private readonly pausedNodes = new Set<string>();
  private readonly gates = new Map<string, AutoDrainGate>();
  private readonly handlers = new Map<string, (item: QueueItem) => void>();
  private readonly timers = new Map<string, unknown>();
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly scheduler: DrainScheduler;
  private readonly registry: EditLockRegistry;
  private sequence = 0;

  constructor(options: PendingQueueOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.scheduler = options.scheduler ?? createDrainScheduler();
    this.registry = options.registry ?? editLockRegistry;
    this.createId =
      options.createId ??
      (() => {
        this.sequence += 1;
        return `q_${this.sequence}`;
      });
  }

  enqueue(nodeId: string, text: string): QueueItem | null {
    const trimmed = text.trim();
    if (nodeId.trim().length === 0 || trimmed.length === 0) return null;
    const timestamp = this.now();
    const item: QueueItem = {
      id: this.createId(),
      nodeId,
      text: trimmed,
      createdAt: timestamp,
      updatedAt: timestamp,
      status: this.pausedNodes.has(nodeId) ? 'paused' : 'queued',
    };
    this.items.push(item);
    this.syncDrain(nodeId);
    return cloneItem(item);
  }

  startEdit(id: string, ownerId: string): boolean {
    const item = this.find(id);
    const owner = ownerId.trim();
    if (!item || owner.length === 0) return false;
    if (item.status === 'editing' && this.editors.get(id) !== owner) return false;
    const acquired = this.registry.acquire({
      resourceKey: queueItemLockKey(id),
      ownerId: owner,
      baseRevision: item.updatedAt,
      acquiredAt: this.now(),
    });
    if (!acquired) return false;
    item.status = 'editing';
    item.updatedAt = this.now();
    this.editors.set(id, owner);
    this.syncDrain(item.nodeId);
    return true;
  }

  saveEdit(id: string, ownerId: string, text: string): boolean {
    const item = this.find(id);
    if (!item || item.status !== 'editing' || this.editors.get(id) !== ownerId) return false;
    if (!this.registry.holds(queueItemLockKey(id), ownerId)) return false;
    item.text = text;
    item.updatedAt = this.now();
    item.status = this.pausedNodes.has(item.nodeId) ? 'paused' : 'queued';
    this.registry.release(queueItemLockKey(id), ownerId);
    this.editors.delete(id);
    this.syncDrain(item.nodeId);
    return true;
  }

  cancelEdit(id: string, ownerId: string): boolean {
    const item = this.find(id);
    if (!item || item.status !== 'editing' || this.editors.get(id) !== ownerId) return false;
    if (!this.registry.release(queueItemLockKey(id), ownerId) && this.registry.isHeld(queueItemLockKey(id))) return false;
    item.updatedAt = this.now();
    item.status = this.pausedNodes.has(item.nodeId) ? 'paused' : 'queued';
    this.editors.delete(id);
    this.syncDrain(item.nodeId);
    return true;
  }

  remove(id: string): boolean {
    const item = this.deleteItem(id);
    if (!item) return false;
    this.syncDrain(item.nodeId);
    return true;
  }

  recallLatest(nodeId: string): QueueItem | null {
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const item = this.items[index];
      if (!item || item.nodeId !== nodeId || item.status !== 'queued') continue;
      const copy = cloneItem(item);
      this.deleteItem(item.id);
      this.syncDrain(nodeId);
      return copy;
    }
    return null;
  }

  pause(nodeId: string): void {
    this.pausedNodes.add(nodeId);
    const timestamp = this.now();
    for (const item of this.items) {
      if (item.nodeId !== nodeId || item.status !== 'queued') continue;
      item.status = 'paused';
      item.updatedAt = timestamp;
    }
    this.syncDrain(nodeId);
  }

  resume(nodeId: string): void {
    this.pausedNodes.delete(nodeId);
    const timestamp = this.now();
    for (const item of this.items) {
      if (item.nodeId !== nodeId || item.status !== 'paused') continue;
      item.status = 'queued';
      item.updatedAt = timestamp;
    }
    this.syncDrain(nodeId);
  }

  moveUp(id: string): boolean {
    const item = this.find(id);
    if (!item) return false;
    const sameNode = this.items.map((entry, index) => ({ entry, index })).filter((row) => row.entry.nodeId === item.nodeId);
    const position = sameNode.findIndex((row) => row.entry.id === id);
    const previous = position > 0 ? sameNode[position - 1] : undefined;
    const current = sameNode[position];
    if (!previous || !current) return false;
    const from = current.index;
    const to = previous.index;
    const displaced = this.items[to];
    const moving = this.items[from];
    if (!displaced || !moving) return false;
    this.items[to] = moving;
    this.items[from] = displaced;
    return true;
  }

  clear(nodeId: string): void {
    const removing = this.items.filter((item) => item.nodeId === nodeId);
    for (const item of removing) this.deleteItem(item.id);
    this.disarm(nodeId);
  }

  list(nodeId?: string): QueueItem[] {
    const items = nodeId === undefined ? this.items : this.items.filter((item) => item.nodeId === nodeId);
    return items.map(cloneItem);
  }

  head(nodeId: string): QueueItem | null {
    const item = this.items.find((entry) => entry.nodeId === nodeId);
    return item ? cloneItem(item) : null;
  }

  isPaused(nodeId: string): boolean {
    return this.pausedNodes.has(nodeId);
  }

  shouldAutoDrain(gate: AutoDrainGate): boolean {
    const head = this.items.find((entry) => entry.nodeId === gate.nodeId) ?? null;
    return shouldAutoDrain({
      headStatus: head?.status ?? null,
      streaming: gate.streaming,
      pendingToolApprovals: gate.pendingToolApprovals,
      lastTurnOutcome: gate.lastTurnOutcome,
      editLockHeld: head ? this.registry.isHeld(queueItemLockKey(head.id)) : false,
    });
  }

  armAutoDrain(gate: AutoDrainGate, onDrain: (item: QueueItem) => void): void {
    this.gates.set(gate.nodeId, gate);
    this.handlers.set(gate.nodeId, onDrain);
    this.syncDrain(gate.nodeId);
  }

  releaseOwner(ownerId: string): string[] {
    return this.releaseMatching((item) => this.editors.get(item.id) === ownerId);
  }

  releaseNode(nodeId: string, ownerId: string): string[] {
    return this.releaseMatching((item) => item.nodeId === nodeId && this.editors.get(item.id) === ownerId);
  }

  dispose(): void {
    for (const nodeId of [...this.timers.keys()]) this.disarm(nodeId);
    for (const item of [...this.items]) this.deleteItem(item.id);
    this.gates.clear();
    this.handlers.clear();
    this.pausedNodes.clear();
  }

  private releaseMatching(predicate: (item: QueueItem) => boolean): string[] {
    const released: string[] = [];
    for (const item of [...this.items]) {
      if (!predicate(item)) continue;
      const ownerId = this.editors.get(item.id);
      if (!ownerId) continue;
      if (this.cancelEdit(item.id, ownerId)) released.push(item.id);
    }
    return released;
  }

  private find(id: string): QueueItem | undefined {
    return this.items.find((item) => item.id === id);
  }

  private deleteItem(id: string): QueueItem | null {
    const index = this.items.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const [item] = this.items.splice(index, 1);
    if (!item) return null;
    const ownerId = this.editors.get(id);
    if (ownerId) this.registry.release(queueItemLockKey(id), ownerId);
    this.editors.delete(id);
    return item;
  }

  private syncDrain(nodeId: string): void {
    this.disarm(nodeId);
    const gate = this.gates.get(nodeId);
    const handler = this.handlers.get(nodeId);
    if (!gate || !handler) return;
    if (!this.shouldAutoDrain(gate)) return;
    const handle = this.scheduler.schedule(() => {
      this.timers.delete(nodeId);
      const latest = this.gates.get(nodeId);
      const drain = this.handlers.get(nodeId);
      if (!latest || !drain || !this.shouldAutoDrain(latest)) return;
      const head = this.items.find((entry) => entry.nodeId === nodeId);
      if (!head || head.status !== 'queued') return;
      const copy = cloneItem(head);
      this.deleteItem(head.id);
      drain(copy);
    }, AUTO_DRAIN_DELAY_MS);
    this.timers.set(nodeId, handle);
  }

  private disarm(nodeId: string): void {
    const handle = this.timers.get(nodeId);
    if (handle === undefined) return;
    this.scheduler.cancel(handle);
    this.timers.delete(nodeId);
  }
}
