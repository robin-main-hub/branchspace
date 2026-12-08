import { useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { AtSign, Check, Copy, CornerDownRight, GitBranch, Pencil, RefreshCw } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import type { PluggableList } from 'unified';
import rehypeKatex from 'rehype-katex';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import 'katex/dist/katex.min.css';
import type { ChatMessage, MessagePart, ToolInvocationView } from '../../lib/bindings';
import { GenUiBlock } from '../../modules/chat/genui/GenUiBlock';
import { api } from '../../lib/api';
import { escapeApprovalPreview, sanitizeMarkdownUrl, sanitizeSvg } from '../../lib/sanitize';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore, reportModuleError } from '../../store/modules-store';
import { editLockRegistry } from '../ui/useEditGuard';
import { queueScopeKey } from '../../modules/chat/queue/pending-queue';
import { formatToolLabel, matchesToolApproval, toolTone, type ToolTone } from './tool-label';
import { messageShortcut, shouldOfferSaveAndRerun } from '../../lib/chat-ui-state';

const icon = { strokeWidth: 1.75, size: 14 } as const;

const remarkPlugins = [remarkGfm, remarkMath];
const rehypePlugins = [[rehypeKatex, { trust: false, strict: false }]] as PluggableList;

type MessageItemProps = {
  nodeId: string;
  message: ChatMessage;
  onEditSave: (messageId: string, text: string) => void;
  onRegenerate: (messageId: string) => void;
  onEditInBranch: (messageId: string) => void;
  onBranchRight: () => void;
  onEditSaveAndRerun?: (messageId: string, text: string) => void;
  onSubmitInNewBranch?: (messageId: string, text: string) => void;
  onAskHere?: (text: string) => void;
};

type PillState = { x: number; y: number; text: string };

export function messageText(message: ChatMessage): string {
  return message.parts
    .filter((part): part is Extract<MessagePart, { kind: 'text' }> => part.kind === 'text')
    .map((part) => part.text)
    .join('\n');
}

export function SafeMarkdown({ text }: { text: string }) {
  return (
    <ReactMarkdown
      skipHtml
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={markdownComponents}
      urlTransform={transformMarkdownUrl}
    >
      {text}
    </ReactMarkdown>
  );
}

