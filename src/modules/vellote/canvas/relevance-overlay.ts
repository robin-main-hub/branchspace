import type { Edge } from "@xyflow/react";
import type { BoardNode } from "../../../lib/bindings";
import type { RelevanceEdge, RelevanceIndex } from "../types";

export type RelevanceOverlayEdgeData = {
  reason: string;
  score: number;
  aLinksB: boolean;
  bLinksA: boolean;
  sharedTags: readonly string[];
  sourceNodeId: string;
  targetNodeId: string;
};

export function formatRelevanceReason(edge: Pick<RelevanceEdge, "aLinksB" | "bLinksA" | "sharedTags">): string {
  if (edge.aLinksB || edge.bLinksA) return "직접 연결";
  return `공통 태그: ${edge.sharedTags.join(", ")}`;
}

function lowestPageNodeIds(nodes: readonly BoardNode[]): Map<string, string> {
  const placed = new Map<string, string>();
  for (const node of nodes) {
    if (node.data.kind !== "page") continue;
    const current = placed.get(node.data.pageId);
    if (current === undefined || node.id < current) placed.set(node.data.pageId, node.id);
  }
  return placed;
}

export function buildRelevanceOverlayEdges(
  nodes: readonly BoardNode[],
  relevance: RelevanceIndex,
): Edge<RelevanceOverlayEdgeData>[] {
  const placed = lowestPageNodeIds(nodes);
  const edges: Edge<RelevanceOverlayEdgeData>[] = [];
  for (const edge of relevance.edges) {
    const sourceNodeId = placed.get(edge.a);
    const targetNodeId = placed.get(edge.b);
    if (sourceNodeId === undefined || targetNodeId === undefined) continue;
    edges.push({
      id: `rel:${edge.a}:${edge.b}`,
      source: sourceNodeId,
      target: targetNodeId,
      type: "relevance",
      selectable: false,
      data: {
        reason: formatRelevanceReason(edge),
        score: edge.score,
        aLinksB: edge.aLinksB,
        bLinksA: edge.bLinksA,
        sharedTags: edge.sharedTags,
        sourceNodeId,
        targetNodeId,
      },
    });
  }
  return edges;
}
