import { useEffect, useRef, useState } from 'react';
import type { Editor } from '@tiptap/react';
import { ArrowUp } from 'lucide-react';
import DOMPurify from 'dompurify';
import type { EditPreset } from '../../lib/bindings';
import { api } from '../../lib/api';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';

const icon = { strokeWidth: 1.75, size: 14 } as const;

const PRESETS: Array<{ id: EditPreset; label: string }> = [
  { id: 'refine', label: 'Refine' },
  { id: 'shorten', label: 'Shorten' },
  { id: 'polish', label: 'Polish' },
];

const LANGUAGE_CLASS = /^language-[a-zA-Z0-9_-]+$/;
const LANGUAGE_TOKEN = /^[a-zA-Z0-9_-]+$/;
const SAFE_HREF = /^(?:https?:\/\/|mailto:|node:|page:)/i;

const PURIFY = {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 's', 'code', 'pre', 'h1', 'h2', 'h3', 'ul', 'ol', 'li', 'blockquote', 'a', 'hr'],
  ALLOWED_ATTR: ['href', 'class', 'data-language'],
  ALLOWED_URI_REGEXP: /^(?:https?:|mailto:|node:|page:)/i,
};

let strictMarkdownAttrs = false;

DOMPurify.addHook('uponSanitizeAttribute', (node, data) => {
  if (!strictMarkdownAttrs) return;
  if (data.attrName === 'class') {
    const tag = node.tagName;
    if ((tag !== 'CODE' && tag !== 'PRE') || !LANGUAGE_CLASS.test(data.attrValue)) data.keepAttr = false;
  }
  if (data.attrName === 'data-language') {
    if (node.tagName !== 'CODE' || !LANGUAGE_TOKEN.test(data.attrValue)) data.keepAttr = false;
  }
  if (data.attrName === 'href' && !isSafeHref(data.attrValue)) data.keepAttr = false;
});

type Anchor = { from: number; to: number; text: string; top: number; left: number };

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function purify(html: string): string {
  strictMarkdownAttrs = true;
  try {
    return DOMPurify.sanitize(html, PURIFY);
  } finally {
    strictMarkdownAttrs = false;
  }
}

function decodeHtml(text: string): string {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
}

function isSafeHref(value: string): boolean {
  const href = value.trim();
  return SAFE_HREF.test(href) && !/[\u0000-\u001f\u007f<>"']/.test(href);
}

function inlineHtml(text: string): string {
  let safe = escapeHtml(text);
  const codes: string[] = [];
  safe = safe.replace(/`([^`]+)`/g, (_match, code: string) => {
    const token = `\u0000CODE${codes.length}\u0000`;
    codes.push(`<code>${code}</code>`);
    return token;
  });
  safe = safe.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (match, label: string, href: string) => {
    const rawHref = decodeHtml(href);
    if (!isSafeHref(rawHref)) return match;
    return `<a href="${escapeHtml(rawHref)}">${label}</a>`;
  });
  safe = safe.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  safe = safe.replace(/~~([^~]+)~~/g, '<s>$1</s>');
  safe = safe.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
  return safe.replace(/\u0000CODE(\d+)\u0000/g, (_match, index: string) => codes[Number(index)] ?? '');
}

function listMarker(line: string): { indent: number; kind: 'ul' | 'ol'; content: string } | null {
  const match = /^(\s*)(?:[-*]|\d+\.)\s+(.*)$/.exec(line);
  if (!match) return null;
  return { indent: match[1]?.length ?? 0, kind: /^\s*\d+\./.test(line) ? 'ol' : 'ul', content: match[2] ?? '' };
}

function isHr(line: string): boolean {
  return /^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line.trim());
}

function isTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes('|') && !trimmed.startsWith('```');
}

function isTableSeparator(line: string): boolean {
  const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|');
  return cells.length > 0 && cells.every((cell) => /^\s*:?-{3,}:?\s*$/.test(cell));
}

function isTableStart(lines: string[], index: number): boolean {
  return isTableRow(lines[index] ?? '') && isTableSeparator(lines[index + 1] ?? '');
}

