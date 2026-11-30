import { useEffect, useState, type KeyboardEvent } from 'react';
import { isImeConfirm } from '../../lib/ime';
import { EdgeLabelRenderer } from '@xyflow/react';

const PRESETS = ['참고', '선행', '후속'] as const;
const MAX_LABEL = 24;

export type EdgeLabelProps = {
  x: number;
  y: number;
  label?: string | null;
  selected: boolean;
  onSave: (nextLabel: string | null) => void;
};

export function EdgeLabel({ x, y, label, selected, onSave }: EdgeLabelProps) {
  const [draft, setDraft] = useState(label ?? '');

  useEffect(() => {
    setDraft(label ?? '');
  }, [label, selected]);

  const visible = label?.trim() ?? '';
  if (!selected && visible.length === 0) return null;

  return (
    <EdgeLabelRenderer>
      <div
        className="nodrag nopan nowheel"
        style={{
          position: 'absolute',
          transform: `translate(-50%, -50%) translate(${x}px, ${y}px)`,
          pointerEvents: selected ? 'all' : 'none',
          zIndex: 10,
        }}
        onPointerDown={stopCanvas}
        onMouseDown={stopCanvas}
        onClick={stopCanvas}
        onDoubleClick={stopCanvas}
      >
        {selected ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              width: 196,
              padding: 8,
              borderRadius: 12,
              border: '1px solid var(--bs-border)',
              background: 'var(--bs-card)',
              boxShadow: 'var(--bs-node-shadow)',
              color: 'var(--bs-ink)',
            }}
          >
            <div style={{ display: 'flex', gap: 4 }}>
              {PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => {
                    setDraft(preset);
                    onSave(preset);
                  }}
                  style={presetStyle}
                >
                  {preset}
                </button>
              ))}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                value={draft}
                aria-label="연결 라벨"
                maxLength={MAX_LABEL}
                onChange={(event) => setDraft(event.target.value.slice(0, MAX_LABEL))}
                onBlur={() => {
                  const next = normalizeLabel(draft);
                  if (next !== (label?.trim() ? label.trim().slice(0, MAX_LABEL) : null)) onSave(next);
                }}
                onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
                  if (isImeConfirm(event)) return;
                  if (event.key !== 'Enter') return;
                  event.preventDefault();
                  event.stopPropagation();
                  onSave(normalizeLabel(draft));
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  height: 28,
                  padding: '0 8px',
                  borderRadius: 8,
                  border: '1px solid var(--bs-border)',
                  background: 'var(--bs-well)',
                  color: 'var(--bs-ink)',
                  font: 'inherit',
                  fontSize: 12,
                }}
              />
              <button
                type="button"
                aria-label="라벨 지우기"
                onClick={() => {
                  setDraft('');
                  onSave(null);
                }}
                style={{ ...presetStyle, width: 28, padding: 0, color: 'var(--bs-muted)' }}
              >
                ×
              </button>
            </div>
          </div>
        ) : (
          <span
            style={{
              display: 'inline-block',
              maxWidth: 160,
              padding: '2px 8px',
              borderRadius: 999,
              border: '1px solid var(--bs-border)',
              background: 'var(--bs-card)',
              color: 'var(--bs-secondary)',
              boxShadow: 'var(--bs-node-shadow)',
              fontSize: 11,
              lineHeight: 1.4,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {visible}
          </span>
        )}
      </div>
    </EdgeLabelRenderer>
  );
}

function normalizeLabel(value: string): string | null {
  const next = value.trim().slice(0, MAX_LABEL);
  return next.length === 0 ? null : next;
}

function stopCanvas(event: { stopPropagation: () => void }): void {
  event.stopPropagation();
}

const presetStyle = {
  height: 24,
  padding: '0 7px',
  borderRadius: 999,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-well)',
  color: 'var(--bs-secondary)',
  font: 'inherit',
  fontSize: 11,
  cursor: 'pointer',
};
