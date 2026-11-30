export interface ContextChatMessage {
  id: string;
  content?: string;
  isStreaming?: boolean;
}

export interface ContextNodeData {
  label?: string;
  content?: string;
  messages?: ContextChatMessage[];
  memberOrder?: number;
  branchFromMessageId?: string;
  isStreaming?: boolean;
}

export interface ContextNodeInput {
  id: string;
  type: string;
  position: { x: number; y: number };
  parentId?: string;
  data: ContextNodeData;
}

export interface ContextEdgeInput {
  id: string;
  source: string;
  target: string;
}

export interface ContextPlanResult {
  orderedNodeIds: string[];
  ancestorEdgeIds: string[];
  mentionedNodeIds: string[];
  imageReferenceNodeIds: string[];
  sketchNodeIds: string[];
  parentChatSlices: Record<string, string | undefined>;
}

const MENTION_SOURCE = String.raw`\[@([^\]]+)\]\(node://([^)\s]+)\)`;

function mentionPattern(): RegExp {
  return new RegExp(MENTION_SOURCE, 'g');
}

export function parseMentions(text: string): Array<{ label: string; nodeId: string }> {
  const mentions: Array<{ label: string; nodeId: string }> = [];
  for (const match of text.matchAll(mentionPattern())) {
    const label = match[1];
    const nodeId = match[2];
    if (label === undefined || nodeId === undefined) continue;
    mentions.push({ label, nodeId });
  }
  return mentions;
}

export function stripMentionsToPlain(text: string): string {
  return text.replace(mentionPattern(), (full: string) => {
    const label = parseMentions(full)[0]?.label;
    return label === undefined ? full : `@${label}`;
  });
}

function axis(value: number): number {
  return Number.isFinite(value) ? value : Number.POSITIVE_INFINITY;
}

function comparePosition(a: ContextNodeInput, b: ContextNodeInput): number {
  const y = axis(a.position.y) - axis(b.position.y);
  if (y !== 0) return y;
  const x = axis(a.position.x) - axis(b.position.x);
  if (x !== 0) return x;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function memberOrder(node: ContextNodeInput): number | undefined {
  const value = node.data.memberOrder;
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return value;
}

function compareDeck(a: ContextNodeInput, b: ContextNodeInput): number {
  const left = memberOrder(a);
  const right = memberOrder(b);
  if (left !== undefined && right !== undefined && left !== right) return left - right;
  if (left !== undefined && right === undefined) return -1;
  if (left === undefined && right !== undefined) return 1;
  return comparePosition(a, b);
}

function compareId(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function indexNodes(nodes: ContextNodeInput[]): Map<string, ContextNodeInput> {
  const byId = new Map<string, ContextNodeInput>();
  for (const node of nodes) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  return byId;
}

function indexIncoming(edges: ContextEdgeInput[]): Map<string, ContextEdgeInput[]> {
  const incoming = new Map<string, ContextEdgeInput[]>();
  for (const edge of edges) {
    const list = incoming.get(edge.target);
    if (list) list.push(edge);
    else incoming.set(edge.target, [edge]);
  }
  return incoming;
}

function compareEdgeBySourceId(a: ContextEdgeInput, b: ContextEdgeInput): number {
  const bySource = compareId(a.source, b.source);
  if (bySource !== 0) return bySource;
  return compareId(a.id, b.id);
}

function compareIncomingEdges(
  a: ContextEdgeInput,
  b: ContextEdgeInput,
  nodes: Map<string, ContextNodeInput>,
): number {
  const sourceA = nodes.get(a.source);
  const sourceB = nodes.get(b.source);
  const y =
    axis(sourceA?.position.y ?? Number.POSITIVE_INFINITY) -
    axis(sourceB?.position.y ?? Number.POSITIVE_INFINITY);
  if (y !== 0) return y;
  const x =
    axis(sourceA?.position.x ?? Number.POSITIVE_INFINITY) -
    axis(sourceB?.position.x ?? Number.POSITIVE_INFINITY);
  if (x !== 0) return x;
  const bySource = compareId(a.source, b.source);
  if (bySource !== 0) return bySource;
  return compareId(a.id, b.id);
}

/** Edges whose flow reaches `targetNodeId`, closest hop first, cycles dropped. */
export function collectAncestorEdgeIds(edges: ContextEdgeInput[], targetNodeId: string): string[] {
  const incoming = indexIncoming(edges);
  const visited = new Set<string>();
  const ancestorEdgeIds: string[] = [];

  const walk = (nodeId: string): void => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const list = incoming.get(nodeId);
    const sorted = list ? [...list].sort(compareEdgeBySourceId) : [];
    for (const edge of sorted) {
      ancestorEdgeIds.push(edge.id);
      walk(edge.source);
    }
  };

  walk(targetNodeId);
  return ancestorEdgeIds;
}

function uniqueMentionIds(text: string, nodes: Map<string, ContextNodeInput>): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const mention of parseMentions(text)) {
    if (seen.has(mention.nodeId) || !nodes.has(mention.nodeId)) continue;
    seen.add(mention.nodeId);
    ids.push(mention.nodeId);
  }
  return ids;
}

