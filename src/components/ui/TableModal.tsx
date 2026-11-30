import { useEffect, useId, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { isImeConfirm } from '../../lib/ime';
const quietButtonStyle = { background: 'var(--bs-well)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)' } as const;

const icon = { strokeWidth: 1.75, size: 16 } as const;

export function TableModal({
  open,
  title,
  onClose,
  children,
  footer,
  width = 880,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
}) {
  const titleId = useId();
  useEffect(() => {
    if (!open) return undefined;
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing || isImeConfirm(event)) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'color-mix(in srgb, var(--bs-ink) 32%, transparent)' }} onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="flex min-h-0 flex-col overflow-hidden"
        style={{ width, maxWidth: 'calc(100vw - 32px)', maxHeight: 'calc(100vh - 32px)', background: 'var(--bs-card)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)', borderRadius: 16, boxShadow: 'var(--bs-node-shadow)' }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between px-4 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
          <h2 id={titleId} className="text-sm font-medium">{title}</h2>
          <button type="button" aria-label="닫기" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" style={quietButtonStyle} onClick={onClose}>
            <X {...icon} />
          </button>
        </header>
        <div className="min-h-0 flex-1 overflow-auto p-4">{children}</div>
        {footer ? <footer className="px-4 py-3" style={{ borderTop: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>{footer}</footer> : null}
      </div>
    </div>
  );
}
