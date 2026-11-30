import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { GitBranch } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { AppConfig, ChatMessage, ChatMode, MessagePart, ModelConfig, NodeData, ToolInvocationView } from '../../lib/bindings';
import { api, hasActiveToolHints, type ChatToolHints, type ModelGroup } from '../../lib/api';
import { personaIdFromNode } from '../../lib/chat-persona';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import { FlushComposer } from '../chat/FlushComposer';
import { MessageItem, messageText } from '../chat/MessageItem';
import { NodeShell, readKind } from './NodeShell';
import { pendingQueue, useModulesStore, reportModuleError } from '../../store/modules-store';
import { PendingQueueBar } from '../../modules/chat/queue/PendingQueueBar';
import { autoDrainHaltReason, queueScopeKey, type QueueItem, type LastTurnOutcome } from '../../modules/chat/queue/pending-queue';
import { isImeConfirm } from '../../lib/ime';
import { editLockRegistry } from '../ui/useEditGuard';

const EMPTY_QUEUE: QueueItem[] = [];

const PROMPTS = ['Summarize the connected context', 'List open questions', 'Draft the next step'];

type ChatData = Extract<NodeData, { kind: 'chat' }>;

type StreamDraft = {
  text: string;
  reasoning: string;
  tools: ToolInvocationView[];
  mode: ChatMode;
  priorMode?: ChatMode;
  modeSwitched: boolean;
};

type AttachmentNotice = { label: string; reason: string };

