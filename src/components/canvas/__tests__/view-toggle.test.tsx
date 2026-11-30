/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../../App';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { resetSyncStoreForTests } from '../../../store/sync-store';

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installDomShims(): void {
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string): MediaQueryList =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          addListener: () => undefined,
          removeListener: () => undefined,
          dispatchEvent: () => false,
        }) as MediaQueryList,
    });
  }
  if (typeof window.ResizeObserver !== 'function') {
    window.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver;
  }
  if (typeof HTMLElement.prototype.scrollTo !== 'function') {
    HTMLElement.prototype.scrollTo = () => undefined;
  }
}

function viewButton(mode: 'canvas' | 'linear'): HTMLButtonElement {
  const text = mode === 'linear' ? '목록 보기' : '캔버스';
  const match = [...document.querySelectorAll('button')].find((button) => button.textContent?.trim() === text);
  if (!(match instanceof HTMLButtonElement)) throw new Error(`Missing ${mode} view button`);
  return match;
}

function isUpdateDepth(value: unknown): boolean {
  const text = value instanceof Error ? value.message : String(value);
  return /maximum update depth|error #185/i.test(text);
}

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('linear to canvas view toggle', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    installDomShims();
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

  it('toggles canvas to linear to canvas with a selected node and throws nothing', async () => {
    const errors: unknown[] = [];
    const consoleError = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args);
    });
    const onWindowError = (event: ErrorEvent): void => {
      errors.push(event.error ?? event.message);
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
      errors.push(event.reason);
    };
    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onRejection);

    let thrown: unknown = null;
    try {
      await act(async () => {
        root?.render(<App />);
      });
      await act(async () => {
        await useBoardStore.getState().loadInitial();
      });
      for (let attempt = 0; attempt < 20 && !useBoardStore.getState().document; attempt += 1) {
        await settle();
      }
      const loaded = useBoardStore.getState();
      if ((loaded.document?.nodes.length ?? 0) === 0) {
        throw new Error(
          `board did not load ${JSON.stringify({
            boards: loaded.boards,
            viewMode: loaded.viewMode,
            document: loaded.document,
          })}`,
        );
      }

      await act(async () => {
        viewButton('linear').click();
      });
      await settle(30);
      expect(useBoardStore.getState().viewMode).toBe('linear');
      expect(useBoardStore.getState().selectedNodeIds.length).toBeGreaterThan(0);

      await act(async () => {
        viewButton('canvas').click();
      });
      await settle(80);

      expect(useBoardStore.getState().viewMode).toBe('canvas');
      expect(useBoardStore.getState().selectedNodeIds.length).toBeGreaterThan(0);
      expect(document.querySelector('[aria-label="무한 캔버스"]')).toBeTruthy();
    } catch (error) {
      thrown = error;
    } finally {
      consoleError.mockRestore();
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onRejection);
    }

    const depth = [thrown, ...errors].filter(isUpdateDepth);
    expect(depth).toEqual([]);
    expect(thrown).toBeNull();
    expect(errors).toEqual([]);
  });
});
