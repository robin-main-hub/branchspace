import type { BoardDocument, BoardNode } from './bindings';
import type { PageView, StatusCatalog } from '../modules/vellote/types';

export type BoardMarkdownOptions = {
  hiddenNodeIds?: string[];
  aiSummary?: string;
  pages?: Readonly<Record<string, PageView>>;
  statuses?: StatusCatalog;
};

function statusName(statusId: string | null, statuses: StatusCatalog | undefined): string | null {
  if (!statusId || !statuses) return null;
  return statuses.statuses.find((status) => status.id === statusId)?.name ?? null;
}

const EXPORT_SECRET_PATTERN = new RegExp(
  [
    '-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----',
    '\\bgithub_pat_[A-Za-z0-9_]{20,}',
    '\\bgh[opsu]_[A-Za-z0-9]{20,}',
    '\\bAKIA[0-9A-Z]{16}',
    '\\bxai-[A-Za-z0-9_-]{20,}',
    '\\bgsk_[A-Za-z0-9]{20,}',
    '\\bpplx-[A-Za-z0-9]{20,}',
    '\\bhf_[A-Za-z0-9]{20,}',
    '\\bsk_live_[A-Za-z0-9]{16,}',
    '\\bsk_test_[A-Za-z0-9]{16,}',
    '\\bsk-ant-[A-Za-z0-9_-]{20,}',
    '\\bsk-[A-Za-z0-9_-]{8,}',
    '\\bAIza[0-9A-Za-z_-]{30,}',
    '\\bxox[baprs]-[A-Za-z0-9-]{10,}',
    '\\beyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}',
    '\\bBearer\\s+[A-Za-z0-9._-]{8,}',
  ].join('|'),
  'g',
);

/** A portable, deterministic reading view. No IDs, metadata, or AI calls. */
export function buildBoardMarkdown(
  document: BoardDocument,
  options: BoardMarkdownOptions = {},
): string {
  const clean = (text: string): string => text
    .replace(/\[([^\]]*)\]\((?:branchspace:\/\/|#)(?:[^)]*)\)/g, '$1')
    .replace(/\bbranchspace:\/\/[^\s)]+/g, '')
    .replace(/\bn_[A-Za-z0-9_-]+\b/g, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(EXPORT_SECRET_PATTERN, '[redacted]')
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
      case 'page': {
        const cached = data.title?.trim() ?? '';
        const live = data.pageId ? options.pages?.[data.pageId] : undefined;
        if (!live) {
          heading = title(cached, '페이지');
          body = '이 기기에 없는 문서';
          break;
        }
        heading = title(live.title.trim() || cached, '페이지');
        const done = live.tasks.filter((task) => task.checked).length;
        const total = live.tasks.length;
        const status = statusName(live.statusId, options.statuses);
        const lines = [
          status ? `상태: ${status}` : '',
          live.tags.length > 0 ? `태그: ${live.tags.join(', ')}` : '',
          `완료: ${done}/${total}`,
          live.markdown,
        ].filter((line) => line.trim().length > 0);
        body = lines.join('\n\n');
        break;
      }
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
