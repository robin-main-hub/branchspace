import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Cloud, History, PanelLeft, PanelRight, Redo2, Settings, Share2, Undo2 } from 'lucide-react';
import type { SyncConnectionState } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useSyncStore } from '../../store/sync-store';
import { isImeConfirm } from '../../lib/ime';
import { useModulesStore } from '../../store/modules-store';
import { useCanvasFilterStore } from '../../modules/vellote/canvas/filter-store';

const icon = { strokeWidth: 1.75, size: 16 } as const;
const modifier = navigator.platform.toLowerCase().includes('win') ? 'Ctrl' : '⌘';

export function TopBar() {
  const showRelevanceOverlay = useCanvasFilterStore((state) => state.showRelevanceOverlay);
  const toggleRelevanceOverlay = useCanvasFilterStore((state) => state.toggleRelevanceOverlay);
  const sidebarOpen = useBoardStore((state) => state.sidebarOpen);
  const setSidebarOpen = useBoardStore((state) => state.setSidebarOpen);
  const document = useBoardStore((state) => state.document);
  const viewMode = useBoardStore((state) => state.viewMode);
  const setViewMode = useBoardStore((state) => state.setViewMode);
  const undoStack = useBoardStore((state) => state.undoStack);
  const redoStack = useBoardStore((state) => state.redoStack);
  const undo = useBoardStore((state) => state.undo);
  const redo = useBoardStore((state) => state.redo);
  const setReplayOpen = useBoardStore((state) => state.setReplayOpen);
  const replayOpen = useBoardStore((state) => state.replayOpen);
  const shareOpen = useBoardStore((state) => state.shareOpen);
  const setShareOpen = useBoardStore((state) => state.setShareOpen);
  const syncMode = useSyncStore((state) => state.config.mode);
  const syncState = useSyncStore((state) => state.status.state);
  const settingsOpen = useBoardStore((state) => state.settingsOpen);
  const setSettingsOpen = useBoardStore((state) => state.setSettingsOpen);
  const activeNoteId = useBoardStore((state) => state.activeNoteId);
  const setActiveNoteId = useBoardStore((state) => state.setActiveNoteId);
  const renameBoard = useBoardStore((state) => state.renameBoard);
  const moveBoard = useBoardStore((state) => state.moveBoard);

  const [folder, setFolder] = useState(document?.folder ?? '');
  const [name, setName] = useState(document?.name ?? '');
  const folderRef = useRef(document?.folder ?? '');
  const nameRef = useRef(document?.name ?? '');
  const documentId = document?.id;
  const prevDocIdRef = useRef<string | undefined>(undefined);
  const editQueue = useRef<Promise<void>>(Promise.resolve());
  const inFlight = useRef(0);

  useEffect(() => {
    const docChanged = prevDocIdRef.current !== documentId;
    prevDocIdRef.current = documentId;
    if (!docChanged && inFlight.current > 0) return;
    const nextFolder = document?.folder ?? '';
    const nextName = document?.name ?? '';
    folderRef.current = nextFolder;
    nameRef.current = nextName;
    setFolder(nextFolder);
    setName(nextName);
  }, [documentId, document?.folder, document?.name]);

  async function commitTitle(scope: 'folder' | 'name' | 'all'): Promise<void> {
    const current = useBoardStore.getState().document;
    if (!current) return;
    const targetId = current.id;
    const nextFolder = folderRef.current.trim();
    const nextName = nameRef.current.trim();
    inFlight.current += 1;
    const run = editQueue.current.catch(() => undefined).then(async () => {
      try {
        const live = useBoardStore.getState().document;
        const folderChanged = live?.id === targetId && nextFolder !== (live.folder ?? '');
        if (live?.id === targetId && (scope === 'all' || scope === 'folder') && folderChanged) {
          await moveBoard(targetId, nextFolder.length > 0 ? nextFolder : null);
        }
        const latest = useBoardStore.getState().document;
        if (latest?.id !== targetId) return;
        if ((scope === 'all' || scope === 'name') && nextName.length > 0 && nextName !== latest.name) {
          await renameBoard(targetId, nextName);
        }
      } finally {
        inFlight.current -= 1;
        if (inFlight.current === 0) {
          const live = useBoardStore.getState().document;
          if (live?.id === targetId) {
            const nextFolder = live.folder ?? '';
            const nextName = live.name;
            folderRef.current = nextFolder;
            nameRef.current = nextName;
            setFolder(nextFolder);
            setName(nextName);
          }
        }
      }
    });
    editQueue.current = run.then(
      () => undefined,
      () => undefined,
    );
    await run;
  }

  function blurLeavesForm(event: { relatedTarget: EventTarget | null; currentTarget: HTMLInputElement }): boolean {
    const next = event.relatedTarget;
    if (!(next instanceof Node)) return true;
    return event.currentTarget.form?.contains(next) !== true;
  }

  function commitOnEnter(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || isImeConfirm(event)) return;
    event.preventDefault();
    void commitTitle('all').catch(() => undefined);
  }

  function commitOnBlur(event: { relatedTarget: EventTarget | null; currentTarget: HTMLInputElement }): void {
    if (!document || !blurLeavesForm(event)) return;
    const folderDirty = folderRef.current.trim() !== (document.folder ?? '');
    const trimmedName = nameRef.current.trim();
    const nameDirty = trimmedName.length > 0 && trimmedName !== document.name;
    if (!folderDirty && !nameDirty) return;
    void commitTitle('all').catch(() => undefined);
  }

  const noteOpen = activeNoteId !== null;
  const noteExists = Boolean(document?.nodes.some((node) => node.type === 'note'));

  return (
    <header
      className="pointer-events-none fixed inset-x-0 top-0 z-30 flex h-12 items-center justify-between px-3.5"
      style={{
        left: sidebarOpen ? 260 : 0,
        color: 'var(--bs-ink)',
        fontSize: 'var(--bs-ui-size)',
      }}
    >
      <div className="pointer-events-auto flex min-w-0 items-center gap-1.5">
        {document?.nodes.some((node) => node.data.kind === 'page') ? <button type="button" className="bs-btn-subtle shrink-0 rounded-lg px-2 py-1 text-xs" aria-pressed={showRelevanceOverlay} onClick={toggleRelevanceOverlay}>관련선</button> : null}
        <button type="button" className="bs-btn-subtle shrink-0 rounded-lg px-2 py-1" style={{ color: 'var(--bs-secondary)', fontSize: 12 }} onClick={() => useModulesStore.getState().setModal('commandPalette')}>⌘⇧K 작업대</button>
        <button
          type="button"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
          style={{ color: 'var(--bs-secondary)' }}
          aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
          aria-pressed={sidebarOpen}
          title={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
          onClick={() => setSidebarOpen(!sidebarOpen)}
        >
          <PanelLeft {...icon} />
        </button>

        <form
          className="flex min-w-0 items-center gap-1 rounded-xl px-2 py-1 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
          onSubmit={(event) => {
            event.preventDefault();
            if (!document) return;
            void commitTitle('all').catch(() => undefined);
          }}
        >
          <input
            aria-label="Folder"
            value={folder}
            disabled={!document}
            onChange={(event) => {
              folderRef.current = event.target.value;
              setFolder(event.target.value);
            }}
            onKeyDown={commitOnEnter}
            onBlur={commitOnBlur}
            placeholder="Studio"
            className="w-20 min-w-0 truncate bg-transparent text-right font-normal outline-none"
            style={{ color: 'var(--bs-muted)' }}
          />
          <span style={{ color: 'var(--bs-muted)' }} aria-hidden>
            /
          </span>
          <input
            aria-label="Board name"
            value={name}
            disabled={!document}
            onChange={(event) => {
              nameRef.current = event.target.value;
              setName(event.target.value);
            }}
            onKeyDown={commitOnEnter}
            onBlur={commitOnBlur}
            className="w-44 min-w-0 truncate bg-transparent font-medium outline-none"
            style={{ color: 'var(--bs-ink)' }}
          />
          <button type="submit" className="sr-only" tabIndex={-1} aria-hidden="true">
            Save
          </button>
        </form>
      </div>

      <div className="pointer-events-auto flex items-center gap-1">
        {syncMode !== 'off' ? <SyncPill state={syncState} /> : null}
        <div
          className="flex h-6 items-center rounded-full p-0.5"
          style={{ background: 'var(--bs-well)' }}
          role="group"
          aria-label="View mode"
        >
          {(['canvas', 'linear'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              aria-pressed={viewMode === mode}
              className="rounded-full px-2 text-xs capitalize transition-colors"
              style={{
                background: viewMode === mode ? 'var(--bs-card)' : 'transparent',
                color: viewMode === mode ? 'var(--bs-ink)' : 'var(--bs-muted)',
              }}
              onClick={() => void setViewMode(mode)}
            >
              {mode}
            </button>
          ))}
        </div>

        <button type="button" aria-label="Undo" title={`Undo (${modifier}+Z)`} disabled={undoStack.length === 0} className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10" style={{ color: 'var(--bs-secondary)' }} onClick={() => void undo()}>
          <Undo2 {...icon} />
        </button>
        <button type="button" aria-label="Redo" title={`Redo (Shift+${modifier}+Z)`} disabled={redoStack.length === 0} className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10" style={{ color: 'var(--bs-secondary)' }} onClick={() => void redo()}>
          <Redo2 {...icon} />
        </button>
        <button
          type="button"
          aria-label="Replay history"
          aria-pressed={replayOpen}
          title="Replay history"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
          style={{ color: replayOpen ? 'var(--bs-accent-hex)' : 'var(--bs-secondary)' }}
          onClick={() => setReplayOpen(!replayOpen)}
        >
          <History {...icon} />
        </button>
        <button
          type="button"
          aria-label="Share"
          aria-pressed={shareOpen}
          title="Share"
          disabled={!document}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10"
          style={{ color: shareOpen ? 'var(--bs-accent-hex)' : 'var(--bs-secondary)' }}
          onClick={() => setShareOpen(!shareOpen)}
        >
          <Share2 {...icon} />
        </button>
        <button
          type="button"
          aria-label="Settings"
          aria-pressed={settingsOpen}
          title="Settings"
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 dark:hover:bg-white/10"
          style={{ color: settingsOpen ? 'var(--bs-ink)' : 'var(--bs-secondary)' }}
          onClick={() => setSettingsOpen(!settingsOpen)}
        >
          <Settings {...icon} />
        </button>
        <button
          type="button"
          aria-label={noteOpen ? 'Close note drawer' : 'Open note drawer'}
          aria-pressed={noteOpen}
          title={noteOpen ? 'Close note editor' : 'Create a note first'}
          disabled={!noteExists}
          className="inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-black/5 disabled:opacity-35 dark:hover:bg-white/10"
          style={{ color: noteOpen ? 'var(--bs-accent-hex)' : 'var(--bs-secondary)' }}
          onClick={() => { if (noteOpen) window.dispatchEvent(new Event('branchspace:close-document')); else setActiveNoteId(activeNoteTarget(document)); }}
        >
          <PanelRight {...icon} />
        </button>
      </div>
    </header>
  );
}

