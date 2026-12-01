import { useEffect, useRef, useState, type RefObject } from 'react';

export type CanvasPanViewport = { x: number; y: number; zoom: number };

export type CanvasPanFlow = {
  getViewport: () => CanvasPanViewport;
  setViewport: (viewport: CanvasPanViewport) => void | Promise<unknown>;
};

export type UseCanvasPanGestureOptions = {
  containerRef: RefObject<HTMLElement | null>;
  flow: CanvasPanFlow;
  onPanEnd?: (viewport: CanvasPanViewport) => void;
  enabled?: boolean;
};

export type CanvasPanGesture = {
  panning: boolean;
  spaceHeld: boolean;
};

type PanSession = {
  startX: number;
  startY: number;
  startViewport: CanvasPanViewport;
  viewport: CanvasPanViewport;
};

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('[contenteditable="true"]')) return true;
  return target.closest('input, textarea, select') !== null;
}

/**
 * Owns the pan gestures React Flow cannot express with its preset props:
 * middle-button drag anywhere, and Space + left-button drag anywhere.
 *
 * Left-button drag on the empty pane is handled by React Flow via panOnDrag={[0]}.
 * This hook stops propagation when it starts its own sessions so the two paths
 * never pan the same gesture twice.
 */
export function useCanvasPanGesture({
  containerRef,
  flow,
  onPanEnd,
  enabled = true,
}: UseCanvasPanGestureOptions): CanvasPanGesture {
  const flowRef = useRef(flow);
  flowRef.current = flow;
  const onPanEndRef = useRef(onPanEnd);
  onPanEndRef.current = onPanEnd;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  const sessionRef = useRef<PanSession | null>(null);
  const detachRef = useRef<(() => void) | null>(null);
  const spaceHeldRef = useRef(false);
  const [panning, setPanning] = useState(false);
  const [spaceHeld, setSpaceHeld] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const finishPan = (): void => {
      const session = sessionRef.current;
      detachRef.current?.();
      detachRef.current = null;
      sessionRef.current = null;
      setPanning(false);
      if (session) onPanEndRef.current?.(session.viewport);
    };

    const beginPan = (event: MouseEvent): void => {
      if (!enabledRef.current || sessionRef.current) return;
      const startViewport = flowRef.current.getViewport();
      const session: PanSession = {
        startX: event.clientX,
        startY: event.clientY,
        startViewport,
        viewport: startViewport,
      };
      sessionRef.current = session;
      setPanning(true);

      const onMove = (move: MouseEvent): void => {
        const active = sessionRef.current;
        if (!active) return;
        const next: CanvasPanViewport = {
          x: active.startViewport.x + (move.clientX - active.startX),
          y: active.startViewport.y + (move.clientY - active.startY),
          zoom: active.startViewport.zoom,
        };
        active.viewport = next;
        void flowRef.current.setViewport(next);
      };
      const onUp = (): void => finishPan();
      const onBlur = (): void => finishPan();
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('blur', onBlur);
      detachRef.current = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('blur', onBlur);
      };
    };

    const onMouseDown = (event: MouseEvent): void => {
      if (!enabledRef.current) return;
      const middleButton = event.button === 1;
      const spaceLeftButton = event.button === 0 && spaceHeldRef.current && !isTypingTarget(event.target);
      if (!middleButton && !spaceLeftButton) return;
      event.preventDefault();
      event.stopPropagation();
      beginPan(event);
    };

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.code !== 'Space' || isTypingTarget(event.target) || event.defaultPrevented) return;
      if (!spaceHeldRef.current) {
        spaceHeldRef.current = true;
        setSpaceHeld(true);
      }
      event.preventDefault();
    };

    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.code !== 'Space') return;
      spaceHeldRef.current = false;
      setSpaceHeld(false);
    };

    const onWindowBlur = (): void => {
      spaceHeldRef.current = false;
      setSpaceHeld(false);
      finishPan();
    };

    container.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onWindowBlur);

    return () => {
      container.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onWindowBlur);
      detachRef.current?.();
      detachRef.current = null;
      sessionRef.current = null;
      spaceHeldRef.current = false;
    };
  }, [containerRef]);

  return { panning, spaceHeld };
}