export function ChatNode({ id, data: raw, selected }: NodeProps<Node<Record<string, unknown>, 'chat'>>) {
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const scope = queueScopeKey(boardId, id);
  const data = readKind(raw, 'chat');
  const streamingIds = useBoardStore((state) => state.streamingNodeIds);
  const pending = useBoardStore((state) => state.pendingApprovals.some((item) => item.nodeId === id && item.boardId === boardId));
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const setNodeStreaming = useBoardStore((state) => state.setNodeStreaming);
  const createBranch = useBoardStore((state) => state.createBranch);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const busyRef = useRef(false);
  const [attachmentNotices, setAttachmentNotices] = useState<AttachmentNotice[]>([]);
  const queued = useModulesStore((state) => state.pendingQueues[scope] ?? EMPTY_QUEUE);
  const editLocked = useSyncExternalStore((listener) => editLockRegistry.subscribe(listener), () => editLockRegistry.isHeld(`chat-edit:${scope}`));
  const outcome = useModulesStore((state) => state.turnOutcomes[scope] ?? 'incomplete');
  const queueOwner = useRef(`composer:${scope}:${crypto.randomUUID()}`);
  const sendRef = useRef<(text: string, hints?: ChatToolHints) => Promise<void>>(async () => undefined);
  const queueHints = useRef(new Map<string, ChatToolHints>());
  const cancelled = useRef(false);
  const streaming = streamingIds.includes(id) || Boolean(data?.isStreaming);
  const refreshQueue = () => useModulesStore.getState().refreshQueue(scope);

  useEffect(() => {
    pendingQueue.armAutoDrain({ nodeId: scope, streaming: streaming || editLocked, pendingToolApprovals: pending ? 1 : 0, lastTurnOutcome: outcome }, (item) => {
      if (editLockRegistry.isHeld(`chat-edit:${scope}`)) { pendingQueue.enqueue(scope, item.text); refreshQueue(); return; }
      const hints = queueHints.current.get(item.id);
      queueHints.current.delete(item.id);
      refreshQueue();
      void sendRef.current(item.text, hints).catch(reportModuleError);
    });
    return () => {
      pendingQueue.armAutoDrain({ nodeId: scope, streaming: true, pendingToolApprovals: 0, lastTurnOutcome: 'incomplete' }, () => undefined);
    };
  }, [scope, streaming, pending, outcome, queued, editLocked]);

  useEffect(() => () => { pendingQueue.releaseNode(scope, queueOwner.current); }, [scope]);

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || !stickRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [data?.messages, streamingIds]);

  if (!data) return null;

  async function send(text: string, toolHints?: ChatToolHints) {
    const prompt = text.trim();
    if (!prompt || busyRef.current) return;
    const chat = readChat(id);
    if (!chat) return;
    const user = makeMessage('user', prompt, false);
    const assistant = makeMessage('assistant', '', true);
    await run(chat, [...chat.messages, user, assistant], prompt, assistant.id, toolHints);
  }
  sendRef.current = send;

  function submit(text: string, hints?: ChatToolHints) {
    if (busyRef.current || streaming || pending || editLocked || pendingQueue.list(scope).length > 0) {
      const item = pendingQueue.enqueue(scope, text);
      if (item && hints) queueHints.current.set(item.id, hints);
      refreshQueue();
    } else void send(text, hints).catch(reportModuleError);
  }

  async function regenerate(messageId: string) {
    if (busyRef.current) return;
    const chat = readChat(id);
    if (!chat) return;
    const index = chat.messages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    let userIndex = chat.messages[index]?.role === 'user' ? index : -1;
    if (userIndex < 0) {
      for (let cursor = index; cursor >= 0; cursor -= 1) {
        if (chat.messages[cursor]?.role === 'user') {
          userIndex = cursor;
          break;
        }
      }
    }
    if (userIndex < 0) return;
    const source = chat.messages[userIndex];
    if (!source) return;
    const assistant = makeMessage('assistant', '', true);
    await run(chat, [...chat.messages.slice(0, userIndex + 1), assistant], messageText(source), assistant.id);
  }

  async function run(chat: ChatData, history: ChatMessage[], prompt: string, assistantId: string, toolHints?: ChatToolHints) {
    const board = useBoardStore.getState().document;
    if (!board) return;
    busyRef.current = true;
    cancelled.current = false;
    let terminal: LastTurnOutcome = 'incomplete';
    useModulesStore.getState().setOutcome(scope, 'incomplete');
    pendingQueue.armAutoDrain({ nodeId: scope, streaming: true, pendingToolApprovals: 0, lastTurnOutcome: 'incomplete' }, () => undefined);
    setNodeStreaming(id, true);
    setAttachmentNotices([]);
    const draft: StreamDraft = { text: '', reasoning: '', tools: [], mode: chat.chatMode, modeSwitched: false };
    try {
      await updateNodeData(id, { ...chat, messages: history, isStreaming: true });
      if (useBoardStore.getState().document?.id !== board.id) return;
      useSettingsStore.getState().playUiSound('sendMessage');
      const fresh = readChat(id) ?? chat;
      const revision = useBoardStore.getState().document?.revision ?? board.revision;
      const settings = useSettingsStore.getState();
      draft.mode = fresh.chatMode;
      const personaId = personaIdFromNode(fresh);
      const publish = () => {
        if (useBoardStore.getState().document?.id !== board.id) return;
        livePatch(id, history.map((message) => (
          message.id === assistantId
            ? { ...message, parts: partsFrom(draft), isStreaming: true }
            : message
        )));
      };
      const hasActiveHint = hasActiveToolHints(toolHints);
      const streamedRevision = await api.chatStream(
        {
          boardId: board.id,
          nodeId: id,
          text: prompt,
          model: resolveModel(fresh, settings.modelGroups, settings.config),
          chatMode: fresh.chatMode,
          contextMode: fresh.contextMode,
          baseRevision: revision,
          ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
          ...(personaId ? { personaId } : {}),
          ...(hasActiveHint ? { toolHints } : {}),
        },
        (event) => {
          if (event.type === 'textDelta') draft.text += event.text;
          else if (event.type === 'reasoningDelta') draft.reasoning += event.text;
          else if (event.type === 'toolCallStart') {
            draft.tools.push({
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              status: 'running',
            });
          } else if (event.type === 'toolCallResult') {
            const tool = draft.tools.find((item) => item.toolCallId === event.toolCallId);
            if (tool) {
              tool.output = event.output;
              tool.status = 'succeeded';
            }
          } else if (event.type === 'approvalRequest') {
            const tool = [...draft.tools].reverse().find((item) => item.toolName === event.approval.toolName);
            if (tool) tool.status = 'pending';
            useBoardStore.getState().pushPendingApproval({ ...event.approval, nodeId: id, boardId: board.id });
          } else if (event.type === 'modeSwitch') {
            draft.mode = event.mode;
            draft.priorMode = event.priorMode;
            draft.modeSwitched = true;
          } else if (event.type === 'attachmentSkipped') {
            const notice = { label: event.label, reason: event.reason };
            setAttachmentNotices((current) => (
              current.some((item) => item.label === notice.label && item.reason === notice.reason)
                ? current
                : [...current, notice]
            ));
          } else if (event.type === 'error') {
            terminal = 'error';
            draft.text = draft.text.length > 0 ? `${draft.text}\n\n${event.message}` : event.message;
          } else if (event.type === 'done' && terminal !== 'error') {
            terminal = event.finishReason === 'cancelled' ? 'cancelled' : event.finishReason === 'stop' || event.finishReason === 'end_turn' ? 'completed' : 'incomplete';
          }
          publish();
        },
      );
      if (api.isTauriRuntime()) {
        const reloaded = await api.boardLoad(board.id);
        useBoardStore.getState().adoptReloadedBoard(reloaded);
      } else {
        await alignPreviewRevision(board.id, streamedRevision);
        if (useBoardStore.getState().document?.id !== board.id) return;
        const latest = readChat(id) ?? fresh;
        await updateNodeData(id, finishedChat(latest, draft, history, assistantId));
      }
    } catch (error) {
      terminal = cancelled.current ? 'cancelled' : 'error';
      await reloadBeforePatch(board.id);
      if (useBoardStore.getState().document?.id !== board.id) return;
      const latest = readChat(id) ?? chat;
      const text = stoppedText(draft.text, error);
      const partial = draft.text.trim().length > 0;
      await updateNodeData(id, {
        ...finishedChat(latest, { ...draft, text }, history, assistantId),
        messages: history.map((item) => (
          item.id === assistantId
            ? { ...item, isStreaming: false, parts: partial ? partsFrom({ ...draft, text }) : [{ kind: 'text', text }] }
            : item
        )),
      });
    } finally {
      useModulesStore.getState().setOutcome(scope, cancelled.current ? 'cancelled' : terminal);
      busyRef.current = false;
      if (useBoardStore.getState().document?.id === board.id) setNodeStreaming(id, false);
    }
  }

  async function stop() {
    cancelled.current = true;
    useModulesStore.getState().setOutcome(scope, 'cancelled');
    const turnsActive = await api.turnsListActive();
    await Promise.all(
      turnsActive.filter((turn) => turn.nodeId === id).map((turn) => api.chatCancel(turn.turnId)),
    );
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      streaming={streaming}
      pendingApproval={pending}
      bottomHandle
      title={data.title?.trim() || 'Chat'}
      minWidth={420}
      minHeight={380}
      onTitleChange={(title) => void updateNodeData(id, { ...data, title })}
      headerExtra={
        <div className="bs-card-actions">
          <button
            type="button"
            className="inline-flex h-6 w-6 items-center justify-center"
            aria-label="Branch right"
            style={{ color: 'var(--bs-secondary)' }}
            onClick={() => void createBranch(id)}
          >
            <GitBranch strokeWidth={1.75} size={14} />
          </button>
        </div>
      }
    >
      <div
        ref={scrollerRef}
        className="nowheel nopan overscroll-contain flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-2"
        role="log"
        aria-live="polite"
      onScroll={(event) => {
          const element = event.currentTarget;
          stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }}
      >
        {data.chatMode !== 'agent' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5" style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}>
            <span className="truncate" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
              {data.chatMode === 'chat' ? 'Chat only — answers without tools' : data.chatMode === 'image' ? 'Image mode — generates images from your prompt' : 'Canvas agent — builds, connects, and updates nodes'}
            </span>
            <button
              type="button"
              className="shrink-0 rounded-full px-2 py-0.5"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 11 }}
              onClick={() => void updateNodeData(id, { ...data, chatMode: data.chatMode === 'chat' ? 'agent' : 'chat' })}
            >
              {data.chatMode === 'chat' ? 'Turn tools on' : 'Return to chat'}
            </button>
          </div>
        ) : null}
        {data.messages.length === 0 ? (
          <div className="flex flex-1 flex-col justify-center gap-2">
            <p style={{ color: 'var(--bs-muted)', fontSize: 13 }}>Start a branch</p>
            {PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="rounded-xl px-3 py-2 text-left"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)', fontSize: 13 }}
                onClick={() => void send(prompt)}
              >
                {prompt}
              </button>
            ))}
          </div>
        ) : (
          data.messages.map((message) => (
            <div key={message.id} className="contents">
              {message.isStreaming && messageText(message).trim().length === 0 && message.parts.some((part) => part.kind === 'tool' && part.invocation.status === 'running') ? (
                <div className="flex w-full flex-col gap-1.5 pb-1" aria-hidden="true">
                  <span className="bs-skeleton-bar" style={{ width: '92%' }} />
                  <span className="bs-skeleton-bar" style={{ width: '74%', animationDelay: '0.15s' }} />
                  <span className="bs-skeleton-bar" style={{ width: '56%', animationDelay: '0.3s' }} />
                </div>
              ) : null}
              <MessageItem
              nodeId={id}
              message={message}
              onEditSave={(messageId, text) => {
                const chat = readChat(id);
                if (!chat) return;
                void updateNodeData(id, {
                  ...chat,
                  messages: chat.messages.map((item) => {
                    if (item.id !== messageId) return item;
                    const rest = item.parts.filter((part) => part.kind !== 'text');
                    return { ...item, parts: [{ kind: 'text', text }, ...rest] };
                  }),
                });
              }}
              onRegenerate={(messageId) => void regenerate(messageId)}
              onEditInBranch={(messageId) => void createBranch(id, messageId)}
              onBranchRight={() => void createBranch(id)}
            />
            </div>
          ))
        )}
      </div>
      {attachmentNotices.length > 0 ? (
        <div
          role="status"
          className="nodrag nopan mx-3 mb-2 rounded-xl px-3 py-2"
          style={{ background: 'color-mix(in srgb, var(--bs-muted) 12%, var(--bs-card))', border: '1px solid var(--bs-border)' }}
        >
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              {attachmentNotices.map((notice) => (
                <p key={`${notice.label}:${notice.reason}`} className="truncate" style={{ color: 'var(--bs-ink)', fontSize: 12 }}>
                  <strong>{notice.label}</strong> was skipped: {notice.reason}
                </p>
              ))}
            </div>
            <button type="button" className="nodrag nopan shrink-0" aria-label="Dismiss skipped attachment notice" onClick={() => setAttachmentNotices([])}>×</button>
          </div>
        </div>
      ) : null}
      <PendingQueueBar nodeId={scope} items={queued} paused={pendingQueue.isPaused(scope)} haltReason={queued.length ? autoDrainHaltReason(outcome) : null} ownerId={queueOwner.current}
        onStartEdit={(itemId, owner) => { const ok = pendingQueue.startEdit(itemId, owner); refreshQueue(); return ok; }}
        onSaveEdit={(itemId, owner, text) => { const ok = pendingQueue.saveEdit(itemId, owner, text); refreshQueue(); return ok; }}
        onCancelEdit={(itemId, owner) => { const ok = pendingQueue.cancelEdit(itemId, owner); refreshQueue(); return ok; }}
        onPause={() => { pendingQueue.pause(scope); refreshQueue(); }}
        onResume={() => { pendingQueue.resume(scope); refreshQueue(); }}
        onMoveUp={(itemId) => { pendingQueue.moveUp(itemId); refreshQueue(); }}
        onRemove={(itemId) => { pendingQueue.remove(itemId); queueHints.current.delete(itemId); refreshQueue(); }}
        onClear={() => { pendingQueue.clear(scope); queueHints.current.clear(); refreshQueue(); }}
      />
      {streaming ? <div className="nodrag nopan flex items-center justify-between px-3 py-1 text-xs" style={{ color: 'var(--bs-secondary)' }}><span>다음 메시지는 대기열에 추가됩니다</span><button type="button" onClick={() => void stop().catch(reportModuleError)}>응답 중지</button></div> : null}
      <div onKeyDownCapture={(event) => {
        if (isImeConfirm(event) || event.key !== 'ArrowUp' || !(event.target instanceof HTMLTextAreaElement) || event.target.value !== '') return;
        const item = pendingQueue.recallLatest(scope);
        if (!item) return;
        event.preventDefault(); event.stopPropagation();
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
        setter?.call(event.target, item.text);
        event.target.dispatchEvent(new Event('input', { bubbles: true }));
        refreshQueue();
      }}>
        <FlushComposer nodeId={id} streaming={false} onSend={submit} onStop={() => void stop().catch(reportModuleError)} />
      </div>
    </NodeShell>
  );
}

