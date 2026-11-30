import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Check, GitBranch, MessageSquare, Pencil, StickyNote, Trash2, X } from 'lucide-react';
import type { BoardNode, NodeData } from '../../lib/bindings';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import { SafeMarkdown } from '../chat/MessageItem';
import { ChatContent } from '../nodes/ChatNode';
import { canvasNodeLabel } from '../nodes/NodeShell';
import { useBridgeSubscription } from './BranchCanvas';
import { withLeadingTitle } from '../../lib/note-title';

const icon = { strokeWidth: 1.75, size: 16 } as const;

type ChatData = Extract<NodeData, { kind: 'chat' }>;

const TYPE_LABEL: Record<BoardNode['type'], string> = {
  chat: 'Chat',
  note: 'Note',
  page: 'Page',
  document: 'Document',
  image: 'Image',
  webpage: 'Web page',
  mediaPost: 'Media',
  sketch: 'Sketch',
  group: 'Group',
  deck: 'Deck',
};

function imageSrc(boardId: string, storageName: string | undefined): string {
  if (!storageName) return '';
  if (storageName.startsWith('data:')) return storageName;
  if (!boardId) return '';
  try {
    return api.assetUrl(boardId, storageName, 'images');
  } catch {
    return '';
  }
}

function openExternal(href: string): void {
  void api.openExternalUrl(href).catch((error: unknown) => {
    useBoardStore.getState().pushToast(error instanceof Error ? error.message : 'Could not open link', 'warning');
  });
}

function renamedData(node: BoardNode, title: string): NodeData | null {
  const data = node.data;
  switch (data.kind) {
    case 'chat':
      return { ...data, title };
    case 'group':
      return { ...data, title };
    case 'deck':
      return { ...data, title };
    case 'image':
      return { ...data, alt: title };
    case 'webpage':
      return { ...data, title };
    case 'mediaPost':
      return { ...data, title };
    case 'document':
      return { ...data, meta: { ...data.meta, displayName: title } };
    case 'note':
      return {
        ...data,
        markdown: withLeadingTitle(data.markdown, title),
        version: data.version + 1,
      };
    default:
      return null;
  }
}

