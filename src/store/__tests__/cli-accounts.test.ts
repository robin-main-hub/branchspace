import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, defaultAppConfig, defaultModelGroups } from '../../lib/api';
import type { CliAgentStatus } from '../../lib/bindings';
import { useSettingsStore } from '../settings-store';

const claudeStatus: CliAgentStatus = {
  agent: 'claudeCode',
  installed: true,
  version: '1.0.0',
  authenticated: true,
  accountLabel: 'user@example.com · max_20x',
  binaryPath: '/opt/homebrew/bin/claude',
};

const codexStatus: CliAgentStatus = {
  agent: 'codex',
  installed: true,
  version: '0.9.0',
  authenticated: false,
  accountLabel: null,
  binaryPath: '/opt/homebrew/bin/codex',
};

describe('CLI account loading', () => {
  beforeEach(() => {
    useSettingsStore.setState({
      config: defaultAppConfig(),
      modelGroups: defaultModelGroups(),
      loaded: true,
    });
  });

  it('refreshCliAgents updates cliAgents and refreshes models', async () => {
    const cliRefresh = vi.spyOn(api, 'cliRefresh').mockResolvedValue([claudeStatus, codexStatus]);
    const modelsRefresh = vi.spyOn(api, 'modelsRefresh').mockResolvedValue(defaultModelGroups());
    try {
      const result = await useSettingsStore.getState().refreshCliAgents();
      expect(result).toEqual([claudeStatus, codexStatus]);
      expect(useSettingsStore.getState().config.cliAgents).toEqual([claudeStatus, codexStatus]);
      expect(modelsRefresh).toHaveBeenCalledOnce();
      expect(modelsRefresh).toHaveBeenCalledWith(undefined);
    } finally {
      cliRefresh.mockRestore();
      modelsRefresh.mockRestore();
    }
  });

  it('loginCliAgent adopts the fresh statuses and refreshes models', async () => {
    const cliLogin = vi.spyOn(api, 'cliLogin').mockResolvedValue([
      claudeStatus,
      { ...codexStatus, authenticated: true, accountLabel: 'ChatGPT 구독 로그인됨' },
    ]);
    const modelsRefresh = vi.spyOn(api, 'modelsRefresh').mockResolvedValue(defaultModelGroups());
    try {
      const result = await useSettingsStore.getState().loginCliAgent('codex');
      expect(result[1].authenticated).toBe(true);
      expect(useSettingsStore.getState().config.cliAgents[1].accountLabel).toBe(
        'ChatGPT 구독 로그인됨',
      );
      expect(cliLogin).toHaveBeenCalledWith('codex');
      expect(modelsRefresh).toHaveBeenCalledOnce();
    } finally {
      cliLogin.mockRestore();
      modelsRefresh.mockRestore();
    }
  });
});
