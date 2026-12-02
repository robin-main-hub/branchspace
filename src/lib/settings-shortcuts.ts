import { SETTINGS_TABS, type SettingsTab } from '../store/board-store';

type SettingsShortcutEvent = {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  key: string;
  code?: string;
};

export function settingsTabFromMenuPayload(payload: unknown): SettingsTab | null {
  if (typeof payload !== 'string') return null;
  return (SETTINGS_TABS as readonly string[]).includes(payload)
    ? (payload as SettingsTab)
    : null;
}

export function settingsTabForShortcut(event: SettingsShortcutEvent): SettingsTab | null {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
  if (event.key !== ',' && event.code !== 'Comma') return null;
  return event.shiftKey ? 'apiProviders' : 'system';
}
