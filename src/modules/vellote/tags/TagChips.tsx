import { useState } from 'react';
import { Popover } from '../../../components/ui/Popover';
import { TagEditor } from './TagEditor';

export type TagChipsProps = {
  tags: readonly string[];
  suggestions?: readonly string[];
  onChange: (nextTags: string[]) => void;
  maxVisible?: number;
  disabled?: boolean;
};

export function TagChips({
  tags,
  suggestions,
  onChange,
  maxVisible = 3,
  disabled = false,
}: TagChipsProps) {
  const [open, setOpen] = useState(false);
  const limit = Math.max(0, maxVisible);
  const visible = tags.slice(0, limit);
  const overflow = Math.max(0, tags.length - visible.length);

  return (
    <div
      className="nodrag nopan nowheel"
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, maxWidth: '100%', minWidth: 0 }}
      onMouseDown={stopCanvas}
      onDoubleClick={stopCanvas}
    >
      {visible.map((tag) => (
        <span key={tag} style={chipStyle} title={tag}>
          {tag}
        </span>
      ))}
      {overflow > 0 ? (
        <button
          type="button"
          disabled={disabled}
          aria-label={`태그 ${overflow}개 더 보기`}
          onClick={(event) => {
            event.stopPropagation();
            if (!disabled) setOpen(true);
          }}
          style={chipStyle}
        >
          +{overflow}
        </button>
      ) : null}
      <Popover
        open={open && !disabled}
        onClose={() => setOpen(false)}
        align="left"
        width={260}
        ariaLabel="태그"
        anchor={(
          <button
            type="button"
            disabled={disabled}
            aria-expanded={open}
            className="nodrag nopan"
            onPointerDown={stopCanvas}
            onMouseDown={stopCanvas}
            onDoubleClick={stopCanvas}
            onClick={(event) => {
              event.stopPropagation();
              if (!disabled) setOpen((value) => !value);
            }}
            style={{
              ...chipStyle,
              color: 'var(--bs-muted)',
              background: 'transparent',
              cursor: disabled ? 'default' : 'pointer',
              opacity: disabled ? 0.55 : 1,
            }}
          >
            + 태그
          </button>
        )}
      >
        <TagEditor tags={tags} suggestions={suggestions} onChange={onChange} onClose={() => setOpen(false)} />
      </Popover>
    </div>
  );
}

function stopCanvas(event: { stopPropagation: () => void }): void {
  event.stopPropagation();
}

const chipStyle = {
  display: 'inline-flex',
  alignItems: 'center',
  maxWidth: 96,
  height: 22,
  padding: '0 7px',
  borderRadius: 999,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-well)',
  color: 'var(--bs-secondary)',
  font: 'inherit',
  fontSize: 11,
  lineHeight: 1,
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap' as const,
  cursor: 'pointer',
};
