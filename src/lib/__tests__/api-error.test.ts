import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, resetBrowserPreview, toApiError } from '../api';

vi.mock('@tauri-apps/api/core', async () => {
  const actual = await vi.importActual<typeof import('@tauri-apps/api/core')>('@tauri-apps/api/core');
  return {
    ...actual,
    invoke: vi.fn(),
  };
});

describe('invoke rejection wrapping', () => {
  it('turns plain objects and strings into ApiError instances', () => {
    const conflict = toApiError({ code: 'revisionConflict', message: 'The board changed somewhere else' });
    expect(conflict).toBeInstanceOf(Error);
    expect(conflict).toBeInstanceOf(ApiError);
    expect(conflict.code).toBe('revisionConflict');
    expect(conflict.message).toBe('The board changed somewhere else');

    const text = toApiError('picker dismissed');
    expect(text).toBeInstanceOf(ApiError);
    expect(text.code).toBe('ioError');
    expect(text.message).toBe('picker dismissed');

    const wrapped = toApiError(new ApiError('invalidId', 'Board not found'));
    expect(wrapped.code).toBe('invalidId');
    expect(toApiError(new Error('disk full')).message).toBe('disk full');
    expect(toApiError(null).code).toBe('ioError');
  });

  it('wraps streaming command rejections as ApiError', async () => {
    vi.mocked(invoke).mockRejectedValue({ code: 'providerError', message: 'stream failed' });
    vi.stubGlobal('window', {
      __TAURI_INTERNALS__: {
        transformCallback: () => 1,
        unregisterCallback: () => undefined,
      },
    });
    const model = { providerId: 'fal', modelId: 'fal-ai/flux/dev' };
    const calls = [
      () =>
        api.editTextAi(
          { boardId: 'b', nodeId: 'n', instruction: 'shorter', selection: 'text', baseRevision: 1 },
          () => undefined,
        ),
      () =>
        api.generateImage(
          { boardId: 'b', nodeId: 'n', prompt: 'a tree', aspectRatio: '1:1', model, baseRevision: 1 },
          () => undefined,
        ),
      () => api.generateTitle({ boardId: 'b', nodeId: 'n', text: 'hello world', baseRevision: 1 }, () => undefined),
      () => api.transcribeAudio({ boardId: 'b', nodeId: 'n', baseRevision: 1 }, () => undefined),
    ];
    try {
      for (const run of calls) {
        await expect(run()).rejects.toBeInstanceOf(ApiError);
        await expect(run()).rejects.toMatchObject({ code: 'providerError', message: 'stream failed' });
      }
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(invoke).mockReset();
    }
  });
});

describe('preview chat stream', () => {
  beforeEach(() => {
    resetBrowserPreview();
  });

  it('returns the board revision after the preview reply is stored', async () => {
    const board = await api.boardCreate({ name: 'Stream' });
    const saved = await api.boardSave(
      {
        ...board,
        nodes: [
          {
            id: 'n_preview_chat',
            type: 'chat',
            position: { x: 0, y: 0 },
            data: {
              kind: 'chat',
              chatMode: 'chat',
              contextMode: 'isolated',
              isStreaming: true,
              messages: [
                {
                  id: 'm_preview',
                  role: 'assistant',
                  parts: [{ kind: 'text', text: '' }],
                  createdAt: 1,
                  isStreaming: true,
                },
              ],
            },
          },
        ],
      },
      board.revision,
    );
    const revision = await api.chatStream(
      {
        boardId: saved.id,
        nodeId: 'n_preview_chat',
        text: 'hello',
        model: { providerId: 'anthropic', modelId: 'claude-sonnet-4-5' },
        chatMode: 'chat',
        contextMode: 'isolated',
        baseRevision: saved.revision,
        personaId: 'persona_1',
        subagentDepth: 1,
      },
      () => undefined,
    );
    expect(revision).toBe(saved.revision + 1);
    const loaded = await api.boardLoad(saved.id);
    expect(loaded.revision).toBe(revision);
    const chat = loaded.nodes.find((node) => node.id === 'n_preview_chat');
    expect(chat?.data.kind === 'chat' && chat.data.isStreaming).toBe(false);
  });
});
