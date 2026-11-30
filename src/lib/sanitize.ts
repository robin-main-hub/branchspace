import DOMPurify from 'dompurify';

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'node:']);

const DISALLOWED_URL_CHARS =
  /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\\]/;

const SVG_CONFIG: {
  USE_PROFILES: { svg: true; svgFilters: true };
  FORBID_TAGS: string[];
  FORBID_CONTENTS: string[];
  KEEP_CONTENT: false;
} = {
  USE_PROFILES: { svg: true, svgFilters: true },
  FORBID_TAGS: ['foreignObject', 'foreignobject', 'script'],
  FORBID_CONTENTS: ['foreignObject', 'foreignobject', 'script'],
  KEEP_CONTENT: false,
};

let svgAttributeHookInstalled = false;

function installSvgAttributeHook(): void {
  if (svgAttributeHookInstalled) return;
  svgAttributeHookInstalled = true;
  DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
    if (node.nodeType === 1 && /^on/i.test(data.attrName)) {
      data.keepAttr = false;
    }
  });
}

export function sanitizeMarkdownUrl(url: string): string | null {
  const trimmed = url.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
  if (DISALLOWED_URL_CHARS.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) return null;
  return parsed.href;
}

export function sanitizeSvg(rawSvg: string): string {
  if (!DOMPurify.isSupported) {
    throw new Error('SVG sanitization requires a DOM');
  }
  installSvgAttributeHook();
  return DOMPurify.sanitize(rawSvg, SVG_CONFIG);
}

function isEscapedCodePoint(codePoint: number): boolean {
  if (codePoint >= 0x202a && codePoint <= 0x202e) return true;
  if (codePoint >= 0x2066 && codePoint <= 0x2069) return true;
  if (codePoint >= 0x200b && codePoint <= 0x200f) return true;
  if (codePoint === 0xfeff) return true;
  const isControl =
    (codePoint >= 0x00 && codePoint <= 0x1f) || (codePoint >= 0x7f && codePoint <= 0x9f);
  if (!isControl) return false;
  return (
    codePoint !== 0x09 &&
    codePoint !== 0x0a &&
    codePoint !== 0x0b &&
    codePoint !== 0x0c &&
    codePoint !== 0x0d &&
    codePoint !== 0x85
  );
}

function escapeCodePoint(codePoint: number): string {
  return `\\u${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function escapeApprovalPreview(text: string): { safe: string; byteLength: number } {
  let safe = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    safe += isEscapedCodePoint(codePoint) ? escapeCodePoint(codePoint) : character;
  }
  return {
    safe,
    byteLength: new TextEncoder().encode(text).byteLength,
  };
}

export async function renderMermaidStrict(id: string, definition: string): Promise<string> {
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
  });
  const rendered = await mermaid.render(id, definition);
  return sanitizeSvg(rendered.svg);
}
