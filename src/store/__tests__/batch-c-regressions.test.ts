import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, defaultAppConfig, resetBrowserPreview } from '../../lib/api';
import { modulesApi } from '../../lib/modules-api';
import { useModulesStore } from '../modules-store';
import { useSettingsStore } from '../settings-store';
import { resetSyncStoreForTests, useSyncStore } from '../sync-store';

beforeEach(() => {
  resetBrowserPreview();
  resetSyncStoreForTests();
  useSettingsStore.setState({ config: defaultAppConfig(), modelGroups: [], loaded: false });
  useModulesStore.setState({ pages: [], pageViews: {}, pagesLoaded: false, loadError: null });
});

describe('modules store allSettled loads', () => {
  it('keeps the page list when one page view is corrupt', async () => {
    const kept = await modulesApi.createPage('Kept', 'hello');
    const broken = await modulesApi.createPage('Broken', 'boom');
    const original = modulesApi.getPage.bind(modulesApi);
    const spy = vi.spyOn(modulesApi, 'getPage').mockImplementation((pageId: string) => {
      if (pageId === broken.pageId) return Promise.reject(new Error('corrupt page'));
      return original(pageId);
    });
    try {
      await expect(useModulesStore.getState().load()).rejects.toThrow('corrupt page');
    } finally {
      spy.mockRestore();
    }
    const state = useModulesStore.getState();
    expect(state.pages.map((page) => page.pageId).sort()).toEqual([kept.pageId, broken.pageId].sort());
    expect(state.pageViews[kept.pageId]?.title).toBe('Kept');
    expect(state.pageViews[broken.pageId]).toBeUndefined();
    expect(state.pagesLoaded).toBe(true);
    expect(state.loadError).toContain('corrupt page');
  });

  it('refreshPages merges surviving views instead of wiping the list', async () => {
    const kept = await modulesApi.createPage('Kept 2', 'hello');
    const broken = await modulesApi.createPage('Broken 2', 'boom');
    const original = modulesApi.getPage.bind(modulesApi);
    const spy = vi.spyOn(modulesApi, 'getPage').mockImplementation((pageId: string) => {
      if (pageId === broken.pageId) return Promise.reject(new Error('bad view'));
      return original(pageId);
    });
    try {
      await expect(useModulesStore.getState().refreshPages()).rejects.toThrow('bad view');
    } finally {
      spy.mockRestore();
    }
    const state = useModulesStore.getState();
    expect(state.pages.map((page) => page.pageId)).toContain(kept.pageId);
    expect(state.pageViews[kept.pageId]?.title).toBe('Kept 2');
  });
});

describe('settings store serial config queue', () => {
  it('applies concurrent updateConfig calls one at a time in order', async () => {
    let active = 0;
    let maxActive = 0;
    const seen: string[] = [];
    const spy = vi.spyOn(api, 'configUpdate').mockImplementation(async (config) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      seen.push(config.theme);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return config;
    });
    try {
      await Promise.all([
        useSettingsStore.getState().updateConfig({ ...defaultAppConfig(), theme: 'dark' }),
        useSettingsStore.getState().updateConfig({ ...defaultAppConfig(), theme: 'light' }),
      ]);
    } finally {
      spy.mockRestore();
    }
    expect(maxActive).toBe(1);
    expect(seen).toEqual(['dark', 'light']);
    expect(useSettingsStore.getState().config.theme).toBe('light');
  });
});

describe('sync store guard result', () => {
  it('returns false and keeps the config when an update fails', async () => {
    await useSyncStore.getState().load();
    const before = useSyncStore.getState().config;
    const spy = vi.spyOn(api, 'syncUpdateConfig').mockRejectedValueOnce(new Error('offline'));
    try {
      const ok = await useSyncStore.getState().updateConfig({ deviceName: 'Nope' });
      expect(ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(useSyncStore.getState().config).toEqual(before);
    expect(useSyncStore.getState().error).toBe('offline');
  });
});
