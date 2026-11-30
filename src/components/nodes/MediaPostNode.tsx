import { useEffect, useRef, useState } from 'react';
import { ExternalLink, Play } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { MediaPostPlatform, TranscriptStatus } from '../../lib/bindings';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { NodeShell, readKind } from './NodeShell';

const icon = { strokeWidth: 1.75, size: 14 } as const;

const PLATFORM_LABEL: Record<MediaPostPlatform, string> = {
  youtube: 'YouTube',
  x: 'X',
  tiktok: 'TikTok',
  instagram: 'Instagram',
  facebook: 'Facebook',
  linkedin: 'LinkedIn',
};

export function MediaPostNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'mediaPost'>>) {
  const data = readKind(raw, 'mediaPost');
  const [url, setUrl] = useState(data?.url ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const [extractingStills, setExtractingStills] = useState(false);
  const resolveLockRef = useRef(false);
  const extractLockRef = useRef(false);
  const boardId = useBoardStore((state) => state.document?.id ?? '');

  useEffect(() => setUrl(data?.url ?? ''), [data?.url]);

  if (!data) return null;

  const thumb = data.thumbnailStorageName && boardId ? api.assetUrl(boardId, data.thumbnailStorageName, 'images') : '';
  const direct = /\.(mp4|webm)(\?|$)/i.test(data.url);
  const playableUrl = httpUrl(data.url);
  const resolved = Boolean(data.url);
  const status = transcriptStatus(data);

  async function resolve() {
    if (resolveLockRef.current || busy) return;
    const board = useBoardStore.getState().document;
    const target = httpUrl(url);
    if (!board || !target) {
      setError('Enter an http or https URL');
      return;
    }
    resolveLockRef.current = true;
    setBusy(true);
    setError('');
    try {
      const saved = await api.mediaPostResolve(board.id, id, target, board.revision);
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not resolve the post');
    } finally {
      resolveLockRef.current = false;
      setBusy(false);
    }
  }

  async function extractStills() {
    if (extractLockRef.current || extractingStills || !resolved) return;
    extractLockRef.current = true;
    setExtractingStills(true);
    setError('');
    try {
      const board = useBoardStore.getState().document;
      if (!board) return;
      const saved = await api.mediaExtractStills(board.id, id, board.revision);
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not extract stills');
    } finally {
      extractLockRef.current = false;
      setExtractingStills(false);
    }
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      streaming={busy}
      title={data.title?.trim() || 'Media'}
      minWidth={260}
      minHeight={200}
      onTitleChange={(title) => {
        const node = useBoardStore.getState().document?.nodes.find((item) => item.id === id);
        if (!node || node.data.kind !== 'mediaPost') return;
        void useBoardStore.getState().updateNodeData(id, { ...node.data, title });
      }}
    >
      <div className={`nodrag nopan flex items-center gap-1 px-2 pt-1 ${resolved ? 'bs-card-actions' : ''}`}>
        <input
          value={url}
          aria-label="Post URL"
          placeholder="https://"
          className="nodrag nopan nowheel min-w-0 flex-1 bg-transparent outline-none"
          style={{ color: 'var(--bs-ink)', fontSize: 13 }}
          onChange={(event) => setUrl(event.target.value)}
          onKeyDown={(event) => {
            if (isImeConfirm(event)) return;
            if (event.key === 'Enter') void resolve();
          }}
        />
        <button type="button" className="bs-btn-primary nodrag nopan rounded-lg px-2 py-1" style={{ color: 'var(--bs-ink)', fontSize: 12 }} disabled={busy} onClick={() => void resolve()}>
          Resolve
        </button>
      </div>
      <div className="relative mx-2 mt-2 overflow-hidden" style={{ aspectRatio: '16 / 9', borderRadius: 16, background: 'var(--bs-well)' }}>
        {thumb ? <img src={thumb} alt="" className="h-full w-full object-cover" /> : null}
        {direct && showPreview && playableUrl ? (
          <video src={playableUrl} controls autoPlay className="h-full w-full" />
        ) : null}
        {(!direct || !showPreview) ? (
          <button
            type="button"
            className="nodrag nopan absolute top-1/2 left-1/2 inline-flex h-12 w-12 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full disabled:cursor-not-allowed disabled:opacity-40"
            style={{ background: 'rgba(255,255,255,0.72)', color: 'var(--bs-ink)', backdropFilter: 'blur(6px)' }}
            aria-label="Open post"
            disabled={!playableUrl}
            onClick={() => {
              if (!playableUrl) return;
              if (direct) setShowPreview(true);
              else void api.openExternalUrl(playableUrl);
            }}
          >
            <Play strokeWidth={1.75} size={18} />
          </button>
        ) : null}
        <span
          className="absolute top-2 left-2 rounded-full px-2 py-0.5"
          style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12 }}
        >
          {PLATFORM_LABEL[data.platform]}
        </span>
      </div>
      <details open={showTranscript} onToggle={(event) => setShowTranscript(event.currentTarget.open)} className="nowheel nopan mx-2 mt-2 mb-2" style={{ fontSize: 13 }}>
        <summary className="flex items-center gap-2" style={{ color: 'var(--bs-secondary)', cursor: 'pointer' }}>
          Transcript
          <span
            className="rounded-full px-2 py-0.5"
            style={{
              fontSize: 11,
              color: status.color,
              background: status.background,
            }}
          >
            {status.label}
          </span>
        </summary>
        {status.error ? <p className="mt-1" style={{ color: status.color, fontSize: 12 }}>{status.error}</p> : null}
        <p className="nowheel nopan overscroll-contain mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap" style={{ color: 'var(--bs-ink)' }}>
          {data.transcript?.trim() || 'No transcript yet'}
        </p>
      </details>
      {error ? <p className="px-3 pb-2" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{error}</p> : null}
      <button
        type="button"
        className="bs-btn-subtle nodrag nopan mx-2 mb-2 inline-flex w-fit items-center gap-1"
        style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
        disabled={!playableUrl}
        onClick={() => {
          if (playableUrl) void api.openExternalUrl(playableUrl);
        }}
      >
        <ExternalLink {...icon} />
        Open
      </button>
      <button
        type="button"
        aria-label="Extract stills"
        className="nodrag nopan mx-2 mb-2 inline-flex w-fit items-center gap-1"
        style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
        disabled={!resolved || extractingStills}
        onClick={() => void extractStills()}
      >
        {extractingStills ? 'Extracting…' : 'Extract stills'}
      </button>
    </NodeShell>
  );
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

