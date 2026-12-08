import { useMemo, useState } from 'react';
import { parseGenUiSpec } from './parser';
import type { GenUiComponent } from './types';

function renderComponent(component: GenUiComponent, index: number) {
  switch (component.type) {
    case 'metrics':
      return (
        <div key={index} className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(120px, 1fr))' }}>
          {component.items.map((item, idx) => (
            <div
              key={idx}
              className="rounded-lg px-3 py-2"
              style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}
            >
              <div style={{ fontSize: 11, color: 'var(--bs-muted)' }}>{item.label}</div>
              <div className="mt-0.5 font-semibold" style={{ fontSize: 16, color: 'var(--bs-ink)' }}>
                {item.value}
              </div>
              {item.delta ? (
                <div className="mt-0.5" style={{ fontSize: 11, color: 'var(--bs-accent)' }}>
                  {item.delta}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      );

    case 'bar_chart': {
      const max = Math.max(...component.items.map((item) => item.value), 1);
      return (
        <div key={index} className="space-y-2">
          {component.title ? (
            <div className="font-medium" style={{ fontSize: 12, color: 'var(--bs-secondary)' }}>
              {component.title}
            </div>
          ) : null}
          <div className="space-y-1.5">
            {component.items.map((item, idx) => {
              const pct = Math.max(4, Math.round((item.value / max) * 100));
              return (
                <div key={idx} className="space-y-0.5">
                  <div className="flex items-center justify-between" style={{ fontSize: 12 }}>
                    <span style={{ color: 'var(--bs-ink)' }}>{item.label}</span>
                    <span className="bs-mono" style={{ fontSize: 11, color: 'var(--bs-secondary)' }}>
                      {item.value}
                      {item.unit ? ` ${item.unit}` : ''}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--bs-well)' }}>
                    <div
                      className="h-full rounded-full"
                      style={{ width: `${pct}%`, background: 'var(--bs-accent)' }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
    }

    case 'table':
      return (
        <div key={index} className="space-y-1.5 overflow-x-auto">
          {component.title ? (
            <div className="font-medium" style={{ fontSize: 12, color: 'var(--bs-secondary)' }}>
              {component.title}
            </div>
          ) : null}
          <table className="w-full border-collapse text-left" style={{ fontSize: 12 }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--bs-border)' }}>
                {component.columns.map((col, idx) => (
                  <th key={idx} className="px-2 py-1.5 font-medium" style={{ color: 'var(--bs-muted)' }}>
                    {col}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {component.rows.map((row, rowIdx) => (
                <tr key={rowIdx} style={{ borderBottom: '1px solid var(--bs-border)' }}>
                  {row.map((cell, cellIdx) => (
                    <td key={cellIdx} className="px-2 py-1.5" style={{ color: 'var(--bs-ink)' }}>
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );

    case 'progress':
      return (
        <div key={index} className="space-y-2">
          {component.items.map((item, idx) => (
            <div key={idx} className="space-y-1">
              <div className="flex items-center justify-between" style={{ fontSize: 12 }}>
                <span style={{ color: 'var(--bs-ink)' }}>{item.label}</span>
                <span className="bs-mono" style={{ fontSize: 11, color: 'var(--bs-secondary)' }}>
                  {item.percent}%{item.note ? ` · ${item.note}` : ''}
                </span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full" style={{ background: 'var(--bs-well)' }}>
                <div
                  className="h-full rounded-full"
                  style={{ width: `${item.percent}%`, background: 'var(--bs-accent)' }}
                />
              </div>
            </div>
          ))}
        </div>
      );

    case 'callout': {
      const borderColor =
        component.tone === 'accent'
          ? 'var(--bs-accent)'
          : component.tone === 'warning'
            ? 'var(--bs-running)'
            : 'var(--bs-approval)';
      return (
        <div
          key={index}
          className="rounded-lg px-3 py-2"
          style={{
            background: 'var(--bs-well)',
            borderLeft: `3px solid ${borderColor}`,
          }}
        >
          {component.title ? (
            <div className="font-medium" style={{ fontSize: 12, color: 'var(--bs-ink)' }}>
              {component.title}
            </div>
          ) : null}
          <div style={{ fontSize: 12, color: 'var(--bs-secondary)' }}>{component.body}</div>
        </div>
      );
    }
  }
}

export function GenUiBlock({ source }: { source: string }) {
  const [showRaw, setShowRaw] = useState(false);
  const spec = useMemo(() => parseGenUiSpec(source), [source]);

  if (!spec) {
    return (
      <pre
        className="bs-mono overflow-x-auto rounded-lg p-3"
        style={{ background: 'var(--bs-well)', fontSize: 'var(--bs-mono-size)', color: 'var(--bs-ink)' }}
      >
        <code>{source}</code>
      </pre>
    );
  }

  return (
    <div
      className="my-2 overflow-hidden rounded-xl"
      style={{
        background: 'var(--bs-card)',
        border: '1px solid var(--bs-border)',
      }}
    >
      <div
        className="flex items-center justify-between px-3 py-2"
        style={{ borderBottom: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}
      >
        <div className="min-w-0">
          <div className="truncate font-medium" style={{ fontSize: 12, color: 'var(--bs-ink)' }}>
            {spec.title ?? 'Generative UI'}
            {spec.partial ? (
              <span className="ml-2" style={{ fontSize: 11, color: 'var(--bs-muted)' }}>
                streaming…
              </span>
            ) : null}
          </div>
          {spec.subtitle ? (
            <div className="truncate" style={{ fontSize: 11, color: 'var(--bs-muted)' }}>
              {spec.subtitle}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          className="rounded-md px-2 py-0.5"
          style={{
            fontSize: 11,
            color: 'var(--bs-secondary)',
            border: '1px solid var(--bs-border)',
            background: 'var(--bs-card)',
          }}
          onClick={() => setShowRaw((prev) => !prev)}
        >
          {showRaw ? 'UI' : 'JSON'}
        </button>
      </div>
      {showRaw ? (
        <pre
          className="bs-mono overflow-x-auto p-3"
          style={{ fontSize: 12, color: 'var(--bs-ink)', margin: 0 }}
        >
          <code>{source}</code>
        </pre>
      ) : (
        <div className="space-y-3 p-3">
          {spec.components.map((component, idx) => renderComponent(component, idx))}
        </div>
      )}
    </div>
  );
}
