import type { BoardNode } from "../../../lib/bindings";
import { findFreeSpot, type Rect } from "../../../lib/placement";
import type { PageView, RelevanceIndex } from "../types";
import { formatRelevanceReason } from "./relevance-overlay";

const RELATED_CARD_WIDTH = 280;
const RELATED_CARD_HEIGHT = 160;
const RELATED_OFFSET_X = 96;
const RELATED_GAP = 24;

export type RelatedCandidate = {
  pageId: string;
  score: number;
  reason: string;
  alreadyPlacedNodeId: string | null;
};

function lowestPageNodeIds(nodes: readonly BoardNode[]): Map<string, string> {
  const placed = new Map<string, string>();
  for (const node of nodes) {
    if (node.data.kind !== "page") continue;
    const current = placed.get(node.data.pageId);
    if (current === undefined || node.id < current) placed.set(node.data.pageId, node.id);
  }
  return placed;
}

function nodeRect(node: BoardNode): Rect {
  return {
    x: node.position.x,
    y: node.position.y,
    width: node.width ?? node.style?.width ?? RELATED_CARD_WIDTH,
    height: node.height ?? node.style?.height ?? RELATED_CARD_HEIGHT,
  };
}

export function getRelatedCandidates(
  sourcePageId: string,
  nodes: readonly BoardNode[],
  relevance: RelevanceIndex,
  pageViews: Readonly<Record<string, PageView>>,
): RelatedCandidate[] {
  const placed = lowestPageNodeIds(nodes);
  const candidates: RelatedCandidate[] = [];
  for (const edge of relevance.edges) {
    const otherId = edge.a === sourcePageId ? edge.b : edge.b === sourcePageId ? edge.a : null;
    if (otherId === null || otherId === sourcePageId) continue;
    const loaded = pageViews[otherId];
    const pageId = loaded === undefined || loaded.pageId === otherId ? otherId : loaded.pageId;
    candidates.push({
      pageId,
      score: edge.score,
      reason: formatRelevanceReason(edge),
      alreadyPlacedNodeId: placed.get(otherId) ?? placed.get(pageId) ?? null,
    });
  }
  candidates.sort((left, right) => right.score - left.score || (left.pageId < right.pageId ? -1 : left.pageId > right.pageId ? 1 : 0));
  return candidates;
}

export function planRelatedExpansion(
  sourceNode: BoardNode,
  nodes: readonly BoardNode[],
  relevance: RelevanceIndex,
  pageViews: Readonly<Record<string, PageView>>,
  maxAdd = 8,
): {
  placements: Array<{ pageId: string; title: string; x: number; y: number }>;
  alreadyPlacedIds: string[];
  remainingCount: number;
} {
  if (sourceNode.data.kind !== "page") {
    return { placements: [], alreadyPlacedIds: [], remainingCount: 0 };
  }
  const candidates = getRelatedCandidates(sourceNode.data.pageId, nodes, relevance, pageViews);
  const alreadyPlacedIds = candidates
    .filter((candidate) => candidate.alreadyPlacedNodeId !== null)
    .map((candidate) => candidate.pageId);
  const unplaced = candidates.filter((candidate) => candidate.alreadyPlacedNodeId === null);
  const limit = Math.max(0, Math.floor(maxAdd));
  const selected = unplaced.slice(0, limit);
  const sourceRect = nodeRect(sourceNode);
  const occupied = nodes.map(nodeRect);
  if (!nodes.some((node) => node.id === sourceNode.id)) occupied.push(sourceRect);
  const desired = { x: sourceRect.x + sourceRect.width + RELATED_OFFSET_X, y: sourceRect.y };
  const placements = selected.map((candidate) => {
    const spot = findFreeSpot(occupied, desired, RELATED_CARD_WIDTH, RELATED_CARD_HEIGHT, RELATED_GAP);
    occupied.push({ ...spot, width: RELATED_CARD_WIDTH, height: RELATED_CARD_HEIGHT });
    return {
      pageId: candidate.pageId,
      title: pageViews[candidate.pageId]?.title ?? candidate.pageId,
      x: spot.x,
      y: spot.y,
    };
  });
  return {
    placements,
    alreadyPlacedIds,
    remainingCount: unplaced.length - selected.length,
  };
}
