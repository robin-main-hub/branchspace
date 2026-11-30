import { useEffect, useRef, useState, type ReactNode } from 'react';
import Placeholder from '@tiptap/extension-placeholder';
import { EditorContent, useEditor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { Bold, Code, Heading1, Heading2, Heading3, Italic, List, ListOrdered, ListTodo, Minus, Quote, SquareCode, Strikethrough, X } from 'lucide-react';
import type { Editor } from '@tiptap/react';
import { useBoardStore } from '../../store/board-store';
import { EditWithAiPopover, htmlToMarkdown, markdownToHtml } from './EditWithAiPopover';
import { useModulesStore, reportModuleError } from '../../store/modules-store';
import { BacklinksPanel } from '../../modules/vellote/BacklinksPanel';
import { PageHistoryPanel } from '../../modules/vellote/PageHistoryPanel';
import type { LinkSource, PageView } from '../../modules/vellote/types';
import { copyText } from '../../lib/clipboard';
import { StatusPill } from '../../modules/vellote/status/StatusPill';
import { TagChips } from '../../modules/vellote/tags/TagChips';

const icon = { strokeWidth: 1.75, size: 15 } as const;

const PLACEHOLDER_CSS = `
.bs-editor .ProseMirror { min-height: 100%; outline: none; }
.bs-editor .ProseMirror p.is-editor-empty:first-child::before {
  content: attr(data-placeholder);
  float: left;
  height: 0;
  pointer-events: none;
  color: var(--bs-muted);
}
.bs-editor .ProseMirror h1 { font-size: 28px; line-height: 1.25; font-weight: 600; margin: 0.6em 0 0.3em; }
.bs-editor .ProseMirror h2 { font-size: 22px; line-height: 1.3; font-weight: 600; margin: 0.7em 0 0.3em; }
.bs-editor .ProseMirror h3 { font-size: 18px; line-height: 1.35; font-weight: 600; margin: 0.7em 0 0.3em; }
.bs-editor .ProseMirror p { margin: 0.35em 0; }
.bs-editor .ProseMirror ul, .bs-editor .ProseMirror ol { margin: 0.4em 0; padding-left: 1.3em; }
.bs-editor .ProseMirror blockquote { margin: 0.6em 0; padding-left: 0.9em; border-left: 2px solid var(--bs-border); color: var(--bs-secondary); }
.bs-editor .ProseMirror code { font-family: var(--bs-font-mono); font-size: var(--bs-mono-size); background: var(--bs-well); border-radius: 4px; padding: 0 0.25em; }
`;

function ToolbarButton({
  label,
  pressed,
  onClick,
  children,
}: {
  label: string;
  pressed: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className="inline-flex h-7 w-7 items-center justify-center rounded-md"
      style={{ background: pressed ? 'var(--bs-well)' : 'transparent', color: 'var(--bs-ink)' }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function NoteEditor({ nodeId, boardId, markdown }: { nodeId: string; boardId: string; markdown: string }) {
  const widthMode = useModulesStore((state) => state.drawerWidthMode);
  const [closeWarning, setCloseWarning] = useState(false);
  const setActiveNoteId = useBoardStore((state) => state.setActiveNoteId);
  const timer = useRef<number | null>(null);
  const pending = useRef<string | null>(null);
  const seeded = useRef(markdown);
  const baseMarkdownRef = useRef(markdown);
  const draftMarkdownRef = useRef(markdown);
  const remoteMarkdownRef = useRef(markdown);
  const lastPersistedRef = useRef(markdown);
  const dirtyRef = useRef(false);
  const conflictRef = useRef(false);
  const nodeIdRef = useRef(nodeId);
  const boardIdRef = useRef(boardId);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const savingMarkdownRef = useRef<string | null>(null);
  const [, setDirty] = useState(false);
  const [conflict, setConflict] = useState(false);
  const closeRef = useRef<() => void>(() => undefined);

  async function flush(expected = baseMarkdownRef.current): Promise<boolean> {
    if (savingRef.current) {
      if (!await savingRef.current) return false;
      return dirtyRef.current ? flush() : true;
    }
    if (!dirtyRef.current) return true;
    const value = pending.current ?? draftMarkdownRef.current;
    savingMarkdownRef.current = value;
    const saving = (async () => {
      try {
        const result = await useBoardStore.getState().updateNoteMarkdownSafe(boardIdRef.current, nodeIdRef.current, expected, value);
        if (result.status === 'conflict') {
          remoteMarkdownRef.current = result.remoteMarkdown;
          conflictRef.current = true;
          setConflict(true);
          return false;
        }
        baseMarkdownRef.current = value;
        lastPersistedRef.current = value;
        dirtyRef.current = draftMarkdownRef.current !== value;
        if (!dirtyRef.current) pending.current = null;
        conflictRef.current = false;
        setConflict(false);
        setDirty(dirtyRef.current);
        return true;
      } catch (error) {
        reportModuleError(error);
        return false;
      } finally {
        savingMarkdownRef.current = null;
        savingRef.current = null;
      }
    })();
    savingRef.current = saving;
    return saving;
  }

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        heading: { levels: [1, 2, 3] },
        link: { openOnClick: false, protocols: ['node', 'page'] },
      }),
      Placeholder.configure({ placeholder: '작성을 시작하세요…' }),
    ],
    content: markdownToHtml(seeded.current),
    shouldRerenderOnTransaction: true,
    editorProps: {
      attributes: {
        class: 'bs-prose',
        'aria-label': '노트 문서',
      },
    },
    onUpdate: ({ editor: instance }) => {
      const next = htmlToMarkdown(instance.getHTML());
      pending.current = next;
      draftMarkdownRef.current = next;
      dirtyRef.current = true;
      setDirty(true);
      if (conflictRef.current) return;
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        timer.current = null;
        if (conflictRef.current || !dirtyRef.current) return;
        void flush();
      }, 450);
    },
  });

  useEffect(() => {
    return () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      if (dirtyRef.current && !conflictRef.current) {
        void flush();
      }
    };
  }, [boardId, nodeId]);

  useEffect(() => {
    if (markdown === baseMarkdownRef.current || markdown === lastPersistedRef.current || markdown === savingMarkdownRef.current) return;
    if (!dirtyRef.current) {
      editor?.commands.setContent(markdownToHtml(markdown), { emitUpdate: false });
      baseMarkdownRef.current = markdown;
      lastPersistedRef.current = markdown;
      draftMarkdownRef.current = markdown;
      remoteMarkdownRef.current = markdown;
      pending.current = null;
      return;
    }
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    remoteMarkdownRef.current = markdown;
    conflictRef.current = true;
    setConflict(true);
  }, [editor, markdown]);

  useEffect(() => {
    function onKey(event: KeyboardEvent): void {
      if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape') return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="menu"], [data-radix-popper-content-wrapper]')) return;
      event.preventDefault();
      closeRef.current();
    }
    window.addEventListener('keydown', onKey);
    const onClose = () => closeRef.current();
    window.addEventListener('branchspace:close-document', onClose);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('branchspace:close-document', onClose); };
  }, []);

  async function close(): Promise<void> {
    if (conflictRef.current) { setCloseWarning(true); return; }
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (dirtyRef.current && !conflictRef.current) {
      if (!await flush()) return;
      if (dirtyRef.current && !await flush()) return;
    }
    if (useBoardStore.getState().document?.id === boardIdRef.current) setActiveNoteId(null);
  }
  closeRef.current = close;

  async function keepMine(): Promise<void> {
    if (await flush(remoteMarkdownRef.current)) setCloseWarning(false);
  }

  function loadRemote(next?: string): void {
    const remote = next ?? remoteMarkdownRef.current;
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    editor?.commands.setContent(markdownToHtml(remote), { emitUpdate: false });
    baseMarkdownRef.current = remote;
    lastPersistedRef.current = remote;
    draftMarkdownRef.current = remote;
    remoteMarkdownRef.current = remote;
    pending.current = null;
    conflictRef.current = false;
    dirtyRef.current = false;
    setConflict(false);
    setDirty(false);
    setCloseWarning(false);
  }

  async function copyMineAndLoadRemote(): Promise<void> {
    const mine = pending.current ?? draftMarkdownRef.current;
    await copyText(mine);
    loadRemote();
  }

  return (
    <aside
      className="bs-editor"
      aria-label="노트 편집기"
      style={{
        position: 'fixed',
        right: 12,
        top: 56,
        bottom: 12,
        width: widthMode === 'drawer' ? 460 : widthMode === 'half' ? '50vw' : '92vw',
        maxWidth: 'calc(100vw - 24px)',
        borderRadius: 16,
        boxShadow: 'var(--bs-node-shadow)',
        border: '1px solid var(--bs-border)',
        background: 'var(--bs-card)',
        zIndex: 35,
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      <style>{PLACEHOLDER_CSS}</style>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2" style={{ borderBottom: '1px solid var(--bs-border)', fontSize: 12 }}>
        <DrawerWidthButton />
        <button type="button" disabled={conflict} onClick={() => void useModulesStore.getState().promoteNote(nodeId, pending.current ?? draftMarkdownRef.current).catch(reportModuleError)}>문서로 승격</button>
      </div>
      <div
        className="flex items-center gap-0.5 px-2 py-2"
        style={{ borderBottom: '1px solid var(--bs-border)' }}
        role="toolbar"
        aria-label="서식"
      >
        <HeadingButtons editor={editor} />
        <Divider />
        <ToolbarButton label="굵게" pressed={editor.isActive('bold')} onClick={() => editor.chain().focus().toggleBold().run()}>
          <Bold {...icon} />
        </ToolbarButton>
        <ToolbarButton label="기울임" pressed={editor.isActive('italic')} onClick={() => editor.chain().focus().toggleItalic().run()}>
          <Italic {...icon} />
        </ToolbarButton>
        <ToolbarButton label="취소선" pressed={editor.isActive('strike')} onClick={() => editor.chain().focus().toggleStrike().run()}>
          <Strikethrough {...icon} />
        </ToolbarButton>
        <ToolbarButton label="코드" pressed={editor.isActive('code')} onClick={() => editor.chain().focus().toggleCode().run()}>
          <Code {...icon} />
        </ToolbarButton>
        <Divider />
        <ToolbarButton label="글머리 기호 목록" pressed={editor.isActive('bulletList')} onClick={() => editor.chain().focus().toggleBulletList().run()}>
          <List {...icon} />
        </ToolbarButton>
        <ToolbarButton label="번호 매기기 목록" pressed={editor.isActive('orderedList')} onClick={() => editor.chain().focus().toggleOrderedList().run()}>
          <ListOrdered {...icon} />
        </ToolbarButton>
        <ToolbarButton label="할 일 목록" pressed={lineHasTodo(editor)} onClick={() => toggleTodo(editor)}>
          <ListTodo {...icon} />
        </ToolbarButton>
        <Divider />
        <ToolbarButton label="인용" pressed={editor.isActive('blockquote')} onClick={() => editor.chain().focus().toggleBlockquote().run()}>
          <Quote {...icon} />
        </ToolbarButton>
        <ToolbarButton label="코드 블록" pressed={editor.isActive('codeBlock')} onClick={() => editor.chain().focus().toggleCodeBlock().run()}>
          <SquareCode {...icon} />
        </ToolbarButton>
        <ToolbarButton label="구분선" pressed={false} onClick={() => editor.chain().focus().setHorizontalRule().run()}>
          <Minus {...icon} />
        </ToolbarButton>
        <button
          type="button"
          className="ml-auto inline-flex h-7 w-7 items-center justify-center rounded-md"
          style={{ color: 'var(--bs-secondary)' }}
          aria-label="노트 편집기 닫기"
          onClick={close}
        >
          <X {...icon} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-5 py-4">
        {conflict ? (
          <div className="mb-3 rounded-xl p-3" style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-running)' }} role="alert">
            <p className="mb-2 text-xs" style={{ color: 'var(--bs-running)' }}>{closeWarning ? '미저장 충돌이 있습니다. “내 편집 유지”, “원격 불러오기”, “내 편집 복사” 중 선택하거나 “충돌 무시하고 닫기”를 눌러주세요.' : '편집 중인 내용이 있는 동안 이 노트가 다른 곳에서 변경되었습니다.'}</p>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className="rounded-lg px-2 py-1 text-xs" style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }} onClick={() => void keepMine().catch(reportModuleError)}>내 편집 유지</button>
              <button type="button" className="rounded-lg px-2 py-1 text-xs" style={{ border: '1px solid var(--bs-border)' }} onClick={() => loadRemote()}>원격 불러오기</button>
              <button type="button" className="rounded-lg px-2 py-1 text-xs" style={{ border: '1px solid var(--bs-border)' }} onClick={() => void copyMineAndLoadRemote().catch(reportModuleError)}>내 편집 복사 후 원격 불러오기</button>
              {closeWarning ? <button type="button" className="rounded-lg px-2 py-1 text-xs" style={{ border: '1px solid var(--bs-running)' }} onClick={() => setActiveNoteId(null)}>충돌 무시하고 닫기</button> : null}
            </div>
          </div>
        ) : null}
        <EditorContent editor={editor} />
      </div>
      <EditWithAiPopover editor={editor} boardId={boardId} nodeId={nodeId} />
      <DocumentBacklinks uri={`node://${nodeId}`} />
    </aside>
  );
}

