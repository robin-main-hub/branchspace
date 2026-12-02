/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  api,
  defaultAppConfig,
  defaultModelGroups,
  type NodeExtractWithReaderParams,
  type NodeReaderResult,
} from '../../../lib/api';
import type { NodeData } from '../../../lib/bindings';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { useSettingsStore } from '../../../store/settings-store';
import { ReaderPicker, type ReaderMeta } from '../ReaderPicker';

function click(element: Element): void {
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function seedSettings(): void {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const base = defaultAppConfig();
  const providers = base.providers.filter((provider) =>
    ['anthropic', 'openai', 'custom', 'ollama'].includes(provider.id),
  ).map((provider) =>
    provider.id === 'custom' ? { ...provider, baseUrl: 'http://127.0.0.1:4096/v1' } : provider,
  );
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
        hasCredential: false,
      })),
      cliAgents: [
        { agent: 'claudeCode', installed: true, authenticated: true },
        { agent: 'codex', installed: true, authenticated: false },
      ],
    },
  });
}

async function seedPdfNode(extra?: ReaderMeta): Promise<{ boardId: string; nodeId: string }> {
  await useBoardStore.getState().loadInitial();
  const document = useBoardStore.getState().document;
  if (!document) throw new Error('missing board');
  const target = document.nodes.find((node) => node.data.kind === 'document');
  if (!target || target.data.kind !== 'document') throw new Error('missing document node');
  await useBoardStore.getState().updateNodeData(target.id, {
    ...target.data,
    meta: { ...target.data.meta, storageName: 'guide.pdf' },
    ...extra,
  } as NodeData);
  const boardId = useBoardStore.getState().document?.id ?? '';
  return { boardId, nodeId: target.id };
}

describe('ReaderPicker', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let extract: MockInstance<(params: NodeExtractWithReaderParams) => Promise<NodeReaderResult>> | null =
    null;

  beforeEach(() => {
    resetBoardSessionForTests();
    seedSettings();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    extract = vi.spyOn(api, 'nodeExtractWithReader').mockResolvedValue({
      text: 'extracted',
      byteLen: 2400,
      readerLabel: 'os-ocr',
      cached: false,
    });
  });

  afterEach(() => {
    act(() => {
      root?.unmount();
    });
    host?.remove();
    root = null;
    host = null;
    extract?.mockRestore();
    extract = null;
  });

  it('defaults to built-in OCR and lists only ready AI providers', async () => {
    const { boardId, nodeId } = await seedPdfNode({ readerBytes: 2400, readerLabel: 'os-ocr', readerStorageName: 'guide.pdf' });
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    expect(host?.textContent).toContain('기본 내장 OCR');
    const trigger = host?.querySelector('button[aria-haspopup="listbox"]');
    expect(trigger).toBeTruthy();
    if (!trigger) return;
    click(trigger);
    const popover = host?.querySelector('[role="listbox"]');
    expect(popover?.textContent).toContain('기본 내장 OCR');
    expect(popover?.textContent).toContain('macOS·Windows 내장 · 무료');
    expect(popover?.textContent).toContain('Claude Code');
    expect(popover?.textContent).toContain('Custom');
    expect(popover?.textContent).toContain('Ollama');
    expect(popover?.textContent).not.toContain('Codex');
    expect(popover?.textContent).not.toContain('Anthropic');
    expect(popover?.textContent).not.toContain('OpenAI');
  });

  it('runs nodeExtractWithReader with readerMode ai when an AI model is picked', async () => {
    const { boardId, nodeId } = await seedPdfNode({ readerBytes: 2400, readerLabel: 'os-ocr', readerStorageName: 'guide.pdf' });
    extract?.mockClear();
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    const trigger = host?.querySelector('button[aria-haspopup="listbox"]');
    if (!trigger) throw new Error('missing trigger');
    click(trigger);
    const popover = host?.querySelector('[role="listbox"]');
    if (!popover) throw new Error('missing popover');
    const options = Array.from(popover.querySelectorAll('button[role="option"]'));
    const custom = options.find((option) => option.textContent?.includes('Custom model'));
    if (!custom) throw new Error('missing custom model option');
    click(custom);
    await settle();
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledWith(
      expect.objectContaining({
        boardId,
        nodeId,
        readerMode: 'ai',
        providerId: 'custom',
        modelId: 'custom-default',
        force: true,
      }),
    );
  });

  it('auto-runs one free os-ocr extraction on mount and never auto-runs AI', async () => {
    const { boardId, nodeId } = await seedPdfNode();
    extract?.mockClear();
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    await settle();
    const calls = extract?.mock.calls ?? [];
    expect(calls.length).toBe(1);
    expect(calls[0]?.[0]).toMatchObject({ boardId, nodeId, readerMode: 'os-ocr', force: false });
    expect(calls.some((call) => (call[0] as { readerMode?: string }).readerMode === 'ai')).toBe(false);
  });

  it('re-runs auto OCR when the asset was replaced after a previous recording', async () => {
    const { boardId, nodeId } = await seedPdfNode({
      readerMode: 'os-ocr',
      readerLabel: 'os-ocr',
      readerBytes: 2400,
      readerStorageName: 'old.pdf',
    });
    extract?.mockClear();
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    await settle();
    expect(extract).toHaveBeenCalledTimes(1);
    expect(extract?.mock.calls[0]?.[0]).toMatchObject({
      boardId,
      nodeId,
      readerMode: 'os-ocr',
      force: false,
    });
  });

  it('preserves legacy AI-recorded nodes without a stored readerStorageName', async () => {
    const { boardId, nodeId } = await seedPdfNode({
      readerMode: 'ai',
      readerLabel: 'Claude Code',
      readerBytes: 2400,
      readerProviderId: 'claude-code',
      readerModelId: 'claude-sonnet-4-5',
    });
    extract?.mockClear();
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    await settle();
    expect(extract).not.toHaveBeenCalled();
  });

  it('makes zero extraction calls on mount when the node is already recorded', async () => {
    const { boardId, nodeId } = await seedPdfNode({
      readerMode: 'os-ocr',
      readerLabel: 'os-ocr',
      readerBytes: 2400,
      readerStorageName: 'guide.pdf',
    });
    extract?.mockClear();
    act(() => {
      root?.render(<ReaderPicker boardId={boardId} nodeId={nodeId} />);
    });
    await settle();
    await settle();
    expect(extract).not.toHaveBeenCalled();
    expect(host?.textContent).toContain('기록됨');
  });
});
