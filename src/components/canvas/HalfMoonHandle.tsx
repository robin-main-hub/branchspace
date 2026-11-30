import { Handle, Position, useNodeId, type HandleProps } from '@xyflow/react';
import { useBoardStore } from '../../store/board-store';

export type HalfMoonSide = 'left' | 'right' | 'bottom';

type HalfMoonHandleProps = {
  side: HalfMoonSide;
  type: 'source' | 'target';
  connected?: boolean;
  active?: boolean;
} & Omit<HandleProps, 'position' | 'type'>;

const SIDE_CLASS: Record<HalfMoonSide, string> = {
  left: 'bs-handle-left',
  right: 'bs-handle-right',
  bottom: 'bs-handle-bottom',
};

const POSITION: Record<HalfMoonSide, Position> = {
  left: Position.Left,
  right: Position.Right,
  bottom: Position.Bottom,
};

function halfMoonStyle(): React.CSSProperties {
  return {
    minWidth: 0,
    minHeight: 0,
    border: 0,
    pointerEvents: 'all',
    cursor: 'crosshair',
  };
}

export function HalfMoonHandle({ side, type, id, connected, active, className, style, ...rest }: HalfMoonHandleProps) {
  const handleId = typeof id === 'string' ? id : undefined;
  const nodeId = useNodeId() ?? '';
  const isAutoConnected = useBoardStore((state) => connected !== undefined
    ? connected
    : state.document?.edges.some((edge) =>
      side === 'left' ? edge.target === nodeId : side === 'right' ? edge.source === nodeId : edge.source === nodeId || edge.target === nodeId,
    ) ?? false);
  const isAutoActive = useBoardStore((state) => {
    if (active !== undefined) return active;
    if (!isAutoConnected) return false;
    if (state.selectedNodeIds.length === 0 && state.streamingNodeIds.length === 0) return false;
    return state.document?.edges.some((edge) => {
      const touches = side === 'left'
        ? edge.target === nodeId
        : side === 'right' ? edge.source === nodeId : edge.source === nodeId || edge.target === nodeId;
      if (!touches) return false;
      const peerId = edge.source === nodeId ? edge.target : edge.source;
      return state.selectedNodeIds.includes(peerId) || state.streamingNodeIds.includes(peerId);
    }) ?? false;
  });

  return (
    <Handle
      {...rest}
      id={handleId}
      type={type}
      position={POSITION[side]}
      className={['bs-handle', SIDE_CLASS[side], className].filter(Boolean).join(' ')}
      {...(isAutoConnected ? { 'data-connected': 'true' } : {})}
      {...(isAutoActive ? { 'data-active': 'true' } : {})}
      style={{
        ...(side === 'bottom' ? {} : { top: 'min(50%, max(22%, 64px))' }),
        ...halfMoonStyle(),
        ...style,
      }}
    />
  );
}