function isBlockStart(line: string): boolean {
  return /^(#{1,3})\s+/.test(line) || line.startsWith('> ') || listMarker(line) !== null || line.startsWith('```') || isHr(line);
}

function languageAttributes(info: string): string {
  if (!LANGUAGE_TOKEN.test(info)) return '';
  return ` class="language-${info}" data-language="${info}"`;
}

function parseList(lines: string[], start: number, minIndent: number): { html: string; index: number } | null {
  const first = listMarker(lines[start] ?? '');
  if (!first || first.indent < minIndent) return null;
  const indent = first.indent;
  const kind = first.kind;
  const items: string[] = [];
  let index = start;
  while (index < lines.length) {
    const current = lines[index] ?? '';
    if (current.trim() === '') break;
    const marker = listMarker(current);
    if (!marker || marker.indent !== indent || marker.kind !== kind) break;
    index += 1;
    const body = [marker.content];
    while (index < lines.length) {
      const next = lines[index] ?? '';
      if (next.trim() === '') break;
      const nextMarker = listMarker(next);
      if (nextMarker && nextMarker.indent <= indent) break;
      if (nextMarker && nextMarker.indent > indent) break;
      if (!next.startsWith(' ') && !next.startsWith('\t')) break;
      body.push(next.trim());
      index += 1;
    }
    const nested = parseList(lines, index, indent + 1);
    const nestedHtml = nested ? nested.html : '';
    if (nested) index = nested.index;
    items.push(`<li>${inlineHtml(body.join('\n')).replaceAll('\n', '<br>')}${nestedHtml}</li>`);
  }
  if (items.length === 0) return null;
  const tag = kind === 'ol' ? 'ol' : 'ul';
  return { html: `<${tag}>${items.join('')}</${tag}>`, index };
}

export function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const parts: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (line.trim() === '') {
      index += 1;
      continue;
    }
    if (isHr(line)) {
      parts.push('<hr>');
      index += 1;
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1]?.length ?? 1;
      parts.push(`<h${level}>${inlineHtml(heading[2] ?? '')}</h${level}>`);
      index += 1;
      continue;
    }
    if (line.startsWith('> ')) {
      const quoted: string[] = [];
      while (index < lines.length && (lines[index] ?? '').startsWith('> ')) {
        quoted.push((lines[index] ?? '').slice(2));
        index += 1;
      }
      parts.push(`<blockquote><p>${quoted.map((item) => inlineHtml(item)).join('<br>')}</p></blockquote>`);
      continue;
    }
    if (line.startsWith('```')) {
      const info = /^```([a-zA-Z0-9_-]+)/.exec(line)?.[1] ?? '';
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? '').startsWith('```')) {
        code.push(lines[index] ?? '');
        index += 1;
      }
      if (index < lines.length) index += 1;
      parts.push(`<pre><code${languageAttributes(info)}>${escapeHtml(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (isTableStart(lines, index)) {
      const rows: string[] = [];
      while (index < lines.length && (lines[index] ?? '').trim() !== '' && isTableRow(lines[index] ?? '')) {
        rows.push(lines[index] ?? '');
        index += 1;
      }
      parts.push(`<pre class="language-markdown-table"><code class="language-markdown-table">${escapeHtml(rows.join('\n'))}</code></pre>`);
      continue;
    }
    const list = parseList(lines, index, 0);
    if (list) {
      parts.push(list.html);
      index = list.index;
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && (lines[index] ?? '').trim() !== '' && !isBlockStart(lines[index] ?? '') && !isTableStart(lines, index)) {
      paragraph.push(lines[index] ?? '');
      index += 1;
    }
    parts.push(`<p>${paragraph.map((item) => inlineHtml(item)).join('<br>')}</p>`);
  }
  return purify(parts.join(''));
}

function inlineMarkdown(element: HTMLElement): string {
  let result = '';
  element.childNodes.forEach((child) => {
    result += nodeToMarkdown(child);
  });
  return result;
}

function listMarkdown(list: HTMLElement, kind: 'ul' | 'ol', indent = 0): string {
  const items = [...list.children].filter((child): child is HTMLElement => child instanceof HTMLElement && child.tagName === 'LI');
  const pad = ' '.repeat(indent);
  return `${items
    .map((item, index) => {
      const marker = kind === 'ol' ? `${index + 1}. ` : '- ';
      const inline: string[] = [];
      const nested: string[] = [];
      item.childNodes.forEach((child) => {
        if (child instanceof HTMLElement && child.tagName === 'UL') nested.push(listMarkdown(child, 'ul', indent + 2).replace(/\n$/, ''));
        else if (child instanceof HTMLElement && child.tagName === 'OL') nested.push(listMarkdown(child, 'ol', indent + 2).replace(/\n$/, ''));
        else inline.push(nodeToMarkdown(child));
      });
      const head = `${pad}${marker}${inline.join('').replace(/\n+$/g, '')}`;
      return nested.length > 0 ? `${head}\n${nested.join('\n')}` : head;
    })
    .join('\n')}\n`;
}

function codeLanguage(element: HTMLElement): string {
  const code = element.tagName === 'CODE' ? element : element.querySelector('code');
  const dataLanguage = code?.getAttribute('data-language') ?? '';
  if (LANGUAGE_TOKEN.test(dataLanguage)) return dataLanguage;
  const className = `${element.getAttribute('class') ?? ''} ${code?.getAttribute('class') ?? ''}`;
  const match = className.split(/\s+/).find((item) => LANGUAGE_CLASS.test(item));
  return match ? match.slice('language-'.length) : '';
}

function nodeToMarkdown(node: globalThis.Node): string {
  if (node.nodeType === globalThis.Node.TEXT_NODE) return node.textContent ?? '';
  if (!(node instanceof HTMLElement)) return '';
  const tag = node.tagName;
  if (tag === 'H1') return `# ${inlineMarkdown(node).trim()}\n\n`;
  if (tag === 'H2') return `## ${inlineMarkdown(node).trim()}\n\n`;
  if (tag === 'H3') return `### ${inlineMarkdown(node).trim()}\n\n`;
  if (tag === 'P') return `${inlineMarkdown(node).trim()}\n\n`;
  if (tag === 'BR') return '\n';
  if (tag === 'UL') return `${listMarkdown(node, 'ul')}\n`;
  if (tag === 'OL') return `${listMarkdown(node, 'ol')}\n`;
  if (tag === 'BLOCKQUOTE') {
    const body = inlineMarkdown(node).trim();
    return `${body
      .split('\n')
      .map((line) => `> ${line}`)
      .join('\n')}\n\n`;
  }
  if (tag === 'PRE') {
    const language = codeLanguage(node);
    const body = node.textContent ?? '';
    if (language === 'markdown-table') return `${body}\n\n`;
    return `\`\`\`${language}\n${body}\n\`\`\`\n\n`;
  }
  if (tag === 'HR') return '---\n\n';
  if (tag === 'A') {
    const href = node.getAttribute('href') ?? '';
    const label = inlineMarkdown(node);
    return isSafeHref(href) ? `[${label}](${href})` : label;
  }
  if (tag === 'STRONG' || tag === 'B') return `**${inlineMarkdown(node)}**`;
  if (tag === 'EM' || tag === 'I') return `*${inlineMarkdown(node)}*`;
  if (tag === 'S' || tag === 'DEL' || tag === 'STRIKE') return `~~${inlineMarkdown(node)}~~`;
  if (tag === 'CODE') {
    const language = codeLanguage(node);
    if (language) return `\`\`\`${language}\n${node.textContent ?? ''}\n\`\`\`\n\n`;
    return `\`${node.textContent ?? ''}\``;
  }
  if (tag === 'LI') return inlineMarkdown(node);
  let nested = '';
  node.childNodes.forEach((child) => {
    nested += nodeToMarkdown(child);
  });
  return nested;
}

