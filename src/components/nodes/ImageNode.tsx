import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Upload } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { AppConfig, ModelConfig } from '../../lib/bindings';
import { api, type ModelGroup } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import {
  imageModelOptions as sharedImageModelOptions,
  isImageCapableModel,
  type ImageModelOption,
} from '../chat/FlushComposer';
import { NodeShell, readKind } from './NodeShell';
import { shouldWriteImageTerminal } from '../../lib/image-generation-state';

const RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3'] as const;

export function ImageNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'image'>>) {
  const data = readKind(raw, 'image');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const fileRef = useRef<HTMLInputElement>(null);
  const [prompt, setPrompt] = useState(data?.generation?.prompt ?? '');
  const [ratio, setRatio] = useState(data?.generation?.aspectRatio ?? '1:1');
  const [lightbox, setLightbox] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const uploadLockRef = useRef(false);
  const generateLockRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const revokeTimersRef = useRef<Map<string, number>>(new Map());
  const downloadControllersRef = useRef<Set<AbortController>>(new Set());
  const modelGroups = useSettingsStore((state) => state.modelGroups);
  const settingsConfig = useSettingsStore((state) => state.config);
  const modelOptions = useMemo(
    () => resolveImageModelOptions(modelGroups, settingsConfig),
    [modelGroups, settingsConfig],
  );
  const [modelKey, setModelKey] = useState(() => initialModelKey(data, modelOptions));
  const persistedPrompt = data?.generation?.prompt ?? '';
  const persistedRatio = data?.generation?.aspectRatio ?? '1:1';
  const persistedProviderId = data?.generation?.providerId ?? '';
  const persistedModelId = data?.generation?.modelId ?? '';
  const hasDataStorage = Boolean(data?.storageName?.startsWith('data:'));

  useEffect(() => {
    setPrompt(persistedPrompt);
    setRatio(persistedRatio);
  }, [persistedPrompt, persistedRatio]);

  useEffect(() => {
    if (!persistedProviderId || !persistedModelId) return;
    const key = `${persistedProviderId}::${persistedModelId}`;
    if (modelOptions.some((option) => modelKeyOf(option) === key)) setModelKey(key);
  }, [persistedProviderId, persistedModelId, modelOptions]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
      for (const controller of downloadControllersRef.current) {
        try {
          controller.abort();
        } catch {
          // Already settled.
        }
      }
      downloadControllersRef.current.clear();
      for (const timer of revokeTimersRef.current.values()) window.clearTimeout(timer);
      revokeTimersRef.current.clear();
      for (const objectUrl of objectUrlsRef.current) {
        try {
          URL.revokeObjectURL(objectUrl);
        } catch {
          // Already revoked.
        }
      }
      objectUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (modelOptions.length === 0) return;
    const current = modelOptions[0];
    if (current && !modelOptions.some((option) => modelKeyOf(option) === modelKey)) {
      setModelKey(modelKeyOf(current));
    }
  }, [modelOptions, modelKey]);

  useEffect(() => {
    if (!lightbox) return;
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setLightbox(false);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [lightbox]);

  if (!data) return null;

  const remote = safeAssetUrl(boardId, data.storageName);

  function selectedModel(): ModelConfig {
    const found = modelOptions.find((option) => modelKeyOf(option) === modelKey);
    const fallback = found ?? modelOptions[0] ?? { providerId: 'fal', modelId: 'fal-ai/flux/dev', displayName: 'FLUX.1 dev' };
    return { providerId: fallback.providerId, modelId: fallback.modelId, displayName: fallback.displayName };
  }

  async function generate() {
    if (generateLockRef.current || busy) return;
    const board = useBoardStore.getState().document;
    const text = prompt.trim();
    if (!board || !text || !data) return;
    const requestBoardId = board.id;
    const model = selectedModel();
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    generateLockRef.current = true;
    setBusy(true);
    setNotice('');
    const stale = (): boolean =>
      generationRef.current !== generation ||
      !mountedRef.current ||
      useBoardStore.getState().document?.id !== requestBoardId;
    const canPatch = (): boolean => shouldWriteImageTerminal({
      mounted: mountedRef.current,
      documentId: useBoardStore.getState().document?.id,
      requestBoardId,
      generationCurrent: generationRef.current === generation,
    });
    try {
      try {
        await updateNodeData(id, {
          ...data,
          alt: text,
          generation: {
            prompt: text,
            aspectRatio: ratio,
            status: 'running',
            providerId: model.providerId,
            modelId: model.modelId,
          },
        });
      } catch (error) {
        if (!stale()) setNotice(error instanceof Error ? error.message : 'Could not start generation');
        return;
      }
      if (!canPatch()) return;
      const revision = useBoardStore.getState().document?.revision ?? board.revision;
      let storageName = data.storageName;
      let failed = '';
      try {
        await api.generateImage(
          { boardId: board.id, nodeId: id, prompt: text, aspectRatio: ratio, model, baseRevision: revision },
          (event) => {
            if (event.type === 'imageGenerated') storageName = event.storageName;
            if (event.type === 'error') failed = event.message;
          },
        );
      } catch (error) {
        failed = error instanceof Error ? error.message : 'Image generation failed';
      }
      if (!canPatch()) return;
      if (api.isTauriRuntime()) {
        try {
          const reloaded = await api.boardLoad(requestBoardId);
          if (!canPatch() || reloaded.id !== requestBoardId) return;
          useBoardStore.getState().adoptReloadedBoard(reloaded);
        } catch {
          // Keep the local document; the completion save below still applies.
        }
      }
      if (!canPatch()) return;
      const latest = readKind(
        useBoardStore.getState().document?.nodes.find((node) => node.id === id)?.data,
        'image',
      );
      try {
        await updateNodeData(id, {
          ...(latest ?? data),
          alt: text,
          ...(storageName ? { storageName } : {}),
          generation: {
            prompt: text,
            aspectRatio: ratio,
            status: failed ? 'failed' : 'succeeded',
            providerId: model.providerId,
            modelId: model.modelId,
            ...(storageName ? { storageName } : {}),
          },
        });
      } catch (error) {
        failed = error instanceof Error ? error.message : 'Could not save the image';
        try {
          const latestFailed = readKind(
            useBoardStore.getState().document?.nodes.find((node) => node.id === id)?.data,
            'image',
          );
          if (canPatch()) {
            await updateNodeData(id, {
              ...(latestFailed ?? latest ?? data),
              alt: text,
              ...(storageName ? { storageName } : {}),
              generation: {
                prompt: text,
                aspectRatio: ratio,
                status: 'failed',
                providerId: model.providerId,
                modelId: model.modelId,
                ...(storageName ? { storageName } : {}),
              },
            });
          }
        } catch {
          // Best effort only; the notice below still reports the failure.
        }
      }
      if (!stale()) setNotice(failed);
    } finally {
      if (generationRef.current === generation) generateLockRef.current = false;
      if (!stale()) setBusy(false);
    }
  }

  async function cancel() {
    generationRef.current += 1;
    generateLockRef.current = false;
    const requestBoardId = useBoardStore.getState().document?.id ?? '';
    if (mountedRef.current) {
      setBusy(false);
      setNotice('Cancelled');
    }
    try {
      const latest = readKind(
        useBoardStore.getState().document?.nodes.find((node) => node.id === id)?.data,
        'image',
      );
      if (latest?.generation?.status === 'running') {
        if (requestBoardId && useBoardStore.getState().document?.id !== requestBoardId) return;
        await updateNodeData(id, {
          ...latest,
          generation: { ...latest.generation, status: 'failed' },
        });
      }
    } catch (error) {
      if (mountedRef.current) {
        setNotice(error instanceof Error ? error.message : 'Could not cancel generation');
      }
    }
  }

  async function onFile(file: File) {
    const board = useBoardStore.getState().document;
    if (!board || !data) return;
    const requestBoardId = board.id;
    if (!api.isTauriRuntime() && file.size > 2 * 1024 * 1024) {
      setNotice('Images over 2 MB require the desktop app');
      return;
    }
    try {
      const dataUrl = await readDataUrl(file);
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      await updateNodeData(id, { ...data, alt: file.name, storageName: dataUrl });
    } catch (error) {
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      setNotice(error instanceof Error ? error.message : 'Could not upload the image');
    }
  }

  async function download() {
    const board = useBoardStore.getState().document;
    const requestBoardId = board?.id ?? '';
    if (!remote || !data || !board) return;
    const controller = new AbortController();
    downloadControllersRef.current.add(controller);
    try {
      if (api.isTauriRuntime()) {
        const suggestedName = data.alt?.trim() || 'image.png';
        await api.exportNodeAsset(board.id, id, suggestedName);
        return;
      }
      await downloadImage(remote, data.alt?.trim() || 'image', {
        signal: controller.signal,
        trackUrl: trackObjectUrl,
      });
    } catch (error) {
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setNotice(error instanceof Error ? error.message : 'Could not download the image');
    } finally {
      downloadControllersRef.current.delete(controller);
    }
  }

  function trackObjectUrl(objectUrl: string): void {
    objectUrlsRef.current.add(objectUrl);
    while (objectUrlsRef.current.size > 32) {
      const oldest = objectUrlsRef.current.values().next().value as string | undefined;
      if (!oldest || oldest === objectUrl) break;
      objectUrlsRef.current.delete(oldest);
      const pending = revokeTimersRef.current.get(oldest);
      if (pending !== undefined) {
        window.clearTimeout(pending);
        revokeTimersRef.current.delete(oldest);
      }
      try {
        URL.revokeObjectURL(oldest);
      } catch {
        // Already revoked.
      }
    }
    const existing = revokeTimersRef.current.get(objectUrl);
    if (existing !== undefined) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      revokeTimersRef.current.delete(objectUrl);
      if (!objectUrlsRef.current.delete(objectUrl)) return;
      try {
        URL.revokeObjectURL(objectUrl);
      } catch {
        // Already revoked.
      }
    }, 60000);
    revokeTimersRef.current.set(objectUrl, timer);
  }

  async function reveal() {
    if (!data) return;
    const board = useBoardStore.getState().document;
    if (!board) {
      setNotice('No board is open');
      return;
    }
    const requestBoardId = board.id;
    try {
      await api.revealNodeFile(board.id, id);
    } catch (error) {
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      setNotice(error instanceof Error ? error.message : 'Could not reveal the image');
    }
  }

  async function upload() {
    if (uploadLockRef.current || uploading) return;
    uploadLockRef.current = true;
    setUploading(true);
    const requestBoardId = useBoardStore.getState().document?.id ?? '';
    try {
      if (api.isTauriRuntime()) {
        const grants = await api.pickFiles();
        if (!mountedRef.current) return;
        const board = useBoardStore.getState().document;
        if (!board || board.id !== requestBoardId || grants.length === 0) return;
        const saved = await api.importNodeFiles(
          board.id,
          id,
          grants.map((grant) => grant.grant),
          board.revision,
        );
        if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
        if (saved.id !== requestBoardId) return;
        useBoardStore.getState().adoptReloadedBoard(saved);
      } else {
        fileRef.current?.click();
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setNotice(error instanceof Error ? error.message : 'Could not upload the image');
    } finally {
      uploadLockRef.current = false;
      if (mountedRef.current) setUploading(false);
    }
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      title={data.alt?.trim() || 'Image'}
      frameless={Boolean(remote)}
      streaming={data.generation?.status === 'running' || busy}
      bottomHandle
      minWidth={240}
      minHeight={220}
      menuItems={[
        {
          label: 'Download image',
          disabled: !remote,
          onClick: () => {
            void download();
          },
        },
        ...(hasDataStorage ? [] : [{ label: 'Reveal in folder', onClick: () => void reveal() }]),
      ]}
      onTitleChange={(title) => void updateNodeData(id, { ...data, alt: title })}
    >
      <div
        className="relative min-h-0 flex-1 overflow-hidden"
        onDoubleClick={() => {
          if (remote) setLightbox(true);
        }}
        onClick={() => {
          if (remote) return;
          if (data.generation?.status === 'running' || busy) return;
          void upload();
        }}
      >
        {remote ? (
          <img src={remote} alt={data.alt ?? ''} className="h-full w-full object-cover" />
        ) : (
          <span className="flex h-full items-center justify-center" style={{ color: 'var(--bs-muted)', fontSize: 13 }}>
            {data.generation?.status === 'running' || busy ? 'Generating' : 'No image yet'}
          </span>
        )}
        {remote ? (
          <button
            type="button"
            aria-label="Expand image"
            className="bs-card-actions nodrag nopan absolute top-2 right-2 z-10 rounded-full px-2 py-1"
            style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 11, boxShadow: 'var(--bs-node-shadow)' }}
            onClick={(event) => {
              event.stopPropagation();
              setLightbox(true);
            }}
          >
            Expand
          </button>
        ) : null}
      </div>
      {remote ? (
        <button
          type="button"
          aria-label="Edit / Generate"
          className="bs-card-actions nodrag nopan absolute right-3 bottom-3 z-10 rounded-full px-3 py-1"
          style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12, boxShadow: 'var(--bs-node-shadow)' }}
          onClick={() => setEditing(!editing)}
        >
          Edit / Generate
        </button>
      ) : null}
      <div className="flex flex-col gap-1 px-2 pt-2 pb-2" style={{ background: 'var(--bs-card)', display: remote && !editing ? 'none' : undefined }}>
        <input
          value={prompt}
          aria-label="Image prompt"
          placeholder="Describe an image"
          className="nodrag nopan nowheel w-full bg-transparent outline-none"
          style={{ color: 'var(--bs-ink)', fontSize: 13 }}
          onChange={(event) => setPrompt(event.target.value)}
          onKeyDown={(event) => {
            if (isImeConfirm(event)) return;
            if (event.key !== 'Enter') return;
            event.preventDefault();
            void generate();
          }}
        />
        <div className="nodrag nopan flex flex-wrap gap-1">
          {RATIOS.map((item) => (
            <button
              key={item}
              type="button"
              aria-pressed={ratio === item}
              className="nodrag nopan rounded-full px-1.5 py-0.5"
              style={{
                fontSize: 11,
                color: ratio === item ? 'var(--bs-cta-text)' : 'var(--bs-secondary)',
                background: ratio === item ? 'var(--bs-cta)' : 'var(--bs-well)',
              }}
              onClick={() => setRatio(item)}
            >
              {item}
            </button>
          ))}
        </div>
        <div className="nodrag nopan flex items-center gap-1">
          <select
            value={modelKey}
            aria-label="Image model"
            title={selectedModel().displayName ?? selectedModel().modelId}
            className="nodrag nopan nowheel min-w-0 max-w-28 flex-1 truncate rounded-lg px-1 py-1 outline-none"
            style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)', fontSize: 11 }}
            onChange={(event) => setModelKey(event.target.value)}
          >
            {modelOptions.map((option) => (
              <option key={modelKeyOf(option)} value={modelKeyOf(option)}>
                {option.displayName}
              </option>
            ))}
          </select>
          {busy ? (
            <button
              type="button"
              className="bs-btn-subtle nodrag nopan rounded-lg px-2 py-1"
              style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
              onClick={() => void cancel()}
            >
              Cancel
            </button>
          ) : data.generation?.status === 'failed' ? (
            <button
              type="button"
              className="bs-btn-primary nodrag nopan rounded-lg px-2 py-1"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
              disabled={prompt.trim().length === 0}
              onClick={() => void generate()}
            >
              Retry
            </button>
          ) : (
            <button
              type="button"
              className="bs-btn-primary nodrag nopan rounded-lg px-2 py-1"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
              disabled={busy || prompt.trim().length === 0}
              onClick={() => void generate()}
            >
              Generate
            </button>
          )}
          <button
            type="button"
            className="bs-btn-subtle nodrag nopan inline-flex items-center gap-1 rounded-lg px-2 py-1"
            style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
            disabled={uploading}
            onClick={() => void upload()}
          >
            <Upload strokeWidth={1.75} size={14} />
            Upload
          </button>
          <input
            ref={fileRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (file) void onFile(file);
            }}
          />
        </div>
        {notice ? <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{notice}</p> : null}
      </div>
      {lightbox && remote
        ? createPortal(
            <div
              className="fixed inset-0 z-[80] flex items-center justify-center p-6"
              style={{ background: 'rgba(0,0,0,0.72)' }}
              onClick={() => setLightbox(false)}
            >
                <div className="flex flex-col items-center gap-3" onClick={(event) => event.stopPropagation()}>
                <img src={remote} alt={data.alt ?? ''} className="max-h-[80vh] max-w-[90vw] rounded-2xl" />
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void download()}
                    className="bs-btn-subtle rounded-lg px-3 py-1"
                    style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12 }}
                  >
                    Download
                  </button>
                  {hasDataStorage ? null : (
                    <button
                      type="button"
                      onClick={() => void reveal()}
                      className="bs-btn-subtle rounded-lg px-3 py-1"
                      style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12 }}
                    >
                      Reveal
                    </button>
                  )}
                  <button type="button" className="bs-btn-subtle rounded-lg px-3 py-1" style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12 }} onClick={() => setLightbox(false)}>
                    Close
                  </button>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </NodeShell>
  );
}

