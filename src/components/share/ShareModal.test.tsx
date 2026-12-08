/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ShareModal } from './ShareModal';
import { api } from '../../lib/api';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import type { BoardDocument } from '../../lib/bindings';
vi.mock('../nodes/NodeShell', () => ({ canvasNodeLabel: () => 'Card' }));
const board: BoardDocument = { id:'b_test',name:'My Board',revision:1,viewMode:'canvas',lastViewport:{x:0,y:0,zoom:1},createdAt:0,updatedAt:0,nodes:[{id:'n_note',type:'note',position:{x:0,y:0},data:{kind:'note',markdown:'# Findings\n\nOriginal finding',size:'portrait',version:1}}],edges:[] };
let host: HTMLDivElement;
let root: Root;
let copied: ReturnType<typeof vi.fn>;
const originalConfig=useSettingsStore.getState().config;
beforeEach(async () => {
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  useBoardStore.setState({ document: structuredClone(board) });
  useSettingsStore.setState({config:{...originalConfig,providers:[],defaultChatModel:undefined}});
  // Local exports must work even while remote preparation never resolves.
  vi.spyOn(api,'sharePrepare').mockImplementation(() => new Promise(() => {}));
  vi.spyOn(api,'editTextAi').mockResolvedValue();
  copied=vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator',{clipboard:{writeText:copied}});
  host=document.createElement('div');document.body.append(host);root=createRoot(host);
  await act(async () => root.render(<ShareModal />));
});
afterEach(async () => {
  await act(async () => root.unmount());host.remove();vi.restoreAllMocks();vi.unstubAllGlobals();
  useSettingsStore.setState({config:originalConfig});
});
function button(label:string):HTMLButtonElement {
  const match=[...host.querySelectorAll('button')].find(item=>item.textContent?.trim()===label);
  if(!match) throw new Error(`Missing ${label}`);return match;
}
async function click(label:string) { await act(async () => button(label).click()); }
function configureAi() {
  useSettingsStore.setState({config:{...originalConfig,defaultChatModel:{providerId:'test',modelId:'model'},providers:[{id:'test',kind:'openAi',displayName:'Test',enabled:true}]}});
}
it('copies immediately without AI, with honest brief confirmation',async () => {
  await click('마크다운 복사');
  expect(copied).toHaveBeenCalledWith('# My Board\n\n## Findings\n\nOriginal finding\n');
  expect(host.textContent).toContain('마크다운 복사됨');expect(api.editTextAi).not.toHaveBeenCalled();
});
it('keeps export available when AI has no configured provider',async () => {
  await click('AI 요약 추가');expect(host.textContent).toContain('AI 모델을 설정하면');
  await click('마크다운 복사');expect(copied).toHaveBeenCalledTimes(1);expect(api.editTextAi).not.toHaveBeenCalled();
});
it('downloads a Markdown file directly without AI',async () => {
  const create=vi.fn().mockReturnValue('blob:test');const revoke=vi.fn();
  vi.stubGlobal('URL', {createObjectURL:create,revokeObjectURL:revoke});
  let filename='';
  vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(function(this:HTMLAnchorElement){filename=this.download;});
  await click('마크다운 내보내기 (.md)');
  expect(filename).toBe('my-board.md');expect(create.mock.calls[0]?.[0]).toBeInstanceOf(Blob);expect(api.editTextAi).not.toHaveBeenCalled();
});
it('adds an optional streamed summary and discards it after board content changes',async () => {
  configureAi();
  vi.mocked(api.editTextAi).mockImplementation(async (_request,onEvent)=>{onEvent({type:'textDelta',text:'A concise finding.'});});
  await click('AI 요약 추가');await click('마크다운 복사');
  expect(copied.mock.calls[0]?.[0]).toContain('## 핵심 요약\n\nA concise finding.');
  await act(async () => useBoardStore.setState({document:{...board,name:'Changed board'}}));
  await click('마크다운 복사');expect(copied.mock.calls[1]?.[0]).not.toContain('핵심 요약');
});
it('does not export partial failed summaries or block plain copying',async () => {
  configureAi();
  vi.mocked(api.editTextAi).mockImplementation(async (_request,onEvent)=>{onEvent({type:'textDelta',text:'Partial'});onEvent({type:'error',message:'Provider unavailable'});});
  await click('AI 요약 추가');await click('마크다운 복사');
  expect(copied.mock.calls[0]?.[0]).not.toContain('Partial');expect(host.textContent).toContain('Markdown은 그대로 내보낼 수 있습니다.');
});
it('summarizes visible nested cards, but never hidden container contents',async () => {
  configureAi();
  const note=board.nodes[0];
  const nested:BoardDocument={...board,nodes:[{...note,parentId:'n_group'},{id:'n_group',type:'group',position:{x:0,y:0},data:{kind:'group',title:'Group'}}]};
  await act(async () => useBoardStore.setState({document:nested}));
  vi.mocked(api.editTextAi).mockImplementation(async (_request,onEvent)=>{onEvent({type:'textDelta',text:'Nested summary'});});
  await click('AI 요약 추가');expect(api.editTextAi).toHaveBeenCalledTimes(1);
  const hide=[...host.querySelectorAll<HTMLButtonElement>('button[aria-label="Card 숨기기"]')].at(-1);
  if(!hide) throw new Error('Missing hide control');
  await act(async () => hide.click());
  await click('마크다운 복사');expect(copied.mock.calls[0]?.[0]).not.toContain('Nested summary');
});
it('exports JSON Canvas (.canvas) with current share choices', async () => {
  const spy = vi.spyOn(api, 'shareExportJsonCanvas').mockResolvedValue({
    fileName: 'my-board.canvas',
    byteLen: 128,
    audit: { totalImages: 0, readyImages: 0, skippedImages: 0, redactedSecrets: 0, strippedPaths: 0 },
  });
  await click('.canvas 내보내기 (JSON Canvas)');
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy.mock.calls[0]?.[0]).toBe('b_test');
  expect(host.textContent).toContain('Saved my-board.canvas');
});
