/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultAppConfig, defaultModelGroups } from '../../../lib/api';
import { useSettingsStore } from '../../../store/settings-store';
import { ModelPicker, PROVIDER_ORDER, groupEnabled, providerAccent } from '../ModelPicker';

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('ModelPicker provider readiness', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const base = defaultAppConfig();
    const providers = base.providers
      .filter((provider) => ['anthropic', 'openai', 'google', 'custom', 'ollama'].includes(provider.id))
      .map((provider) =>
        provider.id === 'custom'
          ? { ...provider, baseUrl: 'http://127.0.0.1:4096/v1' }
          : provider,
      );
    const credentialIds = new Set(['openai']);
    useSettingsStore.setState({
      loaded: true,
      modelGroups: defaultModelGroups(),
      config: {
        ...base,
        providers,
        providerSummaries: providers.map((provider) => ({
          id: provider.id,
          kind: provider.kind,
          displayName: provider.displayName,
          enabled: provider.enabled,
          hasCredential: credentialIds.has(provider.id),
        })),
        cliAgents: [
          { agent: 'claudeCode', installed: true, authenticated: true },
          { agent: 'codex', installed: true, authenticated: false },
        ],
      },
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host?.remove();
    root = null;
    host = null;
  });

  it('hides unconfigured cloud providers and orders ready providers first', () => {
    expect(PROVIDER_ORDER.slice(0, 3)).toEqual(['claudeCode', 'codex', 'custom']);
    expect(providerAccent('xAi')).toBe('var(--bs-ink)');

    if (!root || !host) throw new Error('missing root');
    act(() => {
      root?.render(<ModelPicker onChange={() => undefined} />);
    });
    const trigger = host.querySelector('button[aria-haspopup="listbox"]');
    if (!trigger) throw new Error('missing model picker trigger');
    click(trigger);

    const text = host.textContent ?? '';
    expect(text).toContain('OpenAI');
    expect(text).toContain('사용자 지정');
    expect(text).toContain('Claude Code');
    expect(text).not.toContain('Anthropic');
    expect(text).not.toContain('Google');
  });

  it('treats legacy CLI status without an explicit auth flag as ready', () => {
    const config = useSettingsStore.getState().config;
    expect(
      groupEnabled('claudeCode', 'claude-code', {
        ...config,
        cliAgents: [{ agent: 'claudeCode', installed: true } as (typeof config.cliAgents)[number]],
      }),
    ).toBe(true);
    expect(groupEnabled('codex', 'codex', config)).toBe(false);
  });
});
