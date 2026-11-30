/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CanvasSidebar } from '../CanvasSidebar';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { resetSyncStoreForTests } from '../../../store/sync-store';

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

function buttonByLabel(host: HTMLElement, label: string): HTMLButtonElement {
  const button = host.querySelector(`button[aria-label="${label}"]`);
  if (!(button instanceof HTMLButtonElement)) throw new Error(`Missing button ${label}`);
  return button;
}

describe('CanvasSidebar delete confirmation', () => {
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

  it('does not delete a board until the inline 삭제 confirmation is clicked', async () => {
    const deleteBoard = vi.fn(async () => undefined);
    useBoardStore.setState({
      sidebarOpen: true,
      folders: [],
      boards: [{ id: 'board-a', name: 'Board A', createdAt: 1, updatedAt: 1 }],
      document: null,
      deleteBoard,
    });
    await act(async () => {
      root?.render(<CanvasSidebar />);
    });
    const container = host!;
    click(buttonByLabel(container, 'Delete Board A'));
    expect(deleteBoard).not.toHaveBeenCalled();
    expect(container.textContent).toContain('삭제할까요?');

    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '삭제');
    if (!confirm) throw new Error('Missing delete confirmation');
    click(confirm);
    expect(deleteBoard).toHaveBeenCalledWith('board-a');
  });

  it('requires an inline confirmation before deleting a folder', async () => {
    const deleteFolder = vi.fn(async () => undefined);
    useBoardStore.setState({
      sidebarOpen: true,
      folders: ['Clients'],
      boards: [{ id: 'board-a', name: 'Board A', folder: 'Clients', createdAt: 1, updatedAt: 1 }],
      document: null,
      deleteFolder,
    });
    await act(async () => {
      root?.render(<CanvasSidebar />);
    });
    const container = host!;
    click(buttonByLabel(container, 'Delete folder Clients'));
    expect(deleteFolder).not.toHaveBeenCalled();
    expect(container.textContent).toContain('삭제할까요?');

    const confirm = [...container.querySelectorAll('button')].find((button) => button.textContent?.trim() === '삭제');
    if (!confirm) throw new Error('Missing delete confirmation');
    click(confirm);
    expect(deleteFolder).toHaveBeenCalledWith('Clients');
  });
});
