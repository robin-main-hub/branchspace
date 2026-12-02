import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Globe, RefreshCw } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { reportModuleError } from '../../store/modules-store';
import { SafeMarkdown } from '../chat/MessageItem';
import { NodeShell, readKind } from './NodeShell';
import { readNodeFontSize, withNodeFontSize } from '../../lib/node-font-size';

const icon = { strokeWidth: 1.75, size: 14 } as const;

export function WebpageNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'webpage'>>) {
  const data = readKind(raw, 'webpage');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const [url, setUrl] = useState(data?.url ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fetchLockRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setUrl(data?.url ?? '');
  }, [data?.url]);

  if (!data) return null;

  const host = hostname(data.url);
  const savedUrl = httpUrl(data.url);
  const resolved = Boolean(data.markdown);

  async function fetchPage() {
    if (fetchLockRef.current || busy) return;
    const board = useBoardStore.getState().document;
    const target = httpUrl(url);
    if (!board || !target) {
      setError('http 또는 https URL을 입력하세요');
      return;
    }
    fetchLockRef.current = true;
    setBusy(true);
    setError('');
    const requestBoardId = board.id;
    try {
      const saved = await api.webScrape(board.id, id, target, board.revision);
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      if (saved.id !== requestBoardId) return;
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (caught) {
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      setError(caught instanceof Error ? caught.message : '페이지를 불러오지 못했습니다');
    } finally {
      fetchLockRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      streaming={busy}
      title={data.title?.trim() || '웹페이지'}
      minWidth={260}
      minHeight={180}
      fontSize={data ? readNodeFontSize(data) : undefined}
      onFontSizeChange={data ? (next) => void updateNodeData(id, withNodeFontSize(data, next)) : undefined}
      menuItems={[
        {
          label: '링크 열기',
          disabled: !savedUrl,
          title: data.url,
          onClick: () => {
            if (savedUrl) void api.openExternalUrl(savedUrl).catch(reportModuleError);
          },
        },
        { label: resolved ? '페이지 새로고침' : '페이지 불러오기', disabled: busy, onClick: () => void fetchPage() },
      ]}
      onTitleChange={(title) => {
        const node = useBoardStore.getState().document?.nodes.find((item) => item.id === id);
        if (!node || node.data.kind !== 'webpage') return;
        void useBoardStore.getState().updateNodeData(id, { ...node.data, title });
      }}
    >
      <div className="flex items-center gap-1 px-3 py-1">
        <Globe {...icon} color="var(--bs-muted)" />
        <span className="rounded-full px-2 py-0.5" style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)', fontSize: 11 }}>
          {host || '웹페이지'}
        </span>
        {resolved ? (
          <button
            type="button"
            className="bs-btn-subtle bs-card-actions nodrag nopan inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5"
            style={{ color: 'var(--bs-secondary)', fontSize: 11 }}
            aria-label="페이지 새로고침"
            onClick={() => void fetchPage()}
          >
            <RefreshCw {...icon} />
          </button>
        ) : null}
        <button
          type="button"
          className="bs-btn-subtle nodrag nopan ml-auto inline-flex items-center gap-1"
          style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
          disabled={!savedUrl}
          onClick={() => {
            if (savedUrl) void api.openExternalUrl(savedUrl).catch(reportModuleError);
          }}
        >
          <ExternalLink {...icon} />
          브라우저에서 열기
        </button>
      </div>
      <div className="nodrag nopan flex items-center gap-1 px-2 pb-1">
        <input
          value={url}
          aria-label="페이지 URL"
          placeholder="https://"
          className="nodrag nopan nowheel min-w-0 flex-1 bg-transparent outline-none"
          style={{ color: 'var(--bs-ink)', fontSize: 13 }}
          onChange={(event) => setUrl(event.target.value)}
          onKeyDown={(event) => {
            if (isImeConfirm(event)) return;
            if (event.key === 'Enter') void fetchPage();
          }}
        />
        <button
          type="button"
          className="bs-btn-primary nodrag nopan inline-flex items-center gap-1 rounded-lg px-2 py-1"
          disabled={busy}
          style={{ color: 'var(--bs-ink)', fontSize: 12 }}
          onClick={() => void fetchPage()}
        >
          <RefreshCw {...icon} />
          {resolved ? '다시 불러오기' : '불러오기'}
        </button>
      </div>
      <div className="nodrag nowheel nopan overscroll-contain min-h-0 flex-1 overflow-auto px-3 pb-3">
        {error ? <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{error}</p> : null}
        {data.markdown ? (
          <div className="bs-prose">
            <SafeMarkdown text={data.markdown} />
          </div>
        ) : (
          <p style={{ color: 'var(--bs-muted)', fontSize: 13 }}>페이지를 불러오면 여기에 미리보기가 표시됩니다.</p>
        )}
      </div>
    </NodeShell>
  );
}

function hostname(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function httpUrl(value: string): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.href;
  } catch {
    return null;
  }
}
