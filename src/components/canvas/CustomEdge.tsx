import {
  BaseEdge,
  getBezierPath,
  getSimpleBezierPath,
  getSmoothStepPath,
  getStraightPath,
  useViewport,
  type EdgeProps,
} from '@xyflow/react';
import type { EdgeStyle } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';

type FlowStyle = EdgeStyle | 'bezier';

const LOW_ZOOM = 0.3;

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
  labelStyle,
  labelShowBg,
  labelBgStyle,
  labelBgPadding,
  labelBgBorderRadius,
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
  const touchesSelected = selected === true || touchesSelectedNode;
  const isActive = flowing || touchesSelected;
  const baseClassName = 'bs-edge-path bs-edge-colors';
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        labelX={labelX}
        labelY={labelY}
        label={label}
        labelStyle={labelStyle}
        labelShowBg={labelShowBg}
        labelBgStyle={labelBgStyle}
        labelBgPadding={labelBgPadding}
        labelBgBorderRadius={labelBgBorderRadius}
        markerStart={markerStart}
        markerEnd={markerEnd}
        interactionWidth={interactionWidth ?? 28}
        className={baseClassName}
        data-color={edgeColor(data)}
        data-selected={touchesSelected ? 'true' : 'false'}
        data-flowing={flowing ? 'true' : 'false'}
        style={{
          ...style,
          stroke: isActive ? 'var(--bs-accent-hex)' : 'var(--bs-edge-hue, var(--bs-edge-rest))',
          strokeWidth: isActive ? 2 : 1.5,
          fill: 'none',
        }}
      />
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