/**
 * Deterministic context plan for `targetNodeId`.
 * Incoming edges are walked source → target. `branchFromMessageId` on a node
 * records that message id as the transcript cutoff for each direct parent.
 */
export function buildContextPlan(
  nodes: ContextNodeInput[],
  edges: ContextEdgeInput[],
  targetNodeId: string,
  mode: 'smart' | 'isolated',
  promptText: string,
): ContextPlanResult {
  const nodeById = indexNodes(nodes);
  const incoming = indexIncoming(edges);
  const mentionedNodeIds = uniqueMentionIds(promptText, nodeById);
  const orderedNodeIds: string[] = [];
  const included = new Set<string>();
  const ancestorEdgeIds: string[] = [];
  const parentChatSlices: Record<string, string | undefined> = {};

  const sortedIncoming = (nodeId: string): ContextEdgeInput[] => {
    const list = incoming.get(nodeId);
    if (!list) return [];
    return [...list].sort((a, b) => compareIncomingEdges(a, b, nodeById));
  };

  const recordCutoff = (node: ContextNodeInput): void => {
    const cutoff = node.data.branchFromMessageId;
    if (cutoff === undefined) return;
    for (const edge of sortedIncoming(node.id)) {
      parentChatSlices[edge.source] = cutoff;
    }
  };

  const childrenOf = (parentId: string): ContextNodeInput[] => {
    const children: ContextNodeInput[] = [];
    for (const node of nodeById.values()) {
      if (node.parentId === parentId) children.push(node);
    }
    return children;
  };

  const emit = (node: ContextNodeInput): void => {
    if (node.id === targetNodeId || included.has(node.id) || node.data.isStreaming === true) return;
    included.add(node.id);
    orderedNodeIds.push(node.id);
    if (node.type !== 'group' && node.type !== 'deck') return;
    const children = childrenOf(node.id);
    children.sort(node.type === 'deck' ? compareDeck : comparePosition);
    for (const child of children) emit(child);
  };

  if (mode === 'smart') {
    const visited = new Set<string>();
    const walk = (nodeId: string): void => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      for (const edge of sortedIncoming(nodeId)) {
        ancestorEdgeIds.push(edge.id);
        walk(edge.source);
      }
      const node = nodeById.get(nodeId);
      if (!node || nodeId === targetNodeId) return;
      recordCutoff(node);
      emit(node);
    };
    walk(targetNodeId);
  }

  const target = nodeById.get(targetNodeId);
  if (target) recordCutoff(target);

  for (const mentionId of mentionedNodeIds) {
    if (mentionId === targetNodeId) continue;
    const node = nodeById.get(mentionId);
    if (!node || included.has(node.id)) continue;
    recordCutoff(node);
    emit(node);
  }

  const imageReferenceNodeIds: string[] = [];
  const sketchNodeIds: string[] = [];
  for (const id of orderedNodeIds) {
    const kind = nodeById.get(id)?.type;
    if (kind === 'image') imageReferenceNodeIds.push(id);
    else if (kind === 'sketch') sketchNodeIds.push(id);
  }

  return {
    orderedNodeIds,
    ancestorEdgeIds,
    mentionedNodeIds,
    imageReferenceNodeIds,
    sketchNodeIds,
    parentChatSlices,
  };
}