export function MessageItem({
  nodeId,
  message,
  onEditSave,
  onRegenerate,
  onEditInBranch,
  onBranchRight,
  onEditSaveAndRerun,
  onSubmitInNewBranch,
  onAskHere,
}: MessageItemProps) {
  const articleRef = useRef<HTMLElement>(null);
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [pill, setPill] = useState<PillState | null>(null);
  const [copied, setCopied] = useState(false);
  const [spawningPreset, setSpawningPreset] = useState(false);
  const copiedTimer = useRef<number | null>(null);
  const aliveRef = useRef(true);
  const user = message.role === 'user';
  const editOwner = useRef(`message:${message.id}:${crypto.randomUUID()}`);
  useEffect(() => {
    if (!editing) return;
    const lock = editLockRegistry.acquire({ resourceKey: `chat-edit:${queueScopeKey(boardId, nodeId)}`, ownerId: editOwner.current, baseRevision: message.createdAt });
    if (!lock) { setEditing(false); return; }
    return () => { lock.release(); };
  }, [editing, boardId, nodeId, message.createdAt]);

  useEffect(() => {
    return () => {
      aliveRef.current = false;
      if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
    };
  }, []);

  useEffect(() => {
    if (!pill) return;
    function onPointerDown(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest('[data-bs-selection-pill]')) return;
      setPill(null);
    }
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [pill]);

  useEffect(() => {
    if (!hovered && !focused) return;
    function onKey(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (isImeConfirm(event)) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const typing =
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.tagName === 'BUTTON' ||
          target.isContentEditable;
        if (typing) return;
        if (!focused && target.closest('article') && !articleRef.current?.contains(target)) return;
      }
      if (focused && target instanceof globalThis.Node && !articleRef.current?.contains(target)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'b') {
        event.preventDefault();
        onBranchRight();
        return;
      }
      const shortcut = messageShortcut(event);
      if (!shortcut) return;
      event.preventDefault();
      if (shortcut === 'regenerate') onRegenerate(message.id);
      else onEditInBranch(message.id);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [focused, hovered, message.id, onBranchRight, onEditInBranch, onRegenerate]);

  function onCopy(): void {
    void copyText(messageText(message)).then(
      () => {
        if (!aliveRef.current) return;
        setCopied(true);
        if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current);
        copiedTimer.current = window.setTimeout(() => {
          if (!aliveRef.current) {
            copiedTimer.current = null;
            return;
          }
          setCopied(false);
          copiedTimer.current = null;
        }, 1500);
      },
      () => undefined,
    );
  }

  function onMouseUp() {
    const root = articleRef.current;
    const selection = window.getSelection();
    if (!root || !selection || selection.isCollapsed || selection.rangeCount === 0) {
      setPill(null);
      return;
    }
    const range = selection.getRangeAt(0);
    if (!root.contains(range.commonAncestorContainer)) {
      setPill(null);
      return;
    }
    const text = selection.toString().trim();
    if (!text) {
      setPill(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    setPill({ x: rect.left, y: rect.bottom + 8, text });
  }

  function openEdit() {
    setDraft(messageText(message));
    setEditing(true);
  }

  function spawnPreset(kind: 'advisor' | 'committee') {
    if (spawningPreset) return;
    setSpawningPreset(true);
    void useModulesStore.getState().spawnPreset(nodeId, message.id, kind)
      .catch(reportModuleError)
      .finally(() => {
        if (aliveRef.current) setSpawningPreset(false);
      });
  }

  function saveEdit() {
    onEditSave(message.id, draft);
    setEditing(false);
  }

  return (
    <article
      ref={articleRef}
      className="nodrag group relative"
      tabIndex={0}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) return;
        setFocused(false);
      }}
      onMouseUp={onMouseUp}
    >
      <div
        className={user ? 'bs-prose nodrag ml-auto max-w-[92%] rounded-xl' : 'bs-prose nodrag w-full'}
        style={user ? { background: 'var(--bs-well)', padding: '10px 14px' } : undefined}
      >
        {message.parts.map((part, index) => (
          <PartView key={`${message.id}-${part.kind}-${index}`} nodeId={nodeId} part={part} />
        ))}
      </div>
      <div
        className="nodrag nopan absolute top-0 right-0 z-10 flex gap-0.5 rounded-full p-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
        style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)' }}
      >
        <IconButton label={copied ? '복사됨' : '복사'} onClick={onCopy}>
          {copied ? <Check {...icon} /> : <Copy {...icon} />}
        </IconButton>
        {copied ? (
          <span className="px-1" style={{ color: 'var(--bs-secondary)', fontSize: 11 }}>
            복사됨
          </span>
        ) : null}
        <IconButton label="편집" onClick={openEdit}>
          <Pencil {...icon} />
        </IconButton>
        <IconButton label="다시 생성 (Alt+R)" onClick={() => onRegenerate(message.id)}>
          <RefreshCw {...icon} />
        </IconButton>
        <IconButton label="새 분기에서 편집 (Alt+E)" onClick={() => onEditInBranch(message.id)}>
          <GitBranch {...icon} />
        </IconButton>
        <IconButton label="오른쪽으로 분기 (Cmd+B)" onClick={onBranchRight}>
          <CornerDownRight {...icon} />
        </IconButton>
      </div>
      {message.role === 'assistant' && !message.isStreaming ? <div className="nodrag nopan mt-1 flex flex-wrap gap-1" style={{ color: 'var(--bs-secondary)', fontSize: 11 }}>
        <button type="button" className="rounded-lg px-2 py-1" disabled={spawningPreset} style={{ background: 'var(--bs-well)', opacity: spawningPreset ? 0.55 : 1 }} onClick={() => spawnPreset('advisor')}>어드바이저 반박</button>
        <button type="button" className="rounded-lg px-2 py-1" disabled={spawningPreset} style={{ background: 'var(--bs-well)', opacity: spawningPreset ? 0.55 : 1 }} onClick={() => spawnPreset('committee')}>위원회 2인 검토</button>
      </div> : null}
      {editing
        ? createPortal(
            <EditDialog
              value={draft}
              onChange={setDraft}
              onCancel={() => setEditing(false)}
              onSave={saveEdit}
              onSaveAndRerun={shouldOfferSaveAndRerun(message.role) && onEditSaveAndRerun ? () => {
                onEditSaveAndRerun(message.id, draft);
                setEditing(false);
              } : undefined}
              onSubmitInNewBranch={onSubmitInNewBranch ? () => {
                onSubmitInNewBranch(message.id, draft);
                setEditing(false);
              } : undefined}
            />,
            document.body,
          )
        : null}
      {pill
        ? createPortal(
            <div
              data-bs-selection-pill="true"
              className="nodrag nopan flex items-center gap-1"
              style={{
                position: 'fixed',
                left: pill.x,
                top: pill.y,
                zIndex: 70,
                border: '1px solid color-mix(in srgb, var(--bs-approval) 40%, var(--bs-border))',
                borderRadius: 999,
                background: 'var(--bs-approval)',
                color: '#FFFFFF',
                boxShadow: 'var(--bs-node-shadow)',
                fontSize: 12,
                padding: '2px',
              }}
              onMouseDown={(event) => event.preventDefault()}
            >
              <button
                type="button"
                className="rounded-full px-2.5 py-1"
                onClick={() => {
                  onAskHere?.(pill.text);
                  setPill(null);
                }}
              >
                여기서 질문
              </button>
              <button
                type="button"
                className="rounded-full px-2.5 py-1"
                onClick={() => {
                  void useBoardStore.getState().createBranchFromSelection(nodeId, pill.text);
                  setPill(null);
                }}
              >
                새 분기에서 질문
              </button>
            </div>,
            document.body,
          )
        : null}
    </article>
  );
}

