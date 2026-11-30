import { useState } from 'react';
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from '@xyflow/react';
import { useBoardStore } from '../../../store/board-store';
import { reportModuleError } from '../../../store/modules-store';
import type { RelevanceOverlayEdgeData } from './relevance-overlay';

export function RelevanceEdge(props: EdgeProps<Edge<RelevanceOverlayEdgeData>>) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [path, x, y] = getBezierPath(props);
  const visible = hovered || focused;
  return <g className="bs-relevance-edge" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
    <BaseEdge id={props.id} path={path} interactionWidth={24} style={{ stroke: 'var(--bs-edge-rest)', strokeWidth: 1, strokeDasharray: '5 4' }} />
    <EdgeLabelRenderer>
      <div className="bs-relevance-reason nodrag nopan" data-visible={visible} style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
        onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)} onFocus={() => setFocused(true)}
        onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
        onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
        <span>{props.data?.reason}</span>
        <button type="button" aria-label={`관련선 고정: ${props.data?.reason ?? ''}`} onClick={() => {
          if (!props.data) return;
          void useBoardStore.getState().pinRelevanceEdge(props.data.sourceNodeId, props.data.targetNodeId, props.data.reason).catch(reportModuleError);
        }}>고정</button>
      </div>
    </EdgeLabelRenderer>
  </g>;
}
