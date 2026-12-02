import type { AppConfig, ModelConfig } from '../../lib/bindings';
import type { ModelGroup } from '../../lib/api';

export type ChatModelSource = {
  providerId?: string;
  modelId?: string;
};

const CLI_GROUPS = {
  claudeCode: { groupId: 'claude-code', providerId: 'claude-code' },
  codex: { groupId: 'codex', providerId: 'codex' },
} as const;

function providerReady(providerId: string, config: AppConfig): boolean {
  const provider = config.providers.find((item) => item.id === providerId);
  if (!provider?.enabled) return false;
  if (provider.kind === 'ollama') return true;
  const summary = config.providerSummaries.find((item) => item.id === provider.id);
  if (provider.kind === 'custom') return summary?.hasCredential === true || Boolean(provider.baseUrl?.trim());
  return summary?.hasCredential === true;
}

function cliReady(kind: keyof typeof CLI_GROUPS, config: AppConfig): boolean {
  return config.cliAgents.some(
    (agent) => agent.agent === kind && agent.installed && agent.authenticated !== false,
  );
}

function firstGroupModel(groups: ModelGroup[], groupId: string): ModelConfig | undefined {
  const model = groups.find((group) => group.id === groupId)?.models[0];
  return model
    ? { providerId: model.providerId, modelId: model.modelId, displayName: model.displayName }
    : undefined;
}

function defaultModelReady(model: ModelConfig, config: AppConfig): boolean {
  if (model.providerId === CLI_GROUPS.claudeCode.providerId) return cliReady('claudeCode', config);
  if (model.providerId === CLI_GROUPS.codex.providerId) return cliReady('codex', config);
  return providerReady(model.providerId, config);
}

function readyModel(groups: ModelGroup[], config: AppConfig): ModelConfig | undefined {
  if (cliReady('claudeCode', config)) return firstGroupModel(groups, CLI_GROUPS.claudeCode.groupId);
  if (cliReady('codex', config)) return firstGroupModel(groups, CLI_GROUPS.codex.groupId);
  const custom = config.providers.find(
    (provider) =>
      provider.enabled &&
      provider.kind === 'custom' &&
      (config.providerSummaries.find((item) => item.id === provider.id)?.hasCredential === true ||
        Boolean(provider.baseUrl?.trim())),
  );
  if (custom) {
    const model = firstGroupModel(groups, custom.id);
    if (model) return model;
  }
  const credentialed = config.providers.find(
    (provider) =>
      provider.enabled &&
      provider.kind !== 'ollama' &&
      config.providerSummaries.find((item) => item.id === provider.id)?.hasCredential === true,
  );
  if (credentialed) {
    const model = firstGroupModel(groups, credentialed.id);
    if (model) return model;
  }
  const ollama = config.providers.find((provider) => provider.enabled && provider.kind === 'ollama');
  if (ollama) return firstGroupModel(groups, ollama.id);
  return undefined;
}

/**
 * Single source of truth for chat model selection. Both ChatNode and the preset
 * runner use this so an inherited preset card resolves exactly like a normal
 * chat card: explicit node model first, then the configured default model.
 */
export function resolveChatModel(chat: ChatModelSource, groups: ModelGroup[], config: AppConfig): ModelConfig {
  if (chat.providerId && chat.modelId) {
    const displayName = groups
      .find((group) => group.id === chat.providerId)
      ?.models.find((model) => model.modelId === chat.modelId)?.displayName;
    return {
      providerId: chat.providerId,
      modelId: chat.modelId,
      ...(displayName ? { displayName } : {}),
    };
  }
  if (config.defaultChatModel && defaultModelReady(config.defaultChatModel, config)) {
    return config.defaultChatModel;
  }
  const ready = readyModel(groups, config);
  if (ready) return ready;
  return config.defaultChatModel ?? groups[0]?.models[0] ?? {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-5-5',
    displayName: 'Claude Sonnet 5.5',
  };
}
