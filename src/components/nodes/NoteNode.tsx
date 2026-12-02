import { useEffect, useState } from 'react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { NoteSize } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { SafeMarkdown } from '../chat/MessageItem';
import { NodeShell, readKind } from './NodeShell';
import { readNodeFontSize, withNodeFontSize } from '../../lib/node-font-size';

export function NoteNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'note'>>) {
  const data = readKind(raw, 'note');
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const resizeNode = useBoardStore((state) => state.resizeNode);
  const setActiveNoteId = useBoardStore((state) => state.setActiveNoteId);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (editing || dirty) return;
    setDraft(data?.markdown ?? '');
  }, [data, dirty, editing]);

  if (!data) return null;

  function openEditor() {
    if (data && data.markdown.length > 600) {
      setActiveNoteId(id);
      return;
    }
    setDraft(data?.markdown ?? '');
    setEditing(true);
  }

  function save() {
    if (!data) return;
    void updateNodeData(id, { ...data, markdown: draft, version: data.version + 1 });
    setEditing(false);
    setDirty(false);
  }

  function choose(size: NoteSize) {
    if (!data) return;
    void resizeNode(id, size === 'portrait' ? 340 : 420, size === 'portrait' ? 453 : 544, { ...data, size });
  }

  const title = data.markdown.split('\n').find((line) => line.trim())?.replace(/^#+\s*/, '') || '노트';
  const markdownLines = data.markdown.split('\n');
  const firstContentLine = markdownLines.findIndex((line) => line.trim());
  const firstLine = firstContentLine >= 0 ? markdownLines[firstContentLine] ?? '' : '';
  const firstLineTitle = firstLine.trim().replace(/^#+\s*/, '');
  const previewMarkdown =
    markdownLines.length > 1 && firstLineTitle === title
      ? markdownLines.slice(firstContentLine + 1).join('\n')
      : data.markdown;

  return (
    <NodeShell
      id={id}
      selected={selected}
      title={title}
      openLabel="열기"
      minWidth={220}
      minHeight={280}
      onOpen={() => setActiveNoteId(id)}
      fontSize={data ? readNodeFontSize(data) : undefined}
      onFontSizeChange={data ? (next) => void updateNodeData(id, withNodeFontSize(data, next)) : undefined}
      onTitleChange={(next) => void updateNodeData(id, { ...data, markdown: `# ${next}\n\n${data.markdown.replace(/^#+\s*.*\n*/, '')}`, version: data.version + 1 })}
      headerExtra={
        <span className="bs-card-actions nodrag nopan flex gap-1">
          <SizeButton label="세로" pressed={data.size === 'portrait'} onClick={() => choose('portrait')} />
          <SizeButton label="레터" pressed={data.size === 'letter'} onClick={() => choose('letter')} />
        </span>
      }
    >
      <div
        className="bs-note-grain nodrag nowheel nopan overscroll-contain min-h-0 flex-1 overflow-auto px-4 py-3"
        style={{ aspectRatio: data.size === 'letter' ? '8.5 / 11' : '3 / 4' }}
        onDoubleClick={openEditor}
      >
        {editing ? (
          <textarea
            value={draft}
            aria-label="노트 마크다운"
            autoFocus
            className="nodrag nopan nowheel h-full min-h-40 w-full resize-none bg-transparent outline-none"
            style={{ color: 'var(--bs-ink)', fontFamily: 'var(--bs-font-ui)', fontSize: 'var(--bs-node-font-size, 13px)', lineHeight: 'calc(var(--bs-node-font-size, 13px) * 1.5)' }}
            onChange={(event) => {
              setDraft(event.target.value);
              setDirty(true);
            }}
            onBlur={save}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault();
                save();
                return;
              }
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setDraft(data?.markdown ?? '');
                setDirty(false);
                setEditing(false);
              }
            }}
          />
        ) : data.markdown.trim().length > 0 ? (
          <div className="bs-prose">
            <SafeMarkdown text={previewMarkdown} />
          </div>
        ) : (
          <p style={{ color: 'var(--bs-muted)', fontSize: 13 }}>두 번 클릭하여 작성하세요</p>
        )}
      </div>
    </NodeShell>
  );
}

function SizeButton({ label, pressed, onClick }: { label: string; pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      className="nodrag nopan rounded-full px-1.5"
      style={{ color: pressed ? 'var(--bs-ink)' : 'var(--bs-muted)', background: pressed ? 'var(--bs-well)' : 'transparent', fontSize: 12 }}
      onClick={onClick}
    >
      {label}
    </button>
  );
}
