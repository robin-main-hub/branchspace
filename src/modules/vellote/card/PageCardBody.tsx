import { useMemo } from 'react';
import { SafeMarkdown } from '../../../components/chat/MessageItem';
import type { TaskItem } from '../types';

const LINE_CAP = 200;

export type PageCardBodyProps = {
  markdown: string;
  tasks: readonly TaskItem[];
  onToggleTask: (task: TaskItem, nextChecked: boolean) => void;
  onOpenDrawer: () => void;
  disabled?: boolean;
};

type CardBlock =
  | { kind: 'markdown'; key: string; text: string }
  | { kind: 'task'; key: string; task: TaskItem };

export function PageCardBody({
  markdown,
  tasks,
  onToggleTask,
  onOpenDrawer,
  disabled = false,
}: PageCardBodyProps) {
  const view = useMemo(() => buildView(markdown, tasks), [markdown, tasks]);

  return (
    <div
      className="nodrag nopan nowheel overscroll-contain"
      style={{ maxHeight: 240, overflow: 'auto', color: 'var(--bs-ink)' }}
      onPointerDown={stopCanvas}
      onMouseDown={stopCanvas}
      onDoubleClick={(event) => {
        if (isControlTarget(event.target)) {
          event.stopPropagation();
          return;
        }
        event.stopPropagation();
        onOpenDrawer();
      }}
    >
      <style>{PROSE_CSS}</style>
      <div className="vellote-page-md">
        {view.blocks.map((block) =>
          block.kind === 'task' ? (
            <TaskRow key={block.key} task={block.task} disabled={disabled} onToggleTask={onToggleTask} />
          ) : (
            <SafeMarkdown key={block.key} text={block.text} />
          ),
        )}
      </div>
      {view.truncated ? (
        <button
          type="button"
          className="nodrag nopan"
          onClick={(event) => {
            event.stopPropagation();
            onOpenDrawer();
          }}
          onDoubleClick={stopCanvas}
          style={{
            position: 'sticky',
            bottom: 0,
            display: 'block',
            width: '100%',
            marginTop: 6,
            padding: '6px 0',
            border: 0,
            borderTop: '1px solid var(--bs-border)',
            background: 'var(--bs-card)',
            color: 'var(--bs-secondary)',
            font: 'inherit',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          더 보기
        </button>
      ) : null}
    </div>
  );
}

function TaskRow({
  task,
  disabled,
  onToggleTask,
}: {
  task: TaskItem;
  disabled: boolean;
  onToggleTask: (task: TaskItem, nextChecked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={task.checked}
      data-vellote-task=""
      disabled={disabled}
      className="nodrag nopan"
      onClick={(event) => {
        event.stopPropagation();
        if (!disabled) onToggleTask(task, !task.checked);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={stopCanvas}
      onMouseDown={stopCanvas}
      onKeyDown={(event) => {
        if (event.key === ' ' || event.key === 'Enter') event.stopPropagation();
      }}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 8,
        width: '100%',
        margin: '1px 0',
        padding: '3px 2px',
        paddingLeft: 2 + task.depth * 14,
        border: 0,
        borderRadius: 6,
        background: 'transparent',
        color: task.checked ? 'var(--bs-muted)' : 'var(--bs-ink)',
        textAlign: 'left',
        textDecoration: task.checked ? 'line-through' : 'none',
        cursor: disabled ? 'default' : 'pointer',
        font: 'inherit',
        fontSize: 13,
        lineHeight: 1.45,
      }}
    >
      <span
        aria-hidden
        style={{
          width: 14,
          height: 14,
          marginTop: 2,
          flex: '0 0 14px',
          borderRadius: 4,
          border: '1px solid var(--bs-border)',
          background: task.checked ? 'var(--bs-ink)' : 'var(--bs-card)',
          color: 'var(--bs-card)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: 10,
          lineHeight: 1,
        }}
      >
        {task.checked ? '✓' : ''}
      </span>
      <span style={{ minWidth: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{task.text}</span>
    </button>
  );
}

function buildView(markdown: string, tasks: readonly TaskItem[]): { blocks: CardBlock[]; truncated: boolean } {
  const lines = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const truncated = lines.length > LINE_CAP;
  const visible = lines.slice(0, LINE_CAP);
  const taskByLine = new Map<number, TaskItem>();
  for (const task of tasks) {
    if (!taskByLine.has(task.line)) taskByLine.set(task.line, task);
  }

  const blocks: CardBlock[] = [];
  let buffer: string[] = [];
  let bufferStart = 1;

  function flush(endLine: number): void {
    if (buffer.length === 0) return;
    blocks.push({ kind: 'markdown', key: `md-${bufferStart}-${endLine}`, text: buffer.join('\n') });
    buffer = [];
  }

  visible.forEach((text, index) => {
    const line = index + 1;
    const task = taskByLine.get(line);
    if (task) {
      flush(line - 1);
      blocks.push({ kind: 'task', key: `task-${line}-${task.index}`, task });
      return;
    }
    if (buffer.length === 0) bufferStart = line;
    buffer.push(text);
  });
  flush(visible.length);
  return { blocks, truncated };
}

function stopCanvas(event: { stopPropagation: () => void; preventDefault?: () => void }): void {
  event.stopPropagation();
}

function isControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('[data-vellote-task], button'));
}

const PROSE_CSS = `
.vellote-page-md { color: var(--bs-ink); font-size: 13px; line-height: 1.55; }
.vellote-page-md :is(p, ul, ol, pre, blockquote, h1, h2, h3, h4) { margin: 0 0 8px; }
.vellote-page-md :is(h1, h2, h3, h4) { font-size: 14px; font-weight: 600; line-height: 1.35; color: var(--bs-ink); }
.vellote-page-md :is(ul, ol) { padding-left: 1.2em; }
.vellote-page-md code { font-size: 12px; }
.vellote-page-md a { color: var(--bs-secondary); }
`;
