import type { BoardDocument, BoardNode } from './bindings';

/** A portable, deterministic reading view. No IDs, metadata, or AI calls. */
export function buildBoardMarkdown(
  document: BoardDocument,
  options: { hiddenNodeIds?: string[]; aiSummary?: string } = {},
): string {
  const clean = (text: string): string => text
    .replace(/\[([^\]]*)\]\((?:branchspace:\/\/|#)(?:[^)]*)\)/g, '$1')
    .replace(/\bbranchspace:\/\/[^\s)]+/g, '')
    .replace(/\bn_[A-Za-z0-9_-]+\b/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b(?:sk-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|AKIA[0-9A-Z]{8,}|Bearer\s+[A-Za-z0-9._-]{8,})/g, '[redacted]')
    .replace(/(?:\/Users\/[^\s'"]+|\/home\/[^\s'"]+|[A-Za-z]:\\[^\s'"]+)/g, '[local path]')
    .trim();
  const title = (text: string, fallback: string): string => clean(text).replace(/^#+\s*/, '').replace(/[\r\n]+/g, ' ').trim() || fallback;
  const sections = [`# ${title(document.name, 'Untitled board')}`];
  const summary = clean(options.aiSummary ?? '');
  if (summary) sections.push(`## 핵심 요약\n\n${summary}`);
  function card(node: BoardNode): string | null {
    const data = node.data;
    let heading: string;
    let body: string;
    switch (data.kind) {
      case 'note': {
        const markdown = data.markdown.trim();
        const first = markdown.split('\n')[0] ?? '';
        const hasHeading = /^#{1,6}\s+/.test(first);
        heading = title(hasHeading ? first : '', '노트');
        body = hasHeading ? markdown.slice(first.length).trim() : markdown;
        break;
      }
      case 'chat':
        heading = title(data.title ?? '', '대화');
        body = data.messages.flatMap((message) => {
          if (message.role !== 'user' && message.role !== 'assistant') return [];
          const text = message.parts.flatMap((part) => part.kind === 'text' ? [part.text] : []).join('\n').trim();
          return text ? [`**${message.role === 'user' ? '사용자' : 'AI'}**\n\n${text}`] : [];
        }).join('\n\n');
        break;
      case 'document':
        heading = title(data.meta.displayName, '문서');
        body = data.text ?? '';
        break;
      case 'webpage':
        heading = title(data.title ?? '', '웹페이지');
        body = [data.url, data.markdown || data.excerpt].filter(Boolean).join('\n\n');
        break;
      case 'mediaPost':
        heading = title(data.title ?? '', '미디어');
        body = [data.url, data.transcript].filter(Boolean).join('\n\n');
        break;
      default:
        return null;
    }
    const content = clean(body);
    return `## ${heading}${content ? `\n\n${content}` : ''}`;
  }
  for (const node of visibleBoardNodes(document, options.hiddenNodeIds)) {
    const section = card(node);
    if (section) sections.push(section);
  }
  return `${sections.join('\n\n')}\n`;
}

/** Hide complete containers, including descendants stored before their parent. */
export function visibleBoardNodes(document: BoardDocument, hiddenNodeIds: string[] = []): BoardNode[] {
  const hidden = new Set(hiddenNodeIds);
  // A hidden container also hides its children, irrespective of array order.
  let changed = true;
  while (changed) {
    changed = false;
    for (const node of document.nodes) {
      if (node.parentId && hidden.has(node.parentId) && !hidden.has(node.id)) {
        hidden.add(node.id);
        changed = true;
      }
    }
  }
  return document.nodes.filter((node) => !hidden.has(node.id));
}