function PartView({ nodeId, part }: { nodeId: string; part: MessagePart }) {
  if (part.kind === 'text') return <SafeMarkdown text={part.text} />;
  if (part.kind === 'reasoning') return <ReasoningChip text={part.text} />;
  if (part.kind === 'image') return <MessageImage storageName={part.storageName} alt={part.alt} />;
  return <ToolChip nodeId={nodeId} invocation={part.invocation} />;
}

function ReasoningChip({ text }: { text: string }) {
  return (
    <details className="my-1 rounded-xl px-2 py-1" style={{ background: 'var(--bs-well)', fontSize: 12 }}>
      <summary style={{ color: 'var(--bs-secondary)', cursor: 'pointer' }}>추론</summary>
      <p className="mt-1 whitespace-pre-wrap" style={{ color: 'var(--bs-ink)' }}>
        {text}
      </p>
    </details>
  );
}

function ToolChip({ nodeId, invocation }: { nodeId: string; invocation: ToolInvocationView }) {
  const approvals = useBoardStore((state) => state.pendingApprovals);
  const approval = approvals.find((item) => matchesToolApproval(invocation, item, nodeId));
  const [review, setReview] = useState(false);
  const input = jsonText(invocation.input);
  const output = invocation.output === undefined ? '' : jsonText(invocation.output);
  const label = formatToolLabel(invocation.toolName, invocation.serverId);
  const awaiting = approval !== undefined && (invocation.status === 'running' || invocation.status === 'pending');
  const tone = toolTone(invocation.status, awaiting);
  const statusLabel = tone === 'running' ? '실행 중…' : tone === 'pending' ? '검토' : tone === 'failed' ? '실패' : '완료';

  return (
    <div
      className="my-1.5 overflow-hidden rounded-xl"
      style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)', fontSize: 12 }}
    >
      <div className="flex items-center">
        <details className="min-w-0 flex-1">
          <summary className="flex min-w-0 items-center gap-2 px-2.5 py-1.5" style={{ color: 'var(--bs-secondary)', cursor: 'pointer' }}>
            <span className="flex items-center gap-2">
              <span
                aria-hidden
                className="h-2 w-2 shrink-0 rounded-full"
                style={{ background: tone === 'running' ? 'var(--bs-running)' : tone === 'pending' ? 'var(--bs-approval)' : tone === 'failed' ? '#dc2626' : '#059669' }}
              />
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                {label.server ? (
                  <span
                    className="shrink-0 rounded-full px-1.5"
                    style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-muted)', fontSize: 10, lineHeight: '16px' }}
                  >
                    {label.server}
                  </span>
                ) : null}
                <span className="truncate" style={{ color: 'var(--bs-ink)' }}>
                  {label.title}
                </span>
              </span>
              <span className="shrink-0" style={{ color: badgeColor(tone) }}>{statusLabel}</span>
            </span>
          </summary>
          {input ? <pre className="bs-mono mt-1 w-full whitespace-pre-wrap px-2.5 pb-2">{input}</pre> : null}
          {output ? <pre className="bs-mono mt-1 w-full whitespace-pre-wrap px-2.5 pb-2">{output}</pre> : null}
        </details>
        {approval ? (
          <button
            type="button"
            aria-label="도구 호출 검토"
            className="bs-tool-review nodrag mt-2 mr-2 shrink-0 self-start rounded-full px-2 py-0.5"
            style={{ background: 'var(--bs-approval)', color: '#FFFFFF', fontSize: 11, lineHeight: '16px' }}
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setReview(true);
            }}
          >
            검토
          </button>
        ) : null}
      </div>
      {review && approval
        ? createPortal(
            <ReviewDialog
              toolName={approval.toolName}
              preview={escapeApprovalPreview(jsonText(approval.input))}
              onClose={() => setReview(false)}
            />,
            document.body,
          )
        : null}
    </div>
  );
}

