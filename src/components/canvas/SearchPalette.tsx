import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { api, type BoardSearchHit } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import type { BoardDocument, BoardNode } from '../../lib/bindings';
import type { PageView } from '../../modules/vellote/types';
import { useBoardStore } from '../../store/board-store';
import { reportModuleError, useModulesStore } from '../../store/modules-store';

// Build-time Refero: query "canvas context menu zoom controls" adopted compact
// bottom-right token-styled controls and contextual tool patterns (Mural contextual
// tools, endless-canvas zoom cluster); gradients/tutorial overlays rejected. The
// existing bs-* token grammar below is the authority, no runtime Refero dependency.

function messageText(data: Extract<BoardNode['data'], { kind: 'chat' }>): string {
  return data.messages
    .map((message) =>
      message.parts
        .map((part) => (part.kind === 'text' || part.kind === 'reasoning' ? part.text : ''))
        .join(' '),
    )
    .join('\n');
}

function fullTextFor(node: BoardNode, pageViews: Readonly<Record<string, PageView>>): string {
  const data = node.data;
  switch (data.kind) {
    case 'chat':
      return `${data.title ?? ''}\n${messageText(data)}`;
    case 'note':
      return data.markdown;
    case 'document':
      return `${data.meta.displayName}\n${data.text ?? ''}`;
    case 'webpage':
      return `${data.title ?? ''}\n${data.url}\n${data.markdown ?? ''}\n${data.excerpt ?? ''}`;
    case 'mediaPost':
      return `${data.title ?? ''}\n${data.url}\n${data.transcript ?? ''}`;
    case 'image':
      return data.alt ?? '';
    case 'sketch':
      return '';
    case 'group':
      return data.title;
    case 'deck':
      return data.title;
    case 'page': {
      const view = pageViews[data.pageId];
      const tasks = view?.tasks.map((task) => task.text).join('\n') ?? '';
      return `${data.title ?? ''}\n${view?.title ?? ''}\n${view?.markdown ?? ''}\n${tasks}`;
    }
  }
}

function labelFor(node: BoardNode, pageViews: Readonly<Record<string, PageView>>): string {
  const data = node.data;
  if (data.kind === 'chat') return data.title || 'Chat';
  if (data.kind === 'note') return 'Note';
  if (data.kind === 'document') return data.meta.displayName || 'Document';
  if (data.kind === 'webpage') return data.title || data.url || 'Web';
  if (data.kind === 'mediaPost') return data.title || 'Media';
  if (data.kind === 'image') return data.alt || 'Image';
  if (data.kind === 'sketch') return 'Sketch';
  if (data.kind === 'group') return data.title || 'Group';
  if (data.kind === 'page') return pageViews[data.pageId]?.title.trim() || data.title?.trim() || 'Page';
  if (data.kind === 'deck') return data.title || 'Deck';
  const unreachable: never = data;
  return String(unreachable);
}

function snippetFor(node: BoardNode, pageViews: Readonly<Record<string, PageView>>, needle: string): string {
  const trimmed = needle.trim();
  if (!trimmed) return '';
  const haystack = fullTextFor(node, pageViews);
  const index = haystack.toLocaleLowerCase().indexOf(trimmed.toLocaleLowerCase());
  if (index < 0) return '';
  const start = Math.max(0, index - 32);
  const end = Math.min(haystack.length, index + trimmed.length + 48);
  return `${start > 0 ? '…' : ''}${haystack.slice(start, end).replace(/\s+/g, ' ')}${end < haystack.length ? '…' : ''}`;
}

function localHits(
  document: BoardDocument | null,
  query: string,
  pageViews: Readonly<Record<string, PageView>>,
): BoardSearchHit[] {
  if (!document) return [];
  const needle = query.trim().toLocaleLowerCase();
  return document.nodes
    .filter((node) => {
      if (!needle) return true;
      if (labelFor(node, pageViews).toLocaleLowerCase().includes(needle)) return true;
      return fullTextFor(node, pageViews).toLocaleLowerCase().includes(needle);
    })
    .map((node) => ({
      boardId: document.id,
      boardName: document.name,
      ...(document.folder ? { folder: document.folder } : {}),
      nodeId: node.id,
      nodeType: node.type,
      label: labelFor(node, pageViews),
      snippet: snippetFor(node, pageViews, query),
    }));
}

