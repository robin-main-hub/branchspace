import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Eraser, PenLine, Undo2 } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { NodeData, SketchPoint, SketchStroke } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { resolvedTheme, useSettingsStore } from '../../store/settings-store';
import { NodeShell, readKind } from './NodeShell';

const icon = { strokeWidth: 1.75, size: 14 } as const;

const INKS = [
  { id: 'ink', color: '#18181B', label: 'Ink' },
  { id: 'graphite', color: '#3F3F46', label: 'Graphite' },
  { id: 'stone', color: '#78716C', label: 'Stone' },
  { id: 'accent', color: '#EA580C', label: 'Accent' },
  { id: 'umber', color: '#9A3412', label: 'Umber' },
  { id: 'mist', color: '#A1A1AA', label: 'Mist' },
] as const;

export function SketchNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'sketch'>>) {
  const data = readKind(raw, 'sketch');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const theme = useSettingsStore((state) => state.config.theme);
  const defaultInk = resolvedTheme(theme) === 'dark' ? '#FAFAFA' : '#18181B';
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const previousInk = useRef(defaultInk);
  const [strokes, setStrokes] = useState<SketchStroke[]>(data?.strokes ?? []);
  const [tool, setTool] = useState<'pen' | 'eraser'>('pen');
  const [color, setColor] = useState<string>(defaultInk);
  const [width, setWidth] = useState(3);
  const [saveTick, setSaveTick] = useState(0);
  const palette = [{ id: 'ink', color: defaultInk, label: 'Ink' }, ...INKS.filter((swatch) => swatch.id !== 'ink')];

  useEffect(() => {
    setColor((current) => (current === previousInk.current ? defaultInk : current));
    previousInk.current = defaultInk;
  }, [defaultInk]);

  const strokesKey = JSON.stringify(data?.strokes ?? []);
  const strokesSource = useRef(data?.strokes ?? []);
  strokesSource.current = data?.strokes ?? [];
  useEffect(() => {
    if (drawing.current) return;
    setStrokes(strokesSource.current);
  }, [strokesKey]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const parent = canvas.parentElement;
    const paint = () => redraw(canvas, strokes);
    paint();
    if (!parent) return;
    const observer = new ResizeObserver(paint);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [strokes]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || drawing.current) return;
    const handle = window.setTimeout(() => {
      const current = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
      if (!current || current.data.kind !== 'sketch') return;
      if (strokes.length === 0 && !current.data.storageName) return;
      if (JSON.stringify(current.data.strokes) === JSON.stringify(strokes) && current.data.storageName?.startsWith('data:')) return;
      void updateNodeData(id, { ...current.data, strokes, storageName: canvas.toDataURL('image/png') });
    }, 200);
    return () => window.clearTimeout(handle);
  }, [id, strokes, updateNodeData, saveTick]);

  if (!data) return null;

  function pointerPoint(event: ReactPointerEvent<HTMLCanvasElement>): SketchPoint {
    const canvas = event.currentTarget;
    const rect = canvas.getBoundingClientRect();
    // React Flow scales the canvas element with the viewport zoom. Convert the
    // rendered pointer position back into the canvas' untransformed coordinate
    // space so saved strokes stay aligned at every zoom level.
    const scaleX = canvas.offsetWidth > 0 ? rect.width / canvas.offsetWidth : 1;
    const scaleY = canvas.offsetHeight > 0 ? rect.height / canvas.offsetHeight : 1;
    return {
      x: (event.clientX - rect.left) / (scaleX || 1),
      y: (event.clientY - rect.top) / (scaleY || 1),
    };
  }

  function onPointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    drawing.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointerPoint(event);
    setStrokes((current) => [...current, { points: [point], color, width, eraser: tool === 'eraser' }]);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return;
    const point = pointerPoint(event);
    setStrokes((current) => {
      const next = current.map((stroke) => ({ ...stroke, points: [...stroke.points] }));
      const last = next[next.length - 1];
      if (!last) return current;
      last.points.push(point);
      return next;
    });
  }

  function onPointerUp() {
    if (!drawing.current) return;
    drawing.current = false;
    setSaveTick((tick) => tick + 1);
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      title={sketchTitleOf(data)}
      minWidth={280}
      minHeight={220}
      onTitleChange={(title) => {
        const node = useBoardStore.getState().document?.nodes.find((item) => item.id === id);
        if (!node || node.data.kind !== 'sketch') return;
        void updateNodeData(id, withSketchTitle(node.data, title));
      }}
    >
      <div className="nodrag nopan flex flex-wrap items-center gap-1 px-2 py-1">
        <ToolButton label="Pen" pressed={tool === 'pen'} onClick={() => setTool('pen')}>
          <PenLine {...icon} />
        </ToolButton>
        <ToolButton label="Eraser" pressed={tool === 'eraser'} onClick={() => setTool('eraser')}>
          <Eraser {...icon} />
        </ToolButton>
        {palette.map((swatch) => (
          <button
            key={swatch.id}
            type="button"
            aria-label={swatch.label}
            aria-pressed={color === swatch.color}
            className="nodrag nopan h-4 w-4 rounded-full"
            style={{ background: swatch.color, outline: color === swatch.color ? '1px solid var(--bs-accent)' : '1px solid var(--bs-border)', outlineOffset: 1 }}
            onClick={() => {
              setColor(swatch.color);
              setTool('pen');
            }}
          />
        ))}
        <input
          type="range"
          min={1}
          max={16}
          value={width}
          aria-label="Stroke width"
          className="nodrag nopan w-16"
          onChange={(event) => setWidth(Number(event.target.value))}
        />
        <ToolButton label="Undo stroke" pressed={false} onClick={() => setStrokes((current) => current.slice(0, -1))}>
          <Undo2 {...icon} />
        </ToolButton>
        <button type="button" className="nodrag nopan rounded-lg px-2 py-1" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={() => setStrokes([])}>
          Clear
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <canvas
          ref={canvasRef}
          className="nodrag nopan h-full w-full touch-none"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
      </div>
    </NodeShell>
  );
}

