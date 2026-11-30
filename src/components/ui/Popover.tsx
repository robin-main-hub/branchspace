import { useEffect, useId, useRef, type ReactNode } from 'react';

export type PopoverProps = {
  open: boolean;
  onClose: () => void;
  anchor: ReactNode;
  align?: 'left' | 'right';
  width?: number;
  ariaLabel?: string;
  children: ReactNode;
};

export function Popover({
  open,
  onClose,
  anchor,
  align = 'left',
  width = 280,
  ariaLabel,
  children,
}: PopoverProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent): void {
      const root = rootRef.current;
      const target = event.target;
      if (root && target instanceof Node && root.contains(target)) return;
      onClose();
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onClose]);

  return (
    <div ref={rootRef} style={{ position: 'relative', display: 'inline-flex', maxWidth: '100%' }}>
      {anchor}
      {open ? (
        <div
          id={panelId}
          role="dialog"
          aria-label={ariaLabel ?? '패널'}
          aria-modal={false}
          className="nodrag nopan nowheel"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: align === 'left' ? 0 : undefined,
            right: align === 'right' ? 0 : undefined,
            width,
            zIndex: 40,
            boxSizing: 'border-box',
            padding: 8,
            borderRadius: 12,
            border: '1px solid var(--bs-border)',
            background: 'var(--bs-card)',
            color: 'var(--bs-ink)',
            boxShadow: 'var(--bs-node-shadow)',
            fontSize: 13,
            lineHeight: 1.4,
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}
