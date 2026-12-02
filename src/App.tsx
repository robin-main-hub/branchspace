import { useEffect } from 'react';
import { ApprovalStackBar } from './components/approvals/ApprovalStackBar';
import { BottomDock } from './components/canvas/BottomDock';
import { BranchCanvas } from './components/canvas/BranchCanvas';
import { CanvasSidebar } from './components/canvas/CanvasSidebar';
import { LinearView } from './components/canvas/LinearView';
import { MultiSelectBar } from './components/canvas/MultiSelectBar';
import { ReplayModal } from './components/canvas/ReplayModal';
import { ToastStack } from './components/ui/ToastStack';
import { SearchPalette } from './components/canvas/SearchPalette';
import { TopBar } from './components/canvas/TopBar';
import { RemixModal } from './components/share/RemixModal';
import { ShareModal } from './components/share/ShareModal';
import { RightDocumentDrawer } from './components/editor/RightDocumentDrawer';
import { SettingsModal } from './components/settings/SettingsModal';
import { api } from './lib/api';
import { unbindBoardShortcuts, useBoardStore } from './store/board-store';
import { useSettingsStore } from './store/settings-store';
import { useSyncStore } from './store/sync-store';
import { useModulesStore, reportModuleError } from './store/modules-store';
import { registerCommands } from './lib/commands/registry';
import { settingsTabForShortcut, settingsTabFromMenuPayload } from './lib/settings-shortcuts';
import { CommandPaletteOverlay } from './modules/vellote/CommandPaletteOverlay';
import { TableModal } from './components/ui/TableModal';
import { TypedTableView } from './modules/vellote/TypedTableView';

// Build-time Refero: "Notion sidebar pages command menu"; Linear
// 4a094449-e0ab-4893-8e58-c6239e7c228c and Fibery 00b4e002-eb55-481d-a356-81e1d6ba1d9c.
// Adopt grouped navigation and collapsible detail panels; reject imported palettes
// and extra inspector chrome. Translate into the existing --bs-* component grammar.

