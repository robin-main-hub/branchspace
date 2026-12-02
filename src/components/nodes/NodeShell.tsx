import { Component, useEffect, useRef, useState, type ReactNode } from 'react';
import { Copy, Focus, MoreVertical, Trash2 } from 'lucide-react';
import { NodeResizer, useViewport } from '@xyflow/react';
import type { BoardNode, NodeData } from '../../lib/bindings';
import { HalfMoonHandle } from '../canvas/HalfMoonHandle';
import { api } from '../../lib/api';
import {
  DEFAULT_NODE_FONT_SIZE,
  MAX_NODE_FONT_SIZE,
  MIN_NODE_FONT_SIZE,
  clampNodeFontSize,
  readNodeFontSize,
} from '../../lib/node-font-size';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { reportModuleError, useModulesStore } from '../../store/modules-store';

const icon = { strokeWidth: 1.75, size: 14 } as const;

const TINTS: Array<{ id: string; label: string; value: string | null }> = [
  { id: 'none', label: '기본', value: null },
  { id: 'stone', label: '스톤', value: '#F5F5F4' },
  { id: 'paper', label: '종이', value: '#FFF7ED' },
  { id: 'warm', label: '따뜻함', value: '#FFEDD5' },
  { id: 'sage', label: '세이지', value: '#DCFCE7' },
  { id: 'sky', label: '하늘', value: '#E0F2FE' },
  { id: 'lavender', label: '라벤더', value: '#EDE9FE' },
  { id: 'rose', label: '로즈', value: '#FEE2E2' },
];

type BoundaryProps = { children: ReactNode };
type BoundaryState = { failed: boolean; nonce: number };

class NodeErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { failed: false, nonce: 0 };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  render(): ReactNode {
    if (this.state.failed) {
      return (
        <div className="bs-node-card flex h-full w-full flex-col items-start justify-center gap-2 p-4">
          <p style={{ color: 'var(--bs-ink)', fontSize: 13 }}>문제가 발생했습니다</p>
          <button
            type="button"
            className="rounded-lg px-2 py-1"
            style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
            onClick={() => this.setState((current) => ({ failed: false, nonce: current.nonce + 1 }))}
          >
            다시 시도
          </button>
        </div>
      );
    }
    return <div key={this.state.nonce} className="h-full w-full">{this.props.children}</div>;
  }
}

export type NodeMenuItem = {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
};

export type NodeShellProps = {
  id: string;
  title: string;
  menuItems?: NodeMenuItem[];
  selected?: boolean;
  streaming?: boolean;
  pendingApproval?: boolean;
  bottomHandle?: boolean;
  frameless?: boolean;
  variant?: 'card' | 'group' | 'deck';
  headerExtra?: ReactNode;
  hideDuplicate?: boolean;
  fontSize?: number;
  onFontSizeChange?: (next: number | undefined) => void;
  hideFontSize?: boolean;
  openLabel?: string;
  onOpen?: () => void;
  onTitleChange?: (title: string) => void;
  minWidth?: number;
  minHeight?: number;
  fanned?: boolean;
  onFannedChange?: (fanned: boolean) => void;
  className?: string;
  children?: ReactNode;
};

export function NodeShell(props: NodeShellProps) {
  return (
    <NodeErrorBoundary>
      <NodeShellBody {...props} />
    </NodeErrorBoundary>
  );
}

