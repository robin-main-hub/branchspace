/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetBoardSessionForTests } from '../../../store/board-store';
import { NodeShell } from '../NodeShell';

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('NodeShell per-card font size', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetBoardSessionForTests();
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

  function renderShell(fontSize: number | undefined, onFontSizeChange: (next: number | undefined) => void): void {
    act(() => {
      root?.render(
        <ReactFlowProvider>
          <NodeShell
            id="node-1"
            title="카드"
            fontSize={fontSize}
            onFontSizeChange={onFontSizeChange}
          >
            <div>본문</div>
          </NodeShell>
        </ReactFlowProvider>,
      );
    });
  }

  it('toggles the popover and reports size steps', () => {
    const onFontSizeChange = vi.fn();
    renderShell(13, onFontSizeChange);
    const trigger = host?.querySelector('button[aria-label="글자 크기"]');
    expect(trigger?.textContent).toBe('Aa');
    expect(host?.querySelector('[aria-label="카드 글자 크기"]')).toBeNull();
    if (!trigger) throw new Error('font trigger missing');
    click(trigger);
    expect(host?.querySelector('[aria-label="카드 글자 크기"]')).not.toBeNull();
    const increase = host?.querySelector('button[aria-label="글자 크게"]');
    if (!increase) throw new Error('increase button missing');
    click(increase);
    expect(onFontSizeChange).toHaveBeenCalledWith(14);
    const reset = host?.querySelector('button[aria-label="기본 글자 크기로"]');
    if (!reset) throw new Error('reset button missing');
    click(reset);
    expect(onFontSizeChange).toHaveBeenCalledWith(undefined);
  });

  it('marks customized sizes and closes on Escape', () => {
    const onFontSizeChange = vi.fn();
    renderShell(16, onFontSizeChange);
    expect(host?.querySelector('button[aria-label="글자 크기"]')?.textContent).toBe('Aa•');
    expect(host?.querySelector('.relative')?.getAttribute('style')).toContain('--bs-node-font-size: 16px');
    const trigger = host?.querySelector('button[aria-label="글자 크기"]');
    if (!trigger) throw new Error('font trigger missing');
    click(trigger);
    expect(host?.querySelector('[aria-label="카드 글자 크기"]')).not.toBeNull();
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(host?.querySelector('[aria-label="카드 글자 크기"]')).toBeNull();
  });
});