function badgeColor(tone: ToolTone): string {
  if (tone === 'running') return 'var(--bs-running)';
  if (tone === 'pending') return 'var(--bs-approval)';
  if (tone === 'failed') return 'color-mix(in srgb, #dc2626 75%, var(--bs-muted))';
  return 'var(--bs-secondary)';
}

function ReviewDialog({
  toolName,
  preview,
  onClose,
}: {
  toolName: string;
  preview: { safe: string; byteLength: number };
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-6" style={{ background: 'rgba(0,0,0,0.28)' }}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="도구 호출 검토"
        className="w-full max-w-md p-4"
        style={{ background: 'var(--bs-card)', borderRadius: 16, boxShadow: 'var(--bs-node-shadow)' }}
      >
        <h2 style={{ fontSize: 13, color: 'var(--bs-ink)' }}>{toolName} 검토</h2>
        <p className="mt-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
          {preview.byteLength}바이트
        </p>
        <pre className="bs-mono mt-3 max-h-64 overflow-auto whitespace-pre-wrap">{preview.safe}</pre>
        <button
          type="button"
          className="mt-3 rounded-lg px-2 py-1"
          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
          onClick={onClose}
        >
          닫기
        </button>
      </div>
    </div>
  );
}

function MessageImage({ storageName, alt }: { storageName: string; alt?: string }) {
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const src = storageName.startsWith('data:') ? storageName : boardId ? api.assetUrl(boardId, storageName, 'images') : '';
  if (!src) return null;
  return <img src={src} alt={alt ?? ''} className="my-2 max-w-full rounded-xl" />;
}