export function LinearView() {
  useBridgeSubscription();
  const document = useBoardStore((state) => state.document);
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const createBranch = useBoardStore((state) => state.createBranch);
  const addNode = useBoardStore((state) => state.addNode);
  const deleteNodes = useBoardStore((state) => state.deleteNodes);
  const setSelectedNodeIds = useBoardStore((state) => state.setSelectedNodeIds);
  const setActiveNoteId = useBoardStore((state) => state.setActiveNoteId);
  const pageViews = useModulesStore((state) => state.pageViews);
  const statuses = useModulesStore((state) => state.statusCatalog.statuses);
  const openPage = useModulesStore((state) => state.openPage);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameCommitLockRef = useRef(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const boardId = document?.id ?? '';

  const items = useMemo(() => {
    const nodes = document?.nodes ?? [];
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const absolute = (node: BoardNode): { x: number; y: number } => {
      let x = node.position.x;
      let y = node.position.y;
      const seen = new Set([node.id]);
      let parentId = node.parentId;
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId);
        const parent = byId.get(parentId);
        if (!parent) break;
        x += parent.position.x;
        y += parent.position.y;
        parentId = parent.parentId;
      }
      return { x, y };
    };
    return nodes
      .slice()
      .sort((left, right) => {
        const a = absolute(left);
        const b = absolute(right);
        return a.y - b.y || a.x - b.x;
      });
  }, [document]);

  const itemKey = items.map((node) => node.id).join('|');

  useEffect(() => {
    if (activeId && items.some((node) => node.id === activeId)) return;
    const first = items[0]?.id ?? null;
    setActiveId(first);
    if (first) setSelectedNodeIds([first]);
  }, [activeId, itemKey, items, setSelectedNodeIds]);

  function onRailKey(event: KeyboardEvent<HTMLElement>): void {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (isImeConfirm(event)) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const target = event.target;
    if (target instanceof HTMLElement) {
      const typing =
        target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
      if (typing) return;
    }
    if (items.length === 0) return;
    event.preventDefault();
    const index = items.findIndex((node) => node.id === activeId);
    const next =
      event.key === 'ArrowDown'
        ? items[Math.min(items.length - 1, (index < 0 ? -1 : index) + 1)]
        : items[Math.max(0, (index < 0 ? items.length : index) - 1)];
    if (!next || next.id === activeId) return;
    setActiveId(next.id);
    setSelectedNodeIds([next.id]);
  }

  const active = items.find((node) => node.id === activeId) ?? null;
  const activeKind = active?.data.kind ?? null;
  const chat = activeKind === 'chat' && active ? (active.data as ChatData) : null;

  function choose(nodeId: string): void {
    setActiveId(nodeId);
    setSelectedNodeIds([nodeId]);
    setDeletingId(null);
  }

  function startRename(node: BoardNode): void {
    setDeletingId(null);
    renameCommitLockRef.current = false;
    setRenamingId(node.id);
    setRenameDraft(canvasNodeLabel(node));
  }

  function commitRename(node: BoardNode): void {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (title.length === 0 || title === canvasNodeLabel(node)) return;
    const next = renamedData(node, title);
    if (!next) return;
    void updateNodeData(node.id, next);
  }

  function confirmDelete(nodeId: string): void {
    setDeletingId(null);
    setRenamingId(null);
    void deleteNodes([nodeId]);
  }

  const page = activeKind === 'page' && active && active.data.kind === 'page' ? active.data : null;
  const livePage = page ? pageViews[page.pageId] : undefined;
  const pageTitle = page ? livePage?.title.trim() || page.title?.trim() || 'Page' : '';
  const pageStatus = livePage?.statusId ? statuses.find((status) => status.id === livePage.statusId)?.name : undefined;
  const pageDone = livePage ? livePage.tasks.filter((task) => task.checked).length : 0;

  return (
    <div className="flex h-full min-h-0 pt-12" style={{ color: 'var(--bs-ink)' }}>
      <aside
        className="flex h-full w-64 shrink-0 flex-col"
        style={{ borderRight: '1px solid var(--bs-border)', background: 'color-mix(in srgb, var(--bs-card) 88%, transparent)' }}
        aria-label="Reading list"
        onKeyDown={onRailKey}
      >
        <div className="flex items-center justify-between px-3 py-3">
          <p className="bs-card-header uppercase tracking-wide">On this board</p>
          <span className="flex gap-1">
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              aria-label="New chat"
              onClick={() => {
                void addNode('chat').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <MessageSquare {...icon} />
            </button>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              aria-label="New note"
              onClick={() => {
                void addNode('note').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <StickyNote {...icon} />
            </button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-4">
          {items.length === 0 ? (
            <p className="px-2" style={{ color: 'var(--bs-muted)' }}>
              No nodes on this board yet.
            </p>
          ) : (
            items.map((node) => {
              const selected = node.id === activeId;
              const renaming = renamingId === node.id;
              const confirming = deletingId === node.id;
              const renamable = renamedData(node, canvasNodeLabel(node)) !== null;
              return (
                <div
                  key={node.id}
                  className="mb-1 flex w-full flex-col rounded-xl px-2.5 py-2"
                  style={{ background: selected ? 'var(--bs-card)' : 'transparent', boxShadow: selected ? 'var(--bs-node-shadow)' : undefined }}
                >
                  <button
                    type="button"
                    aria-pressed={selected}
                    className="flex w-full flex-col text-left"
                    onClick={() => choose(node.id)}
                    onDoubleClick={() => {
                      if (renamable) startRename(node);
                    }}
                  >
                    <span className="truncate font-medium">{canvasNodeLabel(node)}</span>
                    <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{TYPE_LABEL[node.type]}</span>
                  </button>
                  {renaming ? (
                    <input
                      autoFocus
                      value={renameDraft}
                      aria-label="Rename node"
                      className="mt-1 w-full rounded-lg bg-transparent px-1 py-0.5 outline-none"
                      style={{ color: 'var(--bs-ink)', fontSize: 13, border: '1px solid var(--bs-border)' }}
                      onChange={(event) => setRenameDraft(event.target.value)}
                      onBlur={() => {
                        if (renameCommitLockRef.current) return;
                        commitRename(node);
                      }}
                      onKeyDown={(event) => {
                        event.stopPropagation();
                        if (event.key === 'Enter' && !isImeConfirm(event)) {
                          event.preventDefault();
                          commitRename(node);
                        }
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          renameCommitLockRef.current = true;
                          setRenamingId(null);
                        }
                      }}
                    />
                  ) : null}
                  <span className="mt-1 flex items-center gap-1">
                    {renamable && !renaming && !confirming ? (
                      <button
                        type="button"
                        aria-label={`Rename ${canvasNodeLabel(node)}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: 'var(--bs-secondary)' }}
                        onClick={() => startRename(node)}
                      >
                        <Pencil strokeWidth={1.75} size={13} />
                      </button>
                    ) : null}
                    {!confirming ? (
                      <button
                        type="button"
                        aria-label={`Delete ${canvasNodeLabel(node)}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: 'var(--bs-secondary)' }}
                        onClick={() => setDeletingId(node.id)}
                      >
                        <Trash2 strokeWidth={1.75} size={13} />
                      </button>
                    ) : (
                      <span className="flex items-center gap-1" style={{ fontSize: 12 }}>
                        <button
                          type="button"
                          aria-label="Confirm delete"
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md"
                          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                          onClick={() => confirmDelete(node.id)}
                        >
                          <Check strokeWidth={1.75} size={13} />
                        </button>
                        <button
                          type="button"
                          aria-label="Cancel delete"
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                          style={{ color: 'var(--bs-secondary)' }}
                          onClick={() => setDeletingId(null)}
                        >
                          <X strokeWidth={1.75} size={13} />
                        </button>
                      </span>
                    )}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Linear reading">
        {active && chat ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{chat.title?.trim() || 'Chat'}</h1>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                onClick={() => void createBranch(active.id)}
              >
                <GitBranch {...icon} />
                Branch
              </button>
            </header>
            <ChatContent key={boardId + active.id} id={active.id} data={active.data} selected />
          </>
        ) : active && active.data.kind === 'note' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span className="flex gap-2">
                <button
                  type="button"
                  className="rounded-full px-3 py-1"
                  style={{ background: 'var(--bs-well)' }}
                  onClick={() => setActiveNoteId(active.id)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1"
                  style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                  onClick={() => void createBranch(active.id)}
                >
                  <GitBranch {...icon} />
                  Branch
                </button>
              </span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto max-w-2xl">
                {active.data.markdown.trim().length > 0 ? <SafeMarkdown text={active.data.markdown} /> : <p style={{ color: 'var(--bs-muted)' }}>This note is empty.</p>}
              </article>
            </div>
          </>
        ) : active && page ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{pageTitle}</h1>
              <button
                type="button"
                className="rounded-full px-3 py-1"
                style={{ background: 'var(--bs-well)' }}
                onClick={() => void openPage(page.pageId)}
              >
                Open
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto flex max-w-2xl flex-col gap-3">
                {livePage ? (
                  <>
                    {pageStatus ? <p style={{ color: 'var(--bs-secondary)' }}>상태: {pageStatus}</p> : null}
                    {livePage.tags.length > 0 ? <p style={{ color: 'var(--bs-secondary)' }}>태그: {livePage.tags.join(', ')}</p> : null}
                    <p style={{ color: 'var(--bs-secondary)' }}>완료: {pageDone}/{livePage.tasks.length}</p>
                    {livePage.markdown.trim().length > 0 ? <SafeMarkdown text={livePage.markdown} /> : null}
                  </>
                ) : (
                  <p style={{ color: 'var(--bs-muted)' }}>이 기기에 없는 문서</p>
                )}
              </article>
            </div>
          </>
        ) : active && active.data.kind === 'document' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{active.data.meta.extension ?? active.data.meta.mime ?? 'Document'}</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto flex max-w-2xl flex-col gap-3">
                <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{active.data.meta.displayName}</p>
                {active.data.spreadsheet ? (
                  <table style={{ fontSize: 13 }}>
                    <thead>
                      <tr>
                        {active.data.spreadsheet.headers.map((header) => (
                          <th key={header} className="px-2 py-1 text-left" style={{ borderBottom: '1px solid var(--bs-border)' }}>{header}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {active.data.spreadsheet.rows.slice(0, 6).map((row, index) => (
                        <tr key={index}>
                          {row.map((cell, cellIndex) => (
                            <td key={cellIndex} className="px-2 py-1" style={{ borderBottom: '1px solid var(--bs-border)' }}>{cell}</td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : null}
                {active.data.text?.trim() ? <SafeMarkdown text={active.data.text} /> : null}
                {!active.data.spreadsheet && !active.data.text?.trim() ? (
                  <p style={{ color: 'var(--bs-muted)' }}>No preview available. Open the file from the canvas.</p>
                ) : null}
              </article>
            </div>
          </>
        ) : active && active.data.kind === 'image' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              {active.data.generation ? (
                <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{active.data.generation.status}</span>
              ) : null}
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <div className="mx-auto flex max-w-2xl flex-col gap-3">
                {imageSrc(boardId, active.data.storageName) ? (
                  <img src={imageSrc(boardId, active.data.storageName)} alt={active.data.alt ?? ''} className="w-full rounded-2xl" />
                ) : (
                  <p style={{ color: 'var(--bs-muted)' }}>No image yet. Generate or upload one from the canvas.</p>
                )}
                {active.data.generation ? (
                  <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{active.data.generation.prompt}</p>
                ) : null}
              </div>
            </div>
          </>
        ) : active && active.data.kind === 'webpage' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>Web page</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto flex max-w-2xl flex-col gap-3">
                <a
                  href={(active.data as Extract<NodeData, { kind: 'webpage' }>).url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 13 }}
                  onClick={(event) => {
                    event.preventDefault();
                    const href = (active.data as Extract<NodeData, { kind: 'webpage' }>).url;
                    openExternal(href);
                  }}
                >
                  {(active.data as Extract<NodeData, { kind: 'webpage' }>).url}
                </a>
                {active.data.excerpt ? <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{active.data.excerpt}</p> : null}
                {active.data.markdown?.trim() ? <SafeMarkdown text={active.data.markdown} /> : null}
                {!active.data.excerpt && !active.data.markdown?.trim() ? (
                  <p style={{ color: 'var(--bs-muted)' }}>Fetch the page from the canvas to read it here.</p>
                ) : null}
              </article>
            </div>
          </>
        ) : active && active.data.kind === 'mediaPost' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{active.data.platform}</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto flex max-w-2xl flex-col gap-3">
                <a
                  href={(active.data as Extract<NodeData, { kind: 'mediaPost' }>).url}
                  target="_blank"
                  rel="noreferrer"
                  style={{ fontSize: 13 }}
                  onClick={(event) => {
                    event.preventDefault();
                    const href = (active.data as Extract<NodeData, { kind: 'mediaPost' }>).url;
                    openExternal(href);
                  }}
                >
                  {(active.data as Extract<NodeData, { kind: 'mediaPost' }>).url}
                </a>
                {imageSrc(boardId, active.data.thumbnailStorageName) ? (
                  <img src={imageSrc(boardId, active.data.thumbnailStorageName)} alt="" className="w-full rounded-2xl" />
                ) : null}
                {active.data.transcript?.trim() ? <SafeMarkdown text={active.data.transcript} /> : (
                  <p style={{ color: 'var(--bs-muted)' }}>
                    {active.data.transcriptStatus === 'failed' ? active.data.transcriptError ?? 'Transcript failed.' : 'No transcript yet.'}
                  </p>
                )}
              </article>
            </div>
          </>
        ) : active && active.data.kind === 'sketch' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{active.data.strokes.length} strokes</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <div className="mx-auto flex max-w-2xl flex-col gap-3">
                {imageSrc(boardId, active.data.storageName) ? (
                  <img src={imageSrc(boardId, active.data.storageName)} alt="Sketch" className="w-full rounded-2xl" />
                ) : (
                  <p style={{ color: 'var(--bs-muted)' }}>Draw on the canvas to see the sketch here.</p>
                )}
              </div>
            </div>
          </>
        ) : active && active.data.kind === 'group' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>Group</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <div className="mx-auto flex max-w-2xl flex-col gap-2">
                {(document?.nodes ?? [])
                  .filter((node) => node.parentId === active.id)
                  .map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      className="rounded-xl px-3 py-2 text-left"
                      style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 13 }}
                      onClick={() => choose(node.id)}
                    >
                      {canvasNodeLabel(node)}
                    </button>
                  ))}
                {(document?.nodes ?? []).filter((node) => node.parentId === active.id).length === 0 ? (
                  <p style={{ color: 'var(--bs-muted)' }}>Empty group.</p>
                ) : null}
              </div>
            </div>
          </>
        ) : active && active.data.kind === 'deck' ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{active.data.memberOrder.length} cards</span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <div className="mx-auto flex max-w-2xl flex-col gap-2">
                {active.data.memberOrder.map((memberId, index) => {
                  const member = (document?.nodes ?? []).find((node) => node.id === memberId);
                  return (
                    <button
                      key={memberId}
                      type="button"
                      className="rounded-xl px-3 py-2 text-left"
                      style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 13 }}
                      onClick={() => choose(memberId)}
                    >
                      {index + 1}. {member ? canvasNodeLabel(member) : 'Missing card'}
                    </button>
                  );
                })}
                {active.data.memberOrder.length === 0 ? (
                  <p style={{ color: 'var(--bs-muted)' }}>Empty deck.</p>
                ) : null}
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center" style={{ color: 'var(--bs-muted)' }}>
            Select a node to read it here.
          </div>
        )}
      </section>
    </div>
  );
}
