import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, resetBrowserPreview } from '../../lib/api';
import {
  resetSyncStoreForTests,
  selectRemoteBoards,
  selectSyncedBoardIds,
  useSyncStore,
} from '../sync-store';

function unstablePasses(read: () => unknown): number {
  let snapshot = read();
  let count = 1;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = read();
    if (Object.is(next, snapshot)) return count;
    snapshot = next;
    count += 1;
  }
  return count;
}

describe('sync store', () => {
  beforeEach(() => {
    resetBrowserPreview();
    resetSyncStoreForTests();
  });

  it('updates config, toggles board sync, and keeps selector snapshots stable', async () => {
    await useSyncStore.getState().load();
    const loaded = useSyncStore.getState().config;
    expect(useSyncStore.getState().config).toBe(loaded);
    expect(selectSyncedBoardIds(useSyncStore.getState())).toBe(selectSyncedBoardIds(useSyncStore.getState()));

    await useSyncStore.getState().updateConfig({ deviceName: 'Studio Desk', mode: 'folder' });
    expect(useSyncStore.getState().config.deviceName).toBe('Studio Desk');
    expect(useSyncStore.getState().config.mode).toBe('folder');
    expect(useSyncStore.getState().config).toBe(useSyncStore.getState().config);

    const board = await api.boardCreate({ name: 'Field notes' });
    await useSyncStore.getState().enableBoard(board.id);
    expect(useSyncStore.getState().config.syncedBoardIds).toContain(board.id);
    const ids = selectSyncedBoardIds(useSyncStore.getState());
    expect(selectSyncedBoardIds(useSyncStore.getState())).toBe(ids);
    expect(unstablePasses(() => selectRemoteBoards(useSyncStore.getState()))).toBe(1);
    expect(unstablePasses(() => selectRemoteBoards(useSyncStore.getState()).filter((entry) => !entry.localPresent))).toBeGreaterThan(1);

    await useSyncStore.getState().disableBoard(board.id, true);
    expect(useSyncStore.getState().config.syncedBoardIds).not.toContain(board.id);
    expect(useSyncStore.getState().error).toBeNull();
  });

  it('commits config when the relay is offline and preserves it on the next update', async () => {
    const initial = await api.syncGetConfig();
    const relayUrl = 'http://127.0.0.1:47840';
    const syncedBoardIds = ['board_field'];
    await api.syncUpdateConfig({
      ...initial,
      mode: 'relay',
      relayUrl,
      syncedBoardIds,
      autoSync: true,
    });
    resetSyncStoreForTests();
    const listRemote = vi.spyOn(api, 'syncListRemote').mockRejectedValue(new Error('offline'));
    try {
      await useSyncStore.getState().load();
      const loaded = useSyncStore.getState();
      expect(loaded.loaded).toBe(true);
      expect(loaded.error).toBe('offline');
      expect(loaded.config.relayUrl).toBe(relayUrl);
      expect(loaded.config.syncedBoardIds).toEqual(syncedBoardIds);
      expect(loaded.status.mode).toBe('relay');

      await useSyncStore.getState().updateConfig({ autoSync: false });
      const next = useSyncStore.getState().config;
      expect(next.autoSync).toBe(false);
      expect(next.relayUrl).toBe(relayUrl);
      expect(next.syncedBoardIds).toEqual(syncedBoardIds);
      const persisted = await api.syncGetConfig();
      expect(persisted.relayUrl).toBe(relayUrl);
      expect(persisted.syncedBoardIds).toEqual(syncedBoardIds);
      expect(persisted.autoSync).toBe(false);
    } finally {
      listRemote.mockRestore();
    }
  });
});
