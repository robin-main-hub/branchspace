/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasSidebar } from '../CanvasSidebar';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { resetSyncStoreForTests } from '../../../store/sync-store';

function doubleClick(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
  });
}

function keyDown(element: Element, key: string): void {
  act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  });
}

function changeValue(element: Element, value: string): void {
  act(() => {
    const input = element as HTMLInputElement;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

describe('CanvasSidebar board rename after Esc', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    resetBoardSessionForTests();
    resetSyncStoreForTests();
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

  it('commits a rename that starts after an Esc-cancelled edit', async () => {
    const renameBoard = vi.fn(async () => undefined);
    useBoardStore.setState({
      sidebarOpen: true,
      folders: [],
      boards: [{ id: 'board-a', name: 'Board A', createdAt: 1, updatedAt: 1 }],
      document: null,
      renameBoard,
    });
    await act(async () => {
      root?.render(<CanvasSidebar />);
    });
    const container = host!;
    const nameButton = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Board A',
    );
    if (!nameButton) throw new Error('Missing board button');

    doubleClick(nameButton);
    const editor = container.querySelector('input[aria-label="Rename Board A"]');
    if (!(editor instanceof HTMLInputElement)) throw new Error('Missing rename editor');
    keyDown(editor, 'Escape');
    expect(renameBoard).not.toHaveBeenCalled();
    expect(container.querySelector('input[aria-label="Rename Board A"]')).toBeNull();

    const nameButtonAgain = [...container.querySelectorAll('button')].find(
      (button) => button.textContent?.trim() === 'Board A',
    );
    if (!nameButtonAgain) throw new Error('Missing board button after Esc');
    doubleClick(nameButtonAgain);
    const retry = container.querySelector('input[aria-label="Rename Board A"]');
    if (!(retry instanceof HTMLInputElement)) throw new Error('Missing retry editor');
    changeValue(retry, 'Board B');
    act(() => {
      retry.blur();
    });
    expect(renameBoard).toHaveBeenCalledWith('board-a', 'Board B');
  });
});