const KNOWN_IMAGE_MODELS: ImageModelOption[] = [
  { providerId: 'fal', modelId: 'fal-ai/flux/dev', displayName: 'FLUX.1 dev', kind: 'fal', groupLabel: 'Fal' },
  { providerId: 'fal', modelId: 'fal-ai/flux/schnell', displayName: 'FLUX.1 schnell', kind: 'fal', groupLabel: 'Fal' },
  { providerId: 'openai', modelId: 'gpt-image-1', displayName: 'GPT Image 1', kind: 'openAi', groupLabel: 'OpenAI' },
  { providerId: 'google', modelId: 'imagen-3.0-generate-002', displayName: 'Imagen 3', kind: 'google', groupLabel: 'Google' },
];

function isMediaOnlyModelId(modelId: string): boolean {
  return /video|audio|music|speech|tts|transcrib|whisper/i.test(modelId);
}

function isImageModelId(modelId: string): boolean {
  return /flux|image|imagen|dall|diffus|schnell|ideogram|recraft/i.test(modelId);
}

function modelKeyOf(option: { providerId: string; modelId: string }): string {
  return `${option.providerId}::${option.modelId}`;
}

function resolveImageModelOptions(groups: ModelGroup[], config: AppConfig): ImageModelOption[] {
  const enabled = new Set(config.providers.filter((provider) => provider.enabled).map((provider) => provider.id));
  const seen = new Set<string>();
  const options: ImageModelOption[] = [];
  const push = (option: ImageModelOption): void => {
    const key = modelKeyOf(option);
    if (seen.has(key)) return;
    seen.add(key);
    options.push(option);
  };
  for (const option of sharedImageModelOptions(groups, config)) {
    if (isMediaOnlyModelId(option.modelId)) continue;
    push(option);
  }
  for (const known of KNOWN_IMAGE_MODELS) {
    if (!enabled.has(known.providerId)) continue;
    push(known);
  }
  for (const fallback of [config.defaultChatModel, config.defaultTitleModel, config.defaultOrchestratorModel]) {
    if (!fallback || !isImageModelId(fallback.modelId) || isMediaOnlyModelId(fallback.modelId)) continue;
    const group = groups.find((item) => item.id === fallback.providerId);
    if (!group || !isImageCapableModel(group.kind, fallback.modelId)) continue;
    push({
      providerId: fallback.providerId,
      modelId: fallback.modelId,
      displayName: fallback.displayName ?? fallback.modelId,
      kind: group.kind,
      groupLabel: group.label,
    });
  }
  if (options.length === 0) {
    const first = KNOWN_IMAGE_MODELS[0];
    if (first) push(first);
  }
  return options;
}

