import { useEffect, useState } from 'react';
import { type Node, type NodeProps } from '@xyflow/react';
import { reportModuleError, useModulesStore } from '../../store/modules-store';
import { useBoardStore } from '../../store/board-store';
import { StatusPill } from '../../modules/vellote/status/StatusPill';
import { TagChips } from '../../modules/vellote/tags/TagChips';
import { TaskProgress } from '../../modules/vellote/card/TaskProgress';
import { PageCardBody } from '../../modules/vellote/card/PageCardBody';
import { MissingPageCard } from '../../modules/vellote/card/MissingPageCard';
import { getRelatedCandidates } from '../../modules/vellote/canvas/expand-related';
import { NodeShell, readKind } from './NodeShell';
import { readNodeFontSize, withNodeFontSize } from '../../lib/node-font-size';

export function PageNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'page'>>) {
  const data = readKind(raw, 'page');
  const pageId = data?.pageId ?? '';
  const pageViews = useModulesStore((state) => state.pageViews);
  const catalog = useModulesStore((state) => state.statusCatalog);
  const relevance = useModulesStore((state) => state.relevance);
  const document = useBoardStore((state) => state.document);
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const [removedStatus, setRemovedStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!removedStatus) return;
    const timer = window.setTimeout(() => setRemovedStatus(null), 8000);
    return () => window.clearTimeout(timer);
  }, [removedStatus]);
  const pagesLoaded = useModulesStore((state) => state.pagesLoaded);
  const loadError = useModulesStore((state) => state.loadError);
  if (!data) return null;
  const page = pageViews[pageId];
  const title = page?.title.trim() || data.title?.trim() || '문서';
  const open = () => void useModulesStore.getState().openPage(pageId).catch(reportModuleError);
  const suggestions = [...new Set(Object.values(pageViews).filter((entry) => entry.pageId !== pageId).flatMap((entry) => [...entry.tags]))];
  const affected: Record<string, number> = {};
  for (const entry of Object.values(pageViews)) if (entry.statusId) affected[entry.statusId] = (affected[entry.statusId] ?? 0) + 1;
  const relatedCount = getRelatedCandidates(pageId, document?.nodes ?? [], relevance, pageViews).filter((entry) => entry.alreadyPlacedNodeId === null).length;

  return (
    <NodeShell id={id} selected={selected} title={title} hideDuplicate openLabel="열기" minWidth={260} minHeight={180}
      fontSize={data ? readNodeFontSize(data) : undefined}
      onFontSizeChange={data ? (next) => void updateNodeData(id, withNodeFontSize(data, next)) : undefined}
      onOpen={open}
      onTitleChange={page ? (next) => {
        const state = useModulesStore.getState();
        const current = state.pageViews[pageId];
        if (current) void state.savePage(pageId, current.markdown, current.revision, next).catch(reportModuleError);
      } : undefined}
      headerExtra={page ? <StatusPill catalog={catalog} statusId={page.statusId} affectedCountByStatusId={affected}
        onSelect={(patch) => void useModulesStore.getState().setPageStatus(pageId, patch).catch(reportModuleError)}
        onCatalogOp={async (op) => {
          try { await useModulesStore.getState().applyStatusOp(op); if (op.op === 'remove') setRemovedStatus(op.id); }
          catch (error) { reportModuleError(error); throw error; }
        }} /> : null}>
      {!page && !pagesLoaded && !loadError ? <div className="nodrag nopan px-3 pb-3 text-xs" style={{ color: 'var(--bs-muted)' }}>문서를 불러오는 중...</div> : null}
      {!page && loadError ? <div className="nodrag nopan px-3 pb-3 text-xs" style={{ color: 'var(--bs-muted)' }}>
        <p style={{ margin: '0 0 6px' }}>문서를 불러오지 못했습니다</p>
        <button type="button" className="bs-btn-subtle rounded px-2 py-1" onClick={() => void useModulesStore.getState().load().catch(reportModuleError)}>다시 시도</button>
      </div> : null}
      {page ? <div className="nodrag nopan nowheel flex min-h-0 flex-1 flex-col gap-2 px-3 pb-3">
        <TagChips tags={page.tags} suggestions={suggestions} onChange={(tags) => void useModulesStore.getState().setPageTags(pageId, tags).catch(reportModuleError)} />
        <TaskProgress done={page.tasks.filter((task) => task.checked).length} total={page.tasks.length} />
        <PageCardBody markdown={page.markdown} tasks={page.tasks} onOpenDrawer={open}
          onToggleTask={(task, checked) => void useModulesStore.getState().togglePageTask(pageId, task.index, task.text, checked).catch(reportModuleError)} />
        {removedStatus ? <div role="status" className="flex items-center gap-2 text-xs">상태를 삭제했습니다 <button type="button" onClick={() => {
          void useModulesStore.getState().applyStatusOp({ op: 'restore', id: removedStatus }).then(() => setRemovedStatus(null)).catch(reportModuleError);
        }}>되돌리기</button><button type="button" aria-label="알림 닫기" onClick={() => setRemovedStatus(null)}>닫기</button></div> : null}
      </div> : pagesLoaded && !loadError ? <MissingPageCard title={title} onRemoveCard={() => void useBoardStore.getState().deleteNodes([id]).catch(reportModuleError)} /> : null}
      <button type="button" className="bs-btn-subtle nodrag nopan mx-3 mb-2 rounded-lg px-2 py-1 text-left text-xs"
        onClick={() => {
          void useBoardStore.getState().expandRelatedPages(id).then(({ added }) => {
            useBoardStore.getState().pushToast(added > 0 ? `연결 문서 ${added}개를 펼쳤습니다` : '펼칠 새 연결 문서가 없습니다');
          }).catch(reportModuleError);
        }}>연결 문서 펼치기{relatedCount > 0 ? ` · ${relatedCount}` : ''}</button>
    </NodeShell>
  );
}
