/** @vitest-environment jsdom */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RightDocumentDrawer } from './RightDocumentDrawer';
import { resetBoardSessionForTests, useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import type { PageView } from '../../modules/vellote/types';

const editorMock = vi.hoisted(() => ({
  html: '',
  update: () => {},
  setContent: vi.fn(),
}));
vi.mock('@tiptap/react', () => ({
  EditorContent: () => null,
  useEditor: (options: { onUpdate: (event: { editor: { getHTML: () => string } }) => void }) => {
    editorMock.update = () => options.onUpdate({ editor: { getHTML: () => editorMock.html } });
    return { isActive: () => false, commands: { setContent: editorMock.setContent } };
  },
}));
vi.mock('./EditWithAiPopover', () => ({ EditWithAiPopover: () => null, htmlToMarkdown: (value: string) => value, markdownToHtml: (value: string) => value }));
vi.mock('../../modules/vellote/BacklinksPanel', () => ({ BacklinksPanel: () => null }));

let root: Root;
let host: HTMLDivElement;
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  resetBoardSessionForTests();
  useModulesStore.setState({ activePageId: null, pageDrafts: {}, pageDraftRevisions: {}, pageViews: {} });
  editorMock.setContent.mockClear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await useBoardStore.getState().loadInitial();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
async function openNote() {
  const board = useBoardStore.getState().document!;
  const note = board.nodes.find((node) => node.data.kind === 'note')!;
  useBoardStore.getState().setActiveNoteId(note.id);
  await act(async () => root.render(<RightDocumentDrawer />));
  await act(async () => { editorMock.html = 'Unsaved local text'; editorMock.update(); });
  return { board, note };
}
function button(label: string): HTMLButtonElement {
  const found = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)
    ?? [...host.querySelectorAll('button')].find((item) => item.textContent === label);
  if (!found) throw new Error(`Missing button ${label}`);
  return found;
}

it('keeps the editor open and its draft dirty until save succeeds', async () => {
  let finish!: (result: { status: 'saved' }) => void;
  const save = vi.spyOn(useBoardStore.getState(), 'updateNoteMarkdownSafe').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const { note } = await openNote();
  await act(async () => button('Close note editor').click());
  expect(useBoardStore.getState().activeNoteId).toBe(note.id);
  expect(save).toHaveBeenCalledTimes(1);
  await act(async () => { finish({ status: 'saved' }); });
  expect(useBoardStore.getState().activeNoteId).toBeNull();
});

it('preserves local draft and shows conflict choices after a rejected rebase', async () => {
  const save = vi.spyOn(useBoardStore.getState(), 'updateNoteMarkdownSafe')
    .mockResolvedValueOnce({ status: 'conflict', remoteMarkdown: 'Remote text' })
    .mockResolvedValueOnce({ status: 'saved' });
  const { board, note } = await openNote();
  await act(async () => button('Close note editor').click());
  expect(host.textContent).toContain('This note changed remotely');
  expect(editorMock.setContent).not.toHaveBeenCalled();
  await act(async () => button('Keep mine').click());
  expect(save).toHaveBeenLastCalledWith(board.id, note.id, 'Remote text', 'Unsaved local text');
});

it('keeps failed saves dirty so closing retries the same local draft', async () => {
  const save = vi.spyOn(useBoardStore.getState(), 'updateNoteMarkdownSafe')
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ status: 'saved' });
  const { board, note } = await openNote();
  await act(async () => button('Close note editor').click());
  expect(useBoardStore.getState().activeNoteId).toBe(note.id);
  await act(async () => button('Close note editor').click());
  expect(save).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenLastCalledWith(board.id, note.id, expect.any(String), 'Unsaved local text');
  expect(useBoardStore.getState().activeNoteId).toBeNull();
});

it('saves edits made during an in-flight save before closing', async () => {
  let finish!: (result: { status: 'saved' }) => void;
  const save = vi.spyOn(useBoardStore.getState(), 'updateNoteMarkdownSafe')
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
    .mockResolvedValueOnce({ status: 'saved' });
  const { board, note } = await openNote();
  await act(async () => button('Close note editor').click());
  await act(async () => { editorMock.html = 'Newer draft'; editorMock.update(); });
  await act(async () => { finish({ status: 'saved' }); });
  expect(save).toHaveBeenLastCalledWith(board.id, note.id, 'Unsaved local text', 'Newer draft');
  expect(useBoardStore.getState().activeNoteId).toBeNull();
});

it('flushes cleanup using the editing board identity after switching boards', async () => {
  const save = vi.spyOn(useBoardStore.getState(), 'updateNoteMarkdownSafe').mockResolvedValue({ status: 'saved' });
  const { board, note } = await openNote();
  await act(async () => useBoardStore.setState({ document: { ...board, id: 'cloned-board' } }));
  expect(save).toHaveBeenCalledWith(board.id, note.id, expect.any(String), 'Unsaved local text');
  expect(useBoardStore.getState().document?.id).toBe('cloned-board');
});

it('restores page A unsaved title and body after mounting page B', async () => {
  const page = (pageId: string): PageView => ({ pageId, title: pageId, markdown: 'Saved', revision: 1, author: null, tags: [], statusId: null, tasks: [], createdAt: '', updatedAt: '', contentSha256: '', provenance: null, history: [] });
  useModulesStore.setState({ pageViews: { A: page('A'), B: page('B') }, activePageId: 'A' });
  await act(async () => root.render(<RightDocumentDrawer />));
  const edit = async (selector: string, value: string) => {
    const input = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    const prototype = input instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    await act(async () => {
      Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  await edit('input', 'Unsaved title');
  await edit('textarea', 'Unsaved markdown');
  await act(async () => useModulesStore.setState({ activePageId: 'B' }));
  expect(host.querySelector('textarea')?.value).toBe('Saved');
  await act(async () => useModulesStore.setState({ activePageId: 'A' }));
  expect(host.querySelector('input')?.value).toBe('Unsaved title');
  expect(host.querySelector('textarea')?.value).toBe('Unsaved markdown');
});
