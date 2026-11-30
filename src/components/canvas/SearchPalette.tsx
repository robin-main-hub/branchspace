import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import { api, type BoardSearchHit } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import type { BoardDocument, BoardNode } from '../../lib/bindings';
import type { PageView } from '../../modules/vellote/types';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';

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

function localHits(
  document: BoardDocument | null,
  query: string,
  pageViews: Readonly<Record<string, PageView>>,
): BoardSearchHit[] {
  if (!document) return [];
  const needle = query.trim().toLocaleLowerCase();
  return document.nodes
    .filter((node) => !needle || labelFor(node, pageViews).toLocaleLowerCase().includes(needle))
    .map((node) => ({
      boardId: document.id,
      boardName: document.name,
      ...(document.folder ? { folder: document.folder } : {}),
      nodeId: node.id,
      nodeType: node.type,
      label: labelFor(node, pageViews),
      snippet: '',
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
  const [remote, setRemote] = useState<BoardSearchHit[]>([]);
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open || !query.trim()) {
      setRemote([]);
      return;
    }
    let cancelled = false;
    void api.boardSearch(query).then((hits) => {
      if (!cancelled) setRemote(hits);
    });
    return () => {
      cancelled = true;
    };
  }, [open, query, document?.revision]);

  const results = useMemo(() => {
    if (!query.trim()) return localHits(document, '', pageViews);
    const seen = new Set<string>();
    const merged: BoardSearchHit[] = [];
    for (const hit of [...localHits(document, query, pageViews), ...remote]) {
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

  if (!open) return null;

  const jump = (hit: BoardSearchHit | undefined) => {
    if (!hit) return;
    void (async () => {
      if (document?.id !== hit.boardId) await selectBoard(hit.boardId);
      focusNode(hit.nodeId);
    })();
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
            setActive((index) => Math.min(index + 1, Math.max(results.length - 1, 0)));
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActive((index) => Math.max(index - 1, 0));
          }
          if (event.key === 'Enter') {
            event.preventDefault();
            jump(results[active]);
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
        <ul className="max-h-80 overflow-auto py-1" role="listbox">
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
                  onClick={() => jump(hit)}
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
      </div>
    </div>
  );
}
