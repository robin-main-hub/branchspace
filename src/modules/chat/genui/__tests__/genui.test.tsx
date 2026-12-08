/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GenUiBlock } from '../GenUiBlock';
import { parseGenUiSpec } from '../parser';

describe('parseGenUiSpec', () => {
  it('parses full multi-component Generative UI specs and clamps progress percentages', () => {
    const raw = JSON.stringify({
      title: 'Model Benchmark',
      subtitle: 'xAI Grok vs peers',
      components: [
        { type: 'metrics', items: [{ label: 'Latency', value: '420ms', delta: '-18%' }] },
        { type: 'bar_chart', title: 'Throughput', items: [{ label: 'grok-4.7', value: 92, unit: 'tok/s' }] },
        { type: 'table', columns: ['Model', 'Context'], rows: [['grok-4.7', '256K']] },
        { type: 'progress', items: [{ label: 'Coverage', percent: 145, note: 'clamped' }] },
        { type: 'callout', tone: 'accent', title: 'Note', body: 'All checks passed.' },
      ],
    });
    const parsed = parseGenUiSpec(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.title).toBe('Model Benchmark');
    expect(parsed?.components).toHaveLength(5);
    const progress = parsed?.components[3];
    expect(progress?.type).toBe('progress');
    if (progress?.type === 'progress') {
      expect(progress.items[0]?.percent).toBe(100);
    }
  });

  it('recovers completed components progressively while JSON is still streaming', () => {
    const truncated = `{
      "title": "Live Stream",
      "components": [
        {"type": "metrics", "items": [{"label": "Nodes", "value": "12"}]},
        {"type": "callout", "body": "Still typing`;
    const parsed = parseGenUiSpec(truncated);
    expect(parsed).not.toBeNull();
    expect(parsed?.partial).toBe(true);
    expect(parsed?.title).toBe('Live Stream');
    expect(parsed?.components).toHaveLength(1);
    expect(parsed?.components[0]?.type).toBe('metrics');
  });

  it('returns null for invalid or empty specs', () => {
    expect(parseGenUiSpec('not json')).toBeNull();
    expect(parseGenUiSpec('{"components": []}')).toBeNull();
  });
});

describe('GenUiBlock', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it('renders structured widgets and toggles between UI and raw JSON', async () => {
    const spec = JSON.stringify({
      title: 'Canvas Summary',
      components: [
        { type: 'metrics', items: [{ label: 'Branches', value: '4', delta: '+2' }] },
        { type: 'table', columns: ['Provider', 'Status'], rows: [['xAI', 'Ready']] },
      ],
    });
    await act(async () => root.render(<GenUiBlock source={spec} />));
    expect(host.textContent).toContain('Canvas Summary');
    expect(host.textContent).toContain('Branches');
    expect(host.textContent).toContain('xAI');

    const toggle = host.querySelector('button');
    expect(toggle?.textContent).toBe('JSON');
    await act(async () => toggle?.click());
    expect(toggle?.textContent).toBe('UI');
    expect(host.querySelector('pre code')?.textContent).toBe(spec);
  });

  it('falls back cleanly to a plain code block on invalid JSON', async () => {
    await act(async () => root.render(<GenUiBlock source="{invalid" />));
    expect(host.querySelector('pre code')?.textContent).toBe('{invalid');
    expect(host.querySelector('button')).toBeNull();
  });
});