const SYNC_LABEL: Record<SyncConnectionState, string> = {
  off: 'Off',
  idle: 'Idle',
  syncing: 'Syncing',
  live: 'Live',
  conflict: 'Conflict',
  offline: 'Offline',
  error: 'Error',
};

function SyncPill({ state }: { state: SyncConnectionState }) {
  const setSettingsOpen = useBoardStore((state) => state.setSettingsOpen);
  const syncNow = useSyncStore((state) => state.syncNow);
  const tone = state === 'live' ? '#16A34A' : state === 'syncing' ? 'var(--bs-accent-hex)' : state === 'error' || state === 'conflict' ? '#DC2626' : 'var(--bs-muted)';
  return (
    <button
      type="button"
      className="inline-flex h-7 items-center gap-1.5 rounded-full px-2 transition-colors hover:bg-black/5 dark:hover:bg-white/10"
      style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
      aria-label={`Sync status ${SYNC_LABEL[state]}`}
      onClick={() => {
        if (state === 'offline' || state === 'error' || state === 'conflict') setSettingsOpen(true, 'syncShare');
        else void syncNow();
      }}
    >
      <Cloud strokeWidth={1.75} size={14} color={tone} />
      <span className="h-1.5 w-1.5 rounded-full" style={{ background: tone }} aria-hidden />
      {SYNC_LABEL[state]}
    </button>
  );
}

function activeNoteTarget(document: { nodes: Array<{ id: string; type: string }> } | null): string | null {
  return document?.nodes.find((node) => node.type === 'note')?.id ?? null;
}