export function htmlToMarkdown(html: string): string {
  if (typeof DOMParser === 'undefined') return '';
  const doc = new DOMParser().parseFromString(purify(html), 'text/html');
  let result = '';
  doc.body.childNodes.forEach((child) => {
    result += nodeToMarkdown(child);
  });
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

function replacementContent(text: string): string {
  if (!text.includes('\n') && !isBlockStart(text)) return purify(inlineHtml(text));
  return markdownToHtml(text);
}

type EditWithAiPopoverProps = {
  editor: Editor;
  boardId: string;
  nodeId: string;
};

export function EditWithAiPopover({ editor, boardId, nodeId }: EditWithAiPopoverProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const keepRef = useRef(false);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const lastViewport = useBoardStore((state) => state.document?.lastViewport);

  useEffect(() => {
    function capture(): void {
      const { from, to } = editor.state.selection;
      if (from === to) {
        if (keepRef.current) return;
        setAnchor(null);
        return;
      }
      const text = editor.state.doc.textBetween(from, to, '\n');
      if (text.trim().length === 0) {
        setAnchor(null);
        return;
      }
      keepRef.current = false;
      const coords = editor.view.coordsAtPos(from);
      setAnchor({ from, to, text, top: coords.top, left: coords.left });
    }
    const dom = editor.view.dom;
    const onMouseDown = (): void => {
      keepRef.current = false;
    };
    editor.on('selectionUpdate', capture);
    dom.addEventListener('mousedown', onMouseDown);
    return () => {
      editor.off('selectionUpdate', capture);
      dom.removeEventListener('mousedown', onMouseDown);
    };
  }, [editor]);

  useEffect(() => {
    if (!anchor) return;
    const reposition = (): void => {
      const { from, to } = editor.state.selection;
      const currentText = editor.state.doc.textBetween(from, to, '\n');
      if (currentText !== anchor.text) {
        setAnchor(null);
        return;
      }
      const coords = editor.view.coordsAtPos(anchor.from);
      setAnchor((current) => (current && current.top === coords.top && current.left === coords.left ? current : current ? { ...current, top: coords.top, left: coords.left } : current));
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    const dom = editor.view.dom;
    dom.addEventListener('scroll', reposition);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      dom.removeEventListener('scroll', reposition);
    };
  }, [anchor, editor, lastViewport]);

  if (!anchor) return null;

  const below = anchor.top < 200;
  const left = Math.min(Math.max(8, anchor.left), window.innerWidth - 336);

  async function submit(preset?: EditPreset): Promise<void> {
    if (!anchor || busy) return;
    const typed = instruction.trim();
    if (!preset && typed.length === 0) return;
    const board = useBoardStore.getState().document;
    if (!board || board.id !== boardId) return;
    setBusy(true);
    setError('');
    let next = '';
    let failed = '';
    const range = { from: anchor.from, to: anchor.to };
    try {
      await api.editTextAi(
        {
          boardId,
          nodeId,
          instruction: preset ?? typed,
          selection: anchor.text,
          baseRevision: board.revision,
          ...(preset ? { preset } : {}),
        },
        (event) => {
          if (event.type === 'textDelta') next += event.text;
          if (event.type === 'error') failed = event.message;
        },
      );
      const replacement = next.trim();
      if (!replacement) {
        setError(failed || 'The edit returned no text.');
        return;
      }
      const size = editor.state.doc.content.size;
      if (range.from < 0 || range.to > size || range.from > range.to) {
        setError('The selection changed before the edit finished.');
        return;
      }
      const currentText = editor.state.doc.textBetween(range.from, range.to, '\n');
      if (currentText !== anchor.text) {
        setError('The selection changed before the edit finished.');
        return;
      }
      editor.chain().focus().insertContentAt({ from: range.from, to: range.to }, replacementContent(replacement)).run();
      keepRef.current = false;
      setAnchor(null);
      setInstruction('');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The edit failed.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-label="Edit with AI"
      className="fixed z-[60] w-80 p-2"
      style={{
        top: anchor.top,
        left,
        transform: below ? 'translateY(24px)' : 'translateY(calc(-100% - 8px))',
        background: 'var(--bs-card)',
        border: '1px solid var(--bs-border)',
        borderRadius: 14,
        boxShadow: 'var(--bs-node-shadow)',
        color: 'var(--bs-ink)',
      }}
      onMouseDown={(event) => {
        keepRef.current = true;
        const target = event.target;
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return;
        event.preventDefault();
      }}
    >
      <form
        className="flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          value={instruction}
          aria-label="Edit with AI"
          placeholder="Edit with AI..."
          disabled={busy}
          className="min-w-0 flex-1 bg-transparent px-1 py-1 outline-none"
          style={{ fontSize: 'var(--bs-ui-size)' }}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isImeConfirm(event)) event.preventDefault();
          }}
        />
        <button
          type="submit"
          className="inline-flex h-7 w-7 items-center justify-center rounded-full disabled:opacity-40"
          style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
          aria-label="Submit edit"
          disabled={busy || instruction.trim().length === 0}
        >
          <ArrowUp {...icon} />
        </button>
      </form>
      <div className="mt-1.5 flex gap-1">
        {PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            disabled={busy}
            className="rounded-full px-2 py-0.5 disabled:opacity-40"
            style={{ background: 'var(--bs-well)', color: 'var(--bs-secondary)', fontSize: 12 }}
            onClick={() => void submit(preset.id)}
          >
            {preset.label}
          </button>
        ))}
      </div>
      {busy ? (
        <p className="px-1 pt-1" style={{ color: 'var(--bs-muted)', fontSize: 12 }}>
          Editing...
        </p>
      ) : null}
      {error ? (
        <p className="px-1 pt-1" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
          {error}
        </p>
      ) : null}
    </div>
  );
}