function initialModelKey(
  data: { generation?: { providerId?: string; modelId?: string } } | null,
  options: ImageModelOption[],
): string {
  const current = data?.generation;
  if (current?.providerId && current?.modelId) {
    const key = modelKeyOf({ providerId: current.providerId, modelId: current.modelId });
    if (options.some((option) => modelKeyOf(option) === key)) return key;
  }
  return modelKeyOf(options[0] ?? { providerId: 'fal', modelId: 'fal-ai/flux/dev' });
}

function safeAssetUrl(boardId: string, storageName?: string): string {
  if (!storageName) return '';
  try {
    if (storageName.startsWith('data:')) return storageName;
    if (!boardId) return '';
    return api.assetUrl(boardId, storageName, 'images');
  } catch {
    return '';
  }
}

async function downloadImage(
  url: string,
  filename: string,
  options?: { signal?: AbortSignal; trackUrl?: (objectUrl: string) => void },
): Promise<void> {
  const safeName = filename.replace(/[^\w.-]+/g, '_') || 'image';
  const anchor = document.createElement('a');
  anchor.download = safeName;
  document.body.appendChild(anchor);
  try {
    if (url.startsWith('data:')) {
      anchor.href = url;
      anchor.click();
      return;
    }
    const response = await fetch(url, options?.signal ? { signal: options.signal } : undefined);
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    options?.trackUrl?.(objectUrl);
    anchor.href = objectUrl;
    anchor.click();
  } finally {
    anchor.remove();
  }
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Could not read the file'));
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.readAsDataURL(file);
  });
}
