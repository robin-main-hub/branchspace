import { useRef, useState, type KeyboardEvent } from 'react';
import { isImeConfirm } from '../../../lib/ime';
import type { StatusCatalog, StatusCatalogOp, StatusColor, StatusPatch } from '../types';
import { STATUS_COLOR_LIST, isStatusColor, statusColorTokens } from './status-colors';

const COLOR_LABELS: Record<StatusColor, string> = {
  stone: '회색',
  sky: '하늘색',
  sage: '세이지색',
  warm: '따뜻한 색',
  rose: '장미색',
  lavender: '라벤더색',
  paper: '종이색',
};

export type StatusPopoverProps = {
  catalog: StatusCatalog;
  selectedStatusId: string | null;
  affectedCountByStatusId: Readonly<Record<string, number>>;
  onSelect: (patch: StatusPatch) => void;
  onCatalogOp: (op: StatusCatalogOp) => Promise<void> | void;
  onClose: () => void;
};

export function StatusPopover({
  catalog,
  selectedStatusId,
  affectedCountByStatusId,
  onSelect,
  onCatalogOp,
  onClose,
}: StatusPopoverProps) {
  const [managing, setManaging] = useState(false);
  const [draftName, setDraftName] = useState('');
  const [draftColor, setDraftColor] = useState<StatusColor>('stone');
  const [renameDrafts, setRenameDrafts] = useState<Readonly<Record<string, string>>>({});
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const busy = useRef(false);

  async function run(op: StatusCatalogOp): Promise<boolean> {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    try {
      await onCatalogOp(op);
      return true;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function settle(op: StatusCatalogOp): void {
    void run(op).catch(() => undefined);
  }

  function choose(patch: StatusPatch): void {
    onSelect(patch);
    onClose();
  }

  async function addStatus(): Promise<void> {
    const name = draftName.trim();
    if (!name) return;
    try {
      const saved = await run({ op: 'add', name, color: draftColor });
      if (saved) setDraftName('');
    } catch {
      // The catalog callback owns the failure. Keep the draft for retry.
    }
  }

  function renameValue(id: string, current: string): string {
    return renameDrafts[id] ?? current;
  }

  async function commitRename(id: string, current: string): Promise<void> {
    const name = renameValue(id, current).trim();
    if (!name || name === current) return;
    try {
      await run({ op: 'rename', id, name });
    } catch {
      // Keep the inline draft when the catalog callback rejects.
    }
  }

  async function move(id: string, direction: -1 | 1): Promise<void> {
    const ids = catalog.statuses.map((status) => status.id);
    const index = ids.indexOf(id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= ids.length) return;
    const current = ids[index];
    const neighbor = ids[target];
    if (current === undefined || neighbor === undefined) return;
    ids[index] = neighbor;
    ids[target] = current;
    try {
      await run({ op: 'reorder', ids });
    } catch {
      // Reorder stays with the catalog callback.
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {managing ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {catalog.statuses.length === 0 ? (
            <p style={{ margin: 0, color: 'var(--bs-muted)', fontSize: 12 }}>상태가 없습니다</p>
          ) : null}
          {catalog.statuses.map((status, index) => {
            const tokens = statusColorTokens(status.color);
            const selectedColor = isStatusColor(status.color) ? status.color : null;
            const confirming = confirmId === status.id;
            const count = affectedCountByStatusId[status.id] ?? 0;
            return (
              <div
                key={status.id}
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                  paddingBottom: 8,
                  borderBottom: index === catalog.statuses.length - 1 ? 'none' : '1px solid var(--bs-border)',
                }}
              >
                <input
                  value={renameValue(status.id, status.name)}
                  aria-label={`${status.name} 이름`}
                  disabled={pending}
                  onChange={(event) => {
                    const value = event.target.value;
                    setRenameDrafts((current) => ({ ...current, [status.id]: value }));
                  }}
                  onBlur={() => {
                    void commitRename(status.id, status.name);
                  }}
                  onKeyDown={(event) => {
                    if (isImeConfirm(event)) return;
                    if (event.key !== 'Enter') return;
                    event.preventDefault();
                    void commitRename(status.id, status.name);
                  }}
                  style={fieldStyle}
                />
                <ColorDots
                  value={selectedColor}
                  disabled={pending}
                  onPick={(color) => {
                    void settle({ op: 'recolor', id: status.id, color });
                  }}
                />
                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                  <IconButton label="위로" disabled={pending || index === 0} onClick={() => void move(status.id, -1)}>
                    ↑
                  </IconButton>
                  <IconButton
                    label="아래로"
                    disabled={pending || index === catalog.statuses.length - 1}
                    onClick={() => void move(status.id, 1)}
                  >
                    ↓
                  </IconButton>
                  <span style={{ flex: 1 }} />
                  <span
                    aria-hidden
                    style={{ width: 8, height: 8, borderRadius: 99, background: tokens.dot, flex: '0 0 auto' }}
                  />
                </div>
                {confirming ? (
                  <div
                    style={{
                      padding: 8,
                      borderRadius: 8,
                      background: 'var(--bs-well)',
                      color: 'var(--bs-secondary)',
                      fontSize: 12,
                    }}
                  >
                    <p style={{ margin: '0 0 8px' }}>문서 {count}개가 상태 없음으로 표시됩니다</p>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => {
                          void run({ op: 'remove', id: status.id })
                            .then((removed) => {
                              if (removed) setConfirmId(null);
                            })
                            .catch(() => undefined);
                        }}
                        style={quietButton}
                      >
                        삭제
                      </button>
                      <button type="button" disabled={pending} onClick={() => setConfirmId(null)} style={quietButton}>
                        취소
                      </button>
                    </div>
                  </div>
                ) : (
                  <button type="button" disabled={pending} onClick={() => setConfirmId(status.id)} style={quietButton}>
                    삭제
                  </button>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div role="listbox" aria-label="상태" style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <PickRow selected={selectedStatusId === null} label="상태 없음" onPick={() => choose({ op: 'clear' })} />
          {catalog.statuses.map((status) => {
            const tokens = statusColorTokens(status.color);
            return (
              <PickRow
                key={status.id}
                selected={selectedStatusId === status.id}
                label={status.name}
                dot={tokens.dot}
                onPick={() => choose({ op: 'set', statusId: status.id })}
              />
            );
          })}
        </div>
      )}

      <div style={{ height: 1, background: 'var(--bs-border)', margin: '2px 0' }} />

      <form
        style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
        onSubmit={(event) => {
          event.preventDefault();
          void addStatus();
        }}
      >
        <input
          value={draftName}
          aria-label="상태 추가"
          placeholder="+ 상태 추가"
          disabled={pending}
          onChange={(event) => setDraftName(event.target.value)}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (isImeConfirm(event)) return;
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void addStatus();
          }}
          style={fieldStyle}
        />
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <ColorDots value={draftColor} disabled={pending} onPick={setDraftColor} />
          <button type="submit" disabled={pending || draftName.trim().length === 0} style={primaryButton}>
            추가
          </button>
        </div>
      </form>

      <button
        type="button"
        aria-pressed={managing}
        onClick={() => {
          setManaging((value) => !value);
          setConfirmId(null);
        }}
        style={{
          ...quietButton,
          background: managing ? 'var(--bs-well)' : 'transparent',
          color: 'var(--bs-secondary)',
        }}
      >
        {managing ? '편집 완료' : '상태 편집'}
      </button>
    </div>
  );
}

function PickRow({
  selected,
  label,
  dot,
  onPick,
}: {
  selected: boolean;
  label: string;
  dot?: string;
  onPick: () => void;
}) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      onClick={onPick}
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        minHeight: 30,
        padding: '4px 8px',
        border: 0,
        borderRadius: 8,
        background: selected ? 'var(--bs-well)' : 'transparent',
        color: dot ? 'var(--bs-ink)' : 'var(--bs-muted)',
        textAlign: 'left',
        cursor: 'pointer',
        font: 'inherit',
      }}
    >
      <span
        aria-hidden
        style={{
          width: 8,
          height: 8,
          borderRadius: 99,
          flex: '0 0 auto',
          background: dot ?? 'transparent',
          border: dot ? 'none' : '1px solid var(--bs-border)',
        }}
      />
      <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
      {selected ? <CheckMark /> : null}
    </button>
  );
}

