import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, RefreshCw, ScanText } from 'lucide-react';
import { api, type ReaderMode } from '../../lib/api';
import type { NodeData } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { PROVIDER_ORDER, groupEnabled, providerAccent } from '../chat/ModelPicker';
import { ProviderMark } from '../chat/ProviderMark';

export type ReaderMeta = {
  readerMode?: ReaderMode;
  readerProviderId?: string;
  readerModelId?: string;
  readerLabel?: string;
  readerBytes?: number;
  readerStorageName?: string;
};

type ReaderPickerProps = {
  boardId: string;
  nodeId: string;
};

function readMeta(data: NodeData | undefined): ReaderMeta {
  if (!data) return {};
  return data as unknown as ReaderMeta;
}

function storageOf(data: NodeData | undefined): string {
  if (!data) return '';
  if (data.kind === 'document') return data.meta.storageName ?? '';
  if (data.kind === 'image') return data.storageName ?? '';
  return '';
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

export function ReaderPicker({ boardId, nodeId }: ReaderPickerProps) {
  const node = useBoardStore((state) => state.document?.nodes.find((item) => item.id === nodeId));
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const groups = useSettingsStore((state) => state.modelGroups);
  const config = useSettingsStore((state) => state.config);
  const [open, setOpen] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const autoRanRef = useRef<string | null>(null);
  const runRef = useRef(0);
  const activeRef = useRef(true);

  const data = node?.data;
  const meta = readMeta(data);
  const storageName = storageOf(data);
  const hasStorage = storageName.length > 0 && !storageName.startsWith('data:');
  const readerMode: ReaderMode = meta.readerMode === 'ai' ? 'ai' : 'os-ocr';
  const readerProviderId = meta.readerProviderId;
  const readerModelId = meta.readerModelId;

  const visible = useMemo(
    () =>
      PROVIDER_ORDER.flatMap((kind) =>
        groups.filter((group) => group.kind === kind && groupEnabled(group.kind, group.id, config)),
      ),
    [config, groups],
  );

  const activeLabel = useMemo(() => {
    if (readerMode === 'ai' && readerProviderId && readerModelId) {
      for (const group of groups) {
        const match = group.models.find(
          (model) => model.providerId === readerProviderId && model.modelId === readerModelId,
        );
        if (match) return match.displayName;
      }
      return readerModelId;
    }
    return '기본 내장 OCR';
  }, [groups, readerMode, readerProviderId, readerModelId]);

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof globalThis.Node && rootRef.current?.contains(target)) return;
      setOpen(false);
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setOpen(false);
    }
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('keydown', onKey);
    };
  }, [open ]);

  async function run(
    next: ReaderMode,
    force: boolean,
    providerId?: string,
    modelId?: string,
  ): Promise<void> {
    if (!boardId || !data) return;
    const startedStorageName = storageOf(data);
    const generation = runRef.current + 1;
    runRef.current = generation;
    setExtracting(true);
    setError('');
    try {
      const result = await api.nodeExtractWithReader({
        boardId,
        nodeId,
        readerMode: next,
        force,
        ...(next === 'ai' && providerId && modelId ? { providerId, modelId } : {}),
      });
      if (runRef.current !== generation || !activeRef.current) return;
      const latest = useBoardStore
        .getState()
        .document?.nodes.find((item) => item.id === nodeId)?.data;
      if (!latest || storageOf(latest) !== startedStorageName) return;
      const nextData = { ...latest } as NodeData;
      const nextMeta = nextData as unknown as ReaderMeta;
      nextMeta.readerMode = next;
      nextMeta.readerLabel = result.readerLabel;
      nextMeta.readerBytes = result.byteLen;
      nextMeta.readerStorageName = startedStorageName;
      if (next === 'ai' && providerId && modelId) {
        nextMeta.readerProviderId = providerId;
        nextMeta.readerModelId = modelId;
      } else {
        delete nextMeta.readerProviderId;
        delete nextMeta.readerModelId;
      }
      await updateNodeData(nodeId, nextData);
    } catch (caught) {
      if (runRef.current !== generation || !activeRef.current) return;
      setError(caught instanceof Error && caught.message ? caught.message : '읽기 실패');
    } finally {
      if (runRef.current === generation && activeRef.current) setExtracting(false);
    }
  }

  const recordedForAsset =
    meta.readerBytes !== undefined &&
    meta.readerBytes !== null &&
    (meta.readerStorageName === storageName ||
      (meta.readerStorageName === undefined && meta.readerMode === 'ai'));

  useEffect(() => {
    if (!boardId || !data || !hasStorage) return;
    if (recordedForAsset) return;
    const token = `${boardId}:${nodeId}:${storageName}`;
    if (autoRanRef.current === token) return;
    autoRanRef.current = token;
    void run('os-ocr', false);
    // Run once per asset: free built-in OCR so linked windows read text at zero cost.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boardId, nodeId, storageName, hasStorage, recordedForAsset]);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  if (!node || !data || (data.kind !== 'document' && data.kind !== 'image')) return null;
  if (!hasStorage) return null;

  const recorded = recordedForAsset;

  function chooseBuiltIn(): void {
    setOpen(false);
    void run('os-ocr', true);
  }

  function chooseModel(providerId: string, modelId: string): void {
    setOpen(false);
    void run('ai', true, providerId, modelId);
  }

  function rerun(): void {
    if (readerMode === 'ai' && readerProviderId && readerModelId) {
      void run('ai', true, readerProviderId, readerModelId);
    } else {
      void run('os-ocr', true);
    }
  }

  return (
    <div
      className="nodrag nopan flex min-w-0 items-center gap-1.5 border-t px-2.5 py-1.5"
      style={{ borderTop: '1px solid var(--bs-border)', background: 'var(--bs-well)' }}
    >
      <div ref={rootRef} className="nodrag nopan relative min-w-0 shrink">
        <button
          type="button"
          className="bs-model-trigger inline-flex h-6 max-w-[180px] min-w-0 shrink items-center gap-1 whitespace-nowrap rounded-full px-2"
          style={{ color: 'var(--bs-ink)', fontSize: 11 }}
          aria-haspopup="listbox"
          aria-expanded={open}
          title={activeLabel}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="min-w-0 truncate">{activeLabel}</span>
          <ChevronDown size={12} strokeWidth={1.75} color="var(--bs-muted)" className="shrink-0" />
        </button>
        {open ? (
          <div
            role="listbox"
            aria-label="리더 선택"
            className="nodrag nopan nowheel overscroll-contain absolute bottom-full left-0 z-30 mb-1 flex w-[280px] flex-col overflow-hidden"
            onWheel={(event) => event.stopPropagation()}
            style={{
              background: 'var(--bs-card)',
              border: '1px solid var(--bs-border)',
              borderRadius: 12,
              boxShadow: 'var(--bs-node-shadow)',
            }}
          >
            <div className="max-h-64 overflow-y-auto p-1">
              <button
                type="button"
                role="option"
                aria-selected={readerMode !== 'ai'}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left"
                style={{
                  background: readerMode !== 'ai' ? 'var(--bs-well)' : 'transparent',
                  color: 'var(--bs-ink)',
                  fontSize: 13,
                }}
                onClick={chooseBuiltIn}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <ScanText size={14} strokeWidth={1.75} className="shrink-0" />
                  <span className="min-w-0">
                    <span className="block truncate">기본 내장 OCR</span>
                    <span className="block truncate" style={{ color: 'var(--bs-muted)', fontSize: 11 }}>
                      macOS·Windows 내장 · 무료
                    </span>
                  </span>
                </span>
                {readerMode !== 'ai' ? <Check size={14} strokeWidth={1.75} className="shrink-0" /> : null}
              </button>
              {visible.length > 0 ? (
                <div className="mt-1" style={{ borderTop: '1px solid var(--bs-border)', paddingTop: 4 }}>
                  {visible.map((group) => (
                    <div key={group.id} className="mt-1">
                      <p
                        className="flex items-center gap-1.5 rounded-lg px-2 py-1"
                        style={{
                          color: providerAccent(group.kind),
                          fontSize: 11,
                          background: `color-mix(in srgb, ${providerAccent(group.kind)} 8%, transparent)`,
                        }}
                      >
                        <ProviderMark kind={group.kind} />
                        {group.label}
                      </p>
                      {group.models.map((model) => {
                        const selected =
                          readerMode === 'ai' &&
                          readerProviderId === model.providerId &&
                          readerModelId === model.modelId;
                        return (
                          <button
                            key={`${model.providerId}:${model.modelId}`}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left"
                            style={{
                              background: selected ? 'var(--bs-well)' : 'transparent',
                              color: 'var(--bs-ink)',
                              fontSize: 13,
                            }}
                            onClick={() => chooseModel(model.providerId, model.modelId)}
                          >
                            <span className="truncate">{model.displayName}</span>
                            {selected ? <Check size={14} strokeWidth={1.75} className="shrink-0" /> : null}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      <span className="min-w-0 flex-1" />
      <span
        className="whitespace-nowrap shrink-0"
        style={{ color: 'var(--bs-muted)', fontSize: 11 }}
        title={recorded && meta.readerLabel ? `기록: ${meta.readerLabel}` : undefined}
      >
        {extracting ? '읽는 중…' : error ? error : recorded ? `기록됨${meta.readerBytes !== undefined ? ` · ${formatBytes(meta.readerBytes)}` : ''}` : ''}
      </span>
      <button
        type="button"
        aria-label="다시 읽기"
        title="선택한 리더로 다시 읽기"
        className="nodrag nopan inline-flex shrink-0 items-center justify-center rounded-full p-1"
        style={{ color: 'var(--bs-muted)' }}
        disabled={extracting}
        onClick={rerun}
      >
        <RefreshCw size={12} strokeWidth={1.75} />
      </button>
    </div>
  );
}
