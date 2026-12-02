import { describe, expect, it } from 'vitest';
import { defaultAppConfig, defaultModelGroups } from '../../../lib/api';
import { resolveChatModel } from '../model-resolution';

describe('resolveChatModel', () => {
  it('prefers the first ready provider over an unconfigured default', () => {
    const base = defaultAppConfig();
    const config = {
      ...base,
      providerSummaries: base.providers.map((provider) => ({
        id: provider.id,
        kind: provider.kind,
        displayName: provider.displayName,
        enabled: provider.enabled,
        hasCredential: provider.id === 'openai',
      })),
      cliAgents: [
        { agent: 'claudeCode' as const, installed: false, authenticated: false },
        { agent: 'codex' as const, installed: false, authenticated: false },
      ],
    };
    const model = resolveChatModel({}, defaultModelGroups(), config);
    expect(model.providerId).toBe('openai');
    expect(model.modelId).toBe('gpt-6.2-sol');
  });

  it('uses an authenticated CLI agent before credentialed API providers', () => {
    const base = defaultAppConfig();
    const config = {
      ...base,
      providerSummaries: base.providers.map((provider) => ({
        id: provider.id,
        kind: provider.kind,
        displayName: provider.displayName,
        enabled: provider.enabled,
        hasCredential: provider.id === 'openai',
      })),
      cliAgents: [
        { agent: 'claudeCode' as const, installed: true, authenticated: true },
        { agent: 'codex' as const, installed: false, authenticated: false },
      ],
    };
    const model = resolveChatModel({}, defaultModelGroups(), config);
    expect(model.providerId).toBe('claude-code');
    expect(model.modelId).toBe('claude-opus-5-5');
  });
});