function ColorDots({
  value,
  onPick,
  disabled,
}: {
  value: StatusColor | null;
  onPick: (color: StatusColor) => void;
  disabled?: boolean;
}) {
  return (
    <div role="listbox" aria-label="색" style={{ display: 'flex', gap: 6, flex: 1 }}>
      {STATUS_COLOR_LIST.map((color) => {
        const tokens = statusColorTokens(color);
        const selected = value === color;
        return (
          <button
            key={color}
            type="button"
            role="option"
            aria-label={COLOR_LABELS[color]}
            aria-selected={selected}
            disabled={disabled}
            onClick={() => onPick(color)}
            style={{
              width: 14,
              height: 14,
              padding: 0,
              borderRadius: 99,
              background: tokens.dot,
              border: selected ? '2px solid var(--bs-ink)' : '1px solid var(--bs-border)',
              boxShadow: selected ? '0 0 0 1px var(--bs-card)' : 'none',
              cursor: disabled ? 'default' : 'pointer',
            }}
          />
        );
      })}
    </div>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: string;
}) {
  return (
    <button type="button" aria-label={label} disabled={disabled} onClick={onClick} style={iconButton}>
      {children}
    </button>
  );
}

function CheckMark() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" style={{ color: 'var(--bs-ink)', flex: '0 0 auto' }}>
      <path d="M2.2 6.2 4.7 8.6 9.8 3.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const fieldStyle = {
  width: '100%',
  boxSizing: 'border-box' as const,
  height: 30,
  padding: '0 8px',
  borderRadius: 8,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-well)',
  color: 'var(--bs-ink)',
  font: 'inherit',
  fontSize: 12,
};

const quietButton = {
  height: 28,
  padding: '0 8px',
  borderRadius: 8,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-card)',
  color: 'var(--bs-secondary)',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};

const primaryButton = {
  height: 28,
  padding: '0 10px',
  borderRadius: 8,
  border: 0,
  background: 'var(--bs-cta)',
  color: 'var(--bs-cta-text)',
  font: 'inherit',
  fontSize: 12,
  cursor: 'pointer',
};

const iconButton = {
  width: 26,
  height: 26,
  padding: 0,
  borderRadius: 8,
  border: '1px solid var(--bs-border)',
  background: 'var(--bs-card)',
  color: 'var(--bs-secondary)',
  font: 'inherit',
  cursor: 'pointer',
};
