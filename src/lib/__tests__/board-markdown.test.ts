import { describe, expect, it } from 'vitest';
import type { BoardDocument, BoardNode, NodeData } from '../bindings';
import type { PageView, StatusCatalog, TaskItem } from '../../modules/vellote/types';
import { buildBoardMarkdown } from '../board-markdown';

function task(index: number, checked: boolean, text: string): TaskItem {
  return { index, line: index + 1, depth: 0, checked, text };
}

function pageView(pageId: string, title: string, markdown: string, statusId: string | null, tags: readonly string[], tasks: readonly TaskItem[]): PageView {
  return {
    pageId,
    title,
    markdown,
    revision: 1,
    author: null,
    tags,
    statusId,
    tasks,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    contentSha256: 'page',
    provenance: null,
    history: [],
  };
}

const statuses: StatusCatalog = {
  schemaVersion: 1,
  revision: 1,
  statuses: [{ id: 'doing', name: 'Doing', color: 'sage' }],
  removed: [],
};
const node = (id: string, data: NodeData): BoardNode => ({id, type: data.kind, position: {x: 0,y: 0}, data});
const board = (nodes: BoardNode[] = []): BoardDocument => ({id:'b_internal',name:'Research notes',revision:1,viewMode:'canvas',lastViewport:{x:0,y:0,zoom:1},createdAt:0,updatedAt:0,nodes,edges:[]});
describe('buildBoardMarkdown', () => {
  it('exports an empty board without required fields or a summary', () => {
    expect(buildBoardMarkdown(board())).toBe('# Research notes\n');
  });
  it('renders all readable card kinds and chat turns in board order', () => {
    const document = board([
      node('n_9f4e1234',{kind:'note',markdown:'# Idea\n\nUseful **idea**.',version:1,size:'portrait'}),
      node('n_chat',{kind:'chat',title:'Discussion',chatMode:'chat',contextMode:'smart',isStreaming:false,messages:[
        {id:'m_one',role:'user',parts:[{kind:'text',text:'Question?'}],createdAt:0,isStreaming:false},
        {id:'m_two',role:'assistant',parts:[{kind:'reasoning',text:'Private reasoning'},{kind:'text',text:'Answer.'}],createdAt:0,isStreaming:false},
      ]}),
      node('n_doc',{kind:'document',meta:{displayName:'Report',mime:'text/plain'},text:'Report body'}),
      node('n_web',{kind:'webpage',title:'Article',url:'https://example.com',markdown:'Article body'}),
      node('n_media',{kind:'mediaPost',platform:'youtube',url:'https://example.com/video',title:'Interview',transcript:'Spoken words'}),
    ]);
    const result=buildBoardMarkdown(document);
    for(const value of ['## Idea','Useful **idea**.','## Discussion','**사용자**','Question?','**AI**','Answer.','## Report','Report body','## Article','Article body','## Interview','Spoken words']) expect(result).toContain(value);
    expect(result).not.toMatch(/n_9f4e|m_one|b_internal|Private reasoning/);
    expect(result).toBe(buildBoardMarkdown(document));
    expect(document.nodes[0].data).toHaveProperty('markdown','# Idea\n\nUseful **idea**.');
  });
  it('omits hidden cards and their descendants, without dangling internal links', () => {
    const child={...node('n_child',{kind:'note',markdown:'Hidden child',size:'portrait',version:1}),parentId:'n_group'};
    const document=board([node('n_group',{kind:'group',title:'Hidden group'}),child,node('n_visible',{kind:'note',markdown:'See [card](branchspace://node/n_child) and n_9f4e1234',size:'portrait',version:1})]);
    const result=buildBoardMarkdown(document,{hiddenNodeIds:['n_group']});
    expect(result).not.toMatch(/Hidden|n_child|n_9f4e1234|branchspace:\/\//);
    expect(result).toContain('card');
  });
  it('adds a summary only when nonblank and strips secrets and local paths', () => {
    const document=board([node('n_note',{kind:'note',markdown:'Token sk-abcdefgh12345 /Users/robin/private.txt',size:'portrait',version:1})]);
    expect(buildBoardMarkdown(document,{aiSummary:'  '})).not.toContain('핵심 요약');
    const result=buildBoardMarkdown(document,{aiSummary:'Main finding'});
    expect(result).toContain('## 핵심 요약\n\nMain finding');
    expect(result).not.toMatch(/sk-abcdefgh|\/Users\/robin/);
  });
  it('exports a live page title, status name, tags, done/total, and body', () => {
    const document = board([
      node('n_page', { kind: 'page', pageId: 'page-live', title: 'Cached title' }),
    ]);
    const result = buildBoardMarkdown(document, {
      pages: {
        'page-live': pageView('page-live', 'Live title', 'Page body', 'doing', ['research', 'canvas'], [task(0, true, 'Done'), task(1, false, 'Open')]),
      },
      statuses,
    });
    expect(result).toContain('## Live title');
    expect(result).toContain('상태: Doing');
    expect(result).toContain('태그: research, canvas');
    expect(result).toContain('완료: 1/2');
    expect(result).toContain('Page body');
    expect(result).not.toContain('Cached title');
    expect(result).not.toContain('doing');
  });
  it('uses the cached title and an unavailable notice when the page is missing', () => {
    const document = board([
      node('n_missing', { kind: 'page', pageId: 'page-missing', title: 'Cached brief' }),
    ]);
    const result = buildBoardMarkdown(document, { pages: {} });
    expect(result).toContain('## Cached brief');
    expect(result).toContain('이 기기에 없는 문서');
    expect(result).not.toContain('완료:');
  });
  it('redacts supported provider key shapes without touching benign tokens', () => {
    const keys = [
      `xai-${'a1B2'.repeat(7)}`,
      `sk-ant-api03-${'c3D4'.repeat(7)}`,
      `sk-proj-${'e5F6'.repeat(7)}`,
      `gsk_${'g7H8'.repeat(7)}`,
      `pplx-${'i9J0'.repeat(7)}`,
      `AIza${'k1L2'.repeat(9)}`,
      `github_pat_${'m3N4'.repeat(7)}`,
    ];
    const document = board([
      node('n_keys', {
        kind: 'note',
        markdown: `Keys:\n${keys.join('\n')}\nBenign: sk-short xai-team task-list`,
        size: 'portrait',
        version: 1,
      }),
    ]);
    const result = buildBoardMarkdown(document);
    for (const key of keys) {
      expect(result).not.toContain(key);
    }
    expect(result).toContain('[redacted]');
    expect(result).toContain('Benign: sk-short xai-team task-list');
  });
});