export function SearchPalette() {
  const open = useBoardStore((state) => state.searchOpen);
  const setSearchOpen = useBoardStore((state) => state.setSearchOpen);
  const document = useBoardStore((state) => state.document);
  const pageViews = useModulesStore((state) => state.pageViews);
  const selectBoard = useBoardStore((state) => state.selectBoard);
  const focusNode = useBoardStore((state) => state.focusNode);
  const [query, setQuery] = useState('');
  const [remote, setRemote] = useState<{ query: string; hits: BoardSearchHit[] }>({ query: '', hits: [] });
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    setRemote({ query: '', hits: [] });
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open || !query.trim()) {
      setRemote({ query: '', hits: [] });
      return;
    }
    let cancelled = false;
    void api.boardSearch(query).then((hits) => {
      if (!cancelled) setRemote({ query, hits });
    }).catch((error: unknown) => { if (!cancelled) reportModuleError(error); });
    return () => {
      cancelled = true;
    };
  }, [open, query, document?.revision]);

  const results = useMemo(() => {
    if (!query.trim()) return localHits(document, '', pageViews);
    const seen = new Set<string>();
    const merged: BoardSearchHit[] = [];
    for (const hit of [...localHits(document, query, pageViews), ...(remote.query === query ? remote.hits : [])]) {
      const key = `${hit.boardId}:${hit.nodeId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
    return merged;
  }, [document, pageViews, query, remote]);

  useEffect(() => {
    setActive(0);
  }, [query]);

  useEffect(() => {
    setActive((index) => Math.min(index, Math.max(results.length - 1, 0)));
  }, [results.length]);

  if (!open) return null;

  const jump = (hit: BoardSearchHit | undefined) => {
    if (!hit) return;
    void (async () => {
      if (document?.id !== hit.boardId) await selectBoard(hit.boardId);
      if (useBoardStore.getState().document?.id === hit.boardId) focusNode(hit.nodeId, { keepSearchOpen: true });
    })().catch(reportModuleError);
  };

  const step = (delta: 1 | -1) => {
    if (results.length === 0) return;
    const next = (active + delta + results.length) % results.length;
    setActive(next);
    jump(results[next]);
  };

  return (
    <div className="fixed inset-0 z-40 flex items-start justify-center px-4 pt-[12vh]" style={{ background: 'rgba(24, 24, 27, 0.28)' }} onMouseDown={() => setSearchOpen(false)}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search the canvas"
        className="w-full max-w-xl overflow-hidden"
        style={{
          background: 'var(--bs-card)',
          border: '1px solid var(--bs-border)',
          borderRadius: 'var(--bs-radius-node)',
          boxShadow: 'var(--bs-node-shadow)',
          color: 'var(--bs-ink)',
        }}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (isImeConfirm(event)) return;
          if (event.key === 'Escape') setSearchOpen(false);
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            step(1);
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            step(-1);
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
          }
        }}
      >
        <label className="flex items-center gap-2 px-3 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
          <Search strokeWidth={1.75} size={16} color="var(--bs-muted)" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search nodes and messages"
            aria-label="Search nodes and messages"
            className="w-full bg-transparent outline-none"
            style={{ fontSize: 'var(--bs-ui-size)' }}
          />
        </label>
        <ul className="max-h-80 overflow-auto py-1" role="listbox" aria-label="Search results">
          {results.length === 0 ? (
            <li className="px-3 py-6 text-center" style={{ color: 'var(--bs-muted)' }}>
              No matches
            </li>
          ) : (
            results.map((hit, index) => (
              <li key={`${hit.boardId}:${hit.nodeId}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={index === active}
                  className="flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left"
                  style={{ background: index === active ? 'var(--bs-well)' : 'transparent' }}
                  onMouseEnter={() => setActive(index)}
                  onClick={() => { setActive(index); jump(hit); }}
                >
                  <span>{hit.label}</span>
                  <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
                    {(hit.folder ? `${hit.folder} / ` : '') + hit.boardName}
                    {hit.snippet ? ` · ${hit.snippet}` : ''}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
        <div
          className="flex items-center justify-between px-3 py-2"
          style={{ borderTop: '1px solid var(--bs-border)', color: 'var(--bs-muted)', fontSize: 12 }}
        >
          <span aria-live="polite">
            {results.length === 0 ? '0 matches' : `${active + 1} / ${results.length} matches`}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label="Previous match"
              disabled={results.length === 0}
              className="rounded-md px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10"
              onClick={() => step(-1)}
            >
              ↑ Prev
            </button>
            <button
              type="button"
              aria-label="Next match"
              disabled={results.length === 0}
              className="rounded-md px-2 py-1 hover:bg-black/5 dark:hover:bg-white/10"
              onClick={() => step(1)}
            >
              ↓ Next
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
