import type { BoardNode } from "../../../lib/bindings";
import type { PageView } from "../types";

export type CardFacets = {
  statusId: string | null;
  tags: readonly string[];
  tasksOpen: number;
  tasksTotal: number;
};

export type CanvasFilter = {
  statusIds: readonly string[];
  tags: readonly string[];
  onlyOpenTasks: boolean;
};

export function isFilterActive(filter: CanvasFilter): boolean {
  return filter.statusIds.length > 0 || filter.tags.length > 0 || filter.onlyOpenTasks;
}

export function getNodeFacets(
  node: BoardNode,
  pageViews: Readonly<Record<string, PageView>>,
): CardFacets | null {
  if (node.data.kind !== "page") return null;
  const view = pageViews[node.data.pageId];
  if (!view) return { statusId: null, tags: [], tasksOpen: 0, tasksTotal: 0 };
  const tasksTotal = view.tasks.length;
  const tasksOpen = view.tasks.reduce((count, task) => count + (task.checked ? 0 : 1), 0);
  return {
    statusId: view.statusId,
    tags: view.tags,
    tasksOpen,
    tasksTotal,
  };
}

export function matchesFilter(facets: CardFacets | null, filter: CanvasFilter): boolean {
  if (!isFilterActive(filter)) return true;
  if (facets === null) return true;
  if (filter.statusIds.length > 0 && (facets.statusId === null || !filter.statusIds.includes(facets.statusId))) {
    return false;
  }
  if (filter.tags.length > 0) {
    const have = new Set(facets.tags.map((tag) => tag.toLocaleLowerCase()));
    if (!filter.tags.some((tag) => have.has(tag.toLocaleLowerCase()))) return false;
  }
  if (filter.onlyOpenTasks && facets.tasksOpen <= 0) return false;
  return true;
}
