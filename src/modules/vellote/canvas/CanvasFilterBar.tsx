import { useEffect } from 'react';
import { Filter } from 'lucide-react';
import { useBoardStore } from '../../../store/board-store';
import { useModulesStore } from '../../../store/modules-store';
import { statusColorTokens } from '../status/status-colors';
import { useCanvasFilterStore } from './filter-store';
import { getNodeFacets, matchesFilter } from './facets';

// Refero build-time query: Notion status tag filter popover.
// Linear ab6ce0f5-7d32-4e4e-bdd4-d47a817c1d3e: compact filters/color dots.
// Adopt progressive disclosure; reject a permanent inspector/new palette.
// Translate surfaces, borders and text into existing --bs-* tokens only.
export function CanvasFilterBar() {
  const document = useBoardStore((state) => state.document);
  const pageViews = useModulesStore((state) => state.pageViews);
  const catalog = useModulesStore((state) => state.statusCatalog);
  const filter = useCanvasFilterStore();
  const nodes = document?.nodes.filter((node) => node.data.kind === 'page') ?? [];
  const count = nodes.length;
  useEffect(() => {
    if (count === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const state = useCanvasFilterStore.getState();
      if (!state.open) return;
      state.setOpen(false);
      state.clear();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [count]);
  if (count === 0) return null;
  const frequency = new Map<string, number>();
  for (const node of nodes) {
    for (const tag of new Set(getNodeFacets(node, pageViews)?.tags ?? [])) frequency.set(tag, (frequency.get(tag) ?? 0) + 1);
  }
  const tags = [...frequency].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const activeCount = filter.statusIds.length + filter.tags.length + Number(filter.onlyOpenTasks);
  const matches = nodes.filter((node) => matchesFilter(getNodeFacets(node, pageViews), filter)).length;
  return <div className="bs-canvas-filter nodrag nopan nowheel" onPointerDown={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
    <button type="button" className="bs-filter-chip" aria-expanded={filter.open} aria-label="필터" onClick={filter.toggleOpen}>
      <Filter size={13} /> 필터 {activeCount > 0 ? <span aria-label={`활성 필터 ${activeCount}개`}>{activeCount}</span> : null}
    </button>
    {filter.open ? <div className="bs-filter-panel" aria-label="캔버스 필터">
      <div className="flex flex-wrap gap-1">{catalog.statuses.map((status) => <button key={status.id} type="button" className="bs-filter-chip"
        aria-pressed={filter.statusIds.includes(status.id)} onClick={() => filter.toggleStatus(status.id)}>
        <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: statusColorTokens(status.color).dot }} />{status.name}
      </button>)}</div>
      <div className="flex flex-wrap gap-1">{tags.slice(0, 8).map(([tag]) => <button key={tag} type="button" className="bs-filter-chip"
        aria-pressed={filter.tags.includes(tag)} onClick={() => filter.toggleTag(tag)}>{tag}</button>)}
        {tags.length > 8 ? <span className="text-xs" title={tags.slice(8).map(([tag]) => tag).join(', ')}>+{tags.length - 8}</span> : null}
      </div>
      <button type="button" className="bs-filter-chip" aria-pressed={filter.onlyOpenTasks} onClick={filter.toggleOpenTasks}>미완료 있음</button>
      <div className="flex items-center justify-between gap-2 text-xs"><output aria-label="일치 문서 수" aria-live="polite">{matches}/{count}</output>
        <button type="button" className="bs-btn-subtle rounded px-2 py-1" onClick={filter.clear}>지우기</button></div>
    </div> : null}
  </div>;
}
