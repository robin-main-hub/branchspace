import { useEffect, useMemo, useRef, useState } from 'react';
import { Copy, ExternalLink, Eye, EyeOff, Pause, Play, SkipBack, SkipForward, X } from 'lucide-react';
import type { BoardDocument, BoardNode, ShareAssetAudit, ShareChoices, SharePrepared } from '../../lib/bindings';
import { api } from '../../lib/api';
import { buildBoardMarkdown, visibleBoardNodes } from '../../lib/board-markdown';
import { copyText } from '../../lib/clipboard';
import { useSettingsStore } from '../../store/settings-store';
import { useBoardStore } from '../../store/board-store';
import { useSyncStore } from '../../store/sync-store';
import { useModulesStore } from '../../store/modules-store';
import { canvasNodeLabel } from '../nodes/NodeShell';

const icon = { strokeWidth: 1.75, size: 16 } as const;
const SECRET_PATTERN = /\b(?:sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g;
const PATH_PATTERN = /(?:\/Users\/[^\s'"]+|\/home\/[^\s'"]+|[A-Za-z]:\\[^\s'"]+)/g;

function countMatches(pattern: RegExp, text: string): number {
  pattern.lastIndex = 0;
  return text.match(pattern)?.length ?? 0;
}

function nodeTexts(node: BoardNode): string[] {
  const data = node.data;
  switch (data.kind) {
    case 'page':
      return [data.title ?? '문서'];
    case 'chat':
      return data.messages.flatMap((message) =>
        message.parts.flatMap((part) => (part.kind === 'text' || part.kind === 'reasoning' ? [part.text] : [])),
      );
    case 'note':
      return [data.markdown];
    case 'document':
      return data.text ? [data.text, data.meta.displayName] : [data.meta.displayName];
    case 'webpage':
      return [data.title, data.excerpt, data.markdown].filter((item): item is string => Boolean(item));
    case 'mediaPost':
      return [data.title, data.transcript].filter((item): item is string => Boolean(item));
    case 'image':
      return data.alt ? [data.alt] : [];
    case 'group':
    case 'deck':
      return [data.title];
    case 'sketch':
      return [];
    default: {
      const exhaustive: never = data;
      return exhaustive;
    }
  }
}

function previewText(node: BoardNode, fold: boolean): string {
  const text = nodeTexts(node).join('\n').trim();
  if (fold && text.length > 1200) return `${text.slice(0, 1200)}…`;
  return text;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  page: '문서',
  chat: '대화',
  note: '노트',
  document: '파일',
  webpage: '웹페이지',
  mediaPost: '미디어',
  image: '이미지',
  group: '그룹',
  deck: '덱',
  sketch: '스케치',
};

function nodeTypeLabel(type: string): string {
  return NODE_TYPE_LABELS[type] ?? type;
}

export function auditBoard(document: BoardDocument, choices: ShareChoices): ShareAssetAudit {
  const audit: ShareAssetAudit = {
    totalImages: 0,
    readyImages: 0,
    skippedImages: 0,
    redactedSecrets: 0,
    strippedPaths: 0,
  };
  const hidden = new Set(choices.hiddenNodeIds);
  for (const node of document.nodes) {
    const isHidden = hidden.has(node.id);
    if (node.data.kind === 'image') {
      audit.totalImages += 1;
      if (isHidden || !node.data.storageName) audit.skippedImages += 1;
      else audit.readyImages += 1;
    }
    if (node.data.kind === 'chat') {
      for (const message of node.data.messages) {
        for (const part of message.parts) {
          if (part.kind !== 'image') continue;
          audit.totalImages += 1;
          if (isHidden || !part.storageName) audit.skippedImages += 1;
          else audit.readyImages += 1;
        }
      }
    }
    const blob = nodeTexts(node).join('\n');
    audit.redactedSecrets += countMatches(SECRET_PATTERN, blob);
    audit.strippedPaths += countMatches(PATH_PATTERN, blob);
  }
  audit.redactedSecrets += countMatches(SECRET_PATTERN, choices.title);
  audit.strippedPaths += countMatches(PATH_PATTERN, choices.title);
  return audit;
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  return target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

export function ShareModal() {
  const document = useBoardStore((state) => state.document);
  const setShareOpen = useBoardStore((state) => state.setShareOpen);
  const setSettingsOpen = useBoardStore((state) => state.setSettingsOpen);
  const mode = useSyncStore((state) => state.config.mode);
  const relayUrl = useSyncStore((state) => state.config.relayUrl);
  const hasRelayToken = useSyncStore((state) => state.config.hasRelayToken);

  const [prepared, setPrepared] = useState<SharePrepared | null>(null);
  const [choices, setChoices] = useState<ShareChoices | null>(() => document ? {
    title: document.name, hiddenNodeIds: [], includeDeletedNodes: false,
    foldLongMessages: true, allowRemix: false,
  } : null);
  const [audit, setAudit] = useState<ShareAssetAudit | null>(() => document && choices ? auditBoard(document, choices) : null);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [remixUrl, setRemixUrl] = useState<string | null>(null);
  const [publishedAllowRemix, setPublishedAllowRemix] = useState(false);
  const [slug, setSlug] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const exportLock = useRef(false);
  const [markdownFeedback, setMarkdownFeedback] = useState('');
  const [summaryHint, setSummaryHint] = useState('');
  const [summaryBusy, setSummaryBusy] = useState(false);
  const [summary, setSummary] = useState<{ source: string; text: string } | null>(null);
  const summaryLock = useRef(false);
  const alive = useRef(true);
  const choicesEdited = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!markdownFeedback) return;
    const timer = window.setTimeout(() => setMarkdownFeedback(''), 2500);
    return () => window.clearTimeout(timer);
  }, [markdownFeedback]);
  const pages = useModulesStore((state) => state.pageViews);
  const statuses = useModulesStore((state) => state.statusCatalog);
  const markdownSource = document ? buildBoardMarkdown(document, { hiddenNodeIds: choices?.hiddenNodeIds, pages, statuses }) : '';
  const markdown = document ? buildBoardMarkdown(document, {
    pages: useModulesStore.getState().pageViews,
    statuses: useModulesStore.getState().statusCatalog,
    hiddenNodeIds: choices?.hiddenNodeIds,
    aiSummary: summary?.source === markdownSource ? summary.text : undefined,
  }) : '';

  async function addSummary(): Promise<void> {
    if (!document || summaryLock.current) return;
    const config = useSettingsStore.getState().config;
    const model = config.defaultChatModel;
    if (!model || !config.providers.some((provider) => provider.enabled && provider.id === model.providerId)) {
      setSummaryHint('AI 모델을 설정하면 요약을 추가할 수 있습니다.');
      return;
    }
    const node = visible.find((entry) => ['note', 'chat', 'document', 'webpage', 'mediaPost'].includes(entry.data.kind));
    if (!node) { setSummaryHint('요약할 카드를 추가해 주세요.'); return; }
    summaryLock.current = true;
    setSummaryBusy(true);
    setSummaryHint('');
    const source = markdownSource;
    let text = '';
    let failed = false;
    try {
      await api.editTextAi({ boardId: document.id, nodeId: node.id, baseRevision: document.revision,
        preset: 'shorten', selection: source,
        instruction: 'Summarize only the supplied board Markdown in a few concise points, in its language. Return only the summary body, without a heading, internal IDs, or additional facts.',
      }, (event) => {
        if (event.type === 'textDelta') text += event.text;
        if (event.type === 'error') failed = true;
      });
      if (!alive.current) return;
      if (failed || !text.trim()) setSummaryHint('지금은 요약을 추가할 수 없습니다. Markdown은 그대로 내보낼 수 있습니다.');
      else setSummary({ source, text: text.trim() });
    } catch {
      if (alive.current) setSummaryHint('지금은 요약을 추가할 수 없습니다. Markdown은 그대로 내보낼 수 있습니다.');
    } finally {
      summaryLock.current = false;
      if (alive.current) setSummaryBusy(false);
    }
  }

  function exportMarkdown(): void {
    if (!document) return;
    const slug = document.name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'board';
    void api
      .saveTextExport(`${slug}.md`, 'text/markdown;charset=utf-8', markdown)
      .then((saved) => {
        if (saved) setMarkdownFeedback(`Saved ${saved.fileName}`);
      })
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '내보내지 못했습니다.'));
  }

  const boardId = document?.id ?? null;

  useEffect(() => {
    if (!boardId) return;
    let alive = true;
    setError('');
    void api
      .sharePrepare(boardId)
      .then((next) => {
        if (!alive) return;
        setPrepared(next);
        if (!choicesEdited.current) {
          setChoices({ ...next.choices });
          setAudit(next.audit);
        }
        setShareUrl(next.existingShareUrl ?? null);
        setRemixUrl(next.existingRemixUrl ?? null);
        setPublishedAllowRemix(Boolean(next.existingRemixUrl));
        setSlug(next.existingSlug ?? null);
        setIndex(0);
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : '공유를 준비하지 못했습니다.');
      });
    return () => {
      alive = false;
    };
  }, [boardId]);

  const hidden = choices?.hiddenNodeIds;
  const visible = useMemo(() => {
    if (!document) return [];
    return visibleBoardNodes(document, hidden);
  }, [document, hidden]);

  useEffect(() => {
    setIndex((current) => Math.min(current, Math.max(0, visible.length - 1)));
  }, [visible.length]);

  useEffect(() => {
    if (!playing || visible.length < 2) return;
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % visible.length);
    }, 900);
    return () => window.clearInterval(timer);
  }, [playing, visible.length]);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        event.preventDefault();
        setShareOpen(false);
        return;
      }
      if (isTypingTarget(event.target) || !choices) return;
      if (event.key === ' ') {
        event.preventDefault();
        setPlaying((current) => !current);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setPlaying(false);
        setIndex((current) => Math.min(visible.length - 1, current + 1));
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setPlaying(false);
        setIndex((current) => Math.max(0, current - 1));
      } else if (event.key.toLowerCase() === 'h') {
        const active = visible[index];
        if (!active) return;
        event.preventDefault();
        toggleHidden(active.id);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  function applyChoices(next: ShareChoices): void {
    choicesEdited.current = true;
    setChoices(next);
    if (document) setAudit(auditBoard(document, next));
  }

  function toggleHidden(nodeId: string): void {
    if (!choices) return;
    const hiddenNodeIds = choices.hiddenNodeIds.includes(nodeId)
      ? choices.hiddenNodeIds.filter((id) => id !== nodeId)
      : [...choices.hiddenNodeIds, nodeId];
    applyChoices({ ...choices, hiddenNodeIds });
  }

  if (!document || !choices || !audit) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center" style={{ background: 'rgba(0, 0, 0, 0.28)' }} onMouseDown={() => setShareOpen(false)}>
        <p style={{ color: '#FAFAFA' }}>{error || '공유 준비 중…'}</p>
      </div>
    );
  }

  const active = visible[index] ?? null;
  const relayReady = mode === 'relay' && Boolean(relayUrl) && hasRelayToken;
  const activeHidden = active ? choices.hiddenNodeIds.includes(active.id) : false;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0, 0, 0, 0.28)' }} onMouseDown={() => setShareOpen(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="보드 공유"
        className="flex min-h-0 flex-col overflow-hidden"
        style={{
          width: 1040,
          maxWidth: 'calc(100vw - 32px)',
          height: 680,
          maxHeight: 'calc(100vh - 48px)',
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 16,
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header className="flex items-center justify-between px-4 py-3" style={{ background: 'color-mix(in srgb, var(--bs-canvas) 82%, transparent)' }}>
          <h2 className="text-sm font-medium">공유</h2>
          <button type="button" aria-label="공유 닫기" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" onClick={() => setShareOpen(false)}>
            <X {...icon} />
          </button>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-0 md:grid-cols-2">
          <section className="flex min-h-0 flex-col gap-3 overflow-auto p-4" style={{ background: 'var(--bs-canvas)' }} aria-label="재생 미리보기">
            <div className="min-h-40 flex-1 rounded-2xl p-4" style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', boxShadow: 'var(--bs-node-shadow)' }}>
              {active ? (
                <>
                  <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{nodeTypeLabel(active.type)}</p>
                  <h3 className="mb-2 text-sm font-medium">{canvasNodeLabel(active)}</h3>
                  <p className="whitespace-pre-wrap" style={{ color: 'var(--bs-secondary)' }}>
                    {previewText(active, choices.foldLongMessages) || '빈 카드'}
                  </p>
                </>
              ) : (
                <p style={{ color: 'var(--bs-muted)' }}>모든 카드가 숨겨져 있습니다.</p>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" aria-label="이전 단계" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" style={{ border: '1px solid var(--bs-border)' }} onClick={() => { setPlaying(false); setIndex((current) => Math.max(0, current - 1)); }}>
                <SkipBack {...icon} />
              </button>
              <button type="button" aria-label={playing ? '일시정지' : '재생'} className="inline-flex h-8 items-center gap-1 rounded-lg px-3" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => setPlaying((current) => !current)}>
                {playing ? <Pause {...icon} /> : <Play {...icon} />}
                {playing ? '일시정지' : '재생'}
              </button>
              <button type="button" aria-label="다음 단계" className="inline-flex h-8 w-8 items-center justify-center rounded-lg" style={{ border: '1px solid var(--bs-border)' }} onClick={() => { setPlaying(false); setIndex((current) => Math.min(Math.max(0, visible.length - 1), current + 1)); }}>
                <SkipForward {...icon} />
              </button>
              {active ? (
                <button type="button" className="inline-flex h-8 items-center gap-1 rounded-lg px-2" style={{ border: '1px solid var(--bs-border)' }} onClick={() => toggleHidden(active.id)}>
                  {activeHidden ? <Eye {...icon} /> : <EyeOff {...icon} />}
                  {activeHidden ? '표시' : '숨기기'}
                </button>
              ) : null}
            </div>
            <input
              aria-label="재생 위치"
              type="range"
              min={0}
              max={Math.max(0, visible.length - 1)}
              value={Math.min(index, Math.max(0, visible.length - 1))}
              onChange={(event) => {
                setPlaying(false);
                setIndex(Number(event.target.value));
              }}
            />
            <ol className="flex flex-col gap-1">
              {document.nodes.map((node, step) => {
                const concealed = choices.hiddenNodeIds.includes(node.id);
                const shownIndex = visible.findIndex((item) => item.id === node.id);
                return (
                  <li key={node.id} className="flex items-center gap-2 rounded-lg px-2 py-1" style={{ background: shownIndex === index && !concealed ? 'var(--bs-well)' : 'transparent' }}>
                    <button type="button" className="min-w-0 flex-1 truncate text-left" disabled={concealed} onClick={() => { setPlaying(false); if (shownIndex >= 0) setIndex(shownIndex); }}>
                      <span style={{ color: 'var(--bs-muted)' }}>{step + 1}. </span>
                      {canvasNodeLabel(node)}
                    </button>
                    <button type="button" aria-label={concealed ? `${canvasNodeLabel(node)} 표시` : `${canvasNodeLabel(node)} 숨기기`} onClick={() => toggleHidden(node.id)} style={{ color: concealed ? 'var(--bs-muted)' : 'var(--bs-accent-hex)' }}>
                      {concealed ? <EyeOff {...icon} /> : <Eye {...icon} />}
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>
          <section className="min-h-0 overflow-auto p-4" aria-label="공유 설정">
            {error ? <p className="mb-3" style={{ color: '#DC2626' }}>{error}</p> : null}
            <label className="mb-3 block">
              <span className="mb-1 block" style={{ color: 'var(--bs-secondary)' }}>제목</span>
              <input
                aria-label="공유 제목"
                className="w-full rounded-lg px-2.5 py-1.5 outline-none"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                value={choices.title}
                onChange={(event) => applyChoices({ ...choices, title: event.target.value })}
              />
            </label>
            <div className="mb-4 flex flex-col gap-2">
              <Toggle label="삭제된 카드 포함" checked={choices.includeDeletedNodes} onChange={(includeDeletedNodes) => applyChoices({ ...choices, includeDeletedNodes })} />
              <Toggle label="긴 메시지 접기 (1,200자 초과)" checked={choices.foldLongMessages} onChange={(foldLongMessages) => applyChoices({ ...choices, foldLongMessages })} />
              <Toggle label="복제 허용" checked={choices.allowRemix} onChange={(allowRemix) => applyChoices({ ...choices, allowRemix })} />
            </div>
            <div className="mb-4 rounded-2xl p-3" style={{ background: 'var(--bs-well)' }}>
              <h3 className="mb-2 text-sm font-medium">개인정보 · 자산 점검</h3>
              <AuditRow label="준비된 이미지 / 전체 이미지" value={`${audit.readyImages} / ${audit.totalImages}`} />
              <AuditRow label="건너뛴 이미지" value={String(audit.skippedImages)} />
              <AuditRow label="가린 비밀값" value={String(audit.redactedSecrets)} />
              <AuditRow label="제거한 로컬 경로" value={String(audit.strippedPaths)} />
              <AuditRow label="숨긴 카드" value={String(choices.hiddenNodeIds.length)} />
              {prepared ? <p className="mt-2" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>카드 {prepared.nodeCount}개 · 단계 {prepared.stepCount}개</p> : null}
            </div>
            <div className="mb-4">
              <h3 className="mb-2 text-sm font-medium">원격 링크</h3>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5"
                  style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                  disabled={busy}
                  onClick={() => {
                    setBusy(true);
                    setError('');
                    void api
                      .sharePublish(document.id, choices)
                      .then((published) => {
                        setSlug(published.slug);
                        setShareUrl(published.shareUrl);
                        setRemixUrl(published.remixUrl ?? null);
                        setPublishedAllowRemix(published.allowRemix);
                      })
                      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '게시하지 못했습니다.'))
                      .finally(() => setBusy(false));
                  }}
                >
                  {slug ? '게시 링크 업데이트' : '링크 게시'}
                </button>
                {slug ? (
                  <button
                    type="button"
                    className="rounded-lg px-3 py-1.5"
                    style={{ border: '1px solid var(--bs-border)' }}
                    disabled={busy}
                    onClick={() => {
                      setBusy(true);
                      void api
                        .shareUnpublish(document.id)
                        .then(() => {
                          setSlug(null);
                          setShareUrl(null);
                          setRemixUrl(null);
                          setPublishedAllowRemix(false);
                        })
                        .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '게시를 취소하지 못했습니다.'))
                        .finally(() => setBusy(false));
                    }}
                  >
                    게시 취소
                  </button>
                ) : null}
              </div>
              {shareUrl ? <CopyLine label="공유 주소" value={shareUrl} /> : null}
              {publishedAllowRemix && remixUrl ? <CopyLine label="복제 주소" value={remixUrl} /> : null}
              {relayReady ? null : (
                <button
                  type="button"
                  className="mt-2 underline"
                  style={{ color: 'var(--bs-accent-hex)' }}
                  onClick={() => {
                    setShareOpen(false);
                    setSettingsOpen(true, 'syncShare');
                  }}
                >
                  설정 → 동기화 · 공유에서 릴레이 구성
                </button>
              )}
            </div>
            <div>
              <h3 className="mb-1 text-sm font-medium">내보내기</h3>
              <p className="mb-2" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>오프라인에서도 됩니다. 파일을 직접 공유하거나 로컬에 보관하세요.</p>
              <div className="flex flex-wrap gap-2">
                {/* Build-time Refero: Tango export/copy feedback, 6045ad8a-137f-480b-94ff-542e101325f4.
                    Keep direct actions and brief feedback; omit upsell/wizard. Use existing --bs-* tokens. */}
                <button type="button" className="rounded-lg px-3 py-1.5" style={{ border: '1px solid var(--bs-border)' }}
                  onClick={() => { void copyText(markdown).then(() => setMarkdownFeedback('마크다운 복사됨')).catch(() => setMarkdownFeedback('복사하지 못했습니다. 파일로 내보내 주세요.')); }}>
                  마크다운 복사
                </button>
                <button type="button" className="rounded-lg px-3 py-1.5" style={{ border: '1px solid var(--bs-border)' }} onClick={exportMarkdown}>
                  마크다운 내보내기 (.md)
                </button>
                <button type="button" className="rounded-lg px-3 py-1.5" style={{ border: '1px solid var(--bs-border)' }} disabled={summaryBusy} onClick={() => void addSummary()}>
                  {summaryBusy ? '요약 중…' : 'AI 요약 추가'}
                </button>
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5"
                  style={{ border: '1px solid var(--bs-border)' }}
                  onClick={() => {
                    if (exportLock.current) return;
                    exportLock.current = true;
                    void api
                      .shareExportHtml(document.id, choices)
                      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '내보내지 못했습니다.'))
                      .finally(() => {
                        exportLock.current = false;
                      });
                  }}
                >
                  독립 HTML 내보내기
                </button>
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5"
                  style={{ border: '1px solid var(--bs-border)' }}
                  onClick={() => {
                    if (exportLock.current) return;
                    exportLock.current = true;
                    void api
                      .shareExportBundle(document.id, choices)
                      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '내보내지 못했습니다.'))
                      .finally(() => {
                        exportLock.current = false;
                      });
                  }}
                >
                  .branchspace 번들 내보내기
                </button>
                <button
                  type="button"
                  className="rounded-lg px-3 py-1.5"
                  style={{ border: '1px solid var(--bs-border)' }}
                  onClick={() => {
                    if (exportLock.current) return;
                    exportLock.current = true;
                    void api
                      .shareExportJsonCanvas(document.id, choices)
                      .then((saved) => {
                        if (saved) setMarkdownFeedback(`Saved ${saved.fileName}`);
                      })
                      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : '내보내지 못했습니다.'))
                      .finally(() => {
                        exportLock.current = false;
                      });
                  }}
                >
                  .canvas 내보내기 (JSON Canvas)
                </button>
              </div>
              {markdownFeedback ? <p role="status" className="mt-2" style={{ color: 'var(--bs-muted)' }}>{markdownFeedback}</p> : null}
              {summaryHint ? <p role="status" className="mt-2" style={{ color: 'var(--bs-muted)' }}>{summaryHint}</p> : null}
              {summary?.source === markdownSource ? <p className="mt-2" style={{ color: 'var(--bs-secondary)' }}>요약이 Markdown에 추가되었습니다.</p> : null}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      {label}
    </label>
  );
}

function AuditRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3 py-0.5">
      <span style={{ color: 'var(--bs-secondary)' }}>{label}</span>
      <span>{value}</span>
    </div>
  );
}

function CopyLine({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  return (
    <div className="mt-2 flex items-center gap-2">
      <span style={{ color: 'var(--bs-muted)', minWidth: 72 }}>{label}</span>
      <button
        type="button"
        className="inline-flex min-w-0 flex-1 items-center gap-1 text-left underline"
        style={{ color: 'var(--bs-accent-hex)' }}
        onClick={() => void api.openExternalUrl(value)}
      >
        <ExternalLink {...icon} />
        <span className="truncate">{value}</span>
      </button>
      <button
        type="button"
        aria-label={`${label} 복사`}
        className="inline-flex h-7 w-7 items-center justify-center rounded-lg"
        onClick={() => {
          void copyText(value)
            .then(() => {
              setCopied(true);
              if (timer.current !== null) window.clearTimeout(timer.current);
              timer.current = window.setTimeout(() => setCopied(false), 2000);
            })
            .catch(() => setCopied(false));
        }}
      >
        <Copy {...icon} />
      </button>
      <span role="status" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{copied ? '복사됨' : ''}</span>
    </div>
  );
}