function readChat(nodeId: string): ChatData | null {
  const node = useBoardStore.getState().document?.nodes.find((item) => item.id === nodeId);
  if (!node || node.data.kind !== 'chat') return null;
  return node.data;
}

function makeMessage(role: ChatMessage['role'], text: string, isStreaming: boolean): ChatMessage {
  return {
    id: `m_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64),
    role,
    parts: [{ kind: 'text', text }],
    createdAt: Date.now(),
    isStreaming,
  };
}

function finishedChat(latest: ChatData, draft: StreamDraft, history: ChatMessage[], assistantId: string): ChatData {
  return {
    ...latest,
    ...(draft.modeSwitched
      ? {
          chatMode: draft.mode,
          modeSwitched: true as const,
          ...(draft.priorMode ? { priorMode: draft.priorMode } : {}),
        }
      : {}),
    isStreaming: false,
    messages: history.map((message) =>
      message.id === assistantId ? { ...message, parts: partsFrom(draft), isStreaming: false } : message,
    ),
  };
}

function stoppedText(streamed: string, error: unknown): string {
  const message = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : 'The response stopped.';
  if (streamed.trim().length === 0) return message;
  if (message === 'The response stopped.') return streamed;
  return `${streamed.trimEnd()}\n\n${message}`;
}

async function alignPreviewRevision(boardId: string, streamedRevision: number): Promise<void> {
  const local = useBoardStore.getState().document?.revision;
  if (local === streamedRevision) return;
  const reloaded = await api.boardLoad(boardId);
  useBoardStore.getState().adoptReloadedBoard(reloaded);
}

async function reloadBeforePatch(boardId: string): Promise<void> {
  try {
    const reloaded = await api.boardLoad(boardId);
    const local = useBoardStore.getState().document;
    if (api.isTauriRuntime() || !local || local.revision !== reloaded.revision) {
      useBoardStore.getState().adoptReloadedBoard(reloaded);
    }
  } catch {
    // Keep the open document when the reload itself fails.
  }
}

function partsFrom(draft: StreamDraft): MessagePart[] {
  const parts: MessagePart[] = [];
  if (draft.reasoning.length > 0) parts.push({ kind: 'reasoning', text: draft.reasoning });
  parts.push({ kind: 'text', text: draft.text });
  for (const tool of draft.tools) parts.push({ kind: 'tool', invocation: { ...tool } });
  return parts;
}

function livePatch(nodeId: string, messages: ChatMessage[]): void {
  useBoardStore.setState((state) => {
    const document = state.document;
    if (!document) return {};
    return {
      document: {
        ...document,
        nodes: document.nodes.map((node) => {
          if (node.id !== nodeId || node.data.kind !== 'chat') return node;
          return { ...node, data: { ...node.data, messages, isStreaming: true } };
        }),
      },
    };
  });
}

function resolveModel(chat: ChatData, groups: ModelGroup[], config: AppConfig): ModelConfig {
  if (chat.providerId && chat.modelId) {
    const displayName = groups
      .find((group) => group.id === chat.providerId)
      ?.models.find((model) => model.modelId === chat.modelId)?.displayName;
    return {
      providerId: chat.providerId,
      modelId: chat.modelId,
      ...(displayName ? { displayName } : {}),
    };
  }
  return config.defaultChatModel ?? {
    providerId: 'anthropic',
    modelId: 'claude-sonnet-4-5',
    displayName: 'Claude Sonnet 4.5',
  };
}
