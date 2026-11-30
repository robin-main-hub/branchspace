import { describe, expect, it } from 'vitest';
import { SETTINGS_TABS } from '../../../store/board-store';
import { useSettingsStore } from '../../../store/settings-store';
import {
  customProviderList,
  EMPTY_OLLAMA_MODELS,
  settingsModelGroups,
  settingsProviderList,
} from '../SettingsModal';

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

describe('settings selector stability', () => {
  it('lists all 11 settings tabs including sync and share', () => {
    expect(SETTINGS_TABS).toHaveLength(11);
    expect(SETTINGS_TABS).toContain('syncShare');
    expect(new Set(SETTINGS_TABS).size).toBe(11);
  });

  it('keeps custom and ollama snapshots stable across renders', () => {
    const state = useSettingsStore.getState();
    expect(unstablePasses(() => settingsProviderList(state))).toBe(1);
    expect(unstablePasses(() => settingsModelGroups(state))).toBe(1);

    const providers = settingsProviderList(state);
    let custom = customProviderList(providers);
    expect(
      unstablePasses(() => {
        const next = settingsProviderList(state);
        if (next !== providers) custom = customProviderList(next);
        return custom;
      }),
    ).toBe(1);
    expect(unstablePasses(() => state.config.providers.filter((item) => item.kind === 'custom'))).toBeGreaterThan(1);

    const groups = settingsModelGroups(state);
    expect(unstablePasses(() => groups.find((group) => group.id === 'ollama')?.models ?? EMPTY_OLLAMA_MODELS)).toBe(1);
    expect(groups.find((group) => group.id === 'missing')?.models ?? EMPTY_OLLAMA_MODELS).toBe(EMPTY_OLLAMA_MODELS);
  });
});
