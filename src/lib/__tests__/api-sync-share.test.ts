import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, resetBrowserPreview } from '../api';

vi.mock('@tauri-apps/api/core', async () => {
  const actual = await vi.importActual<typeof import('@tauri-apps/api/core')>('@tauri-apps/api/core');
  return {
    ...actual,
    invoke: vi.fn(),
  };
});

const choices = {
  title: 'Field notes',
  includeDeletedNodes: false,
  foldLongMessages: true,
  allowRemix: true,
  hiddenNodeIds: [] as string[],
};

describe('sync and share command rejections', () => {
  it('wraps Tauri rejections as ApiError', async () => {
    vi.mocked(invoke).mockRejectedValue({ code: 'providerError', message: 'relay down' });
    vi.stubGlobal('window', { __TAURI_INTERNALS__: { transformCallback: () => 1 } });
    const calls = [
      () => api.syncGetConfig(),
      () => api.syncSetToken('secret'),
      () => api.sharePrepare('board_1'),
      () => api.sharePublish('board_1', choices),
      () => api.shareExportHtml('board_1', choices),
      () => api.shareRemixFromUrl('http://127.0.0.1:47840/s/abcdef'),
    ];
    try {
      for (const run of calls) {
        await expect(run()).rejects.toBeInstanceOf(ApiError);
        await expect(run()).rejects.toMatchObject({ code: 'providerError', message: 'relay down' });
      }
      expect(vi.mocked(invoke)).toHaveBeenCalledWith('sync_get_config', {});
      expect(vi.mocked(invoke)).toHaveBeenCalledWith('share_prepare', { boardId: 'board_1' });
      expect(vi.mocked(invoke)).toHaveBeenCalledWith('share_publish', { boardId: 'board_1', choices });
      expect(vi.mocked(invoke)).toHaveBeenCalledWith('share_export_html', { boardId: 'board_1', choices });
      expect(vi.mocked(invoke)).toHaveBeenCalledWith('share_remix_from_url', { url: 'http://127.0.0.1:47840/s/abcdef' });
    } finally {
      vi.unstubAllGlobals();
      vi.mocked(invoke).mockReset();
    }
  });
});

describe('browser preview sync and share', () => {
  beforeEach(() => {
    resetBrowserPreview();
  });

  it('round-trips config, publish, html export, and remix', async () => {
    const created = await api.boardCreate({ name: 'Field notes' });
    const initial = await api.syncGetConfig();
    expect(initial.mode).toBe('off');
    expect(initial.deviceId.length).toBeGreaterThan(0);
    expect(initial.localRelayPort).toBe(47840);

    const relay = await api.syncUpdateConfig({ ...initial, mode: 'relay', relayUrl: 'http://127.0.0.1:47840' });
    expect(relay.mode).toBe('relay');
    expect(relay.hasRelayToken).toBe(false);
    await api.syncSetToken('preview-token');
    const configured = await api.syncGetConfig();
    expect(configured.hasRelayToken).toBe(true);

    const prepared = await api.sharePrepare(created.id);
    expect(prepared.boardId).toBe(created.id);
    expect(prepared.defaultTitle).toBe('Field notes');
    expect(prepared.choices.allowRemix).toBe(false);

    const withheld = await api.sharePublish(created.id, prepared.choices);
    expect(withheld.allowRemix).toBe(false);
    expect(withheld.remixUrl).toBeUndefined();

    const published = await api.sharePublish(created.id, { ...prepared.choices, allowRemix: true });
    expect(published.shareUrl).toBe(`http://127.0.0.1:47840/s/${published.slug}`);
    expect(published.allowRemix).toBe(true);
    expect(published.remixUrl).toContain(published.slug);

    const html = await api.shareExportHtml(created.id, prepared.choices);
    expect(html?.fileName.endsWith('.html')).toBe(true);
    expect(html && html.byteLen).toBeGreaterThan(0);

    const remixed = await api.shareRemixFromUrl(published.shareUrl);
    expect(remixed.id).not.toBe(created.id);
    expect(remixed.name).toContain('Remix');
    const listed = await api.boardList();
    expect(listed.some((board) => board.id === remixed.id)).toBe(true);
  });
});
