import { useEffect, useMemo, useRef, useState } from 'react';
import { Cloud, CloudOff, Copy, Download, FolderPlus, Plus, Search, Trash2 } from 'lucide-react';
import { api, type BoardSummary } from '../../lib/api';
import type { RemoteBoardEntry } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useSyncStore } from '../../store/sync-store';
import { isImeConfirm } from '../../lib/ime';
import { useModulesStore, reportModuleError } from '../../store/modules-store';
import { statusColorTokens } from '../../modules/vellote/status/status-colors';

const icon = { strokeWidth: 1.75, size: 15 } as const;

export function CanvasSidebar() {
  const modules = useModulesStore();
  const open = useBoardStore((state) => state.sidebarOpen);
  const boards = useBoardStore((state) => state.boards);
  const folders = useBoardStore((state) => state.folders);
  const activeId = useBoardStore((state) => state.document?.id ?? null);
  const selectBoard = useBoardStore((state) => state.selectBoard);
  const createBoard = useBoardStore((state) => state.createBoard);
  const createFolder = useBoardStore((state) => state.createFolder);
  const renameBoard = useBoardStore((state) => state.renameBoard);
  const renameFolder = useBoardStore((state) => state.renameFolder);
  const duplicateBoard = useBoardStore((state) => state.duplicateBoard);
  const deleteBoard = useBoardStore((state) => state.deleteBoard);
  const deleteFolder = useBoardStore((state) => state.deleteFolder);
  const setRemixOpen = useBoardStore((state) => state.setRemixOpen);
  const syncMode = useSyncStore((state) => state.config.mode);
  const syncedBoardIds = useSyncStore((state) => state.config.syncedBoardIds);
  const syncedFolders = useSyncStore((state) => state.config.syncedFolders);
  const remoteBoards = useSyncStore((state) => state.remote.boards);
  const enableBoard = useSyncStore((state) => state.enableBoard);
  const disableBoard = useSyncStore((state) => state.disableBoard);
  const pullBoard = useSyncStore((state) => state.pullBoard);
  const updateConfig = useSyncStore((state) => state.updateConfig);
  const syncNow = useSyncStore((state) => state.syncNow);
  const pushToast = useBoardStore((state) => state.pushToast);
  const newBoardLock = useRef(false);
  const pullLock = useRef(false);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [draftFolder, setDraftFolder] = useState<string | null>(null);
  const draftFolderRef = useRef<string | null>(null);
  const folderLock = useRef(false);
  const folderRenameLock = useRef(false);
  const [editing, setEditing] = useState<{ kind: 'board' | 'folder'; id: string; value: string } | null>(null);
  const [confirmDeleteBoardId, setConfirmDeleteBoardId] = useState<string | null>(null);
  const [confirmDeleteFolder, setConfirmDeleteFolder] = useState<string | null>(null);

  const commitFolder = () => {
    if (folderLock.current) return;
    const current = draftFolderRef.current;
    if (current === null) return;
    folderLock.current = true;
    draftFolderRef.current = null;
    setDraftFolder(null);
    const name = current.trim();
    if (!name) {
      folderLock.current = false;
      return;
    }
    void createFolder(name).finally(() => {
      folderLock.current = false;
    });
  };

  const cancelFolder = () => {
    draftFolderRef.current = null;
    setDraftFolder(null);
  };

  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return boards.filter((board) => !needle || board.name.toLocaleLowerCase().includes(needle));
  }, [boards, query]);

  const unfiled = visible.filter((board) => !board.folder);
  const remoteOnly = useMemo(() => remoteBoards.filter((entry) => !entry.localPresent), [remoteBoards]);
  const syncEnabled = syncMode !== 'off';
  const requestRemoveBoard = (boardId: string): void => {
    setConfirmDeleteFolder(null);
    setConfirmDeleteBoardId(boardId);
  };
  const removeBoard = (boardId: string): void => {
    setConfirmDeleteBoardId(null);
    setError('');
    void deleteBoard(boardId).catch((deleteError: unknown) => {
      setError(deleteError instanceof Error ? deleteError.message : '보드를 삭제하지 못했습니다');
    });
  };
  const requestRemoveFolder = (folder: string): void => {
    setConfirmDeleteBoardId(null);
    setConfirmDeleteFolder(folder);
  };
  const removeFolder = (folder: string): void => {
    setConfirmDeleteFolder(null);
    setError('');
    void deleteFolder(folder).catch((deleteError: unknown) => {
      setError(deleteError instanceof Error ? deleteError.message : '폴더를 삭제하지 못했습니다');
    });
  };

  async function pullRemote(entry: RemoteBoardEntry): Promise<void> {
    if (pullLock.current) return;
    pullLock.current = true;
    try {
      await pullBoard(entry.id);
      const syncError = useSyncStore.getState().error;
      if (syncError) throw new Error(syncError);
      const nextBoards = await api.boardList();
      useBoardStore.setState({ boards: nextBoards });
      await selectBoard(entry.id);
    } catch (pullError: unknown) {
      pushToast(pullError instanceof Error ? pullError.message : '보드를 가져오지 못했습니다', 'error');
    } finally {
      pullLock.current = false;
    }
  }

  function toggleFolder(folder: string): void {
    const next = syncedFolders.includes(folder)
      ? syncedFolders.filter((item) => item !== folder)
      : [...syncedFolders, folder];
    void updateConfig({ syncedFolders: next }).then(() => {
      if (!useSyncStore.getState().error) void syncNow();
    });
  }

  if (!open) return null;

  return (
    <aside
      className="fixed bottom-0 left-0 top-0 z-20 flex w-[260px] flex-col"
      style={{
        background: 'var(--bs-card)',
        borderRight: '1px solid var(--bs-border)',
        color: 'var(--bs-ink)',
      }}
      aria-label="보드 목록"
    >
      <div className="p-3">
        <label className="flex items-center gap-2 rounded-xl px-2 py-1.5" style={{ background: 'var(--bs-well)' }}>
          <Search {...icon} color="var(--bs-muted)" />
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="보드 검색"
            aria-label="보드 검색"
            className="w-full bg-transparent outline-none"
            style={{ color: 'var(--bs-ink)' }}
          />
        </label>
        <div className="mt-2 flex gap-2">
          <button
            type="button"
            className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2 py-1.5"
            style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
            onClick={() => {
              if (newBoardLock.current) return;
              newBoardLock.current = true;
              void createBoard().finally(() => {
                newBoardLock.current = false;
              });
            }}
          >
            <Plus {...icon} />
            새 보드
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-lg px-2 py-1.5"
            style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
            aria-expanded={draftFolder !== null}
            onMouseDown={(event) => {
              if (draftFolder !== null) event.preventDefault();
            }}
            onClick={() => {
              if (draftFolder !== null) {
                cancelFolder();
                return;
              }
              draftFolderRef.current = '';
              setDraftFolder('');
            }}
          >
            <FolderPlus {...icon} />
            새 폴더
          </button>
        </div>
        <button
          type="button"
          className="mt-2 inline-flex w-full items-center justify-center gap-1 rounded-lg px-2 py-1.5"
          style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
          onClick={() => setRemixOpen(true)}
        >
          <Download {...icon} />
          가져오기 · 복제
        </button>
      </div>
      {error ? (
        <div className="mx-3 mb-2 rounded-lg px-2 py-1.5 text-xs" style={{ background: 'var(--bs-well)', color: '#DC2626' }} role="alert">
          {error}
        </div>
      ) : null}
      <div className="flex-1 overflow-auto px-2 pb-4">
        {draftFolder !== null ? (
          <form
            className="mb-2 px-2"
            onSubmit={(event) => {
              event.preventDefault();
              commitFolder();
            }}
          >
            <input
              autoFocus
              aria-label="새 폴더 이름"
              value={draftFolder}
              onChange={(event) => {
                draftFolderRef.current = event.target.value;
                setDraftFolder(event.target.value);
              }}
              onBlur={commitFolder}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !isImeConfirm(event)) {
                  event.preventDefault();
                  commitFolder();
                  return;
                }
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                cancelFolder();
              }}
              className="w-full rounded-lg bg-transparent px-2 py-1 outline-none"
              style={{ border: '1px solid var(--bs-border)' }}
            />
          </form>
        ) : null}
        {folders.map((folder) => (
          <section key={folder} className="mb-3">
            <div className="flex items-center gap-1 px-2 py-1">
              {editing?.kind === 'folder' && editing.id === folder ? (
                <input
                  aria-label={`${folder} 폴더 이름 변경`}
                  value={editing.value}
                  autoFocus
                  onChange={(event) => setEditing({ kind: 'folder', id: folder, value: event.target.value })}
                  onBlur={() => {
                    if (folderRenameLock.current) return;
                    const next = editing.value.trim();
                    if (next && next !== folder) {
                      void renameFolder(folder, next).catch((renameError: unknown) => {
                        pushToast(renameError instanceof Error ? renameError.message : '폴더 이름을 변경하지 못했습니다', 'error');
                      });
                    }
                    setEditing(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !isImeConfirm(event)) event.currentTarget.blur();
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      folderRenameLock.current = true;
                      setEditing(null);
                    }
                  }}
                  className="w-full bg-transparent outline-none"
                />
              ) : (
                <button type="button" className="truncate text-left" style={{ color: 'var(--bs-muted)', fontSize: 12 }} onDoubleClick={() => { folderRenameLock.current = false; setEditing({ kind: 'folder', id: folder, value: folder }); }}>
                  {folder}
                </button>
              )}
              {confirmDeleteFolder === folder ? (
                <span className="ml-auto flex items-center gap-1" style={{ fontSize: 11, color: 'var(--bs-secondary)' }}>
                  삭제할까요?
                  <button type="button" className="rounded px-1.5 py-0.5" style={{ border: '1px solid var(--bs-border)' }} onClick={() => setConfirmDeleteFolder(null)}>취소</button>
                  <button type="button" className="rounded px-1.5 py-0.5" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => removeFolder(folder)}>삭제</button>
                </span>
              ) : (
                <>
                  {syncEnabled ? (
                    <button
                      type="button"
                      aria-label={syncedFolders.includes(folder) ? `${folder} 폴더 동기화 해제` : `${folder} 폴더 동기화`}
                      title={syncedFolders.includes(folder) ? '폴더 동기화 해제' : '폴더 동기화'}
                      className="ml-auto"
                      style={{ color: syncedFolders.includes(folder) ? 'var(--bs-accent-hex)' : 'var(--bs-muted)' }}
                      onClick={() => toggleFolder(folder)}
                    >
                      {syncedFolders.includes(folder) ? <Cloud {...icon} /> : <CloudOff {...icon} />}
                    </button>
                  ) : null}
                  <button type="button" aria-label={`${folder} 폴더 삭제`} className={syncEnabled ? '' : 'ml-auto'} style={{ color: 'var(--bs-muted)' }} onClick={() => requestRemoveFolder(folder)}>
                    <Trash2 {...icon} />
                  </button>
                </>
              )}
            </div>
            {visible.filter((board) => board.folder === folder).map((board) => (
              <BoardRow
                key={board.id}
                board={board}
                active={board.id === activeId}
                synced={syncedBoardIds.includes(board.id) || (board.folder ? syncedFolders.includes(board.folder) : false)}
                explicit={syncedBoardIds.includes(board.id)}
                syncEnabled={syncEnabled}
                editing={editing?.kind === 'board' && editing.id === board.id ? editing.value : null}
                onEdit={(value) => setEditing({ kind: 'board', id: board.id, value })}
                onCommit={(value) => {
                  if (value.trim() && value.trim() !== board.name) void renameBoard(board.id, value.trim());
                  setEditing(null);
                }}
                onCancel={() => setEditing(null)}
                onOpen={() => void selectBoard(board.id)}
                onDuplicate={() => void duplicateBoard(board.id)}
                onDelete={() => requestRemoveBoard(board.id)}
                confirmingDelete={confirmDeleteBoardId === board.id}
                onConfirmDelete={() => removeBoard(board.id)}
                onCancelDelete={() => setConfirmDeleteBoardId(null)}
                onToggleSync={() => {
                  if (syncedBoardIds.includes(board.id)) void disableBoard(board.id);
                  else void enableBoard(board.id);
                }}
              />
            ))}
          </section>
        ))}
        {unfiled.length > 0 ? (
          <section>
            <div className="px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              미분류
            </div>
            {unfiled.map((board) => (
              <BoardRow
                key={board.id}
                board={board}
                active={board.id === activeId}
                synced={syncedBoardIds.includes(board.id)}
                explicit={syncedBoardIds.includes(board.id)}
                syncEnabled={syncEnabled}
                editing={editing?.kind === 'board' && editing.id === board.id ? editing.value : null}
                onEdit={(value) => setEditing({ kind: 'board', id: board.id, value })}
                onCommit={(value) => {
                  if (value.trim() && value.trim() !== board.name) void renameBoard(board.id, value.trim());
                  setEditing(null);
                }}
                onCancel={() => setEditing(null)}
                onOpen={() => void selectBoard(board.id)}
                onDuplicate={() => void duplicateBoard(board.id)}
                onDelete={() => requestRemoveBoard(board.id)}
                confirmingDelete={confirmDeleteBoardId === board.id}
                onConfirmDelete={() => removeBoard(board.id)}
                onCancelDelete={() => setConfirmDeleteBoardId(null)}
                onToggleSync={() => {
                  if (syncedBoardIds.includes(board.id)) void disableBoard(board.id);
                  else void enableBoard(board.id);
                }}
              />
            ))}
          </section>
        ) : null}
        <section className="mt-3" aria-label="문서">
          <div className="flex items-center justify-between px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}><span>문서</span><button type="button" aria-label="새 문서" onClick={() => void modules.createPage().catch(reportModuleError)}>+ 새 문서</button></div>
          {modules.pages.map((page) => {
            const status = modules.statusCatalog.statuses.find((entry) => entry.id === page.statusId);
            return <div key={page.pageId} className="bs-page-row flex items-center gap-1 rounded-lg px-2 py-1" draggable
              onDragStart={(event) => { event.dataTransfer.setData('application/x-branchspace-page-id', page.pageId); event.dataTransfer.effectAllowed = 'copy'; }}
              style={{ background: modules.activePageId === page.pageId ? 'var(--bs-well)' : 'transparent' }}>
              {status ? <span title={status.name} aria-label={status.name} style={{ width: 7, height: 7, flexShrink: 0, borderRadius: '50%', background: statusColorTokens(status.color).dot }} /> : null}
              <button type="button" className="min-w-0 flex-1 truncate py-0.5 text-left" onClick={() => void modules.openPage(page.pageId).catch(reportModuleError)}>{page.title}</button>
              {page.taskTotal > 0 ? <span className="text-xs" style={{ color: 'var(--bs-muted)', fontVariantNumeric: 'tabular-nums' }}>{page.taskDone}/{page.taskTotal}</span> : null}
              <button type="button" className="bs-page-place rounded p-1" aria-label="캔버스에 배치" title="캔버스에 배치" onClick={() => void useBoardStore.getState().placePage(page.pageId).catch(reportModuleError)}><Plus size={14} /></button>
            </div>;
          })}
        </section>
        <section className="mt-3" aria-label="표 · 칸반">
          <div className="flex items-center justify-between px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}><span>표 · 칸반</span><button type="button" aria-label="새 표" onClick={() => void modules.createTable().catch(reportModuleError)}>+ 새 표</button></div>
          {modules.tables.map((table) => <button type="button" key={table.schema.id} className="block w-full truncate rounded-lg px-2 py-1.5 text-left" onClick={() => useModulesStore.setState({ activeTableId: table.schema.id })}>{table.schema.title}</button>)}
        </section>
        {syncEnabled && remoteOnly.length > 0 ? (
          <section className="mt-3">
            <div className="px-2 py-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
              원격 보드
            </div>
            {remoteOnly.map((entry) => (
              <div key={entry.id} className="flex items-center gap-1 rounded-lg px-2 py-1.5">
                <Cloud {...icon} color="var(--bs-accent-hex)" />
                <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                <button
                  type="button"
                  className="rounded-lg px-2 py-0.5"
                  style={{ border: '1px solid var(--bs-border)', color: 'var(--bs-secondary)' }}
                  onClick={() => void pullRemote(entry)}
                >
                  가져오기
                </button>
              </div>
            ))}
          </section>
        ) : null}
      </div>
    </aside>
  );
}

