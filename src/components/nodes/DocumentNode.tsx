import { useEffect, useRef, useState, type ReactNode } from 'react';
import { FileText, FolderOpen, ScanText, Upload } from 'lucide-react';
import { getDocument, GlobalWorkerOptions, type RenderTask } from 'pdfjs-dist';
import pdfWorkerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { type Node, type NodeProps } from '@xyflow/react';
import type { DocumentMeta, NodeData } from '../../lib/bindings';
import { api } from '../../lib/api';
import { parseDelimited, serializeDelimited } from '../../lib/delimited';
import { extractPdfTextAndPages, runLocalOcr } from '../../lib/document-extract';
import { useBoardStore } from '../../store/board-store';
import { SafeMarkdown } from '../chat/MessageItem';
import { NodeShell, readKind } from './NodeShell';

const icon = { strokeWidth: 1.75, size: 14 } as const;

type Grid = { headers: string[]; rows: string[][] };

export function DocumentNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'document'>>) {
  const data = readKind(raw, 'document');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const fileRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [pageCount, setPageCount] = useState<number | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [status, setStatus] = useState('');
  const [grid, setGrid] = useState<Grid | null>(null);
  const [cleanGridFingerprint, setCleanGridFingerprint] = useState('null');
  const gridIdentityRef = useRef('');
  const extractedFor = useRef<string | null>(null);
  const uploadLockRef = useRef(false);
  const extractLockRef = useRef(false);
  const revealLockRef = useRef(false);
  const openLockRef = useRef(false);
  const [uploading, setUploading] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [opening, setOpening] = useState(false);
  const [activeCell, setActiveCell] = useState<{ row: number; column: number } | null>(null);
  const mountedRef = useRef(true);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const revokeTimersRef = useRef<Map<string, number>>(new Map());
  const openControllersRef = useRef<Set<AbortController>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      for (const controller of openControllersRef.current) {
        try {
          controller.abort();
        } catch {
          // Already settled.
        }
      }
      openControllersRef.current.clear();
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

  const extension = data ? extensionOf(data.meta) : '';
  const pdf = extension === 'pdf' || (data?.meta.mime ?? '').includes('pdf');
  const sheet = isSheet(extension, data?.meta.mime);
  const markdown = extension === 'md' || extension === 'markdown';
  const gridIdentity = JSON.stringify([boardId, id]);
  const spreadsheetFingerprint = JSON.stringify(data?.spreadsheet ? [
    data.spreadsheet.headers, data.spreadsheet.rows, data.spreadsheet.truncated,
  ] : null);
  const gridDirty = JSON.stringify(grid) !== cleanGridFingerprint;

  useEffect(() => {
    if (!data) return;
    if (gridIdentityRef.current === gridIdentity && gridDirty) return;
    const next = sheet ? gridFrom(data, extension) : null;
    gridIdentityRef.current = gridIdentity;
    setGrid(next);
    setCleanGridFingerprint(JSON.stringify(next));
  }, [gridIdentity, data?.meta.storageName, data?.text, spreadsheetFingerprint, extension, sheet, gridDirty]);

  const storageName = data?.meta.storageName ?? '';

  useEffect(() => {
    setBytes(null);
    setPageCount(null);
    setCurrentPage(1);
    setPreviewFailed(false);
    extractedFor.current = null;
  }, [boardId, id, storageName]);

  useEffect(() => {
    if (!api.isTauriRuntime() || !boardId || !data?.meta.storageName) return;
    const mime = data.meta.mime ?? '';
    const image = mime.startsWith('image/');
    if (!pdf && !image) return;
    const storageName = data.meta.storageName;
    let cancelled = false;
    const url = api.assetUrl(boardId, storageName, 'files');
    void fetch(url)
      .then(async (res) => {
        if (!res.ok || cancelled) return;
        const next = new Uint8Array(await res.arrayBuffer());
        if (!cancelled) setBytes(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [boardId, id, data?.meta.storageName, data?.meta.mime, pdf]);

  useEffect(() => {
    if (!pdf || !bytes || !data) return;
    if ((data.text ?? '').trim().length > 0) return;
    const token = `${data.meta.storageName ?? 'memory'}:${bytes.byteLength}`;
    if (extractedFor.current === token) return;
    extractedFor.current = token;
    let cancelled = false;
    void extractPdfTextAndPages(bytes)
      .then(async (result) => {
        if (cancelled) return;
        setPageCount(result.pageCount);
        const latest = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
        if (!latest || latest.data.kind !== 'document') return;
        if ((latest.data.text ?? '').trim().length > 0) return;
        await updateNodeData(id, { ...latest.data, text: result.markdown });
      })
      .catch(() => {
        if (extractedFor.current === token) extractedFor.current = null;
      });
    return () => {
      cancelled = true;
    };
  }, [bytes, data, id, pdf, updateNodeData]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!pdf || !bytes || !canvas) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    setPreviewFailed(false);
    GlobalWorkerOptions.workerSrc = pdfWorkerSrc;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const task = getDocument({ data: copy, isEvalSupported: false, disableFontFace: true });
    void task.promise
      .then(async (pdfDoc) => {
        try {
          if (cancelled) return;
          const targetPage = Math.min(Math.max(1, currentPage), pdfDoc.numPages);
          const page = await pdfDoc.getPage(targetPage);
          if (cancelled) return;
          const viewport = page.getViewport({ scale: 1.2 });
          canvas.width = Math.max(1, Math.ceil(viewport.width));
          canvas.height = Math.max(1, Math.ceil(viewport.height));
          const context = canvas.getContext('2d');
          if (!context) throw new Error('Canvas is unavailable');
          renderTask = page.render({ canvasContext: context, viewport });
          if (cancelled) {
            renderTask.cancel();
            return;
          }
          await renderTask.promise;
          if (!cancelled) setPageCount(pdfDoc.numPages);
        } finally {
          await pdfDoc.destroy();
        }
      })
      .catch((error: unknown) => {
        if (!cancelled && !isPdfCancel(error)) setPreviewFailed(true);
      });
    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch (error) {
        if (!isPdfCancel(error)) throw error;
      }
    };
  }, [bytes, currentPage, pdf]);

  if (!data) return null;

  async function onFile(file: File) {
    const buffer = new Uint8Array(await file.arrayBuffer());
    setBytes(buffer);
    if (!data) return;
    const nextExt = file.name.split('.').pop()?.toLowerCase();
    const { storageName: _stale, ...restMeta } = data.meta;
    const meta: DocumentMeta = {
      ...restMeta,
      displayName: file.name,
      ...(file.type ? { mime: file.type } : {}),
      ...(nextExt ? { extension: nextExt } : {}),
    };
    const textual = isTextual(nextExt ?? '', file.type);
    const text = textual ? new TextDecoder().decode(buffer) : data.text;
    const next: NodeData = {
      kind: 'document',
      meta,
      ...(text !== undefined ? { text } : {}),
      ...(isSheet(nextExt ?? '', file.type) && text
        ? { spreadsheet: sheetPreview(text, nextExt === 'tsv' ? '\t' : ',') }
        : {}),
    };
    setCurrentPage(1);
    await updateNodeData(id, next);
  }

  async function extract() {
    if (!bytes || !data) {
      setStatus('Upload a file first');
      return;
    }
    if (extractLockRef.current || extracting) return;
    extractLockRef.current = true;
    setExtracting(true);
    setStatus('');
    try {
      if (pdf) {
        const result = await extractPdfTextAndPages(bytes);
        setPageCount(result.pageCount);
        await updateNodeData(id, { ...data, text: result.markdown });
        setStatus(`${result.pageCount} pages extracted`);
        return;
      }
      const text = await runLocalOcr(bytes);
      await updateNodeData(id, { ...data, text });
      setStatus('OCR complete');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Extract failed');
    } finally {
      extractLockRef.current = false;
      setExtracting(false);
    }
  }

  async function triggerUpload() {
    if (uploadLockRef.current || uploading) return;
    uploadLockRef.current = true;
    setUploading(true);
    setStatus('Opening...');
    try {
      if (api.isTauriRuntime()) {
        const grants = await api.pickFiles();
        const board = useBoardStore.getState().document;
        if (!board || grants.length === 0) {
          setStatus('');
          return;
        }
        const saved = await api.importNodeFiles(board.id, id, grants.map((grant) => grant.grant), board.revision);
        useBoardStore.getState().adoptReloadedBoard(saved);
        setBytes(null);
      } else {
        fileRef.current?.click();
      }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Upload failed');
    } finally {
      setStatus((current) => (current === 'Opening...' ? '' : current));
      uploadLockRef.current = false;
      setUploading(false);
    }
  }

  async function reveal() {
    if (revealLockRef.current || revealing) return;
    revealLockRef.current = true;
    setRevealing(true);
    setStatus('Opening...');
    try {
      const board = useBoardStore.getState().document;
      if (!board) {
        setStatus('');
        return;
      }
      await api.revealNodeFile(board.id, id);
      setStatus('');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'Open failed');
    } finally {
      revealLockRef.current = false;
      setRevealing(false);
    }
  }

  async function openFile() {
    if (openLockRef.current || opening) return;
    openLockRef.current = true;
    setOpening(true);
    setStatus('Opening...');
    const requestBoardId = useBoardStore.getState().document?.id ?? '';
    const controller = new AbortController();
    openControllersRef.current.add(controller);
    try {
      if (!api.isTauriRuntime()) {
        if (bytes) {
          if (!mountedRef.current) return;
          const mime = data?.meta.mime ?? 'application/octet-stream';
          const blob = new Blob([new Uint8Array(bytes)], { type: mime });
          const objectUrl = URL.createObjectURL(blob);
          trackObjectUrl(objectUrl);
          window.open(objectUrl, '_blank', 'noopener');
          if (mountedRef.current) setStatus('');
          return;
        }
        if (mountedRef.current) setStatus('Preview cannot open this file');
        return;
      }
      const board = useBoardStore.getState().document;
      const storageName = data?.meta.storageName;
      if (!board || board.id !== requestBoardId || !storageName) {
        if (mountedRef.current) setStatus('');
        return;
      }
      if (mountedRef.current && useBoardStore.getState().document?.id === requestBoardId) {
        setStatus('Use Reveal in folder to open this file.');
      }
      return;
    } catch (error) {
      if (!mountedRef.current || useBoardStore.getState().document?.id !== requestBoardId) return;
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setStatus(error instanceof Error ? error.message : 'Open failed');
    } finally {
      openControllersRef.current.delete(controller);
      openLockRef.current = false;
      if (mountedRef.current) setOpening(false);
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

  function insertGridRow(at: number | undefined): void {
    if (!grid) return;
    const blank = grid.headers.map(() => '');
    const rows = grid.rows.map((row) => [...row]);
    const index = at === undefined ? rows.length : Math.min(Math.max(0, at + 1), rows.length);
    rows.splice(index, 0, blank);
    setGrid({ headers: [...grid.headers], rows });
    setActiveCell({ row: index, column: Math.min(activeCell?.column ?? 0, Math.max(0, grid.headers.length - 1)) });
  }

  function deleteGridRow(at: number | undefined): void {
    if (!grid || grid.rows.length === 0) return;
    const index = at === undefined ? grid.rows.length - 1 : Math.min(Math.max(0, at), grid.rows.length - 1);
    const rows = grid.rows.map((row) => [...row]).filter((_row, rowIndex) => rowIndex !== index);
    setGrid({ headers: [...grid.headers], rows });
    setActiveCell({ row: Math.min(index, Math.max(0, rows.length - 1)), column: Math.min(activeCell?.column ?? 0, Math.max(0, grid.headers.length - 1)) });
  }

  function insertGridColumn(at: number | undefined): void {
    if (!grid) return;
    const index = at === undefined ? grid.headers.length : Math.min(Math.max(0, at + 1), grid.headers.length);
    const headers = [...grid.headers];
    headers.splice(index, 0, `Column ${grid.headers.length + 1}`);
    const rows = grid.rows.map((row) => {
      const cells = [...row];
      cells.splice(index, 0, '');
      return cells;
    });
    setGrid({ headers, rows });
    setActiveCell({ row: Math.min(activeCell?.row ?? 0, Math.max(0, rows.length - 1)), column: index });
  }

  function deleteGridColumn(at: number | undefined): void {
    if (!grid || grid.headers.length <= 1) return;
    const index = at === undefined ? grid.headers.length - 1 : Math.min(Math.max(0, at), grid.headers.length - 1);
    const headers = grid.headers.filter((_header, headerIndex) => headerIndex !== index);
    const rows = grid.rows.map((row) => row.filter((_cell, cellIndex) => cellIndex !== index));
    setGrid({ headers, rows });
    setActiveCell({ row: Math.min(activeCell?.row ?? 0, Math.max(0, rows.length - 1)), column: Math.min(index, Math.max(0, headers.length - 1)) });
  }

  async function saveGrid() {
    if (!grid || !data) return;
    const savedFingerprint = JSON.stringify(grid);
    const identity = gridIdentity;
    const delimiter = extension === 'tsv' ? '\t' : ',';
    const text = serializeDelimited([grid.headers, ...grid.rows], delimiter);
    await updateNodeData(id, {
      ...data,
      text,
      spreadsheet: { headers: grid.headers, rows: grid.rows, truncated: false },
    });
    if (gridIdentityRef.current !== identity) return;
    setCleanGridFingerprint(savedFingerprint);
    setStatus('Saved');
  }

  const showCanvas = pdf && bytes !== null && !previewFailed;
  const showBadge = !showCanvas && !(sheet && grid);
  const activePage = pageCount === null ? currentPage : Math.min(Math.max(1, currentPage), pageCount);
  const hasFile = bytes !== null || Boolean(data.meta.storageName);
  const hasText = Boolean(data.text?.trim());

  async function openFileBadge() {
    if (!hasFile) {
      await triggerUpload();
      return;
    }
    if (!api.isTauriRuntime()) {
      if (!bytes) {
        await triggerUpload();
        return;
      }
      await extract();
      return;
    }
    await reveal();
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      className="bs-dog-ear"
      menuItems={[
        {
          label: 'Open file',
          disabled: !hasFile || opening || revealing || api.isTauriRuntime(),
          title: api.isTauriRuntime() ? 'Use Reveal in folder to open this file.' : undefined,
          onClick: () => void openFile(),
        },
        {
          label: 'Open in default app',
          disabled: true,
          title: 'Use Reveal in folder to open this file.',
          onClick: () => undefined,
        },
        { label: revealLabel(), disabled: !hasFile || revealing, onClick: () => void reveal() },
      ]}
      title={data.meta.displayName || 'Document'}
      minWidth={296}
      minHeight={320}
      onTitleChange={(title) => void updateNodeData(id, { ...data, meta: { ...data.meta, displayName: title } })}
    >
      <div className="nowheel nopan overscroll-contain flex min-h-0 flex-1 flex-col gap-2 overflow-auto px-3 pb-3">
        {showCanvas ? <canvas ref={canvasRef} className="w-full rounded-lg" /> : <canvas ref={canvasRef} className="hidden" />}
        {showBadge ? (
          <div className="flex min-h-48 flex-1 flex-col items-center justify-center gap-3 text-center">
            <button
              type="button"
              className="bs-doc-badge nodrag nopan inline-flex cursor-pointer items-center gap-2 rounded-xl px-3 py-2 transition-[filter,transform,box-shadow] duration-100 hover:brightness-110 hover:shadow-md active:scale-[0.96] disabled:cursor-not-allowed disabled:opacity-45"
              style={{ background: fileBadge(extension, data.meta.mime).color, color: '#FFFFFF', boxShadow: '0 1px 2px rgba(0,0,0,0.12)' }}
              title={hasFile ? 'Open or extract file' : 'Upload file'}
              aria-label={hasFile ? 'Open or extract file' : 'Upload file'}
              disabled={uploading || extracting || revealing}
              onClick={() => void openFileBadge()}
            >
              <FileText {...icon} color="#FFFFFF" />
              <span className="whitespace-nowrap" style={{ fontSize: 13 }}>{fileBadge(extension, data.meta.mime).label}</span>
            </button>
            <p className="max-w-[92%] line-clamp-2" style={{ color: 'var(--bs-secondary)', fontSize: 12, lineHeight: '17px' }}>
              {hasText ? data.text : 'Click to upload a file'}
            </p>
          </div>
        ) : null}
        {showCanvas && pageCount !== null && pageCount > 1 ? (
          <div className="nodrag nopan flex items-center justify-center gap-2" style={{ fontSize: 12, color: 'var(--bs-secondary)' }}>
            <button type="button" aria-label="Previous page" disabled={currentPage <= 1} onClick={() => setCurrentPage((page) => Math.max(1, page - 1))}>←</button>
            <span>{activePage} / {pageCount}</span>
            <button type="button" aria-label="Next page" disabled={currentPage >= pageCount} onClick={() => setCurrentPage((page) => Math.min(pageCount, page + 1))}>→</button>
          </div>
        ) : null}
        {sheet && grid ? (
          <div className="overflow-auto">
            <table className="w-full border-collapse" style={{ fontSize: 12 }}>
              <thead>
                <tr>
                  {grid.headers.map((header, index) => (
                    <th key={`h-${index}`} style={{ borderBottom: '1px solid var(--bs-border)' }}>
                      <input
                        aria-label={`Header ${index + 1}`}
                        value={header}
                        className="nodrag nopan nowheel w-full bg-transparent px-1 py-1 outline-none"
                        style={{ color: 'var(--bs-secondary)' }}
                        onChange={(event) => {
                          const headers = [...grid.headers];
                          headers[index] = event.target.value;
                          setGrid({ ...grid, headers });
                        }}
                      />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grid.rows.map((row, rowIndex) => (
                  <tr key={`r-${rowIndex}`}>
                    {grid.headers.map((_header, column) => (
                      <td key={`c-${rowIndex}-${column}`} style={{ borderBottom: '1px solid var(--bs-border)' }}>
                        <input
                          aria-label={`Row ${rowIndex + 1} column ${column + 1}`}
                          value={row[column] ?? ''}
                          onFocus={() => setActiveCell({ row: rowIndex, column })}
                          className="nodrag nopan nowheel w-full bg-transparent px-1 py-1 outline-none"
                          style={{ color: 'var(--bs-ink)' }}
                          onChange={(event) => {
                            const rows = grid.rows.map((cells) => [...cells]);
                            const current = rows[rowIndex] ?? [];
                            current[column] = event.target.value;
                            rows[rowIndex] = current;
                            setGrid({ ...grid, rows });
                          }}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape') {
                              event.currentTarget.blur();
                              return;
                            }
                            const direction = event.key === 'Enter' ? (event.shiftKey ? -1 : 1) : 0;
                            const horizontal = event.key === 'Tab' ? (event.shiftKey ? -1 : 1) : 0;
                            if (direction === 0 && horizontal === 0) return;
                            event.preventDefault();
                            const nextRow = rowIndex + direction;
                            const nextColumn = column + horizontal;
                            const target = event.currentTarget.closest('table')?.querySelector<HTMLInputElement>(`input[aria-label="Row ${nextRow + 1} column ${nextColumn + 1}"]`);
                            target?.focus();
                          }}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="nodrag nopan mt-2 flex flex-wrap gap-1">
              <button type="button" onClick={() => insertGridRow(activeCell?.row)}>+ Row</button>
              <button type="button" onClick={() => deleteGridRow(activeCell?.row)}>Delete row</button>
              <button type="button" onClick={() => insertGridColumn(activeCell?.column)}>+ Col</button>
              <button type="button" onClick={() => deleteGridColumn(activeCell?.column)}>Delete col</button>
              <button type="button" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void saveGrid()}>Save</button>
            </div>
          </div>
        ) : null}
        {!sheet && markdown && data.text ? (
          <div className="bs-prose">
            <SafeMarkdown text={data.text} />
          </div>
        ) : null}
        {!sheet && !markdown && !showBadge && data.text ? (
          <pre className="bs-prose whitespace-pre-wrap" style={{ margin: 0 }}>
            {data.text}
          </pre>
        ) : null}
        {status ? <p style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{status}</p> : null}
      </div>
      <div className="bs-card-actions nodrag nopan flex gap-1 px-2 pb-2">
        <Action label="Extract" onClick={() => void extract()} disabled={extracting}>
          <ScanText {...icon} />
        </Action>
        <Action label={uploading ? 'Opening...' : 'Upload'} onClick={() => void triggerUpload()} disabled={uploading}>
          <Upload {...icon} />
        </Action>
        <Action label={opening ? 'Opening...' : api.isTauriRuntime() ? 'Open in default app' : 'Open'} onClick={() => void openFile()} disabled={opening || revealing || !hasFile || api.isTauriRuntime()} title={api.isTauriRuntime() ? 'Use Reveal in folder to open this file.' : undefined}>
          <FileText {...icon} />
        </Action>
        <Action label={revealing ? 'Opening...' : revealLabel()} onClick={() => void reveal()} disabled={revealing || opening || !hasFile}>
          <FolderOpen {...icon} />
        </Action>
        <input
          ref={fileRef}
          type="file"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (!file) {
              uploadLockRef.current = false;
              setUploading(false);
              setStatus('');
              return;
            }
            void onFile(file)
              .catch((error) => {
                setStatus(error instanceof Error ? error.message : 'Upload failed');
              })
              .finally(() => {
                uploadLockRef.current = false;
                setUploading(false);
                setStatus('');
              });
          }}
        />
      </div>
    </NodeShell>
  );
}

function Action({ label, onClick, children, disabled = false, title }: { label: string; onClick: () => void; children: ReactNode; disabled?: boolean; title?: string }) {
  return (
    <button
      type="button"
      className="bs-btn-subtle nodrag nopan inline-flex items-center gap-1 whitespace-nowrap rounded-lg px-2 py-1"
      style={{ color: 'var(--bs-secondary)', fontSize: 12 }}
      disabled={disabled}
      title={title}
      onClick={onClick}
    >
      {children}
      {label}
    </button>
  );
}

function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData;
  if (data?.platform) return /windows/i.test(data.platform);
  return /windows/i.test(navigator.platform ?? '') || /windows/i.test(navigator.userAgent);
}

function extensionOf(meta: DocumentMeta): string {
  if (meta.extension) return meta.extension.toLowerCase().replace(/^\./, '');
  const index = meta.displayName.lastIndexOf('.');
  return index >= 0 ? meta.displayName.slice(index + 1).toLowerCase() : '';
}

function isSheet(extension: string, mime: string | undefined): boolean {
  return extension === 'csv' || extension === 'tsv' || (mime ?? '').includes('csv') || (mime ?? '').includes('tab-separated');
}

function isTextual(extension: string, mime: string): boolean {
  return mime.startsWith('text/') || ['md', 'markdown', 'csv', 'tsv', 'txt', 'json', 'xml'].includes(extension);
}

function fileBadge(extension: string, mime?: string): { label: string; color: string } {
  if (extension === 'pdf' || (mime ?? '').includes('pdf')) return { label: 'PDF', color: '#EF4444' };
  if (['doc', 'docx'].includes(extension)) return { label: 'DOC', color: '#3B82F6' };
  if (['xlsx', 'csv', 'tsv'].includes(extension) || isSheet(extension, mime)) return { label: 'SHEET', color: '#10B981' };
  if (extension === 'pptx') return { label: 'PPT', color: '#F97316' };
  if (['json', 'xml'].includes(extension)) return { label: extension.toUpperCase(), color: '#EAB308' };
  if (extension === 'epub') return { label: 'EPUB', color: '#14B8A6' };
  return { label: extension.toUpperCase() || 'FILE', color: '#52525B' };
}

function isPdfCancel(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  return error.name === 'RenderingCancelledException';
}

function revealLabel(): string {
  return isWindowsPlatform() ? 'Show in Explorer' : 'Reveal in Finder';
}

function gridFrom(data: Extract<NodeData, { kind: 'document' }>, extension: string): Grid {
  if (data.spreadsheet) {
    return { headers: [...data.spreadsheet.headers], rows: data.spreadsheet.rows.map((row) => [...row]) };
  }
  return rowsToGrid(parseDelimited(data.text ?? '', extension === 'tsv' ? '\t' : ','));
}

function sheetPreview(text: string, delimiter: string): { headers: string[]; rows: string[][]; truncated: boolean } {
  const grid = rowsToGrid(parseDelimited(text, delimiter));
  return { ...grid, truncated: false };
}

function rowsToGrid(rows: string[][]): Grid {
  if (rows.length === 0) return { headers: ['Column 1'], rows: [['']] };
  const [headers, ...body] = rows;
  return { headers: headers ?? [], rows: body };
}
