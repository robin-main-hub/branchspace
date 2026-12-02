import { useEffect, useMemo, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useReactFlow, useStore, type Node, type Viewport } from '@xyflow/react';

type Axis = 'x' | 'y';

type Size = { width: number; height: number };

export type WorldRect = { minX: number; minY: number; maxX: number; maxY: number };

export type CanvasNodeGeometry = {
  position: { x: number; y: number };
  width?: number | null;
  height?: number | null;
  measured?: { width?: number | null; height?: number | null } | null;
  style?: { width?: unknown; height?: unknown } | null;
};

const NODE_FALLBACK_WIDTH = 260;
const NODE_FALLBACK_HEIGHT = 180;
const WORLD_MARGIN = 400;

const HORIZONTAL_TRACK_INSET = 16 + 56;
const VERTICAL_TRACK_INSET = 56 + 112;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nodeWidth(node: CanvasNodeGeometry): number {
  return (
    finiteNumber(node.measured?.width) ??
    finiteNumber(node.width) ??
    finiteNumber(node.style?.width) ??
    NODE_FALLBACK_WIDTH
  );
}

function nodeHeight(node: CanvasNodeGeometry): number {
  return (
    finiteNumber(node.measured?.height) ??
    finiteNumber(node.height) ??
    finiteNumber(node.style?.height) ??
    NODE_FALLBACK_HEIGHT
  );
}

function union(left: WorldRect | null, right: WorldRect): WorldRect {
  if (!left) return right;
  return {
    minX: Math.min(left.minX, right.minX),
    minY: Math.min(left.minY, right.minY),
    maxX: Math.max(left.maxX, right.maxX),
    maxY: Math.max(left.maxY, right.maxY),
  };
}

export function computeWorldBounds(
  nodes: readonly CanvasNodeGeometry[],
  viewport: Viewport,
  size: Size,
  margin = WORLD_MARGIN,
): WorldRect {
  const visible: WorldRect = {
    minX: -viewport.x / viewport.zoom,
    minY: -viewport.y / viewport.zoom,
    maxX: (-viewport.x + size.width) / viewport.zoom,
    maxY: (-viewport.y + size.height) / viewport.zoom,
  };
  let bounds: WorldRect | null = null;
  for (const node of nodes) {
    bounds = union(bounds, {
      minX: node.position.x,
      minY: node.position.y,
      maxX: node.position.x + nodeWidth(node),
      maxY: node.position.y + nodeHeight(node),
    });
  }
  if (!bounds) return visible;
  bounds = {
    minX: bounds.minX - margin,
    minY: bounds.minY - margin,
    maxX: bounds.maxX + margin,
    maxY: bounds.maxY + margin,
  };
  return union(bounds, visible);
}

export function thumbSize(worldSize: number, viewportSize: number, trackSize: number, minimum = 36): number {
  if (trackSize <= 0) return 0;
  const ratio = worldSize > 0 ? viewportSize / worldSize : 1;
  return clamp(ratio * trackSize, Math.min(minimum, trackSize), trackSize);
}

export function thumbOffset(
  worldMin: number,
  worldSize: number,
  viewportMin: number,
  viewportSize: number,
  trackSize: number,
  size: number,
): number {
  const maxOffset = Math.max(0, trackSize - size);
  const scrollable = Math.max(0, worldSize - viewportSize);
  if (maxOffset <= 0 || scrollable <= 0) return 0;
  return clamp(((viewportMin - worldMin) / scrollable) * maxOffset, 0, maxOffset);
}

export function viewportStartFromThumb(
  offset: number,
  maxOffset: number,
  worldMin: number,
  worldSize: number,
  viewportSize: number,
): number {
  const scrollable = Math.max(0, worldSize - viewportSize);
  if (maxOffset <= 0 || scrollable <= 0) return worldMin;
  return worldMin + clamp(offset / maxOffset, 0, 1) * scrollable;
}

type DragState = {
  axis: Axis;
  pointerId: number;
  pointerStart: number;
  thumbStart: number;
  maxOffset: number;
  worldMin: number;
  worldSize: number;
  viewportSize: number;
  zoom: number;
  capture: HTMLElement;
};

