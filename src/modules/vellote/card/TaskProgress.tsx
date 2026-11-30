export type TaskProgressProps = {
  done: number;
  total: number;
};

export function TaskProgress({ done, total }: TaskProgressProps) {
  if (total === 0) return null;
  const width = Math.min(100, Math.max(0, (done / total) * 100));
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      aria-label={`${done}/${total}`}
      style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}
    >
      <span style={{ color: 'var(--bs-muted)', fontSize: 11, fontVariantNumeric: 'tabular-nums', flex: '0 0 auto' }}>
        {done}/{total}
      </span>
      <span aria-hidden style={{ flex: 1, height: 2, borderRadius: 99, background: 'var(--bs-well)', overflow: 'hidden' }}>
        <span style={{ display: 'block', width: `${width}%`, height: 2, background: 'var(--bs-ink)' }} />
      </span>
    </div>
  );
}
