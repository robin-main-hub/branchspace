import { useEffect } from 'react';
import { AlertCircle, Check, X } from 'lucide-react';
import { useBoardStore } from '../../store/board-store';

const icon = { strokeWidth: 1.75, size: 14 } as const;

export function ToastStack() {
  const toasts = useBoardStore((state) => state.toasts);
  const dismissToast = useBoardStore((state) => state.dismissToast);

  useEffect(() => {
    if (toasts.length === 0) return;
    const latest = toasts[toasts.length - 1];
    if (!latest) return;
    const timer = window.setTimeout(() => dismissToast(latest.id), 5200);
    return () => window.clearTimeout(timer);
  }, [dismissToast, toasts]);

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-60 flex w-80 flex-col gap-2" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className="pointer-events-auto flex items-start gap-2 rounded-xl px-3 py-2"
          style={{
            background: 'var(--bs-card)',
            border: `1px solid ${toast.tone === 'error' ? '#DC2626' : 'var(--bs-border)'}`,
            boxShadow: 'var(--bs-node-shadow)',
            color: 'var(--bs-ink)',
          }}
        >
          {toast.tone === 'error' ? <AlertCircle {...icon} color="#DC2626" /> : <Check {...icon} color="#16A34A" />}
          <p className="min-w-0 flex-1 text-xs leading-5">{toast.message}</p>
          <button type="button" aria-label="Dismiss notification" className="rounded-md p-0.5" onClick={() => dismissToast(toast.id)}>
            <X {...icon} />
          </button>
        </div>
      ))}
    </div>
  );
}