function transcriptStatus(data: { transcript?: string; transcriptStatus?: TranscriptStatus; transcriptLanguage?: string; transcriptError?: string }): { label: string; color: string; background: string; error?: string } {
  const readyColor = '#15803d';
  const neutralColor = 'var(--bs-muted)';
  const failedColor = '#b45309';
  if (data.transcriptStatus === 'ready') {
    return {
      label: `Transcript ready${data.transcriptLanguage ? ` (${data.transcriptLanguage})` : ''}`,
      color: readyColor,
      background: 'rgba(34,197,94,0.12)',
    };
  }
  if (data.transcriptStatus === 'unavailable') {
    return {
      label: 'No transcript',
      color: neutralColor,
      background: 'rgba(148,163,184,0.12)',
      ...(data.transcriptError ? { error: data.transcriptError } : {}),
    };
  }
  if (data.transcriptStatus === 'failed') {
    return {
      label: 'Extraction failed',
      color: failedColor,
      background: 'rgba(249,115,22,0.12)',
      ...(data.transcriptError ? { error: data.transcriptError } : {}),
    };
  }
  return {
    label: data.transcript?.trim() ? 'Transcript ready' : 'No transcript yet',
    color: data.transcript?.trim() ? readyColor : neutralColor,
    background: data.transcript?.trim() ? 'rgba(34,197,94,0.12)' : 'rgba(148,163,184,0.12)',
  };
}