export function CanvasScrollbars({ nodes }: { nodes: readonly Node[] }) {
  const flow = useReactFlow();
  const width = useStore((state) => state.width);
  const height = useStore((state) => state.height);
  const transform = useStore((state) => state.transform);
  const [drag, setDrag] = useState<DragState | null>(null);
  const viewport: Viewport = { x: transform[0], y: transform[1], zoom: transform[2] };

  const geometry = useMemo(
    () => computeWorldBounds(nodes as readonly CanvasNodeGeometry[], viewport, { width, height }),
    [nodes, viewport, width, height],
  );
  const worldWidth = Math.max(0, geometry.maxX - geometry.minX);
  const worldHeight = Math.max(0, geometry.maxY - geometry.minY);
  const viewportWidth = width / viewport.zoom;
  const viewportHeight = height / viewport.zoom;
  const trackWidth = Math.max(0, width - HORIZONTAL_TRACK_INSET);
  const trackHeight = Math.max(0, height - VERTICAL_TRACK_INSET);
  const horizontalThumb = thumbSize(worldWidth, viewportWidth, trackWidth);
  const verticalThumb = thumbSize(worldHeight, viewportHeight, trackHeight);
  const horizontalOffset = thumbOffset(
    geometry.minX,
    worldWidth,
    -viewport.x / viewport.zoom,
    viewportWidth,
    trackWidth,
    horizontalThumb,
  );
  const verticalOffset = thumbOffset(
    geometry.minY,
    worldHeight,
    -viewport.y / viewport.zoom,
    viewportHeight,
    trackHeight,
    verticalThumb,
  );

  useEffect(() => {
    if (!drag) return;
    const onMove = (event: PointerEvent): void => {
      if (event.pointerId !== drag.pointerId) return;
      const pointer = drag.axis === 'x' ? event.clientX : event.clientY;
      const nextOffset = clamp(
        drag.thumbStart + pointer - drag.pointerStart,
        0,
        drag.maxOffset,
      );
      const start = viewportStartFromThumb(
        nextOffset,
        drag.maxOffset,
        drag.worldMin,
        drag.worldSize,
        drag.viewportSize,
      );
      const current = flow.getViewport();
      flow.setViewport(
        drag.axis === 'x'
          ? { ...current, x: -start * drag.zoom }
          : { ...current, y: -start * drag.zoom },
      );
    };
    const onEnd = (event: PointerEvent): void => {
      if (event.pointerId !== drag.pointerId) return;
      setDrag(null);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      if (drag.capture.hasPointerCapture(drag.pointerId)) {
        drag.capture.releasePointerCapture(drag.pointerId);
      }
    };
  }, [drag, flow]);

  function beginThumbDrag(axis: Axis, event: ReactPointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    const capture = event.currentTarget;
    capture.setPointerCapture(event.pointerId);
    setDrag({
      axis,
      pointerId: event.pointerId,
      pointerStart: axis === 'x' ? event.clientX : event.clientY,
      thumbStart: axis === 'x' ? horizontalOffset : verticalOffset,
      maxOffset: Math.max(
        0,
        (axis === 'x' ? trackWidth - horizontalThumb : trackHeight - verticalThumb),
      ),
      worldMin: axis === 'x' ? geometry.minX : geometry.minY,
      worldSize: axis === 'x' ? worldWidth : worldHeight,
      viewportSize: axis === 'x' ? viewportWidth : viewportHeight,
      zoom: viewport.zoom,
      capture,
    });
  }

  function jumpToTrack(axis: Axis, event: ReactPointerEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.stopPropagation();
    const rect = event.currentTarget.getBoundingClientRect();
    const pointer = axis === 'x' ? event.clientX - rect.left : event.clientY - rect.top;
    const size = axis === 'x' ? horizontalThumb : verticalThumb;
    const maxOffset = Math.max(
      0,
      (axis === 'x' ? trackWidth - horizontalThumb : trackHeight - verticalThumb),
    );
    const offset = clamp(pointer - size / 2, 0, maxOffset);
    const start = viewportStartFromThumb(
      offset,
      maxOffset,
      axis === 'x' ? geometry.minX : geometry.minY,
      axis === 'x' ? worldWidth : worldHeight,
      axis === 'x' ? viewportWidth : viewportHeight,
    );
    const current = flow.getViewport();
    flow.setViewport(
      axis === 'x'
        ? { ...current, x: -start * viewport.zoom }
        : { ...current, y: -start * viewport.zoom },
    );
  }

  return (
    <div className="bs-canvas-scrollbars pointer-events-none absolute inset-0 z-20 nodrag nopan nowheel">
      <div
        className="bs-canvas-scrollbar-track nodrag nopan nowheel absolute bottom-1 left-4 right-14 h-2.5"
        data-axis="x"
        role="scrollbar"
        aria-orientation="horizontal"
        aria-valuemin={0}
        aria-valuemax={Math.round(worldWidth)}
        aria-valuenow={Math.round(-viewport.x / viewport.zoom)}
        onPointerDown={(event) => jumpToTrack('x', event)}
      >
        <div
          className="bs-canvas-scrollbar-thumb absolute"
          data-axis="x"
          data-dragging={drag?.axis === 'x'}
          style={{ left: horizontalOffset, width: horizontalThumb }}
          onPointerDown={(event) => beginThumbDrag('x', event)}
        />
      </div>
      <div
        className="bs-canvas-scrollbar-track nodrag nopan nowheel absolute right-1 top-14 bottom-28 w-2.5"
        data-axis="y"
        role="scrollbar"
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={Math.round(worldHeight)}
        aria-valuenow={Math.round(-viewport.y / viewport.zoom)}
        onPointerDown={(event) => jumpToTrack('y', event)}
      >
        <div
          className="bs-canvas-scrollbar-thumb absolute"
          data-axis="y"
          data-dragging={drag?.axis === 'y'}
          style={{ top: verticalOffset, height: verticalThumb }}
          onPointerDown={(event) => beginThumbDrag('y', event)}
        />
      </div>
    </div>
  );
}
