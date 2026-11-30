import { useEffect, useMemo, useRef, useState, type ComponentType, type KeyboardEvent, type ReactNode } from 'react';
import {
  Check,
  Clapperboard,
  Crosshair,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  GitBranch,
  Globe,
  Group,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquare,
  Pencil,
  PenLine,
  StickyNote,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { BoardNode, NodeData, TranscriptStatus } from '../../lib/bindings';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import { SafeMarkdown } from '../chat/MessageItem';
import { ChatContent } from '../nodes/ChatNode';
import { canvasNodeLabel } from '../nodes/NodeShell';
import { useBridgeSubscription } from './BranchCanvas';
import { withLeadingTitle } from '../../lib/note-title';

const smallIcon = { strokeWidth: 1.75, size: 14 } as const;

type ChatData = Extract<NodeData, { kind: 'chat' }>;
type MediaData = Extract<NodeData, { kind: 'mediaPost' }>;
type WebData = Extract<NodeData, { kind: 'webpage' }>;
type ImageData = Extract<NodeData, { kind: 'image' }>;
type IconComponent = ComponentType<{ strokeWidth?: number; size?: number; className?: string; color?: string }>;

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

const TYPE_ICON: Record<BoardNode['type'], IconComponent> = {
  chat: MessageSquare,
  note: StickyNote,
  page: FileText,
  document: FileText,
  image: ImageIcon,
  webpage: Globe,
  mediaPost: Clapperboard,
  sketch: PenLine,
  group: Group,
  deck: Layers,
};

const TRANSCRIPT_LABEL: Record<TranscriptStatus, string> = {
  ready: 'Transcript ready',
  unavailable: 'Transcript unavailable',
  failed: 'Transcript failed',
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

function httpUrl(value: string): string | null {
  const raw = value.trim();
  if (raw.length === 0) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function hostname(value: string): string {
  const url = httpUrl(value);
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function localAsset(storageName: string | undefined): boolean {
  return typeof storageName === 'string' && storageName.length > 0 && !storageName.startsWith('data:');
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

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read the file'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.readAsDataURL(file);
  });
}

function ActionButton({
  children,
  onClick,
  disabled = false,
  primary = false,
  ariaLabel,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  ariaLabel?: string;
}) {
  return (
    <button
      type="button"
      className={`${primary ? 'bs-btn-primary' : 'bs-btn-subtle'} inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs`}
      style={{ color: primary ? 'var(--bs-ink)' : 'var(--bs-secondary)' }}
      disabled={disabled}
      aria-label={ariaLabel}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function FocusAction({ onClick }: { onClick: () => void }) {
  return (
    <ActionButton onClick={onClick} ariaLabel="Focus on canvas">
      <Crosshair {...smallIcon} />
      Focus on canvas
    </ActionButton>
  );
}

function WorkspaceHeader({
  kind,
  title,
  subtitle,
  children,
}: {
  kind: BoardNode['type'];
  title: string;
  subtitle?: string;
  children?: ReactNode;
}) {
  const TypeIcon = TYPE_ICON[kind];
  return (
    <header
      className="flex h-12 shrink-0 items-center justify-between gap-4 px-6"
      style={{ borderBottom: '1px solid var(--bs-border)' }}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <span
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
          style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)' }}
        >
          <TypeIcon {...smallIcon} />
        </span>
        <div className="min-w-0">
          <h1 className="truncate text-sm font-medium" style={{ color: 'var(--bs-ink)' }}>{title}</h1>
          {subtitle ? <p className="truncate text-[11px]" style={{ color: 'var(--bs-muted)' }}>{subtitle}</p> : null}
        </div>
      </div>
      {children ? <div className="flex shrink-0 items-center gap-1">{children}</div> : null}
    </header>
  );
}

function ErrorBanner({ message }: { message: string }) {
  return (
    <div
      className="rounded-xl px-3 py-2 text-xs"
      role="alert"
      style={{ border: '1px solid color-mix(in srgb, #DC2626 35%, var(--bs-border))', background: 'color-mix(in srgb, #DC2626 8%, var(--bs-card))', color: '#B91C1C' }}
    >
      {message}
    </div>
  );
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
  const setViewMode = useBoardStore((state) => state.setViewMode);
  const focusNode = useBoardStore((state) => state.focusNode);
  const pageViews = useModulesStore((state) => state.pageViews);
  const statuses = useModulesStore((state) => state.statusCatalog.statuses);
  const openPage = useModulesStore((state) => state.openPage);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const renameCommitLockRef = useRef(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [webUrl, setWebUrl] = useState('');
  const [notice, setNotice] = useState('');
  const imageInputRef = useRef<HTMLInputElement>(null);
  const documentInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const activeIdRef = useRef<string | null>(null);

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
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeId && items.some((node) => node.id === activeId)) return;
    const first = items[0]?.id ?? null;
    setActiveId(first);
    if (first) setSelectedNodeIds([first]);
  }, [activeId, itemKey, items, setSelectedNodeIds]);

  const active = items.find((node) => node.id === activeId) ?? null;
  const activeKind = active?.data.kind ?? null;
  const chat = activeKind === 'chat' && active ? (active.data as ChatData) : null;
  const image = active?.data.kind === 'image' ? active.data : null;
  const web = active?.data.kind === 'webpage' ? active.data : null;
  const media = active?.data.kind === 'mediaPost' ? active.data : null;

  useEffect(() => {
    activeIdRef.current = activeId;
    setError('');
    setNotice('');
    setBusy(null);
  }, [activeId]);

  const savedMediaUrl = active?.data.kind === 'mediaPost' ? active.data.url : '';
  useEffect(() => {
    setMediaUrl(savedMediaUrl);
  }, [active?.id, savedMediaUrl]);

  const savedWebUrl = active?.data.kind === 'webpage' ? active.data.url : '';
  useEffect(() => {
    setWebUrl(savedWebUrl);
  }, [active?.id, savedWebUrl]);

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
    choose(next.id);
  }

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

  function focusOnCanvas(nodeId: string): void {
    void setViewMode('canvas');
    focusNode(nodeId);
  }

  async function resolveMedia(node: BoardNode, media: MediaData, rawUrl: string): Promise<void> {
    if (busy) return;
    const target = httpUrl(rawUrl);
    if (!target) {
      setError('Enter an http or https URL for the media post.');
      return;
    }
    const board = useBoardStore.getState().document;
    if (!board || board.id !== boardId) return;
    setBusy('media');
    setError('');
    try {
      await updateNodeData(node.id, { ...media, url: target });
      const latest = useBoardStore.getState().document;
      if (!latest || latest.id !== board.id) return;
      const saved = await api.mediaPostResolve(latest.id, node.id, target, latest.revision);
      if (!mountedRef.current || activeIdRef.current !== node.id) return;
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (caught) {
      if (!mountedRef.current || activeIdRef.current !== node.id) return;
      setError(caught instanceof Error ? caught.message : 'Could not fetch the media post.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function scrapePage(node: BoardNode, page: WebData, rawUrl: string): Promise<void> {
    if (busy) return;
    const target = httpUrl(rawUrl);
    if (!target) {
      setError('Enter an http or https URL for the web page.');
      return;
    }
    const board = useBoardStore.getState().document;
    if (!board || board.id !== boardId) return;
    setBusy('web');
    setError('');
    try {
      await updateNodeData(node.id, { ...page, url: target });
      const latest = useBoardStore.getState().document;
      if (!latest || latest.id !== board.id) return;
      const saved = await api.webScrape(latest.id, node.id, target, latest.revision);
      if (!mountedRef.current || activeIdRef.current !== node.id) return;
      useBoardStore.getState().adoptReloadedBoard(saved);
    } catch (caught) {
      if (!mountedRef.current || activeIdRef.current !== node.id) return;
      setError(caught instanceof Error ? caught.message : 'Could not fetch the page.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function importAsset(nodeId: string, fileInput: React.RefObject<HTMLInputElement | null>): Promise<void> {
    if (busy) return;
    const board = useBoardStore.getState().document;
    if (!board || board.id !== boardId) return;
    setBusy('upload');
    setError('');
    try {
      if (api.isTauriRuntime()) {
        const grants = await api.pickFiles();
        if (!mountedRef.current || grants.length === 0) return;
        const latest = useBoardStore.getState().document;
        if (!latest || latest.id !== board.id) return;
        const saved = await api.importNodeFiles(latest.id, nodeId, grants.map((grant) => grant.grant), latest.revision);
        if (!mountedRef.current || activeIdRef.current !== nodeId) return;
        useBoardStore.getState().adoptReloadedBoard(saved);
      } else {
        fileInput.current?.click();
      }
    } catch (caught) {
      if (!mountedRef.current || activeIdRef.current !== nodeId) return;
      setError(caught instanceof Error ? caught.message : 'Could not upload the file.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function onImageFile(file: File): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board || !active || active.data.kind !== 'image') return;
    if (file.size > 2 * 1024 * 1024 && !api.isTauriRuntime()) {
      setError('Images over 2 MB require the desktop app.');
      return;
    }
    setBusy('upload');
    setError('');
    try {
      const dataUrl = await readDataUrl(file);
      if (!mountedRef.current || activeIdRef.current !== active.id) return;
      await updateNodeData(active.id, { ...active.data, alt: file.name, storageName: dataUrl });
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not upload the image.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function onDocumentFile(file: File): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board || !active || active.data.kind !== 'document') return;
    setBusy('upload');
    setError('');
    try {
      const buffer = await file.arrayBuffer();
      const extension = file.name.split('.').pop()?.toLowerCase();
      const textual = Boolean(file.type && (file.type.startsWith('text/') || file.type.includes('json') || file.type.includes('csv')));
      const text = textual ? new TextDecoder().decode(buffer) : undefined;
      if (!mountedRef.current || activeIdRef.current !== active.id) return;
      await updateNodeData(active.id, {
        kind: 'document',
        meta: {
          displayName: file.name,
          ...(file.type ? { mime: file.type } : {}),
          ...(extension ? { extension } : {}),
        },
        ...(text !== undefined ? { text } : {}),
      });
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not upload the document.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function downloadImage(node: BoardNode, image: ImageData): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board) return;
    setBusy('download');
    setError('');
    try {
      const savedName = await api.exportNodeAsset(board.id, node.id, image.alt?.trim() || 'image.png');
      if (!mountedRef.current) return;
      if (!savedName) setNotice('Download is available in the desktop app.');
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not download the image.');
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  }

  async function openDocument(node: BoardNode): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board) return;
    try {
      const opened = await api.openNodeFile(board.id, node.id);
      if (!mountedRef.current) return;
      if (!opened) setNotice('Opening the original file is available in the desktop app.');
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not open the file.');
    }
  }

  async function revealFile(node: BoardNode): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board) return;
    try {
      await api.revealNodeFile(board.id, node.id);
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : 'Could not reveal the file.');
    }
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
        style={{ borderRight: '1px solid var(--bs-border)', background: 'var(--bs-canvas)' }}
        aria-label="Reading list"
        onKeyDown={onRailKey}
      >
        <div className="flex items-center justify-between px-3 py-2.5">
          <p className="bs-card-header uppercase tracking-wide">On this board</p>
          <span className="flex gap-1">
            <button
              type="button"
              className="bs-btn-subtle inline-flex h-7 w-7 items-center justify-center rounded-lg"
              style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
              aria-label="New chat"
              onClick={() => {
                void addNode('chat').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <MessageSquare {...smallIcon} />
            </button>
            <button
              type="button"
              className="bs-btn-subtle inline-flex h-7 w-7 items-center justify-center rounded-lg"
              style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
              aria-label="New note"
              onClick={() => {
                void addNode('note').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <StickyNote {...smallIcon} />
            </button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-4">
          {items.length === 0 ? (
            <p className="px-2 py-2 text-xs" style={{ color: 'var(--bs-muted)' }}>
              No nodes on this board yet.
            </p>
          ) : (
            items.map((node) => {
              const selected = node.id === activeId;
              const renaming = renamingId === node.id;
              const confirming = deletingId === node.id;
              const renamable = renamedData(node, canvasNodeLabel(node)) !== null;
              const TypeIcon = TYPE_ICON[node.type];
              return (
                <div
                  key={node.id}
                  className="group relative mb-0.5 flex items-center gap-2.5 px-2.5 py-2 bs-linear-item"
                  data-selected={selected ? 'true' : 'false'}
                >
                  {renaming ? (
                    <div className="flex min-w-0 flex-1 items-center gap-2.5 text-left">
                      <span
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                        style={{
                          background: selected ? 'color-mix(in srgb, var(--bs-accent-hex) 14%, var(--bs-well))' : 'var(--bs-well)',
                          color: selected ? 'var(--bs-accent-hex)' : 'var(--bs-secondary)',
                        }}
                      >
                        <TypeIcon {...smallIcon} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <input
                          autoFocus
                          value={renameDraft}
                          aria-label="Rename node"
                          className="w-full rounded-md bg-transparent px-1 py-0.5 text-[13px] font-medium outline-none"
                          style={{ color: 'var(--bs-ink)', border: '1px solid var(--bs-border)' }}
                          onClick={(event) => event.stopPropagation()}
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
                      </span>
                    </div>
                  ) : (
                    <button
                      type="button"
                      aria-pressed={selected}
                      className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                      onClick={() => choose(node.id)}
                      onDoubleClick={() => {
                        if (renamable) startRename(node);
                      }}
                    >
                      <span
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
                        style={{
                          background: selected ? 'color-mix(in srgb, var(--bs-accent-hex) 14%, var(--bs-well))' : 'var(--bs-well)',
                          color: selected ? 'var(--bs-accent-hex)' : 'var(--bs-secondary)',
                        }}
                      >
                        <TypeIcon {...smallIcon} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium">{canvasNodeLabel(node)}</span>
                        <span className="block truncate text-[11px]" style={{ color: 'var(--bs-muted)' }}>{TYPE_LABEL[node.type]}</span>
                      </span>
                    </button>
                  )}
                  <span
                    className={`flex shrink-0 items-center gap-0.5 ${confirming ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100'}`}
                  >
                    {renamable && !renaming && !confirming ? (
                      <button
                        type="button"
                        aria-label={`Rename ${canvasNodeLabel(node)}`}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                        style={{ color: 'var(--bs-secondary)' }}
                        onClick={() => startRename(node)}
                      >
                        <Pencil {...smallIcon} />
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
                        <Trash2 {...smallIcon} />
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          aria-label="Confirm delete"
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md"
                          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                          onClick={() => confirmDelete(node.id)}
                        >
                          <Check {...smallIcon} />
                        </button>
                        <button
                          type="button"
                          aria-label="Cancel delete"
                          className="inline-flex h-6 w-6 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
                          style={{ color: 'var(--bs-secondary)' }}
                          onClick={() => setDeletingId(null)}
                        >
                          <X {...smallIcon} />
                        </button>
                      </>
                    )}
                  </span>
                </div>
              );
            })
          )}
        </div>
      </aside>
      <section
        className="flex min-w-0 flex-1 flex-col"
        style={{ background: 'var(--bs-card)' }}
        aria-label="Linear reading"
      >
        {error ? (
          <div className="shrink-0 px-6 pt-3">
            <ErrorBanner message={error} />
          </div>
        ) : null}
        {notice ? (
          <div className="shrink-0 px-6 pt-3">
            <p className="rounded-xl px-3 py-2 text-xs" style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)' }}>{notice}</p>
          </div>
        ) : null}
        {active && chat ? (
          <>
            <WorkspaceHeader kind="chat" title={chat.title?.trim() || 'Chat'} subtitle="Conversation">
              <ActionButton onClick={() => void createBranch(active.id)} ariaLabel="Branch chat">
                <GitBranch {...smallIcon} />
                Branch
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <ChatContent key={boardId + active.id} id={active.id} data={active.data} selected />
          </>
        ) : active && active.data.kind === 'note' ? (
          <>
            <WorkspaceHeader kind="note" title={canvasNodeLabel(active)} subtitle="Note">
              <ActionButton onClick={() => setActiveNoteId(active.id)} ariaLabel="Edit note">
                <Pencil {...smallIcon} />
                Edit
              </ActionButton>
              <ActionButton onClick={() => void createBranch(active.id)} ariaLabel="Branch note">
                <GitBranch {...smallIcon} />
                Branch
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              {active.data.markdown.trim().length > 0 ? (
                <article className="bs-prose mx-auto max-w-2xl">
                  <SafeMarkdown text={active.data.markdown} />
                </article>
              ) : (
                <div className="mx-auto flex max-w-xl flex-col items-start gap-3 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                  <p className="text-sm font-medium">This note is empty.</p>
                  <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>Start writing to give this note context on the board.</p>
                  <button type="button" className="bs-btn-cta font-medium inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs" onClick={() => setActiveNoteId(active.id)}>
                    <Pencil {...smallIcon} />
                    Start writing
                  </button>
                </div>
              )}
            </div>
          </>
        ) : active && page ? (
          <>
            <WorkspaceHeader kind="page" title={pageTitle} subtitle={pageStatus ? `Status: ${pageStatus}` : 'Page'}>
              <ActionButton onClick={() => void openPage(page.pageId)} ariaLabel="Open page">
                <ExternalLink {...smallIcon} />
                Open
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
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
            <WorkspaceHeader
              kind="document"
              title={canvasNodeLabel(active)}
              subtitle={active.data.meta.extension ?? active.data.meta.mime ?? 'Document'}
            >
              {localAsset(active.data.meta.storageName) ? (
                <ActionButton onClick={() => void openDocument(active)} ariaLabel="Open in default app">
                  <ExternalLink {...smallIcon} />
                  Open in default app
                </ActionButton>
              ) : null}
              {localAsset(active.data.meta.storageName) ? (
                <ActionButton onClick={() => void revealFile(active)} ariaLabel="Reveal in folder">
                  <FolderOpen {...smallIcon} />
                  Reveal in folder
                </ActionButton>
              ) : null}
              <ActionButton onClick={() => void importAsset(active.id, documentInputRef)} disabled={busy === 'upload'} ariaLabel="Upload file">
                <Upload {...smallIcon} />
                Upload file
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <article className="bs-prose mx-auto flex max-w-3xl flex-col gap-4">
                <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{active.data.meta.displayName}</p>
                {active.data.spreadsheet ? (
                  <div className="overflow-auto rounded-xl" style={{ border: '1px solid var(--bs-border)' }}>
                    <table className="w-full border-collapse" style={{ fontSize: 13 }}>
                      <thead>
                        <tr style={{ background: 'var(--bs-well)' }}>
                          {active.data.spreadsheet.headers.map((header) => (
                            <th key={header} className="whitespace-nowrap px-3 py-2 text-left font-medium" style={{ borderBottom: '1px solid var(--bs-border)' }}>{header}</th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {active.data.spreadsheet.rows.slice(0, 50).map((row, index) => (
                          <tr key={index}>
                            {row.map((cell, cellIndex) => (
                              <td key={cellIndex} className="whitespace-nowrap px-3 py-1.5" style={{ borderBottom: '1px solid var(--bs-border)' }}>{cell}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
                {active.data.spreadsheet && active.data.spreadsheet.rows.length > 50 ? (
                  <p className="text-xs" style={{ color: 'var(--bs-muted)' }}>Showing the first 50 rows.</p>
                ) : null}
                {active.data.text?.trim() ? <SafeMarkdown text={active.data.text} /> : null}
                {!active.data.spreadsheet && !active.data.text?.trim() ? (
                  <div className="flex max-w-xl flex-col items-start gap-3 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                    <p className="text-sm font-medium">No preview available.</p>
                    <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>Upload a document to read its contents here.</p>
                    <button type="button" className="bs-btn-cta font-medium inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs" onClick={() => void importAsset(active.id, documentInputRef)} disabled={busy === 'upload'}>
                      <Upload {...smallIcon} />
                      Upload file
                    </button>
                  </div>
                ) : null}
              </article>
            </div>
            <input
              ref={documentInputRef}
              type="file"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void onDocumentFile(file);
              }}
            />
          </>
        ) : active && image ? (
          <>
            <WorkspaceHeader kind="image" title={canvasNodeLabel(active)} subtitle={image.generation ? image.generation.status : 'Image'}>
              {imageSrc(boardId, image.storageName) ? (
                <ActionButton onClick={() => void downloadImage(active, image)} disabled={busy === 'download'} ariaLabel="Download image">
                  <Download {...smallIcon} />
                  Download
                </ActionButton>
              ) : null}
              {localAsset(image.storageName) ? (
                <ActionButton onClick={() => void revealFile(active)} ariaLabel="Reveal in folder">
                  <FolderOpen {...smallIcon} />
                  Reveal in folder
                </ActionButton>
              ) : null}
              <ActionButton onClick={() => void importAsset(active.id, imageInputRef)} disabled={busy === 'upload'} ariaLabel="Upload image">
                <Upload {...smallIcon} />
                Upload image
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-3xl flex-col gap-3">
                {imageSrc(boardId, image.storageName) ? (
                  <img src={imageSrc(boardId, image.storageName)} alt={image.alt ?? ''} className="w-full rounded-2xl" style={{ border: '1px solid var(--bs-border)' }} />
                ) : (
                  <div className="flex flex-col items-start gap-3 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                    <p className="text-sm font-medium">No image yet.</p>
                    <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>Upload an image or draw on the canvas to preview it here.</p>
                    <button type="button" className="bs-btn-cta font-medium inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs" onClick={() => void importAsset(active.id, imageInputRef)} disabled={busy === 'upload'}>
                      <Upload {...smallIcon} />
                      Upload image
                    </button>
                  </div>
                )}
                {image.generation ? (
                  <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{image.generation.prompt}</p>
                ) : null}
              </div>
            </div>
            <input
              ref={imageInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = '';
                if (file) void onImageFile(file);
              }}
            />
          </>
        ) : active && web ? (
          <>
            <WorkspaceHeader kind="webpage" title={canvasNodeLabel(active)} subtitle={hostname(web.url) || 'Web page'}>
              <ActionButton
                onClick={() => {
                  const href = httpUrl(web.url);
                  if (href) openExternal(href);
                }}
                disabled={!httpUrl(web.url)}
                ariaLabel="Open in browser"
              >
                <ExternalLink {...smallIcon} />
                Open in browser
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-3xl flex-col gap-4">
                <div className="rounded-2xl p-3" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      value={webUrl}
                      aria-label="Web page URL"
                      placeholder="https://example.com/article"
                      className="min-w-0 flex-1 rounded-lg bg-transparent px-3 py-1.5 text-[13px] outline-none"
                      style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-card)', color: 'var(--bs-ink)' }}
                      onChange={(event) => setWebUrl(event.target.value)}
                      onKeyDown={(event) => {
                        if (isImeConfirm(event)) return;
                        if (event.key === 'Enter') void scrapePage(active, web, webUrl);
                      }}
                    />
                    <button
                      type="button"
                      className="bs-btn-cta font-medium inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-xs"
                      disabled={busy === 'web'}
                      onClick={() => void scrapePage(active, web, webUrl)}
                    >
                      {busy === 'web' ? <Loader2 {...smallIcon} className="bs-spin" /> : <Globe {...smallIcon} />}
                      {busy === 'web' ? 'Fetching…' : 'Fetch page'}
                    </button>
                  </div>
                </div>
                {web.excerpt ? <p style={{ color: 'var(--bs-secondary)', fontSize: 13 }}>{web.excerpt}</p> : null}
                {web.markdown?.trim() ? (
                  <article className="bs-prose max-w-none"><SafeMarkdown text={web.markdown} /></article>
                ) : (
                  <div className="flex flex-col items-start gap-2 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                    <p className="text-sm font-medium">Nothing captured yet.</p>
                    <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>Paste a URL above and fetch the page to read it here.</p>
                  </div>
                )}
              </div>
            </div>
          </>
        ) : active && media ? (
          <>
            <WorkspaceHeader
              kind="mediaPost"
              title={canvasNodeLabel(active)}
              subtitle={`${media.platform}${media.transcriptStatus ? ` · ${TRANSCRIPT_LABEL[media.transcriptStatus]}` : ''}`}
            >
              <ActionButton
                onClick={() => {
                  const href = httpUrl(media.url);
                  if (href) openExternal(href);
                }}
                disabled={!httpUrl(media.url)}
                ariaLabel="Open media link"
              >
                <ExternalLink {...smallIcon} />
                Open link
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-3xl flex-col gap-4">
                <div className="rounded-2xl p-3" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <input
                      value={mediaUrl}
                      aria-label="Media URL"
                      placeholder="https://youtube.com/..."
                      className="min-w-0 flex-1 rounded-lg bg-transparent px-3 py-1.5 text-[13px] outline-none"
                      style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-card)', color: 'var(--bs-ink)' }}
                      onChange={(event) => setMediaUrl(event.target.value)}
                      onKeyDown={(event) => {
                        if (isImeConfirm(event)) return;
                        if (event.key === 'Enter') void resolveMedia(active, media, mediaUrl);
                      }}
                    />
                    <button
                      type="button"
                      className="bs-btn-cta font-medium inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-lg px-3 text-xs"
                      disabled={busy === 'media'}
                      onClick={() => void resolveMedia(active, media, mediaUrl)}
                    >
                      {busy === 'media' ? <Loader2 {...smallIcon} className="bs-spin" /> : <Clapperboard {...smallIcon} />}
                      {busy === 'media' ? 'Transcribing…' : 'Fetch & Transcribe'}
                    </button>
                  </div>
                </div>
                {imageSrc(boardId, media.thumbnailStorageName) ? (
                  <div className="overflow-hidden rounded-2xl" style={{ aspectRatio: '16 / 9', background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}>
                    <img src={imageSrc(boardId, media.thumbnailStorageName)} alt="" className="h-full w-full object-cover" />
                  </div>
                ) : null}
                {media.transcript?.trim() ? (
                  <article className="bs-prose max-w-none"><SafeMarkdown text={media.transcript} /></article>
                ) : (
                  <div className="flex flex-col items-start gap-2 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                    <p className="text-sm font-medium">
                      {media.transcriptStatus === 'failed' ? 'Transcript failed' : media.transcriptStatus === 'unavailable' ? 'No transcript available' : 'No transcript yet'}
                    </p>
                    <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>
                      {media.transcriptError ?? 'Paste a media URL above and click Fetch & Transcribe. Supports YouTube, X, TikTok, Instagram, Facebook, and LinkedIn.'}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </>
        ) : active && active.data.kind === 'sketch' ? (
          <>
            <WorkspaceHeader kind="sketch" title={canvasNodeLabel(active)} subtitle={`${active.data.strokes.length} strokes`}>
              <ActionButton onClick={() => focusOnCanvas(active.id)} ariaLabel="Draw on canvas">
                <PenLine {...smallIcon} />
                Draw on canvas
              </ActionButton>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-3xl flex-col gap-3">
                {imageSrc(boardId, active.data.storageName) ? (
                  <img src={imageSrc(boardId, active.data.storageName)} alt="Sketch" className="w-full rounded-2xl" style={{ border: '1px solid var(--bs-border)' }} />
                ) : (
                  <div className="flex flex-col items-start gap-3 rounded-2xl p-6" style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}>
                    <p className="text-sm font-medium">No sketch strokes yet.</p>
                    <p className="text-xs" style={{ color: 'var(--bs-secondary)' }}>Open the canvas and draw to see the sketch here.</p>
                    <button type="button" className="bs-btn-cta font-medium inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs" onClick={() => focusOnCanvas(active.id)}>
                      <PenLine {...smallIcon} />
                      Draw on canvas
                    </button>
                  </div>
                )}
              </div>
            </div>
          </>
        ) : active && active.data.kind === 'group' ? (
          <>
            <WorkspaceHeader kind="group" title={canvasNodeLabel(active)} subtitle="Group">
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-2xl flex-col gap-2">
                {(document?.nodes ?? [])
                  .filter((node) => node.parentId === active.id)
                  .map((node) => (
                    <button
                      key={node.id}
                      type="button"
                      className="bs-btn-subtle flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px]"
                      style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                      onClick={() => choose(node.id)}
                    >
                      <span className="truncate">{canvasNodeLabel(node)}</span>
                      <span className="text-[11px]" style={{ color: 'var(--bs-muted)' }}>{TYPE_LABEL[node.type]}</span>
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
            <WorkspaceHeader kind="deck" title={canvasNodeLabel(active)} subtitle={`${active.data.memberOrder.length} cards`}>
              <FocusAction onClick={() => focusOnCanvas(active.id)} />
            </WorkspaceHeader>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-6">
              <div className="mx-auto flex max-w-2xl flex-col gap-2">
                {active.data.memberOrder.map((memberId, index) => {
                  const member = (document?.nodes ?? []).find((node) => node.id === memberId);
                  return (
                    <button
                      key={memberId}
                      type="button"
                      className="bs-btn-subtle flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-[13px]"
                      style={{ border: '1px solid var(--bs-border)', background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                      onClick={() => choose(memberId)}
                    >
                      <span className="truncate">{index + 1}. {member ? canvasNodeLabel(member) : 'Missing card'}</span>
                      <span className="text-[11px]" style={{ color: 'var(--bs-muted)' }}>{member ? TYPE_LABEL[member.type] : 'Missing'}</span>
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