function EditDialog({
  value,
  onChange,
  onCancel,
  onSave,
  onSaveAndRerun,
  onSubmitInNewBranch,
}: {
  value: string;
  onChange: (value: string) => void;
  onCancel: () => void;
  onSave: () => void;
  onSaveAndRerun?: () => void;
  onSubmitInNewBranch?: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-6" style={{ background: 'rgba(0,0,0,0.28)' }} onMouseDown={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="메시지 편집"
        className="w-full max-w-md p-4"
        style={{ background: 'var(--bs-card)', borderRadius: 16, boxShadow: 'var(--bs-node-shadow)' }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <textarea
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="nodrag nopan nowheel min-h-40 w-full resize-none bg-transparent outline-none"
          style={{ color: 'var(--bs-ink)', fontFamily: 'var(--bs-font-ui)', fontSize: 15, lineHeight: '25px' }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
              event.preventDefault();
              onSave();
            }
            if (event.key === 'Escape') onCancel();
          }}
        />
        <div className="mt-3 flex items-center justify-between">
          <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>Cmd+Enter로 저장</span>
          <div className="flex gap-2">
            <button type="button" className="rounded-lg px-2 py-1" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={onCancel}>
              취소
            </button>
            {onSubmitInNewBranch ? (
              <button
                type="button"
                className="rounded-lg px-2 py-1"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)', fontSize: 12 }}
                onClick={onSubmitInNewBranch}
              >
                새 분기에서 보내기
              </button>
            ) : null}
            <button
              type="button"
              className="rounded-lg px-2 py-1"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', border: '1px solid transparent', fontSize: 12 }}
              onClick={onSave}
            >
              저장
            </button>
            {onSaveAndRerun ? (
              <button
                type="button"
                className="rounded-lg px-2 py-1"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)', fontSize: 12 }}
                onClick={onSaveAndRerun}
              >
                저장 후 다시 실행
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="bs-btn-subtle nodrag nopan inline-flex h-6 w-6 items-center justify-center rounded-full" aria-label={label} title={label} style={{ color: 'var(--bs-secondary)' }} onClick={onClick}>
      {children}
    </button>
  );
}

function MarkdownAnchor({ href, children }: ComponentProps<'a'>) {
  const nodeId = mentionId(href);
  if (nodeId) {
    return (
      <button
        type="button"
        className="nodrag nopan"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          margin: '0 2px',
          padding: '0 8px',
          borderRadius: 999,
          background: 'var(--bs-well)',
          color: 'var(--bs-ink)',
          fontSize: 12,
          lineHeight: '22px',
          border: '1px solid var(--bs-border)',
        }}
        onClick={() => useBoardStore.getState().focusNode(nodeId)}
      >
        <AtSign strokeWidth={1.75} size={12} />
        {children}
      </button>
    );
  }
  if (!href) return <span>{children}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      style={{ color: 'var(--bs-ink)', textDecoration: 'underline' }}
      onClick={(event) => {
        if (api.isTauriRuntime()) {
          event.preventDefault();
          void api.openExternalUrl(href);
        }
      }}
    >
      {children}
    </a>
  );
}

type MarkdownCodeProps = ComponentProps<'code'> & {
  node?: { position?: { start?: { line?: number }; end?: { line?: number } } };
};

