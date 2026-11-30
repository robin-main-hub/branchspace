import { create } from 'zustand';
import { api } from '../lib/api';
import type {
  LocalRelayStatus,
  RemoteBoardEntry,
  RemoteSyncList,
  SyncConfig,
  SyncStatusSnapshot,
} from '../lib/bindings';

export const EMPTY_REMOTE_BOARDS: RemoteBoardEntry[] = [];
export const EMPTY_STRINGS: string[] = [];
export const EMPTY_REMOTE_LIST: RemoteSyncList = {
  boards: EMPTY_REMOTE_BOARDS,
  folders: EMPTY_STRINGS,
};

const EMPTY_RELAY: LocalRelayStatus = { running: false, hasToken: false };

export const EMPTY_SYNC_STATUS: SyncStatusSnapshot = {
  state: 'off',
  mode: 'off',
  pendingUploads: 0,
  localRelay: EMPTY_RELAY,
};

const EMPTY_IDS: string[] = [];

export const INITIAL_SYNC_CONFIG: SyncConfig = {
  mode: 'off',
  deviceId: '',
  deviceName: 'This Mac',
  autoSync: true,
  hasRelayToken: false,
  hasFolderTarget: false,
  syncedBoardIds: EMPTY_IDS,
  syncedFolders: EMPTY_STRINGS,
  localRelayPort: 47840,
  localRelayLan: false,
};

type SyncPatch = Partial<Omit<SyncConfig, 'syncedBoardIds' | 'syncedFolders' | 'relayUrl' | 'folderDisplayName'>> & {
  relayUrl?: string;
  folderDisplayName?: string;
  syncedBoardIds?: string[];
  syncedFolders?: string[];
};

type SyncState = {
  config: SyncConfig;
  status: SyncStatusSnapshot;
  remote: RemoteSyncList;
  loaded: boolean;
  busy: boolean;
  error: string | null;
  load: () => Promise<boolean>;
  updateConfig: (patch: SyncPatch) => Promise<boolean>;
  setToken: (token: string) => Promise<boolean>;
  clearToken: () => Promise<boolean>;
  pickFolder: () => Promise<boolean>;
  startLocalRelay: (port?: number, allowLan?: boolean) => Promise<boolean>;
  stopLocalRelay: () => Promise<boolean>;
  testConnection: () => Promise<boolean>;
  refreshRemote: () => Promise<boolean>;
  enableBoard: (boardId: string) => Promise<boolean>;
  disableBoard: (boardId: string, removeRemote?: boolean) => Promise<boolean>;
  pushBoard: (boardId: string) => Promise<boolean>;
  pullBoard: (boardId: string) => Promise<boolean>;
  syncNow: () => Promise<boolean>;
  applyStatus: (snapshot: SyncStatusSnapshot) => void;
};

function failureMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : 'Sync failed';
}

function mergeConfig(current: SyncConfig, patch: SyncPatch): SyncConfig {
  const next: SyncConfig = {
    ...current,
    ...patch,
    syncedBoardIds: patch.syncedBoardIds ?? current.syncedBoardIds,
    syncedFolders: patch.syncedFolders ?? current.syncedFolders,
  };
  if ('relayUrl' in patch) {
    if (patch.relayUrl && patch.relayUrl.trim()) next.relayUrl = patch.relayUrl.trim();
    else delete next.relayUrl;
  }
  if ('folderDisplayName' in patch) {
    if (patch.folderDisplayName && patch.folderDisplayName.trim()) next.folderDisplayName = patch.folderDisplayName.trim();
    else delete next.folderDisplayName;
  }
  return next;
}

export const useSyncStore = create<SyncState>((set, get) => {
  async function guard(work: () => Promise<void>): Promise<boolean> {
    set({ busy: true, error: null });
    try {
      await work();
    } catch (error) {
      set({ busy: false, error: failureMessage(error) });
      return false;
    }
    set({ busy: false });
    return true;
  }

  async function adoptConfig(config: SyncConfig): Promise<void> {
    const status = await api.syncStatus();
    set({ config, status });
  }

  return {
    config: INITIAL_SYNC_CONFIG,
    status: EMPTY_SYNC_STATUS,
    remote: EMPTY_REMOTE_LIST,
    loaded: false,
    busy: false,
    error: null,
    load: () =>
      guard(async () => {
        const [config, status] = await Promise.all([api.syncGetConfig(), api.syncStatus()]);
        set({ config, status, loaded: true, error: null });
        if (config.mode === 'off') return;
        try {
          const remote = await api.syncListRemote();
          set({ remote });
        } catch (error) {
          set({ error: failureMessage(error) });
        }
      }),
    updateConfig: (patch) =>
      guard(async () => {
        if (!get().loaded) {
          await get().load();
          if (!get().loaded) return;
        }
        const config = await api.syncUpdateConfig(mergeConfig(get().config, patch));
        await adoptConfig(config);
      }),
    setToken: (token) =>
      guard(async () => {
        await api.syncSetToken(token);
        await adoptConfig(await api.syncGetConfig());
      }),
    clearToken: () =>
      guard(async () => {
        await api.syncClearToken();
        await adoptConfig(await api.syncGetConfig());
      }),
    pickFolder: () =>
      guard(async () => {
        const config = await api.syncPickFolder();
        if (config) await adoptConfig(config);
      }),
    startLocalRelay: (port, allowLan) =>
      guard(async () => {
        await api.syncStartLocalRelay(port, allowLan);
        await adoptConfig(await api.syncGetConfig());
      }),
    stopLocalRelay: () =>
      guard(async () => {
        await api.syncStopLocalRelay();
        await adoptConfig(await api.syncGetConfig());
      }),
    testConnection: () =>
      guard(async () => {
        const status = await api.syncTestConnection();
        set({ status });
      }),
    refreshRemote: () =>
      guard(async () => {
        set({ remote: await api.syncListRemote() });
      }),
    enableBoard: (boardId) =>
      guard(async () => {
        await api.syncBoardEnable(boardId);
        const [config, remote, status] = await Promise.all([api.syncGetConfig(), api.syncListRemote(), api.syncStatus()]);
        set({ config, remote, status });
      }),
    disableBoard: (boardId, removeRemote) =>
      guard(async () => {
        const config = await api.syncBoardDisable(boardId, removeRemote);
        const remote = await api.syncListRemote();
        set({ config, remote });
      }),
    pushBoard: (boardId) =>
      guard(async () => {
        await api.syncBoardPush(boardId);
        const [remote, status] = await Promise.all([api.syncListRemote(), api.syncStatus()]);
        set({ remote, status });
      }),
    pullBoard: (boardId) =>
      guard(async () => {
        await api.syncBoardPull(boardId);
        const [config, remote, status] = await Promise.all([api.syncGetConfig(), api.syncListRemote(), api.syncStatus()]);
        set({ config, remote, status });
      }),
    syncNow: () =>
      guard(async () => {
        await api.syncNow();
        const [remote, status] = await Promise.all([api.syncListRemote(), api.syncStatus()]);
        set({ remote, status });
      }),
    applyStatus: (snapshot) => set({ status: snapshot }),
  };
});

export function resetSyncStoreForTests(): void {
  useSyncStore.setState({
    config: INITIAL_SYNC_CONFIG,
    status: EMPTY_SYNC_STATUS,
    remote: EMPTY_REMOTE_LIST,
    loaded: false,
    busy: false,
    error: null,
  });
}

export function selectSyncedBoardIds(state: SyncState): string[] {
  return state.config.syncedBoardIds;
}

export function selectRemoteBoards(state: SyncState): RemoteBoardEntry[] {
  return state.remote.boards;
}
