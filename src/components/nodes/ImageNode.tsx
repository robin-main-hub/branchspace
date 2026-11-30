import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Upload } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { ModelConfig } from '../../lib/bindings';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { NodeShell, readKind } from './NodeShell';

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

  async function generate() {
    if (generateLockRef.current || busy) return;
    const board = useBoardStore.getState().document;
    const text = prompt.trim();
    if (!board || !text || !data) return;
    generateLockRef.current = true;
    const model = imageModel();
    setBusy(true);
    setNotice('');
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
      const latest = readKind(
        useBoardStore.getState().document?.nodes.find((node) => node.id === id)?.data,
        'image',
      );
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
      setNotice(failed);
    } finally {
      setBusy(false);
      generateLockRef.current = false;
    }
  }

  async function onFile(file: File) {
    const board = useBoardStore.getState().document;
    if (!board || !data) return;
    if (!api.isTauriRuntime() && file.size > 2 * 1024 * 1024) {
      setNotice('Images over 2 MB require the desktop app');
      return;
    }
    try {
      const dataUrl = await readDataUrl(file);
      await updateNodeData(id, { ...data, alt: file.name, storageName: dataUrl });
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not upload the image');
    }
  }

  async function upload() {
    if (uploadLockRef.current || uploading) return;
    uploadLockRef.current = true;
    setUploading(true);
    try {
      if (api.isTauriRuntime()) {
        const grants = await api.pickFiles();
        const board = useBoardStore.getState().document;
        if (!board || grants.length === 0) return;
        const saved = await api.importNodeFiles(
          board.id,
          id,
          grants.map((grant) => grant.grant),
          board.revision,
        );
        useBoardStore.getState().adoptReloadedBoard(saved);
      } else {
        fileRef.current?.click();
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'Could not upload the image');
    } finally {
      uploadLockRef.current = false;
      setUploading(false);
    }
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      title={data.alt?.trim() || 'Image'}
      frameless={Boolean(remote)}
      streaming={data.generation?.status === 'running' || busy}
      minWidth={240}
      minHeight={220}
      onTitleChange={(title) => void updateNodeData(id, { ...data, alt: title })}
    >
      <button
        type="button"
        className="nodrag relative min-h-0 flex-1 overflow-hidden"
        onClick={() => {
          if (remote) {
            setLightbox(true);
            return;
          }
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
      </button>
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
          <button
            type="button"
            className="bs-btn-primary nodrag nopan rounded-lg px-2 py-1"
            style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 12 }}
            disabled={busy || prompt.trim().length === 0}
            onClick={() => void generate()}
          >
            Generate
          </button>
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
                    onClick={() => void downloadImage(remote, data.alt?.trim() || 'image', id)}
                    className="bs-btn-subtle rounded-lg px-3 py-1"
                    style={{ background: 'var(--bs-card)', color: 'var(--bs-ink)', fontSize: 12 }}
                  >
                    Download
                  </button>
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

function imageModel(): ModelConfig {
  const { modelGroups, config } = useSettingsStore.getState();
  const fal = modelGroups.find((group) => group.kind === 'fal')?.models[0];
  if (fal) return { providerId: fal.providerId, modelId: fal.modelId, displayName: fal.displayName };
  return config.defaultChatModel ?? { providerId: 'fal', modelId: 'fal-ai/flux/dev', displayName: 'FLUX.1 dev' };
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

async function downloadImage(url: string, filename: string, nodeId: string): Promise<void> {
  const safeName = filename.replace(/[^\w.-]+/g, '_') || 'image';
  if (api.isTauriRuntime()) {
    try {
      const boardId = useBoardStore.getState().document?.id;
      if (!boardId) throw new Error('No board is open');
      await api.revealNodeFile(boardId, nodeId);
      return;
    } catch {
      // Fall through to a browser blob download.
    }
  }
  try {
    const response = await fetch(url);
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = safeName;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  } catch (error) {
    console.error('Could not download the image', error);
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