function sketchTitleOf(data: Extract<NodeData, { kind: 'sketch' }>): string {
  const bag: object = data;
  if (!('title' in bag) || typeof bag.title !== 'string') return 'Sketch';
  const title = bag.title.trim();
  return title.length > 0 ? title : 'Sketch';
}

function withSketchTitle(data: Extract<NodeData, { kind: 'sketch' }>, title: string): NodeData {
  const next = { ...data, title };
  return next;
}

function ToolButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      className="nodrag nopan inline-flex h-6 w-6 items-center justify-center rounded-md"
      style={{ color: pressed ? 'var(--bs-ink)' : 'var(--bs-muted)', background: pressed ? 'var(--bs-well)' : 'transparent' }}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function redraw(canvas: HTMLCanvasElement, strokes: SketchStroke[]): void {
  const context = canvas.getContext('2d');
  if (!context) return;
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = Math.max(1, canvas.offsetWidth);
  const cssHeight = Math.max(1, canvas.offsetHeight);
  const width = Math.max(1, Math.floor(cssWidth * dpr));
  const height = Math.max(1, Math.floor(cssHeight * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  context.setTransform(dpr, 0, 0, dpr, 0, 0);
  context.clearRect(0, 0, cssWidth, cssHeight);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const stroke of strokes) {
    const first = stroke.points[0];
    if (!first) continue;
    context.globalCompositeOperation = stroke.eraser ? 'destination-out' : 'source-over';
    context.strokeStyle = stroke.color;
    context.lineWidth = stroke.width;
    context.beginPath();
    context.moveTo(first.x, first.y);
    for (const point of stroke.points.slice(1)) context.lineTo(point.x, point.y);
    context.stroke();
  }
  context.globalCompositeOperation = 'source-over';
}
