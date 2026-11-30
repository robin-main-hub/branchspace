import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, defaultAppConfig, defaultModelGroups, resetBrowserPreview } from '../../lib/api';
import { useSettingsStore } from '../settings-store';

describe('settings store load', () => {
  beforeEach(() => {
    resetBrowserPreview();
    useSettingsStore.setState({
      config: defaultAppConfig(),
      modelGroups: [],
      loaded: false,
    });
  });

  it('populates config and model groups when getAppPaths is denied', async () => {
    await api.configUpdate({
      ...defaultAppConfig(),
      theme: 'dark',
      globalShortcut: 'Alt+Shift+K',
    });
    useSettingsStore.setState({
      config: defaultAppConfig(),
      modelGroups: [],
      loaded: false,
    });

    const denied = vi.spyOn(api, 'getAppPaths').mockRejectedValue(new Error("get_app_paths not allowed on window 'quick'"));
    try {
      await expect(useSettingsStore.getState().load()).resolves.toBeUndefined();
      expect(denied).toHaveBeenCalledOnce();
    } finally {
      denied.mockRestore();
    }

    const state = useSettingsStore.getState();
    expect(state.loaded).toBe(true);
    expect(state.config.theme).toBe('dark');
    expect(state.config.globalShortcut).toBe('Alt+Shift+K');
    expect(state.modelGroups.map((group) => group.id)).toEqual(defaultModelGroups().map((group) => group.id));
  });
});
