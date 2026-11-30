import { useEffect, useState } from 'react';
import { isImeConfirm } from '../../../lib/ime';

export type TagEditorProps = {
  tags: readonly string[];
  suggestions?: readonly string[];
  onChange: (nextTags: string[]) => void;
  onClose?: () => void;
};

export function TagEditor({ tags, suggestions = [], onChange, onClose }: TagEditorProps) {
  const [draft, setDraft] = useState('');

  useEffect(() => {
    if (!onClose) return;
    const close = onClose;
    function onKey(event: globalThis.KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  function commit(raw: string): void {
    const parts = raw.split(',');
    const next = [...tags];
    for (const part of parts) {
      const tag = normalizeTag(part);
      if (!tag) continue;
      if (next.some((item) => sameTag(item, tag))) continue;
      next.push(tag);
    }
    if (next.length !== tags.length || next.some((tag, index) => tag !== tags[index])) onChange(next);
    setDraft('');
  }

  function remove(tag: string): void {
    onChange(tags.filter((item) => item !== tag));
  }

  const available = suggestions.filter((suggestion) => {
    const normalized = normalizeTag(suggestion);
    return normalized !== null && !tags.some((tag) => sameTag(tag, normalized));
  });

  return (
    <div
      className="nodrag nopan nowheel"
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
      onMouseDown={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {tags.map((tag) => (
          <span key={tag} style={chipStyle}>
            <span>{tag}</span>
            <button
              type="button"
              aria-label={`${tag} 제거`}
              onClick={() => remove(tag)}
              style={removeStyle}
            >
              ×
            </button>
          </span>
        ))}
      </div>
      <input
        value={draft}
        aria-label="태그"
        placeholder="태그"
        onChange={(event) => {
          const value = event.target.value;
          if (value.includes(',')) {
            commit(value);
            return;
          }
          setDraft(value);
        }}
        onKeyDown={(event) => {
          if (isImeConfirm(event)) return;
          if (event.key !== 'Enter' && event.key !== ',') return;
          event.preventDefault();
          commit(event.key === ',' ? `${draft},` : draft);
        }}
        style={{
          width: '100%',
          boxSizing: 'border-box',
          height: 30,
          padding: '0 8px',
          borderRadius: 8,
          border: '1px solid var(--bs-border)',
          background: 'var(--bs-well)',
          color: 'var(--bs-ink)',
          font: 'inherit',
          fontSize: 12,
        }}
      />
      {available.length > 0 ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          {available.map((suggestion) => (
            <button
              key={suggestion}
              type="button"
              onClick={() => commit(suggestion)}
              style={{ ...chipStyle, cursor: 'pointer', color: 'var(--bs-secondary)', background: 'transparent' }}
            >
              {suggestion}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function normalizeTag(raw: string): string | null {
  const tag = raw.trim().replace(/\s+/g, ' ');
  if (tag.length === 0) return null;
  return tag;
}

function sameTag(left: string, right: string): boolean {
  return left.toLocaleLowerCase() === right.toLocaleLowerCase();
}

const chipStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  maxWidth: '100%',
  height: 22,
  padding: '0 6px',
  borderRadius: 999,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-well)',
  color: 'var(--bs-ink)',
  font: 'inherit',
  fontSize: 11,
};

const removeStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 14,
  height: 14,
  padding: 0,
  border: 0,
  borderRadius: 99,
  background: 'transparent',
  color: 'var(--bs-muted)',
  cursor: 'pointer',
  font: 'inherit',
  lineHeight: 1,
};