function BoardRow({
  board,
  active,
  synced,
  explicit,
  syncEnabled,
  editing,
  onEdit,
  onCommit,
  onCancel,
  onOpen,
  onDuplicate,
  onDelete,
  confirmingDelete,
  onConfirmDelete,
  onCancelDelete,
  onToggleSync,
}: {
  board: BoardSummary;
  active: boolean;
  synced: boolean;
  explicit: boolean;
  syncEnabled: boolean;
  editing: string | null;
  onEdit: (value: string) => void;
  onCommit: (value: string) => void;
  onCancel: () => void;
  onOpen: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  confirmingDelete: boolean;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
  onToggleSync: () => void;
}) {
  const renameLock = useRef(false);

  useEffect(() => {
    if (editing !== null) renameLock.current = false;
  }, [editing]);

  return (
    <div
      className="group flex items-center gap-1 rounded-lg px-2 py-1.5"
      style={{ background: active ? 'var(--bs-well)' : 'transparent' }}
    >
      {editing !== null ? (
        <input
          aria-label={`${board.name} 이름 변경`}
          autoFocus
          value={editing}
          onChange={(event) => onEdit(event.target.value)}
          onBlur={() => {
            if (!renameLock.current) onCommit(editing);
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !isImeConfirm(event)) event.currentTarget.blur();
            if (event.key === 'Escape') {
              event.preventDefault();
              renameLock.current = true;
              onCancel();
            }
          }}
          className="w-full bg-transparent outline-none"
        />
      ) : (
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1 truncate text-left" onClick={onOpen} onDoubleClick={() => onEdit(board.name)}>
          {synced ? <Cloud {...icon} color="var(--bs-accent-hex)" aria-label="동기화됨" /> : null}
          <span className="truncate">{board.name}</span>
        </button>
      )}
      {confirmingDelete ? (
        <span className="ml-auto flex items-center gap-1" style={{ fontSize: 11, color: 'var(--bs-secondary)' }}>
          삭제할까요?
          <button type="button" className="rounded px-1.5 py-0.5" style={{ border: '1px solid var(--bs-border)' }} onClick={onCancelDelete}>취소</button>
          <button type="button" className="rounded px-1.5 py-0.5" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={onConfirmDelete}>삭제</button>
        </span>
      ) : (
        <>
          {syncEnabled ? (
            <button
              type="button"
              aria-label={explicit ? `${board.name} 동기화 해제` : `${board.name} 동기화`}
              title={explicit ? '보드 동기화 해제' : '보드 동기화'}
              className="opacity-0 group-hover:opacity-100"
              style={{ color: explicit ? 'var(--bs-accent-hex)' : 'var(--bs-muted)' }}
              onClick={onToggleSync}
            >
              {explicit ? <Cloud {...icon} /> : <CloudOff {...icon} />}
            </button>
          ) : null}
          <button type="button" aria-label={`${board.name} 복제`} className="opacity-0 group-hover:opacity-100" style={{ color: 'var(--bs-muted)' }} onClick={onDuplicate}>
            <Copy {...icon} />
          </button>
          <button type="button" aria-label={`${board.name} 삭제`} className="opacity-0 group-hover:opacity-100" style={{ color: 'var(--bs-muted)' }} onClick={onDelete}>
            <Trash2 {...icon} />
          </button>
        </>
      )}
    </div>
  );
}
