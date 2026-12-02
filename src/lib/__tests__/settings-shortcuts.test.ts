import { describe, expect, it } from 'vitest';
import { SETTINGS_TABS } from '../../store/board-store';
import { settingsTabForShortcut, settingsTabFromMenuPayload } from '../settings-shortcuts';

describe('settings menu and shortcut resolution', () => {
  it('accepts every known settings tab and rejects unknown payloads', () => {
    for (const tab of SETTINGS_TABS) {
      expect(settingsTabFromMenuPayload(tab)).toBe(tab);
    }
    expect(settingsTabFromMenuPayload('missing')).toBeNull();
    expect(settingsTabFromMenuPayload(42)).toBeNull();
  });

  it('maps Cmd/Ctrl+comma to Settings and Shift to API Keys', () => {
    const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, key: ',' };
    expect(settingsTabForShortcut({ ...base, metaKey: true })).toBe('system');
    expect(settingsTabForShortcut({ ...base, ctrlKey: true })).toBe('system');
    expect(settingsTabForShortcut({ ...base, metaKey: true, shiftKey: true })).toBe('apiProviders');
    expect(settingsTabForShortcut({ ...base, metaKey: true, altKey: true })).toBeNull();
    expect(settingsTabForShortcut({ ...base, key: 'k' })).toBeNull();
  });
});
