import {
  BaseEdge,
  getBezierPath,
  getSimpleBezierPath,
  getSmoothStepPath,
  getStraightPath,
  useViewport,
  type EdgeProps,
} from '@xyflow/react';
import type { BoardEdge, EdgeStyle } from '../../lib/bindings';
import { collectAncestorEdgeIds } from '../../lib/context-plan';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { EdgeLabel } from './EdgeLabel';
import { reportModuleError } from '../../store/modules-store';

type FlowStyle = EdgeStyle | 'bezier';

const LOW_ZOOM = 0.3;

let ancestorCache: { edges: readonly BoardEdge[]; selected: readonly string[]; ids: Set<string> } | null = null;

function ancestorEdgeIdsFor(edges: BoardEdge[], selected: readonly string[]): Set<string> | null {
  if (selected.length === 0) return null;
  if (ancestorCache && ancestorCache.edges === edges && ancestorCache.selected === selected) return ancestorCache.ids;
  const ids = new Set<string>();
  for (const nodeId of selected) {
    for (const edgeId of collectAncestorEdgeIds(edges, nodeId)) ids.add(edgeId);
  }
  ancestorCache = { edges, selected, ids };
  return ids;
}

function isFlowStyle(value: unknown): value is FlowStyle {
  return (
    value === 'default' ||
    value === 'bezier' ||
    value === 'straight' ||
    value === 'step' ||
    value === 'smoothstep' ||
    value === 'simplebezier'
  );
}

function styleFromData(data: unknown): FlowStyle | undefined {
  if (typeof data !== 'object' || data === null || !('edgeStyle' in data)) return undefined;
  return isFlowStyle(data.edgeStyle) ? data.edgeStyle : undefined;
}

type PathPoints = {
  sourceX: number;
  sourceY: number;
  targetX: number;
  targetY: number;
  sourcePosition: EdgeProps['sourcePosition'];
  targetPosition: EdgeProps['targetPosition'];
};

function edgeColor(data: unknown): string {
  if (typeof data !== 'object' || data === null || !('color' in data)) return 'stone';
  const color = (data as Record<string, unknown>).color;
  return typeof color === 'string' ? color : 'stone';
}

function edgePath(style: FlowStyle, points: PathPoints): [string, number, number] {
  const built =
    style === 'straight'
      ? getStraightPath(points)
      : style === 'step'
        ? getSmoothStepPath({ ...points, borderRadius: 0 })
        : style === 'smoothstep'
          ? getSmoothStepPath(points)
          : style === 'simplebezier'
            ? getSimpleBezierPath(points)
            : getBezierPath(points);
  return [built[0], built[1], built[2]];
}

export function CustomEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerStart,
  markerEnd,
  interactionWidth,
  label,
  data,
  animated,
  selected,
  source,
  target,
}: EdgeProps) {
  const { zoom } = useViewport();
  const configured = useSettingsStore((state) => state.config.edgeStyle);
  const touchesSelectedNode = useBoardStore(
    (state) => state.selectedNodeIds.includes(source) || state.selectedNodeIds.includes(target),
  );
  const ancestorOfSelection = useBoardStore((state) => {
    if (state.selectedNodeIds.length === 0 || !state.document) return false;
    // Cycle-safe and shared per document/selection: each edge only performs a Set lookup.
    return ancestorEdgeIdsFor(state.document.edges, state.selectedNodeIds)?.has(id) ?? false;
  });
  const chosen = styleFromData(data) ?? configured;
  const [path, labelX, labelY] = edgePath(chosen === 'bezier' ? 'default' : chosen, {
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });
  const lowZoom = zoom < LOW_ZOOM;
  const flowing = animated === true;
  const touchesSelected = selected === true || touchesSelectedNode || ancestorOfSelection;
  const isActive = flowing || touchesSelected;
  const baseClassName = 'bs-edge-path bs-edge-colors';
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerStart={markerStart}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth ?? (ancestorOfSelection ? 72 : 20)}
        className={baseClassName}
        data-color={edgeColor(data)}
        data-selected={touchesSelected ? 'true' : 'false'}
        data-flowing={flowing ? 'true' : 'false'}
        style={{
          ...style,
          stroke: isActive ? 'var(--bs-accent-hex)' : 'var(--bs-edge-hue, var(--bs-edge-rest))',
          strokeWidth: isActive ? 3 : 2,
          fill: 'none',
        }}
      />
      <EdgeLabel x={labelX} y={labelY} label={typeof label === 'string' ? label : null} selected={selected === true} onSave={(next) => void useBoardStore.getState().setEdgeLabel(id, next).catch(reportModuleError)} />
      {flowing ? (
        <path
          d={path}
          className="bs-edge-comet"
          {...(lowZoom ? { 'data-low-zoom': 'true' } : {})}
          fill="none"
        />
      ) : null}
    </>
  );
}
