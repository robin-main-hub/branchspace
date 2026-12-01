/** @vitest-environment jsdom */
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactFlowProps } from '@xyflow/react';
import { BranchCanvas } from '../../../components/canvas/BranchCanvas';
import { useSettingsStore } from '../../../store/settings-store';
import {
  useCanvasPanGesture,
  type CanvasPanFlow,
  type CanvasPanViewport,
} from '../useCanvasPanGesture';

const captured = vi.hoisted(() => ({
  props: undefined as ReactFlowProps | undefined,
}));

const flow = vi.hoisted(() => ({
  fitView: vi.fn().mockResolvedValue(undefined),
  getViewport: (): CanvasPanViewport => ({ x: 0, y: 0, zoom: 1 }),
  setViewport: vi.fn().mockResolvedValue(undefined),
  screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x, y }),
  getEdges: () => [],
  zoomIn: vi.fn().mockResolvedValue(undefined),
  zoomOut: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@xyflow/react', async () => {
  const actual = await vi.importActual<typeof import('@xyflow/react')>('@xyflow/react');
  return {
    ...actual,
    useReactFlow: () => flow,
    ReactFlow: (props: ReactFlowProps) => {
      captured.props = props;
      return <div data-testid="flow" />;
    },
    Background: () => null,
    MiniMap: () => null,
  };
});

function makeFlow(start: CanvasPanViewport): { flow: CanvasPanFlow; viewport: CanvasPanViewport } {
  const state = { ...start };
  const setViewport = vi.fn((next: CanvasPanViewport) => {
    state.x = next.x;
    state.y = next.y;
    state.zoom = next.zoom;
    return Promise.resolve();
  });
  return {
    flow: { getViewport: () => ({ ...state }), setViewport },
    viewport: state,
  };
}

type HarnessProps = {
  flow: CanvasPanFlow;
  onPanEnd?: (viewport: CanvasPanViewport) => void;
};

