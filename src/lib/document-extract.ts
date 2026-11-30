import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import pdfWorkerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import tesseractWorkerSrc from 'tesseract.js/dist/worker.min.js?url';
import tesseractCoreSrc from 'tesseract.js-core/tesseract-core-simd-lstm.wasm.js?url';

interface PdfTextItem {
  str: string;
  hasEOL: boolean;
}

interface PdfMarkedContent {
  type: string;
}

interface OcrWorker {
  recognize(image: string): Promise<{ data: { text: string } }>;
  terminate(): Promise<unknown>;
}

interface OcrModule {
  createWorker(
    langs?: string,
    oem?: number,
    options?: {
      workerPath?: string;
      corePath?: string;
      langPath?: string;
      workerBlobURL?: boolean;
      gzip?: boolean;
    },
  ): Promise<OcrWorker>;
}

function cloneBytes(bytes: Uint8Array): Uint8Array {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function openPdf(bytes: Uint8Array) {
  GlobalWorkerOptions.workerSrc = pdfWorkerSrc;
  const task = getDocument({
    data: cloneBytes(bytes),
    isEvalSupported: false,
    useSystemFonts: true,
  });
  return task.promise;
}

function textContentToPage(items: ReadonlyArray<PdfTextItem | PdfMarkedContent>): string {
  let page = '';
  for (const item of items) {
    if (!('str' in item)) continue;
    page += item.str;
    if (item.hasEOL) page += '\n';
  }
  return page.trim();
}

function pagesToMarkdown(pages: string[]): string {
  return pages
    .map((page, index) => {
      const body = page.trim();
      const heading = `## Page ${index + 1}`;
      return body.length > 0 ? `${heading}\n\n${body}` : heading;
    })
    .join('\n\n');
}

export async function extractPdfTextAndPages(bytes: Uint8Array): Promise<{
  pageCount: number;
  markdown: string;
  pages: string[];
}> {
  const pdf = await openPdf(bytes);
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      pages.push(textContentToPage(content.items));
    }
    return {
      pageCount: pdf.numPages,
      pages,
      markdown: pagesToMarkdown(pages),
    };
  } finally {
    await pdf.destroy();
  }
}

export async function renderPdfPageToCanvas(
  bytes: Uint8Array,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale = 1,
): Promise<void> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new Error(`PDF page ${pageNumber} is out of range.`);
  }
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new Error('PDF render scale must be a positive number.');
  }
  const pdf = await openPdf(bytes);
  try {
    if (pageNumber > pdf.numPages) {
      throw new Error(`PDF page ${pageNumber} is out of range (1-${pdf.numPages}).`);
    }
    const page = await pdf.getPage(pageNumber);
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.ceil(viewport.width));
    canvas.height = Math.max(1, Math.ceil(viewport.height));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D context is unavailable.');
    await page.render({ canvasContext: context, viewport }).promise;
  } finally {
    await pdf.destroy();
  }
}

function errorText(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return 'unknown error';
}

function isOfflineAssetError(detail: string): boolean {
  const lower = detail.toLowerCase();
  return (
    lower.includes('traineddata') ||
    lower.includes('lang') ||
    lower.includes('fetch') ||
    lower.includes('network') ||
    lower.includes('offline') ||
    lower.includes('wasm') ||
    lower.includes('tesseractcore') ||
    lower.includes('failed to load') ||
    lower.includes('404')
  );
}

function mapOcrError(lang: string, error: unknown): Error {
  const detail = errorText(error);
  if (isOfflineAssetError(detail)) {
    return new Error(`Local OCR language data for "${lang}" is unavailable offline. ${detail}`);
  }
  return new Error(`Local OCR failed: ${detail}`);
}

function readDefault(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && 'default' in value) return value.default;
  return undefined;
}

function isOcrModule(value: unknown): value is OcrModule {
  if (typeof value !== 'object' || value === null || !('createWorker' in value)) return false;
  return typeof value.createWorker === 'function';
}

function resolveOcrModule(imported: unknown): OcrModule {
  if (isOcrModule(imported)) return imported;
  const fallback = readDefault(imported);
  if (isOcrModule(fallback)) return fallback;
  throw new Error('Local OCR is unavailable offline. tesseract.js did not load.');
}

function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return 'image/gif';
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return 'application/octet-stream';
}

function bytesToDataUrl(bytes: Uint8Array, mime: string): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize);
    let part = '';
    for (const byte of chunk) part += String.fromCharCode(byte);
    binary += part;
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

async function toOcrImage(source: Blob | Uint8Array | string): Promise<string> {
  if (typeof source === 'string') return source;
  if (source instanceof Uint8Array) return bytesToDataUrl(source, sniffImageMime(source));
  const bytes = new Uint8Array(await source.arrayBuffer());
  const mime = source.type.length > 0 ? source.type : sniffImageMime(bytes);
  return bytesToDataUrl(bytes, mime);
}

export function tessdataLangPath(): string {
  const base = import.meta.env.BASE_URL;
  return new URL(`${base}tessdata/`, window.location.href).href;
}

export async function runLocalOcr(imageSource: Blob | Uint8Array | string, lang = 'eng'): Promise<string> {
  let imported: unknown;
  try {
    imported = await import('tesseract.js');
  } catch (error) {
    throw new Error(`Local OCR is unavailable offline. ${errorText(error)}`);
  }

  const ocr = resolveOcrModule(imported);
  const image = await toOcrImage(imageSource);
  let worker: OcrWorker | undefined;
  try {
    worker = await ocr.createWorker(lang, undefined, {
      workerPath: tesseractWorkerSrc,
      corePath: tesseractCoreSrc,
      langPath: tessdataLangPath(),
      workerBlobURL: false,
      gzip: false,
    });
    const result = await worker.recognize(image);
    return result.data.text;
  } catch (error) {
    throw mapOcrError(lang, error);
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Recognition already settled; ignore worker shutdown failures.
      }
    }
  }
}