function HeadingButtons({ editor }: { editor: Editor }) {
  return (
    <>
      <ToolbarButton label="제목 1" pressed={editor.isActive('heading', { level: 1 })} onClick={() => editor.chain().focus().toggleHeading({ level: 1 }).run()}>
        <Heading1 {...icon} />
      </ToolbarButton>
      <ToolbarButton label="제목 2" pressed={editor.isActive('heading', { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>
        <Heading2 {...icon} />
      </ToolbarButton>
      <ToolbarButton label="제목 3" pressed={editor.isActive('heading', { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>
        <Heading3 {...icon} />
      </ToolbarButton>
    </>
  );
}

function Divider() {
  return <span className="mx-1 h-4 w-px" style={{ background: 'var(--bs-border)' }} aria-hidden />;
}

function lineHasTodo(editor: Editor): boolean {
  try {
    const { $from } = editor.state.selection;
    return /^\s*\[[ xX]\]\s/.test($from.parent.textContent);
  } catch {
    return false;
  }
}

function toggleTodo(editor: Editor): void {
  const { state } = editor;
  const { $from } = state.selection;
  const text = $from.parent.textContent;
  const match = /^\s*(\[[ xX]\]\s)/.exec(text);
  const blockStart = $from.start($from.depth);
  if (match?.[1]) {
    const marker = match[1];
    const checked = marker.toLowerCase() === '[x] ';
    const tr = state.tr.delete(blockStart, blockStart + marker.length).insertText(checked ? '[ ] ' : '[x] ', blockStart);
    editor.view.dispatch(tr);
    editor.view.focus();
    return;
  }
  if (!editor.isActive('bulletList')) editor.chain().focus().toggleBulletList().run();
  const at = editor.state.selection.$from.start(editor.state.selection.$from.depth);
  editor.view.dispatch(editor.state.tr.insertText('[ ] ', at));
  editor.view.focus();
}

export function RightDocumentDrawer() {
  const pageId = useModulesStore((state) => state.activePageId);
  const page = useModulesStore((state) => pageId ? state.pageViews[pageId] : undefined);
  const activeNoteId = useBoardStore((state) => state.activeNoteId);
  const document = useBoardStore((state) => state.document);
  const node = document?.nodes.find((item) => item.id === activeNoteId) ?? null;
  if (page) return <PageEditor key={page.pageId} page={page} />;
  if (!document || !node || node.data.kind !== 'note') return null;
  return <NoteEditor key={`${document.id}:${node.id}`} nodeId={node.id} boardId={document.id} markdown={node.data.markdown} />;
}

function DrawerWidthButton() {
  const mode = useModulesStore((state) => state.drawerWidthMode);
  return <button type="button" title="드로어 460px → 절반 50vw → 전체 92vw (⌘/Ctrl+\\)" onClick={() => useModulesStore.getState().cycleDrawerWidth()}>{mode === 'drawer' ? '드로어 460px' : mode === 'half' ? '절반 50vw' : '전체 92vw'}</button>;
}

function DocumentBacklinks({ uri }: { uri: string }) {
  const board = useBoardStore((state) => state.document);
  const pages = useModulesStore((state) => state.pageViews);
  const sources: LinkSource[] = (board?.nodes ?? []).map((node) => ({
    kind: 'node', id: node.id,
    title: node.data.kind === 'page' ? pages[node.data.pageId]?.title ?? node.data.title ?? '문서' : node.data.kind === 'chat' ? node.data.title ?? 'AI 채팅' : node.data.kind === 'document' ? node.data.meta.displayName || '첨부 파일' : node.data.kind === 'note' ? node.data.markdown.split('\n')[0] ?? '노트' : node.data.kind === 'image' ? '이미지' : node.data.kind === 'sketch' ? '스케치' : node.data.kind === 'webpage' ? '웹페이지' : node.data.kind === 'mediaPost' ? '영상 · 미디어' : node.data.kind === 'group' ? '그룹' : node.data.kind === 'deck' ? '카드 묶음' : '노드',
    text: node.data.kind === 'page' ? pages[node.data.pageId]?.markdown ?? '' : node.data.kind === 'note' ? node.data.markdown : node.data.kind === 'document' ? node.data.text ?? '' : node.data.kind === 'chat' ? node.data.messages.flatMap((message) => message.parts.flatMap((part) => part.kind === 'text' ? [part.text] : [])).join('\n') : '',
  }));
  for (const value of Object.values(pages)) sources.push({ kind: 'page', id: value.pageId, title: value.title, text: value.markdown });
  return <div className="max-h-60 shrink-0 overflow-auto p-2"><BacklinksPanel documentUri={uri} sources={sources} onJumpToTarget={(ref) => {
    if (ref.sourceKind === 'page') void useModulesStore.getState().openPage(ref.sourceId).catch(reportModuleError);
    else { useBoardStore.getState().setSelectedNodeIds([ref.sourceId]); useBoardStore.getState().focusNode(ref.sourceId); }
  }} /></div>;
}

function PageEditor({ page }: { page: PageView }) {
  const catalog = useModulesStore((state) => state.statusCatalog);
  const pageViews = useModulesStore((state) => state.pageViews);
  const [removedStatus, setRemovedStatus] = useState<string | null>(null);
  const affected: Record<string, number> = {};
  for (const entry of Object.values(pageViews)) if (entry.statusId) affected[entry.statusId] = (affected[entry.statusId] ?? 0) + 1;
  const suggestions = [...new Set(Object.values(pageViews).filter((entry) => entry.pageId !== page.pageId).flatMap((entry) => [...entry.tags]))];
  const mode = useModulesStore((state) => state.drawerWidthMode);
  const storedDraft = useModulesStore((state) => state.pageDrafts[page.pageId]);
  const storedRevision = useModulesStore((state) => state.pageDraftRevisions[page.pageId]);
  const draft = storedDraft?.markdown ?? page.markdown;
  const title = storedDraft?.title ?? page.title;
  const base = storedRevision ?? page.revision;
  const setDraft = (markdown: string) => useModulesStore.getState().setPageDraft(page.pageId, { title, markdown });
  const setTitle = (nextTitle: string) => useModulesStore.getState().setPageDraft(page.pageId, { title: nextTitle, markdown: draft });
  const discard = () => { useModulesStore.getState().clearPageDraft(page.pageId); setWarning(false); };
  const [history, setHistory] = useState(false);
  const [warning, setWarning] = useState(false);
  const [saving, setSaving] = useState(false);
  const dirty = draft !== page.markdown || title !== page.title;
  const conflict = base !== page.revision && dirty;
  const closeRef = useRef<() => void>(() => undefined);
  async function save() {
    setSaving(true);
    try { await useModulesStore.getState().savePage(page.pageId, draft, base, title); setWarning(false); }
    finally { setSaving(false); }
  }
  function close() {
    if (dirty) { setWarning(true); return; }
    void useModulesStore.getState().openPage(null);
  }
  closeRef.current = close;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.key !== 'Escape' || (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
      event.preventDefault(); closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    const onClose = () => closeRef.current();
    window.addEventListener('branchspace:close-document', onClose);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener('branchspace:close-document', onClose); };
  }, []);
  return <aside aria-label="문서 편집기" className="fixed bottom-3 right-3 top-14 z-[35] flex flex-col overflow-hidden rounded-2xl" style={{ width: mode === 'drawer' ? 460 : mode === 'half' ? '50vw' : '92vw', maxWidth: 'calc(100vw - 24px)', background: 'var(--bs-card)', color: 'var(--bs-ink)', border: '1px solid var(--bs-border)', boxShadow: 'var(--bs-node-shadow)' }}>
    <div className="flex flex-wrap gap-3 p-3 text-xs"><DrawerWidthButton /><button type="button" aria-expanded={history} onClick={() => setHistory(!history)}>기록</button><button type="button" disabled={saving || !dirty || conflict} onClick={() => void save().catch(reportModuleError)}>저장</button><button type="button" className="ml-auto" aria-label="문서 편집기 닫기" onClick={close}><X size={16} /></button></div>
    {warning || conflict ? <div role="alert" className="mx-3 rounded-lg p-2 text-xs" style={{ background: 'var(--bs-well)' }}><p>{conflict ? '미저장 충돌이 있습니다. “내 편집 유지”, “원격 불러오기”, “내 편집 복사” 중 선택하거나 “충돌 무시하고 닫기”를 눌러주세요.' : '미저장 변경이 있어요. 저장하거나 변경을 버리고 닫아주세요.'}</p><div className="mt-2 flex flex-wrap gap-3">
      <button type="button" disabled={saving} onClick={() => { setSaving(true); void useModulesStore.getState().savePage(page.pageId, draft, page.revision, title).then(() => setWarning(false)).catch(reportModuleError).finally(() => setSaving(false)); }}>내 편집 유지</button>
      <button type="button" disabled={saving} onClick={discard}>원격 불러오기</button>
      <button type="button" disabled={saving} onClick={() => void copyText(draft).then(discard).catch(reportModuleError)}>내 편집 복사</button>
      <button type="button" disabled={saving} onClick={() => { discard(); void useModulesStore.getState().openPage(null); }}>{conflict ? '충돌 무시하고 닫기' : '변경을 버리고 닫기'}</button>
    </div></div> : null}
    <div className="flex flex-wrap items-center gap-2 px-3 pb-2">
      <StatusPill catalog={catalog} statusId={page.statusId} affectedCountByStatusId={affected}
        onSelect={(patch) => void useModulesStore.getState().setPageStatus(page.pageId, patch).catch(reportModuleError)}
        onCatalogOp={async (op) => {
          try { await useModulesStore.getState().applyStatusOp(op); if (op.op === 'remove') setRemovedStatus(op.id); }
          catch (error) { reportModuleError(error); throw error; }
        }} />
      <TagChips tags={page.tags} suggestions={suggestions} maxVisible={2} onChange={(tags) => void useModulesStore.getState().setPageTags(page.pageId, tags).catch(reportModuleError)} />
      <button type="button" className="bs-btn-subtle rounded-lg px-2 py-1 text-xs" onClick={() => void useBoardStore.getState().placePage(page.pageId).catch(reportModuleError)}>캔버스에 올리기</button>
    </div>
    {removedStatus ? <div role="status" className="px-3 pb-2 text-xs">상태를 삭제했습니다 <button type="button" className="underline" onClick={() => {
      void useModulesStore.getState().applyStatusOp({ op: 'restore', id: removedStatus }).then(() => setRemovedStatus(null)).catch(reportModuleError);
    }}>되돌리기</button></div> : null}
    <input aria-label="문서 제목" className="m-3 rounded-lg bg-transparent p-2 text-lg outline-none" value={title} onChange={(event) => setTitle(event.target.value)} />
    <textarea aria-label="문서 본문" className="mx-3 min-h-32 flex-1 resize-none bg-transparent p-2 outline-none" value={draft} onChange={(event) => setDraft(event.target.value)} />
    {history && dirty ? <p className="px-3 text-xs" style={{ color: 'var(--bs-secondary)' }}>이전 기록을 복원하려면 현재 편집을 먼저 저장해주세요.</p> : null}
    {history && !dirty ? <div className="max-h-[40vh] overflow-auto p-3"><PageHistoryPanel key={`${page.revision}:${saving}`} page={{ ...page, drawerWidth: mode }} onRestore={(request) => {
      setSaving(true);
      void useModulesStore.getState().restorePage(request).catch(reportModuleError).finally(() => setSaving(false));
    }} /></div> : null}
    <DocumentBacklinks uri={`page://${page.pageId}`} />
  </aside>;
}