function Harness({ flow: panFlow, onPanEnd }: HarnessProps) {
  const ref = useRef<HTMLDivElement>(null);
  useCanvasPanGesture({ containerRef: ref, flow: panFlow, onPanEnd });
  return <div ref={ref} data-testid="canvas"><span data-testid="pane" /></div>;
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

function render(node: React.ReactNode): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root?.render(node));
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  captured.props = undefined;
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useCanvasPanGesture', () => {
  it('prevents middle-button default and pans by the exact pointer delta', () => {
    const { flow: panFlow } = makeFlow({ x: 10, y: 20, zoom: 1.5 });
    const setViewport = panFlow.setViewport as ReturnType<typeof vi.fn>;
    const onPanEnd = vi.fn();
    render(<Harness flow={panFlow} onPanEnd={onPanEnd} />);
    const canvas = host!.querySelector('[data-testid="canvas"]');
    expect(canvas).toBeInstanceOf(HTMLDivElement);

    const down = new MouseEvent('mousedown', { button: 1, clientX: 100, clientY: 100, bubbles: true, cancelable: true });
    act(() => { canvas!.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);

    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 135, clientY: 175, bubbles: true })); });
    expect(setViewport).toHaveBeenLastCalledWith({ x: 45, y: 95, zoom: 1.5 });

    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { button: 1, bubbles: true })); });
    expect(onPanEnd).toHaveBeenLastCalledWith({ x: 45, y: 95, zoom: 1.5 });
  });

  it('removes drag listeners on mouseup so further movement cannot pan', () => {
    const { flow: panFlow } = makeFlow({ x: 0, y: 0, zoom: 1 });
    const setViewport = panFlow.setViewport as ReturnType<typeof vi.fn>;
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    render(<Harness flow={panFlow} />);
    const canvas = host!.querySelector('[data-testid="canvas"]');

    act(() => { canvas!.dispatchEvent(new MouseEvent('mousedown', { button: 1, clientX: 10, clientY: 10, bubbles: true, cancelable: true })); });
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 20, clientY: 30, bubbles: true })); });
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { button: 1, bubbles: true })); });
    const callsAfterUp = setViewport.mock.calls.length;
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 90, clientY: 90, bubbles: true })); });

    expect(setViewport.mock.calls.length).toBe(callsAfterUp);
    const removed = removeSpy.mock.calls.map(([type]) => type);
    expect(removed).toEqual(expect.arrayContaining(['mousemove', 'mouseup', 'blur']));
  });

  it('removes every window listener on unmount during an active drag', () => {
    const { flow: panFlow } = makeFlow({ x: 0, y: 0, zoom: 1 });
    const setViewport = panFlow.setViewport as ReturnType<typeof vi.fn>;
    const removeSpy = vi.spyOn(window, 'removeEventListener');
    render(<Harness flow={panFlow} />);
    const canvas = host!.querySelector('[data-testid="canvas"]');

    act(() => { canvas!.dispatchEvent(new MouseEvent('mousedown', { button: 1, clientX: 10, clientY: 10, bubbles: true, cancelable: true })); });
    const callsBeforeUnmount = setViewport.mock.calls.length;
    act(() => root?.unmount());
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 80, clientY: 80, bubbles: true })); });

    expect(setViewport.mock.calls.length).toBe(callsBeforeUnmount);
    const removed = removeSpy.mock.calls.map(([type]) => type);
    expect(removed).toEqual(expect.arrayContaining(['mousemove', 'mouseup', 'blur', 'keydown', 'keyup']));
  });

  it('pans with Space plus left-button drag and avoids node/input typing targets', () => {
    const { flow: panFlow } = makeFlow({ x: 2, y: 4, zoom: 1 });
    const setViewport = panFlow.setViewport as ReturnType<typeof vi.fn>;
    render(<Harness flow={panFlow} />);
    const canvas = host!.querySelector('[data-testid="canvas"]');

    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true })); });
    const down = new MouseEvent('mousedown', { button: 0, clientX: 50, clientY: 60, bubbles: true, cancelable: true });
    act(() => { canvas!.dispatchEvent(down); });
    expect(down.defaultPrevented).toBe(true);
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 55, clientY: 70, bubbles: true })); });
    expect(setViewport).toHaveBeenLastCalledWith({ x: 7, y: 14, zoom: 1 });
    act(() => { window.dispatchEvent(new MouseEvent('mouseup', { button: 0, bubbles: true })); });

    const input = document.createElement('input');
    document.body.appendChild(input);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true })); });
    act(() => { input.dispatchEvent(new MouseEvent('mousedown', { button: 0, clientX: 0, clientY: 0, bubbles: true, cancelable: true })); });
    const calls = setViewport.mock.calls.length;
    act(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 500, clientY: 500, bubbles: true })); });
    expect(setViewport.mock.calls.length).toBe(calls);
    input.remove();
  });
});

describe('BranchCanvas pan props', () => {
  it('always allows left-button pane panning in both gesture presets', () => {
    const original = useSettingsStore.getState().config;
    render(<BranchCanvas />);

    expect(captured.props?.panOnDrag).toEqual([0]);
    expect(captured.props?.selectionOnDrag).toBe(false);
    expect(captured.props?.selectionKeyCode).toBe('Shift');
    expect(captured.props?.multiSelectionKeyCode).toBe('Shift');
    expect(captured.props?.panOnScroll).toBe(true);

    act(() => {
      useSettingsStore.setState({ config: { ...original, navigation: { ...original.navigation, gesturePreset: 'mouse' } } });
    });
    expect(captured.props?.panOnDrag).toEqual([0]);
    expect(captured.props?.selectionOnDrag).toBe(false);
    expect(captured.props?.selectionKeyCode).toBe('Shift');
    expect(captured.props?.multiSelectionKeyCode).toBe('Shift');
    expect(captured.props?.panOnScroll).toBe(false);

    act(() => { useSettingsStore.setState({ config: original }); });
  });
});
