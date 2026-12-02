/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultAppConfig, defaultModelGroups } from '../../../lib/api';
import type { BoardDocument, ContextMode } from '../../../lib/bindings';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { useSettingsStore } from '../../../store/settings-store';
import { FlushComposer } from '../FlushComposer';

function boardWith(contextMode: ContextMode, incoming: boolean): BoardDocument {
  return {
    id: 'board-composer',
    name: 'Composer test',
    revision: 1,
    viewMode: 'canvas',
    lastViewport: { x: 0, y: 0, zoom: 1 },
    createdAt: 1,
    updatedAt: 1,
    nodes: [
      {
        id: 'source-node',
        type: 'chat',
        position: { x: 0, y: 0 },
        data: { kind: 'chat', chatMode: 'chat', contextMode: 'smart', messages: [], isStreaming: false },
      },
      {
        id: 'target-node',
        type: 'chat',
        position: { x: 600, y: 0 },
        data: { kind: 'chat', chatMode: 'chat', contextMode, messages: [], isStreaming: false },
      },
    ],
    edges: incoming ? [{ id: 'edge-composer', source: 'source-node', target: 'target-node' }] : [],
  };
}

describe('FlushComposer compact controls', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetBoardSessionForTests();
    useSettingsStore.setState({ config: defaultAppConfig(), modelGroups: defaultModelGroups(), loaded: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host?.remove();
    root = null;
    host = null;
  });

  it('renders compact single-line context labels', () => {
    useBoardStore.setState({ document: boardWith('smart', true) });
    act(() => {
      root?.render(<FlushComposer nodeId="target-node" streaming={false} onSend={() => undefined} onStop={() => undefined} />);
    });

    const contextButton = host?.querySelector('button[aria-label="들어오는 컨텍스트 1개, 요약 컨텍스트"]');
    expect(contextButton?.textContent).toBe('요약 (1)');
    expect(contextButton?.className).toContain('whitespace-nowrap');

    act(() => {
      useBoardStore.setState({ document: boardWith('isolated', true) });
    });
    const isolatedButton = host?.querySelector('button[aria-label="들어오는 컨텍스트 1개, 분리 컨텍스트"]');
    expect(isolatedButton?.textContent).toBe('분리 (1)');

    act(() => {
      useBoardStore.setState({ document: boardWith('smart', false) });
    });
    const emptyContextButton = host?.querySelector('button[aria-label="들어오는 컨텍스트 0개, 요약 컨텍스트"]');
    expect(emptyContextButton?.textContent).toBe('요약');
  });

  it('renders a circular icon-only send button with shortcut tooltip', () => {
    Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
    useBoardStore.setState({ document: boardWith('smart', false) });
    act(() => {
      root?.render(<FlushComposer nodeId="target-node" streaming={false} onSend={() => undefined} onStop={() => undefined} />);
    });

    const sendButton = host?.querySelector('button[aria-label="전송"]');
    expect(sendButton).toBeInstanceOf(HTMLButtonElement);
    expect(sendButton?.getAttribute('title')).toBe('전송 (⌘↩)');
    expect(sendButton?.className).toContain('bs-send-button');
    expect(sendButton?.querySelector('svg')).not.toBeNull();
    expect(sendButton?.textContent).toBe('');
    expect(host?.querySelector('.bs-send-caption')).toBeNull();
  });
});
