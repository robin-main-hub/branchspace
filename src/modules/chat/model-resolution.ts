import type { AppConfig, ModelConfig } from '../../lib/bindings';
import type { ModelGroup } from '../../lib/api';

export type ChatModelSource = {
  providerId?: string;
  modelId?: string;
};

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
  return config.defaultChatModel ?? {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
  };
}
