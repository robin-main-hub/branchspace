import { describe, expect, it } from 'vitest';
import type { BoardDocument, BoardNode, NodeData } from '../bindings';
import { buildBoardMarkdown } from '../board-markdown';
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
    const document=board([node('n_note',{kind:'note',markdown:'Token sk-abcdefgh12345 /Users/alice/private.txt',size:'portrait',version:1})]);
    expect(buildBoardMarkdown(document,{aiSummary:'  '})).not.toContain('핵심 요약');
    const result=buildBoardMarkdown(document,{aiSummary:'Main finding'});
    expect(result).toContain('## 핵심 요약\n\nMain finding');
    expect(result).not.toMatch(/sk-abcdefgh|\/Users\/alice/);
  });
});
