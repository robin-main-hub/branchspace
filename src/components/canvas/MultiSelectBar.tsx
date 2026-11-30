import {
  AlignHorizontalSpaceBetween,
  AlignVerticalJustifyStart,
  AlignVerticalSpaceBetween,
  Copy,
  Group,
  Layers,
  Trash2,
} from 'lucide-react';
import { useBoardStore } from '../../store/board-store';

const icon = { strokeWidth: 1.75, size: 16 } as const;

export function MultiSelectBar() {
  const selected = useBoardStore((state) => state.selectedNodeIds);
  const alignTop = useBoardStore((state) => state.alignTop);
  const distributeHorizontal = useBoardStore((state) => state.distributeHorizontal);
  const distributeVertical = useBoardStore((state) => state.distributeVertical);
  const groupSelected = useBoardStore((state) => state.groupSelected);
  const stackSelected = useBoardStore((state) => state.stackSelected);
  const duplicateSelected = useBoardStore((state) => state.duplicateSelected);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  if (selected.length < 2) return null;
  const canDistribute = selected.length >= 3;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-20 z-30 flex justify-center">
      <div
        className="pointer-events-auto flex items-center gap-1 px-2 py-1"
        style={{
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 'var(--bs-radius-node)',
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        role="toolbar"
        aria-label="Selection"
      >
        <span
          className="mx-1 inline-flex h-6 min-w-6 items-center justify-center rounded-full px-2"
          style={{ background: 'var(--bs-ink)', color: 'var(--bs-cta-text)', fontSize: 12 }}
        >
          {selected.length}
        </span>
        <BarButton label="Align top" onClick={() => void alignTop()}>
          <AlignVerticalJustifyStart {...icon} />
        </BarButton>
        <BarButton label="Distribute horizontally" disabled={!canDistribute} onClick={() => void distributeHorizontal()}>
          <AlignHorizontalSpaceBetween {...icon} />
        </BarButton>
        <BarButton label="Distribute vertically" disabled={!canDistribute} onClick={() => void distributeVertical()}>
          <AlignVerticalSpaceBetween {...icon} />
        </BarButton>
        <BarButton label="Group" onClick={() => void groupSelected()}>
          <Group {...icon} />
        </BarButton>
        <BarButton label="Deck" onClick={() => void stackSelected()}>
          <Layers {...icon} />
        </BarButton>
        <BarButton label="Duplicate" onClick={() => void duplicateSelected()}>
          <Copy {...icon} />
        </BarButton>
        <BarButton label="Delete" onClick={() => void deleteNodes(selected)}>
          <Trash2 {...icon} />
        </BarButton>
      </div>
    </div>
  );
}

function BarButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-8 items-center gap-1 rounded-lg px-2 transition-transform active:scale-[0.97] disabled:opacity-40"
      style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)' }}
    >
      {children}
      <span className="hidden md:inline" style={{ color: 'var(--bs-ink)', fontSize: 12 }}>
        {label}
      </span>
    </button>
  );
}
