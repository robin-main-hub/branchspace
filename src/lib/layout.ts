import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs';

export interface LayoutNodeInput {
  id: string;
  width: number;
  height: number;
  parentId?: string;
}

export interface LayoutEdgeInput {
  id: string;
  source: string;
  target: string;
}

export type ElkDirection = 'DOWN' | 'RIGHT' | 'UP' | 'LEFT';

const ROOT_ID = '__branchspace_root__';

function layoutOptions(direction: ElkDirection): Record<string, string> {
  return {
    'elk.algorithm': 'layered',
    'elk.direction': direction,
    'elk.spacing.nodeNode': '120',
    'elk.spacing.edgeNode': '120',
    'elk.alignment': 'TOP',
    'elk.randomSeed': '1',
    'elk.hierarchyHandling': 'INHERIT',
  };
}

function parentMap(nodes: Array<LayoutNodeInput>): Map<string, string | undefined> {
  const ids = new Set(nodes.map((node) => node.id));
  const parents = new Map<string, string | undefined>();
  for (const node of nodes) {
    const parent = node.parentId;
    parents.set(
      node.id,
      parent !== undefined && parent !== node.id && ids.has(parent) ? parent : undefined,
    );
  }

  for (const id of ids) {
    const seen = new Set<string>();
    let current = parents.get(id);
    while (current !== undefined) {
      if (current === id || seen.has(current)) {
        parents.set(id, undefined);
        break;
      }
      seen.add(current);
      current = parents.get(current);
    }
  }
  return parents;
}

function ancestorsOf(id: string, parents: Map<string, string | undefined>): string[] {
  const chain: string[] = [];
  const seen = new Set<string>();
  let current: string | undefined = id;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = parents.get(current);
  }
  return chain;
}

function edgeOwner(
  source: string,
  target: string,
  parents: Map<string, string | undefined>,
): string | undefined {
  const sourceChain = ancestorsOf(source, parents);
  const targetChain = new Set(ancestorsOf(target, parents));
  let lowest: string | undefined;
  for (const id of sourceChain) {
    if (targetChain.has(id)) {
      lowest = id;
      break;
    }
  }
  if (lowest === undefined || lowest === source || lowest === target) {
    return lowest === undefined ? undefined : parents.get(lowest);
  }
  return lowest;
}

function toElkNode(
  node: LayoutNodeInput,
  childrenOf: Map<string | undefined, LayoutNodeInput[]>,
  edgesOf: Map<string | undefined, ElkExtendedEdge[]>,
  direction: ElkDirection,
  stack: Set<string>,
): ElkNode {
  if (stack.has(node.id)) {
    return {
      id: node.id,
      width: node.width,
      height: node.height,
      layoutOptions: layoutOptions(direction),
    };
  }
  const nextStack = new Set(stack);
  nextStack.add(node.id);
  const children = (childrenOf.get(node.id) ?? []).map((child) =>
    toElkNode(child, childrenOf, edgesOf, direction, nextStack),
  );
  const elkNode: ElkNode = {
    id: node.id,
    width: node.width,
    height: node.height,
    layoutOptions: layoutOptions(direction),
  };
  if (children.length > 0) {
    elkNode.children = children;
    const owned = edgesOf.get(node.id);
    if (owned !== undefined && owned.length > 0) elkNode.edges = owned;
  }
  return elkNode;
}

function collectPositions(
  node: ElkNode,
  shiftX: number,
  shiftY: number,
  positions: Map<string, { x: number; y: number }>,
  includeSelf: boolean,
): void {
  const x = shiftX + (node.x ?? 0);
  const y = shiftY + (node.y ?? 0);
  if (includeSelf) positions.set(node.id, { x, y });
  const nextX = includeSelf ? x : shiftX;
  const nextY = includeSelf ? y : shiftY;
  for (const child of node.children ?? []) {
    collectPositions(child, nextX, nextY, positions, true);
  }
}

export async function computeElkLayout(
  nodes: Array<LayoutNodeInput>,
  edges: Array<LayoutEdgeInput>,
  direction: ElkDirection = 'DOWN',
): Promise<Map<string, { x: number; y: number }>> {
  const parents = parentMap(nodes);
  const childrenOf = new Map<string | undefined, LayoutNodeInput[]>();
  for (const node of nodes) {
    const parent = parents.get(node.id);
    const list = childrenOf.get(parent) ?? [];
    list.push(node);
    childrenOf.set(parent, list);
  }

  const edgesOf = new Map<string | undefined, ElkExtendedEdge[]>();
  for (const edge of edges) {
    if (!parents.has(edge.source) || !parents.has(edge.target)) continue;
    const owner = edgeOwner(edge.source, edge.target, parents);
    const list = edgesOf.get(owner) ?? [];
    list.push({ id: edge.id, sources: [edge.source], targets: [edge.target] });
    edgesOf.set(owner, list);
  }

  const root: ElkNode = {
    id: ROOT_ID,
    layoutOptions: layoutOptions(direction),
    children: (childrenOf.get(undefined) ?? []).map((node) =>
      toElkNode(node, childrenOf, edgesOf, direction, new Set()),
    ),
    edges: edgesOf.get(undefined) ?? [],
  };

  const elk = new ELK();
  try {
    const laidOut = await elk.layout(root);
    const positions = new Map<string, { x: number; y: number }>();
    collectPositions(laidOut, 0, 0, positions, false);
    return positions;
  } finally {
    try {
      elk.terminateWorker();
    } catch {
      // The bundled fake worker does not implement terminate().
    }
  }
}