function MarkdownCode({ className, children, node }: MarkdownCodeProps) {
  const source = String(children).replace(/\n$/, '');
  const language = /language-([\w#+-]+)/.exec(className ?? '')?.[1];
  const startLine = node?.position?.start?.line;
  const endLine = node?.position?.end?.line;
  const block = Boolean(language) || source.includes('\n') || (startLine !== undefined && endLine !== undefined && startLine !== endLine);
  if (!block) {
    return (
      <code className="bs-mono" style={{ background: 'var(--bs-well)', borderRadius: 6, padding: '0 4px', fontSize: 'calc(var(--bs-node-font-size, 13px) - 1px)' }}>
        {children}
      </code>
    );
  }
  if (language === 'mermaid') return <MermaidBlock source={source} />;
  if (language === 'genui' || language === 'openui') return <GenUiBlock source={source} />;
  return <CodeBlock language={language ?? 'text'} source={source} />;
}

function MarkdownPre({ children }: ComponentProps<'pre'>) {
  return <div className="my-2">{children}</div>;
}

const markdownComponents = {
  a: MarkdownAnchor,
  code: MarkdownCode,
  pre: MarkdownPre,
};

function CodeBlock({ language, source }: { language: string; source: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);
  const tokens = useMemo(() => highlightCode(language, source), [language, source]);
  return (
    <div className="overflow-hidden" style={{ border: '1px solid var(--bs-border)', borderRadius: 12, background: 'var(--bs-well)' }}>
      <div className="flex items-center justify-between px-2 py-1">
        <span className="bs-mono" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
          {language}
        </span>
        <button
          type="button"
          className="bs-btn-subtle nodrag"
          style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
          onClick={() => {
            void copyText(source)
              .then(
                () => {
                  if (!mountedRef.current) return;
                  setCopied(true);
                  if (timerRef.current !== null) window.clearTimeout(timerRef.current);
                  timerRef.current = window.setTimeout(() => {
                    if (!mountedRef.current) {
                      timerRef.current = null;
                      return;
                    }
                    setCopied(false);
                    timerRef.current = null;
                  }, 1500);
                },
                () => undefined,
              );
          }}
        >
          {copied ? '복사됨' : '복사'}
        </button>
      </div>
      <pre className="bs-mono nowheel nopan overscroll-contain overflow-auto px-3 pb-3" style={{ margin: 0 }}>
        <code>{tokens}</code>
      </pre>
    </div>
  );
}

function highlightCode(language: string, source: string): ReactNode[] {
  const normalized = language.toLowerCase();
  const keywords = keywordsFor(normalized);
  const types = typesFor(normalized);
  const tokens: ReactNode[] = [];
  const commentPatterns = ['//[^\\n]*', '/\\*[\\s\\S]*?\\*/', '<!--(?:.|\\n)*?-->'];
  if (hashCommentLanguages.has(normalized)) commentPatterns.unshift('#[^\\n]*');
  if (dashCommentLanguages.has(normalized)) commentPatterns.unshift('--[^\\n]*');
  const pattern = new RegExp(
    [
      '("(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)',
      `(${commentPatterns.join('|')})`,
      '(\\b\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?\\b)',
      '(\\b[A-Za-z_$][\\w$]*\\b(?=\\s*\\())',
      '(\\b[A-Za-z_$][\\w$]*\\b)',
    ].join('|'),
    'g',
  );
  let cursor = 0;
  let index = 0;

  for (const match of source.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > cursor) tokens.push(source.slice(cursor, start));
    const text = match[0];
    if (match[1]) tokens.push(<span key={`str-${index}`} className="bs-tok-str">{text}</span>);
    else if (match[2]) tokens.push(<span key={`comment-${index}`} className="bs-tok-com">{text}</span>);
    else if (match[3]) tokens.push(<span key={`number-${index}`} className="bs-tok-num">{text}</span>);
    else if (match[4]) {
      if (keywords.has(text.toLowerCase())) tokens.push(<span key={`keyword-${index}`} className="bs-tok-kw">{text}</span>);
      else tokens.push(<span key={`function-${index}`} className="bs-tok-fn">{text}</span>);
    } else if (match[5] && (types.has(text) || /^[A-Z]/.test(text))) {
      tokens.push(<span key={`type-${index}`} className="bs-tok-type">{text}</span>);
    } else tokens.push(text);
    cursor = start + text.length;
    index += 1;
  }

  if (cursor < source.length) tokens.push(source.slice(cursor));
  return tokens;
}

const hashCommentLanguages = new Set(['python', 'py', 'bash', 'sh', 'zsh', 'yaml', 'yml', 'toml', 'ruby', 'rb', 'r', 'perl', 'dockerfile', 'makefile']);
const dashCommentLanguages = new Set(['sql', 'lua', 'haskell', 'hs', 'ada', 'vhdl']);

function keywordsFor(language: string): Set<string> {
  const shared = ['function', 'return', 'if', 'else', 'for', 'while', 'class', 'extends', 'import', 'export', 'from', 'try', 'catch', 'finally', 'throw', 'new', 'async', 'await', 'yield', 'const', 'let', 'var', 'type', 'interface', 'enum', 'struct', 'impl', 'fn', 'def', 'match', 'use', 'select', 'insert', 'update', 'delete', 'where', 'join', 'group', 'order', 'limit', 'create', 'table', 'public', 'private'];
  const languageSets: Record<string, string[]> = {
    ts: ['static', 'typeof', 'instanceof', 'in', 'of', 'as', 'implements', 'readonly', 'declare'],
    rust: ['mut', 'pub', 'crate', 'trait', 'unsafe', 'loop', 'dyn'],
    python: ['elif', 'with', 'lambda', 'pass', 'raise', 'global', 'self'],
    bash: ['then', 'fi', 'esac', 'do', 'done', 'case', 'echo', 'exit'],
    css: ['important'],
  };
  const family = language.startsWith('ts') || language.startsWith('js') || language === 'jsx' || language === 'tsx' ? 'ts' : language === 'rust' ? 'rust' : language === 'python' || language === 'py' ? 'python' : language === 'bash' || language === 'sh' || language === 'shell' ? 'bash' : language === 'css' || language === 'scss' ? 'css' : 'sql';
  return new Set([...shared, ...(languageSets[family] ?? [])].map((word) => word.toLowerCase()));
}

function typesFor(language: string): Set<string> {
  const shared = ['string', 'number', 'boolean', 'object', 'void', 'undefined', 'null', 'true', 'false', 'array', 'record', 'map', 'set', 'promise'];
  const rust = ['bool', 'char', 'f32', 'f64', 'i8', 'i16', 'i32', 'i64', 'u8', 'u16', 'u32', 'u64', 'usize', 'isize', 'str', 'option', 'result', 'vec', 'string'];
  const python = ['int', 'float', 'dict', 'list', 'tuple', 'set', 'str'];
  return new Set(language === 'rust' ? [...shared, ...rust] : language === 'python' || language === 'py' ? [...shared, ...python] : shared);
}

function MermaidBlock({ source }: { source: string }) {
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    setSvg(null);
    const renderId = `bsmermaid${crypto.randomUUID().replace(/-/g, '')}`;
    void (async () => {
      try {
        const loaded = await import('mermaid');
        loaded.default.initialize({
          securityLevel: 'strict',
          startOnLoad: false,
          htmlLabels: false,
        });
        const rendered = await loaded.default.render(renderId, source);
        const safe = sanitizeSvg(rendered.svg);
        if (!cancelled) setSvg(safe);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [source]);

  if (failed) return <CodeBlock language="mermaid" source={source} />;
  if (!svg) {
    return (
      <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
        다이어그램
      </p>
    );
  }
  return <div dangerouslySetInnerHTML={{ __html: svg }} />;
}

function transformMarkdownUrl(url: string): string {
  if (url.startsWith('node://')) return url;
  return sanitizeMarkdownUrl(url) ?? '';
}

export function mentionId(href: string | undefined): string | null {
  if (!href?.startsWith('node://')) return null;
  const raw = href.slice('node://'.length).split(/[?#]/)[0] ?? '';
  const id = raw.replace(/^\/+/, '');
  if (!id) return null;
  try {
    const decoded = decodeURIComponent(id);
    return decoded.length > 0 ? decoded : null;
  } catch (error) {
    if (error instanceof URIError) return id;
    throw error;
  }
}

function jsonText(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    return text ?? '';
  } catch {
    return '';
  }
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard can be denied outside a secure user gesture. The message stays on the card.
  }
}
