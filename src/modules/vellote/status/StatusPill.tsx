import { useState } from 'react';
import { Popover } from '../../../components/ui/Popover';
import type { StatusCatalog, StatusCatalogOp, StatusPatch } from '../types';
import { StatusPopover } from './StatusPopover';
import { statusColorTokens } from './status-colors';

export type StatusPillProps = {
  catalog: StatusCatalog;
  statusId: string | null;
  affectedCountByStatusId: Readonly<Record<string, number>>;
  onSelect: (patch: StatusPatch) => void;
  onCatalogOp: (op: StatusCatalogOp) => Promise<void> | void;
  disabled?: boolean;
};

export function StatusPill({
  catalog,
  statusId,
  affectedCountByStatusId,
  onSelect,
  onCatalogOp,
  disabled = false,
}: StatusPillProps) {
  const [open, setOpen] = useState(false);
  const status = catalog.statuses.find((item) => item.id === statusId) ?? null;
  const tokens = status ? statusColorTokens(status.color) : null;
  const label = status?.name ?? '상태 없음';

  return (
    <Popover
      open={open && !disabled}
      onClose={() => setOpen(false)}
      align="left"
      width={280}
      ariaLabel="상태"
      anchor={(
        <button
          type="button"
          disabled={disabled}
          aria-expanded={open}
          aria-haspopup="dialog"
          className="nodrag nopan nowheel"
          onPointerDown={stopCanvas}
          onMouseDown={stopCanvas}
          onDoubleClick={stopCanvas}
          onClick={(event) => {
            event.stopPropagation();
            if (!disabled) setOpen((value) => !value);
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            maxWidth: '100%',
            height: 24,
            padding: '0 8px',
            borderRadius: 999,
            border: '1px solid var(--bs-border)',
            background: tokens?.bg ?? 'transparent',
            color: status ? 'var(--bs-ink)' : 'var(--bs-muted)',
            font: 'inherit',
            fontSize: 12,
            lineHeight: 1,
            cursor: disabled ? 'default' : 'pointer',
            opacity: disabled ? 0.55 : 1,
          }}
        >
          <span
            aria-hidden
            style={{
              width: 7,
              height: 7,
              borderRadius: 99,
              flex: '0 0 auto',
              background: tokens?.dot ?? 'transparent',
              border: tokens ? 'none' : '1px solid var(--bs-border)',
            }}
          />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        </button>
      )}
    >
      <StatusPopover
        catalog={catalog}
        selectedStatusId={status?.id ?? null}
        affectedCountByStatusId={affectedCountByStatusId}
        onSelect={onSelect}
        onCatalogOp={onCatalogOp}
        onClose={() => setOpen(false)}
      />
    </Popover>
  );
}

function stopCanvas(event: { stopPropagation: () => void; preventDefault?: () => void }): void {
  event.stopPropagation();
}