function NodeShellBody({
  id,
  title,
  menuItems,
  selected = false,
  streaming = false,
  pendingApproval = false,
  bottomHandle = false,
  frameless = false,
  variant = 'card',
  headerExtra,
  hideDuplicate = false,
  fontSize,
  onFontSizeChange,
  hideFontSize = false,
  openLabel = '보기',
  onOpen,
  onTitleChange,
  minWidth = 180,
  minHeight = 120,
  fanned = false,
  onFannedChange,
  className,
  children,
}: NodeShellProps) {
  const { zoom } = useViewport();
  const compact = zoom < 0.2;
  const rootRef = useRef<HTMLDivElement>(null);
  const resizeNode = useBoardStore((state) => state.resizeNode);
  const setSelectedNodeIds = useBoardStore((state) => state.setSelectedNodeIds);
  const duplicateSelected = useBoardStore((state) => state.duplicateSelected);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const focusNode = useBoardStore((state) => state.focusNode);
  const setNodeColor = useBoardStore((state) => state.setNodeColor);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [menu, setMenu] = useState<'more' | 'confirm-delete' | null>(null);
  const [colorOpen, setColorOpen] = useState(false);
  const [fontOpen, setFontOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const fontRef = useRef<HTMLDivElement>(null);
  const effectiveFontSize = readNodeFontSize({ fontSize });
  const fontCustomized = fontSize !== undefined && fontSize !== DEFAULT_NODE_FONT_SIZE;
  const showFontControl = onFontSizeChange !== undefined && !hideFontSize;
  const tint = useBoardStore((state) => state.document?.nodes.find((node) => node.id === id)?.style?.tint);

  useEffect(() => setDraft(title), [title]);

  useEffect(() => {
    if (!menu && !colorOpen) return;
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof globalThis.Node && menuRef.current?.contains(target)) return;
      setMenu(null);
      setColorOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setMenu(null);
      setColorOpen(false);
    }
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [colorOpen, menu]);

  useEffect(() => {
    if (!fontOpen) return;
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof globalThis.Node && fontRef.current?.contains(target)) return;
      setFontOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setFontOpen(false);
    }
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [fontOpen]);

  function commitTitle() {
    const next = draft.trim();
    setEditing(false);
    if (next.length > 0 && next !== title) onTitleChange?.(next);
    else setDraft(title);
  }

  const cardClass = variant === 'deck' ? 'bs-deck-card' : variant === 'group' ? 'bs-group-card' : 'bs-node-card';
  const background =
    variant === 'group'
      ? 'transparent'
      : tint
        ? `color-mix(in oklab, ${tint} var(--bs-tint-mix, 42%), var(--bs-card))`
        : undefined;

  return (
    <div
      ref={rootRef}
      className={['relative flex h-full w-full flex-col', cardClass, pendingApproval ? 'bs-approval-ring' : '', className]
        .filter(Boolean)
        .join(' ')}
      data-fanned={fanned ? 'true' : 'false'}
      data-selected={selected ? 'true' : 'false'}
      style={{
        width: '100%',
        height: '100%',
        background,
        border: variant === 'group' ? '2px dashed var(--bs-border)' : undefined,
        borderRadius: variant === 'group' ? 16 : undefined,
        overflow: 'visible',
        '--bs-node-font-size': `${effectiveFontSize}px`,
      } as React.CSSProperties}
      onMouseEnter={() => onFannedChange?.(true)}
      onMouseLeave={() => onFannedChange?.(false)}
    >
      {selected && !compact ? (
        <NodeResizer
          isVisible
          minWidth={minWidth}
          minHeight={minHeight}
          lineStyle={{ borderColor: 'transparent' }}
          handleStyle={{ width: 10, height: 10, border: 'none', background: 'transparent' }}
          onResizeEnd={(_event, params) => {
            void resizeNode(id, params.width, params.height, undefined, { x: params.x, y: params.y });
          }}
        />
      ) : null}
      {streaming ? <div className="bs-active-bar" /> : null}
      {selected ? <div className="bs-selection-border pointer-events-none absolute inset-0 z-20 rounded-[inherit]" /> : null}
      <HalfMoonHandle side="left" type="target" id="in" />
      <HalfMoonHandle side="right" type="source" id="out" />
      {bottomHandle ? <HalfMoonHandle side="bottom" type="source" id="bottom" /> : null}
      <header
        className={`bs-card-header flex items-center gap-1 ${frameless ? 'absolute right-3 left-3 pt-0 pb-0' : 'pt-2 pb-1'} ${className?.includes('bs-dog-ear') ? 'pl-2.5 pr-8' : 'px-2.5'}`}
        style={variant === 'group' || frameless ? { position: 'absolute', top: variant === 'group' ? -12 : -24, left: 12, right: 12, borderRadius: variant === 'group' ? 999 : undefined, background: variant === 'group' ? 'var(--bs-card)' : 'transparent', border: variant === 'group' ? '1px solid var(--bs-border)' : 'none', padding: variant === 'group' ? '2px 8px' : '0' } : undefined}
      >
        {editing ? (
          <input
            value={draft}
            aria-label="노드 제목"
            autoFocus
            onFocus={(event) => event.currentTarget.select()}
            className="nodrag nopan min-w-0 flex-1 bg-transparent outline-none"
            style={{ color: 'var(--bs-ink)', fontSize: 12 }}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitTitle}
            onKeyDown={(event) => {
              if (isImeConfirm(event)) return;
              if (event.key === 'Enter') commitTitle();
              if (event.key === 'Escape') {
                setDraft(title);
                setEditing(false);
              }
            }}
          />
        ) : (
          <button type="button" className="bs-btn-subtle min-w-0 truncate text-left" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={() => setEditing(true)}>
            {title}
          </button>
        )}
        {compact ? null : headerExtra}
        {compact ? null : (
          <div ref={menuRef} className="bs-card-actions ml-auto flex items-center">
            <HeaderButton
              label={openLabel}
              onClick={() => {
                if (onOpen) onOpen();
                else focusNode(id);
              }}
            >
              <Focus {...icon} />
            </HeaderButton>
            {showFontControl ? (
              <button
                type="button"
                className="bs-btn-subtle nodrag nopan inline-flex h-6 shrink-0 items-center justify-center whitespace-nowrap rounded-md px-1.5 text-[11px] font-medium"
                aria-label="글자 크기"
                title={`카드 글자 크기 조절 (${effectiveFontSize}px)`}
                style={{ color: fontCustomized ? 'var(--bs-ink)' : 'var(--bs-secondary)' }}
                onClick={() => {
                  setMenu(null);
                  setColorOpen(false);
                  setFontOpen((current) => !current);
                }}
              >
                {fontCustomized ? 'Aa•' : 'Aa'}
              </button>
            ) : null}
            <HeaderButton label="더보기" onClick={() => {
              setColorOpen(false);
              setMenu((current) => (current === 'more' ? null : 'more'));
            }}>
              <MoreVertical {...icon} />
            </HeaderButton>
            <HeaderButton
              label="삭제"
              onClick={() => {
                setColorOpen(false);
                setMenu((current) => (current === 'confirm-delete' ? null : 'confirm-delete'));
              }}
            >
              <Trash2 {...icon} />
            </HeaderButton>
            {fontOpen && showFontControl && onFontSizeChange ? (
              <div
                ref={fontRef}
                role="dialog"
                aria-label="카드 글자 크기"
                className="nodrag nopan nowheel absolute top-8 right-2 z-30 w-44 p-2.5"
                style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}
              >
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label="글자 작게"
                    disabled={effectiveFontSize <= MIN_NODE_FONT_SIZE}
                    className="bs-btn-subtle nodrag nopan inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                    style={{ color: 'var(--bs-ink)', fontSize: 13 }}
                    onClick={() => onFontSizeChange(clampNodeFontSize(effectiveFontSize - 1))}
                  >
                    -
                  </button>
                  <input
                    type="range"
                    min={MIN_NODE_FONT_SIZE}
                    max={MAX_NODE_FONT_SIZE}
                    step={1}
                    value={effectiveFontSize}
                    aria-label="글자 크기"
                    className="nodrag nopan nowheel min-w-0 flex-1"
                    onChange={(event) => onFontSizeChange(clampNodeFontSize(Number(event.target.value)))}
                  />
                  <button
                    type="button"
                    aria-label="글자 크게"
                    disabled={effectiveFontSize >= MAX_NODE_FONT_SIZE}
                    className="bs-btn-subtle nodrag nopan inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
                    style={{ color: 'var(--bs-ink)', fontSize: 13 }}
                    onClick={() => onFontSizeChange(clampNodeFontSize(effectiveFontSize + 1))}
                  >
                    +
                  </button>
                </div>
                <div className="mt-1.5 flex items-center justify-between">
                  <span style={{ color: 'var(--bs-secondary)', fontSize: 11 }}>{effectiveFontSize}px</span>
                  <button
                    type="button"
                    aria-label="기본 글자 크기로"
                    className="bs-btn-subtle nodrag nopan rounded-md px-1.5 py-0.5"
                    style={{ color: 'var(--bs-secondary)', fontSize: 11 }}
                    onClick={() => onFontSizeChange(undefined)}
                  >
                    기본
                  </button>
                </div>
              </div>
            ) : null}
            {menu === 'confirm-delete' ? (
              <div
                role="dialog"
                aria-label="노드 삭제 확인"
                className="nodrag nopan absolute top-8 right-2 z-30 w-44 p-2.5"
                style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}
              >
                <p className="mb-2" style={{ color: 'var(--bs-ink)', fontSize: 12 }}>
                  이 카드를 삭제할까요?
                </p>
                <div className="flex items-center justify-end gap-1.5">
                  <button
                    type="button"
                    aria-label="삭제 취소"
                    className="bs-btn-subtle nodrag nopan rounded-lg px-2.5 py-1"
                    style={{ color: 'var(--bs-secondary)', fontSize: 12, border: '1px solid var(--bs-border)' }}
                    onClick={() => setMenu(null)}
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    aria-label="삭제 확인"
                    className="nodrag nopan rounded-lg px-2.5 py-1 font-medium"
                    style={{ background: '#dc2626', color: '#ffffff', fontSize: 12 }}
                    onClick={() => {
                      setMenu(null);
                      void deleteNodes([id]);
                    }}
                  >
                    삭제
                  </button>
                </div>
              </div>
            ) : null}
            {menu === 'more' ? (
              <div
                className="absolute top-8 right-2 z-20 w-36 p-1"
                style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}
              >
                <button
                  type="button"
                  className="bs-btn-subtle nodrag nopan block w-full rounded-lg px-2 py-1.5 text-left"
                  style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                  onClick={() => {
                    void navigator.clipboard.writeText(title);
                    setMenu(null);
                  }}
                >
                  이름 복사
                </button>
                <button
                  type="button"
                  className="bs-btn-subtle nodrag nopan flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-left"
                  aria-label="색상"
                  style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                  onClick={() => setColorOpen(true)}
                >
                  색상
                </button>
                {!hideDuplicate ? <button
                  type="button"
                  className="bs-btn-subtle nodrag nopan flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left"
                  aria-label="복제"
                  style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                  onClick={() => {
                    setSelectedNodeIds([id]);
                    void duplicateSelected();
                    setMenu(null);
                  }}
                >
                  <Copy {...icon} />
                  복제
                </button> : null}
                <button
                  type="button"
                  className="bs-btn-subtle nodrag nopan block w-full rounded-lg px-2 py-1.5 text-left"
                  style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                  onClick={() => {
                    setSelectedNodeIds([id]);
                    focusNode(id);
                    setMenu(null);
                  }}
                >
                  선택
                </button>
                {menuEntries(id, menuItems).map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    className="bs-btn-subtle nodrag nopan block w-full rounded-lg px-2 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-45"
                    style={{ color: 'var(--bs-ink)', fontSize: 12 }}
                    disabled={item.disabled}
                    title={item.title ?? item.label}
                    onClick={() => {
                      setMenu(null);
                      item.onClick();
                    }}
                  >
                    {item.label}
                  </button>
                ))}
                {colorOpen ? (
                  <div
                    className="absolute top-8 right-2 z-30 flex flex-wrap gap-1.5 p-2"
                    style={{ background: 'var(--bs-card)', border: '1px solid var(--bs-border)', borderRadius: 12, boxShadow: 'var(--bs-node-shadow)' }}
                  >
                    {TINTS.map((swatch) => (
                      <button
                        key={swatch.id}
                        type="button"
                        aria-label={swatch.label}
                        title={swatch.label}
                        className="bs-btn-subtle nodrag nopan h-4 w-4 rounded-full"
                        style={{
                          background: swatch.value ?? 'var(--bs-card)',
                          border: '1px solid var(--bs-border)',
                        }}
                        onClick={() => {
                          void setNodeColor(id, swatch.value);
                          setMenu(null);
                          setColorOpen(false);
                        }}
                      />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </header>
      {compact ? null : <div className="flex min-h-0 flex-1 flex-col">{children}</div>}
    </div>
  );
}

function HeaderButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      className="bs-btn-subtle nodrag nopan inline-flex h-6 w-6 items-center justify-center rounded-md"
      aria-label={label}
      title={label}
      style={{ color: 'var(--bs-secondary)' }}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function menuEntries(nodeId: string, caller: NodeMenuItem[] | undefined): NodeMenuItem[] {
  const seen = new Set((caller ?? []).map((item) => item.label));
  return [...(caller ?? []), ...builtinMenuItems(nodeId).filter((item) => !seen.has(item.label))];
}

function builtinMenuItems(nodeId: string): NodeMenuItem[] {
  const state = useBoardStore.getState();
  const boardId = state.document?.id;
  const node = state.document?.nodes.find((item) => item.id === nodeId);
  if (!node) return [];
  const fail = (error: unknown): void => {
    reportModuleError(error);
  };
  switch (node.data.kind) {
    case 'chat':
      return [
        {
      label: '새 분기',
          onClick: () => {
            void state.createBranch(nodeId).catch(fail);
          },
        },
      ];
    case 'webpage': {
      const page = node.data;
      return [
        {
          label: '링크 열기',
          disabled: page.url.trim().length === 0,
          onClick: () => {
            void api.openExternalUrl(page.url).catch(fail);
          },
        },
      ];
    }
    case 'mediaPost': {
      const post = node.data;
      return [
        {
          label: '링크 열기',
          disabled: post.url.trim().length === 0,
          onClick: () => {
            void api.openExternalUrl(post.url).catch(fail);
          },
        },
      ];
    }
    case 'document':
    case 'image':
    case 'sketch':
      if (!boardId) return [];
      {
        const storageName =
          node.data.kind === 'document'
            ? node.data.meta.storageName
            : node.data.storageName;
        if (!storageName || /^(data:|https?:|blob:)/i.test(storageName)) return [];
      }
      return [
        {
          label: '폴더에서 보기',
          onClick: () => {
            void api.revealNodeFile(boardId, nodeId).catch(fail);
          },
        },
      ];
    case 'group':
      return [
        {
          label: '그룹 해제',
          onClick: () => {
            void state.ungroupNode(nodeId).catch(fail);
          },
        },
      ];
    case 'deck': {
      const deck = node.data;
      return [
        {
          label: deck.expanded ? '카드 묶음 닫기' : '카드 묶음 열기',
          onClick: () => {
            void state.toggleDeckExpanded(nodeId).catch(fail);
          },
        },
        {
          label: '묶음 풀기',
          onClick: () => {
            void state.unstackDeck(nodeId).catch(fail);
          },
        },
      ];
    }
    default:
      return [];
  }
}

export function canvasNodeLabel(node: BoardNode): string {
  return labelFor(node.data);
}

function labelFor(data: NodeData): string {
  switch (data.kind) {
    case 'chat':
      return data.title?.trim() || 'AI 채팅';
    case 'note':
      return data.markdown.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') || '노트';
    case 'document':
      return data.meta.displayName || '첨부 파일';
    case 'image':
      return data.alt?.trim() || '이미지';
    case 'webpage':
      return data.title?.trim() || data.url || '웹페이지';
    case 'mediaPost':
      return data.title?.trim() || data.url || '영상 · 미디어';
    case 'sketch':
      return '스케치';
    case 'group':
      return data.title.trim() || '그룹';
    case 'deck':
      return data.title.trim() || '카드 묶음';
    case 'page':
      return useModulesStore.getState().pageViews[data.pageId]?.title.trim() || data.title?.trim() || '문서';
    default: {
      const unreachable: never = data;
      return String(unreachable);
    }
  }
}

export function readKind<K extends NodeData['kind']>(
  data: unknown,
  kind: K,
): Extract<NodeData, { kind: K }> | null {
  if (typeof data !== 'object' || data === null || !('kind' in data)) return null;
  if (data.kind !== kind) return null;
  return data as Extract<NodeData, { kind: K }>;
}