export function App() {
  useEffect(() => useModulesStore.getState().subscribeNativeEvents(), []);
  const modules = useModulesStore();
  const activeTable = modules.tables.find((table) => table.schema.id === modules.activeTableId);
  useEffect(() => {
    void useModulesStore.getState().load().catch(reportModuleError);
    const state = () => useModulesStore.getState();
    const dispose = registerCommands([
      { id: 'modules.page', title: '/새문서', category: 'vellote', keywords: ['ㅅㅁㅅ', 'page'], run: () => state().createPage().catch(reportModuleError) },
      { id: 'modules.table', title: '/새표', category: 'vellote', keywords: ['ㅅㅍ', 'table', '칸반'], run: () => state().createTable().catch(reportModuleError) },
    ]);
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if ((event.metaKey || event.ctrlKey) && event.code === 'KeyK') {
        // Never steal Cmd+K while a modal is open or focus sits inside a
        // dialog (settings, share/remix, recorder, command palette, ...).
        const boardState = useBoardStore.getState();
        const focusInDialog = event.target instanceof Element && event.target.closest('[role="dialog"]') !== null;
        if (
          boardState.settingsOpen || boardState.shareOpen || boardState.remixOpen || boardState.replayOpen ||
          state().openModal !== null || focusInDialog
        ) {
          return;
        }
        event.preventDefault(); event.stopImmediatePropagation();
        if (event.shiftKey) {
          useBoardStore.getState().setSearchOpen(false);
          state().setModal(state().openModal === 'commandPalette' ? null : 'commandPalette');
          return;
        }
        if (state().openModal === 'commandPalette') state().setModal(null);
        useBoardStore.getState().setSearchOpen(true);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.code === 'Backslash') {
        event.preventDefault(); state().cycleDrawerWidth();
        return;
      }
      const settingsTab = settingsTabForShortcut(event);
      if (settingsTab) {
        event.preventDefault();
        useBoardStore.getState().setSettingsOpen(true, settingsTab);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => { dispose(); window.removeEventListener('keydown', onKey, true); unbindBoardShortcuts(); };
  }, []);
  const loadInitial = useBoardStore((state) => state.loadInitial);
  const loadSettings = useSettingsStore((state) => state.load);
  const sidebarOpen = useBoardStore((state) => state.sidebarOpen);
  const viewMode = useBoardStore((state) => state.viewMode);
  const shareOpen = useBoardStore((state) => state.shareOpen);
  const remixOpen = useBoardStore((state) => state.remixOpen);
  const shareBoardId = useBoardStore((state) => state.document?.id);
  const hasDocument = useBoardStore((state) => state.document !== null);
  const loadSync = useSyncStore((state) => state.load);

  useEffect(() => {
    let alive = true;
    const unlisteners: Array<() => void> = [];
    void (async () => {
      // Register listeners first so one failing initial load cannot block them.
      const listenerResults = await Promise.allSettled([
        api.onApprovalsChanged(() => {
          void api.approvalsListPending().then((next) => {
            if (alive) useBoardStore.getState().setPendingApprovals(next);
          });
        }),
        api.listenQuickOpen(({ boardId: targetBoardId, nodeId }) => {
          void useBoardStore.getState().selectBoard(targetBoardId).then(() => {
            if (nodeId) useBoardStore.getState().focusNode(nodeId);
          });
        }),
        api.onSyncStatus((snapshot) => {
          if (alive) useSyncStore.getState().applyStatus(snapshot);
        }),
        api.onSyncRemoteUpdated(({ boardId }) => {
          void (async () => {
            await useSyncStore.getState().refreshRemote();
            const [boards, folders] = await Promise.all([api.boardList(), api.folderList()]);
            if (!alive) return;
            useBoardStore.setState({ boards, folders });
            const current = useBoardStore.getState().document;
            if (current?.id !== boardId) return;
            const fresh = await api.boardLoad(boardId);
            await useBoardStore.getState().syncFromBackendChanged({ boardId, revision: fresh.revision });
          })();
        }),
        api.onOpenSettings((payload) => {
          const tab = settingsTabFromMenuPayload(payload);
          if (tab) useBoardStore.getState().setSettingsOpen(true, tab);
        }),
      ]);
      for (const result of listenerResults) {
        if (result.status === 'rejected') {
          reportModuleError(result.reason);
          continue;
        }
        if (!alive) result.value();
        else unlisteners.push(result.value);
      }
      const loadResults = await Promise.allSettled([loadSettings(), loadInitial(), loadSync()]);
      if (!alive) return;
      for (const result of loadResults) {
        if (result.status === 'rejected') reportModuleError(result.reason);
      }
      const [pendingResult, turnsResult] = await Promise.allSettled([api.approvalsListPending(), api.turnsListActive()]);
      if (!alive) return;
      if (pendingResult.status === 'fulfilled') useBoardStore.getState().setPendingApprovals(pendingResult.value);
      else reportModuleError(pendingResult.reason);
      if (turnsResult.status === 'fulfilled') {
        const boardId = useBoardStore.getState().document?.id;
        for (const turn of turnsResult.value) {
          if (turn.boardId === boardId) useBoardStore.getState().setNodeStreaming(turn.nodeId, true);
        }
      } else {
        reportModuleError(turnsResult.reason);
      }
    })();
    return () => {
      alive = false;
      for (const stop of unlisteners) stop();
    };
  }, [loadInitial, loadSettings, loadSync]);

  return (
    <main className="bs-canvas flex h-screen overflow-hidden" aria-label="BranchSpace 캔버스">
      <div aria-hidden style={{ width: sidebarOpen ? 260 : 0, flex: 'none' }} />
      <div className="relative min-h-0 min-w-0 flex-1">
        {viewMode === 'linear' ? <LinearView /> : <BranchCanvas />}
      </div>
      <TopBar />
      <CanvasSidebar />
      <ApprovalStackBar />
      {viewMode === 'canvas' ? <BottomDock /> : null}
      {viewMode === 'canvas' ? <MultiSelectBar /> : null}
      <RightDocumentDrawer />
      <CommandPaletteOverlay
        open={modules.openModal === 'commandPalette'}
        onOpenChange={(open) => {
          if (open) modules.setModal('commandPalette');
          else if (useModulesStore.getState().openModal === 'commandPalette') modules.setModal(null);
        }}
      />
      <TableModal open={Boolean(activeTable)} onClose={() => useModulesStore.setState({ activeTableId: null })} title={activeTable?.schema.title ?? '표 · 칸반'} width={1100}>
        {activeTable ? <TypedTableView key={activeTable.schema.id} schema={activeTable.schema} rows={activeTable.rows} onSchemaChange={(schema) => void modules.saveTable(schema.id, schema).catch(reportModuleError)} onRowsChange={(rows) => void modules.saveTable(activeTable.schema.id, undefined, rows).catch(reportModuleError)} /> : null}
      </TableModal>
      <SearchPalette />
      <ReplayModal />
      <SettingsModal />
      {shareOpen && hasDocument ? <ShareModal key={shareBoardId} /> : null}
      {remixOpen ? <RemixModal /> : null}
      <ToastStack />
    </main>
  );
}
