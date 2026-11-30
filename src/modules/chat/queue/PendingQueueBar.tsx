/**
 * REFERO_MCP_UNAVAILABLE: refero_search_sections was not callable (Tool not found).
 * No Refero query, reference, or pattern was invented.
 * Adopted: ApprovalStackBar surface — --bs-card, --bs-well, --bs-border, --bs-ink,
 * --bs-secondary, --bs-cta, --bs-cta-text, --bs-node-shadow. Zero hardcoded hex.
 * Rejected: host, runtime, lock, and drain diagnostics on the default surface;
 * Refero SDK or network as a runtime dependency.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { isImeConfirm } from '../../../lib/ime';
import { autoDrainHaltCopy, type DrainHaltReason, type QueueItem } from './pending-queue';

export type PendingQueueBarProps = {
  nodeId: string;
  items: readonly QueueItem[];
  paused: boolean;
  haltReason: DrainHaltReason | null;
  ownerId: string;
  onStartEdit: (id: string, ownerId: string) => boolean;
  onSaveEdit: (id: string, ownerId: string, text: string) => boolean;
  onCancelEdit: (id: string, ownerId: string) => boolean;
  onPause: (nodeId: string) => void;
  onResume: (nodeId: string) => void;
  onMoveUp: (id: string) => void;
  onRemove: (id: string) => void;
  onClear: (nodeId: string) => void;
};

const barStyle = {
  background: 'var(--bs-card)',
  border: '1px solid var(--bs-border)',
  boxShadow: 'var(--bs-node-shadow)',
  color: 'var(--bs-ink)',
} as const;

const wellStyle = {
  background: 'var(--bs-well)',
  border: '1px solid var(--bs-border)',
  color: 'var(--bs-ink)',
} as const;

const quietStyle = { color: 'var(--bs-secondary)' } as const;

const ctaStyle = {
  background: 'var(--bs-cta)',
  color: 'var(--bs-cta-text)',
} as const;

const ghostStyle = {
  background: 'transparent',
  color: 'var(--bs-secondary)',
  border: '1px solid var(--bs-border)',
} as const;

export function PendingQueueBar(props: PendingQueueBarProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const fieldRef = useRef<HTMLTextAreaElement | null>(null);
  const { items, ownerId, onSaveEdit, onCancelEdit } = props;

  useEffect(() => {
    if (editingId === null) return;
    if (!items.some((item) => item.id === editingId)) setEditingId(null);
  }, [editingId, items]);

  useEffect(() => {
    if (editingId === null) return;
    fieldRef.current?.focus();
  }, [editingId]);

  if (items.length === 0 && props.haltReason === null) return null;

  function begin(item: QueueItem): void {
    if (!props.onStartEdit(item.id, ownerId)) return;
    setEditingId(item.id);
    setDraft(item.text);
  }

  function commit(id: string): void {
    const text = draft.trim();
    if (text.length === 0) return;
    if (!onSaveEdit(id, ownerId, text)) return;
    setEditingId(null);
  }

  function cancel(id: string): void {
    if (!onCancelEdit(id, ownerId)) return;
    setEditingId(null);
  }

  function onEditKeyDown(event: KeyboardEvent<HTMLTextAreaElement>, id: string): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancel(id);
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.stopPropagation();
    if (isImeConfirm(event)) return;
    event.preventDefault();
    commit(id);
  }

  return (
    <section
      className="nowheel nopan nodrag w-full rounded-2xl p-2"
      style={barStyle}
      aria-label="Queued prompts"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex items-center gap-2 px-1">
        <p className="min-w-0 flex-1 font-medium">Queued prompts</p>
        <button
          type="button"
          className="rounded-full px-3 py-1"
          style={wellStyle}
          onClick={() => (props.paused ? props.onResume(props.nodeId) : props.onPause(props.nodeId))}
        >
          {props.paused ? 'Resume' : 'Pause'}
        </button>
        <button
          type="button"
          className="rounded-full px-3 py-1 disabled:opacity-40"
          style={ghostStyle}
          disabled={items.length === 0}
          onClick={() => props.onClear(props.nodeId)}
        >
          Clear
        </button>
      </div>
      {props.haltReason ? (
        <p className="mt-2 rounded-xl px-2.5 py-2" style={wellStyle} role="status">
          {autoDrainHaltCopy(props.haltReason)}
        </p>
      ) : null}
      {items.length > 0 ? (
        <ol className="mt-2 flex flex-col gap-1.5">
          {items.map((item, index) => {
            const editing = editingId === item.id;
            return (
              <li key={item.id} className="rounded-xl px-2.5 py-2" style={wellStyle}>
                {editing ? (
                  <textarea
                    ref={fieldRef}
                    aria-label="Edit queued prompt"
                    className="w-full resize-none rounded-lg px-2 py-1"
                    style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)' }}
                    rows={2}
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => onEditKeyDown(event, item.id)}
                  />
                ) : (
                  <p className="whitespace-pre-wrap">{item.text}</p>
                )}
                {item.status === 'paused' && !editing ? (
                  <p style={quietStyle}>Paused</p>
                ) : null}
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {editing ? (
                    <>
                      <button
                        type="button"
                        className="rounded-full px-3 py-1 disabled:opacity-40"
                        style={ctaStyle}
                        disabled={draft.trim().length === 0}
                        onClick={() => commit(item.id)}
                      >
                        Save
                      </button>
                      <button type="button" className="rounded-full px-3 py-1" style={ghostStyle} onClick={() => cancel(item.id)}>
                        Cancel
                      </button>
                    </>
                  ) : (
                    <button type="button" className="rounded-full px-3 py-1" style={wellStyle} onClick={() => begin(item)}>
                      Edit
                    </button>
                  )}
                  <button
                    type="button"
                    className="rounded-full px-3 py-1 disabled:opacity-40"
                    style={ghostStyle}
                    disabled={index === 0 || editing}
                    onClick={() => props.onMoveUp(item.id)}
                  >
                    Move up
                  </button>
                  <button type="button" className="rounded-full px-3 py-1" style={ghostStyle} onClick={() => props.onRemove(item.id)}>
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
