/**
 * @vitest-environment jsdom
 */
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ReactFlowProvider } from '@xyflow/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { SketchNode } from '../SketchNode';
import { NoteNode } from '../NoteNode';
import { NodeShell } from '../NodeShell';

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installDomShims(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof window.ResizeObserver !== 'function') {
    window.ResizeObserver = NoopResizeObserver as unknown as typeof ResizeObserver;
  }
  HTMLCanvasElement.prototype.getContext = (() => ({
    setTransform: () => undefined,
    clearRect: () => undefined,
    beginPath: () => undefined,
    moveTo: () => undefined,
    lineTo: () => undefined,
    stroke: () => undefined,
    globalCompositeOperation: 'source-over',
    lineCap: 'round',
    lineJoin: 'round',
    strokeStyle: '#000',
    lineWidth: 1,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,stub';
  HTMLCanvasElement.prototype.setPointerCapture = () => undefined;
  HTMLCanvasElement.prototype.releasePointerCapture = () => undefined;
}

function pointer(type: string, x: number, y: number): MouseEvent {
  return new MouseEvent(type, { bubbles: true, clientX: x, clientY: y });
}

async function settle(ms: number): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

describe('batch B2 node regressions', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    installDomShims();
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

  it('persists a sketch stroke when the pointer is released', async () => {
    await useBoardStore.getState().loadInitial();
    const id = await useBoardStore.getState().addNode('sketch', { x: 0, y: 0 });
    if (!id) throw new Error('missing sketch');
    const node = useBoardStore.getState().document?.nodes.find((item) => item.id === id);
    if (!node) throw new Error('missing sketch');
    const props = {
      id,
      type: 'sketch',
      data: node.data,
      selected: false,
      dragging: false,
      zIndex: 0,
      isConnectable: true,
    } as unknown as ComponentProps<typeof SketchNode>;

    await act(async () => {
      root?.render(<ReactFlowProvider><SketchNode {...props} /></ReactFlowProvider>);
    });
    const canvas = host?.querySelector('canvas');
    if (!canvas) throw new Error('missing canvas');

    act(() => {
      canvas.dispatchEvent(pointer('pointerdown', 10, 10));
      canvas.dispatchEvent(pointer('pointermove', 20, 20));
      canvas.dispatchEvent(pointer('pointerup', 20, 20));
    });
    await settle(500);

    const saved = useBoardStore.getState().document?.nodes.find((item) => item.id === id);
    if (!saved || saved.data.kind !== 'sketch') throw new Error('missing sketch');
    expect(saved.data.strokes).toHaveLength(1);
    expect(saved.data.storageName).toMatch(/^data:image\/png/);
  });

  it('autofocuses and selects the node title editor', async () => {
    await act(async () => {
      root?.render(
        <ReactFlowProvider>
          <NodeShell id="node-title" title="Focus me" />
        </ReactFlowProvider>,
      );
    });
    const title = [...(host?.querySelectorAll('button') ?? [])].find((button) => button.textContent?.trim() === 'Focus me');
    if (!title) throw new Error('missing title button');
    await act(async () => {
      title.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = host?.querySelector('input[aria-label="Node title"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('missing title input');
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe(input.value.length);
  });

  it('autofocuses the note editor when opened', async () => {
    const note = {
      kind: 'note' as const,
      markdown: '',
      size: 'portrait' as const,
      version: 1,
    };
    const props = {
      id: 'note-auto',
      type: 'note',
      data: note,
      selected: false,
      dragging: false,
      zIndex: 0,
      isConnectable: true,
    } as unknown as ComponentProps<typeof NoteNode>;
    await act(async () => {
      root?.render(<ReactFlowProvider><NoteNode {...props} /></ReactFlowProvider>);
    });
    const body = host?.querySelector('.bs-note-grain');
    if (!body) throw new Error('missing note body');
    await act(async () => {
      body.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    const textarea = host?.querySelector('textarea[aria-label="Note markdown"]');
    if (!(textarea instanceof HTMLTextAreaElement)) throw new Error('missing note textarea');
    expect(document.activeElement).toBe(textarea);
  });
});
