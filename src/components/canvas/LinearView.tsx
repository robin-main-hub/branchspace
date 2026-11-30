import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, GitBranch, Square, StickyNote } from 'lucide-react';
import type {
  AppConfig,
  ChatMessage,
  ChatMode,
  MessagePart,
  ModelConfig,
  NodeData,
  ToolInvocationView,
} from '../../lib/bindings';
import { api, type ModelGroup } from '../../lib/api';
import { personaIdFromNode } from '../../lib/chat-persona';
import { isImeConfirm } from '../../lib/ime';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import { useSettingsStore } from '../../store/settings-store';
import { MessageItem, messageText, SafeMarkdown } from '../chat/MessageItem';
import { canvasNodeLabel } from '../nodes/NodeShell';
import { useBridgeSubscription } from './BranchCanvas';

const icon = { strokeWidth: 1.75, size: 16 } as const;

type ChatData = Extract<NodeData, { kind: 'chat' }>;

type StreamDraft = {
  text: string;
  reasoning: string;
  tools: ToolInvocationView[];
  mode: ChatMode;
  priorMode?: ChatMode;
  modeSwitched: boolean;
};

function makeMessage(role: ChatMessage['role'], text: string, isStreaming: boolean): ChatMessage {
  return {
    id: `m_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64),
    role,
    parts: text ? [{ kind: 'text', text }] : [],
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

function patchMessages(nodeId: string, messages: ChatMessage[], streaming: boolean): void {
  useBoardStore.setState((state) => {
    const document = state.document;
    if (!document) return {};
    return {
      document: {
        ...document,
        nodes: document.nodes.map((node) => {
          if (node.id !== nodeId || node.data.kind !== 'chat') return node;
          return { ...node, data: { ...node.data, messages, isStreaming: streaming } };
        }),
      },
    };
  });
}

function readChat(nodeId: string): ChatData | null {
  const node = useBoardStore.getState().document?.nodes.find((item) => item.id === nodeId);
  if (!node || node.data.kind !== 'chat') return null;
  return node.data;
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
  return (
    config.defaultChatModel ?? {
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-5',
      displayName: 'Claude Sonnet 4.5',
    }
  );
}

export function LinearView() {
  useBridgeSubscription();
  const document = useBoardStore((state) => state.document);
  const streamingIds = useBoardStore((state) => state.streamingNodeIds);
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const setNodeStreaming = useBoardStore((state) => state.setNodeStreaming);
  const createBranch = useBoardStore((state) => state.createBranch);
  const addNode = useBoardStore((state) => state.addNode);
  const setSelectedNodeIds = useBoardStore((state) => state.setSelectedNodeIds);
  const setActiveNoteId = useBoardStore((state) => state.setActiveNoteId);
  const pageViews = useModulesStore((state) => state.pageViews);
  const statuses = useModulesStore((state) => state.statusCatalog.statuses);
  const openPage = useModulesStore((state) => state.openPage);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const scrollerRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const nodes = document?.nodes ?? [];
    return nodes
      .filter((node) => node.type === 'chat' || node.type === 'note' || node.type === 'page')
      .slice()
      .sort((left, right) => left.position.y - right.position.y || left.position.x - right.position.x);
  }, [document]);

  const itemKey = items.map((node) => node.id).join('|');

  useEffect(() => {
    if (activeId && items.some((node) => node.id === activeId)) return;
    const first = items[0]?.id ?? null;
    setActiveId(first);
    if (first) setSelectedNodeIds([first]);
  }, [activeId, itemKey, items, setSelectedNodeIds]);

  const active = items.find((node) => node.id === activeId) ?? null;
  const chat = active?.data.kind === 'chat' ? active.data : null;
  const note = active?.data.kind === 'note' ? active.data : null;
  const page = active?.data.kind === 'page' ? active.data : null;
  const livePage = page ? pageViews[page.pageId] : undefined;
  const pageTitle = page ? livePage?.title.trim() || page.title?.trim() || 'Page' : '';
  const pageStatus = livePage?.statusId ? statuses.find((status) => status.id === livePage.statusId)?.name : undefined;
  const pageDone = livePage ? livePage.tasks.filter((task) => task.checked).length : 0;
  const streaming = active ? streamingIds.includes(active.id) || Boolean(chat?.isStreaming) : false;

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
  }, [chat?.messages, streaming, activeId]);

  function choose(nodeId: string): void {
    setActiveId(nodeId);
    setSelectedNodeIds([nodeId]);
  }

  async function run(nodeId: string, chatData: ChatData, history: ChatMessage[], prompt: string, assistantId: string): Promise<void> {
    const board = useBoardStore.getState().document;
    if (!board) return;
    setBusy(true);
    setNodeStreaming(nodeId, true);
    const stream: StreamDraft = { text: '', reasoning: '', tools: [], mode: chatData.chatMode, modeSwitched: false };
    try {
      await updateNodeData(nodeId, { ...chatData, messages: history, isStreaming: true });
      useSettingsStore.getState().playUiSound('sendMessage');
      const fresh = readChat(nodeId) ?? chatData;
      const revision = useBoardStore.getState().document?.revision ?? board.revision;
      const settings = useSettingsStore.getState();
      stream.mode = fresh.chatMode;
      const personaId = personaIdFromNode(fresh);
      const publish = (): void => {
        patchMessages(
          nodeId,
          history.map((message) => (message.id === assistantId ? { ...message, parts: partsFrom(stream), isStreaming: true } : message)),
          true,
        );
      };
      const streamedRevision = await api.chatStream(
        {
          boardId: board.id,
          nodeId,
          text: prompt,
          model: resolveModel(fresh, settings.modelGroups, settings.config),
          chatMode: fresh.chatMode,
          contextMode: fresh.contextMode,
          baseRevision: revision,
          ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
          ...(personaId ? { personaId } : {}),
        },
        (event) => {
          if (event.type === 'textDelta') stream.text += event.text;
          else if (event.type === 'reasoningDelta') stream.reasoning += event.text;
          else if (event.type === 'toolCallStart') {
            stream.tools.push({
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              input: event.input,
              status: 'running',
            });
          } else if (event.type === 'toolCallResult') {
            const tool = stream.tools.find((item) => item.toolCallId === event.toolCallId);
            if (tool) {
              tool.output = event.output;
              tool.status = 'succeeded';
            }
          } else if (event.type === 'approvalRequest') {
            const tool = [...stream.tools].reverse().find((item) => item.toolName === event.approval.toolName);
            if (tool) tool.status = 'pending';
            useBoardStore.getState().pushPendingApproval({ ...event.approval, nodeId, boardId: board.id });
          } else if (event.type === 'modeSwitch') {
            stream.mode = event.mode;
            stream.priorMode = event.priorMode;
            stream.modeSwitched = true;
          } else if (event.type === 'error') {
            stream.text = stream.text.length > 0 ? `${stream.text}\n\n${event.message}` : event.message;
          }
          publish();
        },
      );
      if (api.isTauriRuntime()) {
        const reloaded = await api.boardLoad(board.id);
        useBoardStore.getState().adoptReloadedBoard(reloaded);
      } else {
        await alignPreviewRevision(board.id, streamedRevision);
        const latest = readChat(nodeId) ?? fresh;
        await updateNodeData(nodeId, finishedChat(latest, stream, history, assistantId));
      }
    } catch (error) {
      await reloadBeforePatch(board.id);
      const latest = readChat(nodeId) ?? chatData;
      const text = stoppedText(stream.text, error);
      const partial = stream.text.trim().length > 0;
      await updateNodeData(nodeId, {
        ...finishedChat(latest, { ...stream, text }, history, assistantId),
        messages: history.map((item) =>
          item.id === assistantId
            ? { ...item, isStreaming: false, parts: partial ? partsFrom({ ...stream, text }) : [{ kind: 'text', text }] }
            : item,
        ),
      });
    } finally {
      setBusy(false);
      setNodeStreaming(nodeId, false);
    }
  }

  async function send(): Promise<void> {
    const prompt = draft.trim();
    if (!prompt || busy || !active || !chat) return;
    const user = makeMessage('user', prompt, false);
    const assistant = makeMessage('assistant', '', true);
    setDraft('');
    await run(active.id, chat, [...chat.messages, user, assistant], prompt, assistant.id);
  }

  async function stop(): Promise<void> {
    if (!active) return;
    const turns = await api.turnsListActive();
    await Promise.all(turns.filter((turn) => turn.nodeId === active.id).map((turn) => api.chatCancel(turn.turnId)));
  }

  return (
    <div className="flex h-full min-h-0 pt-12" style={{ color: 'var(--bs-ink)' }}>
      <aside
        className="flex h-full w-64 shrink-0 flex-col"
        style={{ borderRight: '1px solid var(--bs-border)', background: 'color-mix(in srgb, var(--bs-card) 88%, transparent)' }}
        aria-label="Reading list"
      >
        <div className="flex items-center justify-between px-3 py-3">
          <p className="bs-card-header uppercase tracking-wide">On this board</p>
          <span className="flex gap-1">
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              aria-label="New chat"
              title="New chat"
              onClick={() => {
                void addNode('chat').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <ArrowUp {...icon} />
            </button>
            <button
              type="button"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-black/5 dark:hover:bg-white/10"
              aria-label="New note"
              title="New note"
              onClick={() => {
                void addNode('note').then((id) => {
                  if (!id) return;
                  setActiveId(id);
                  setSelectedNodeIds([id]);
                });
              }}
            >
              <StickyNote {...icon} />
            </button>
          </span>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-2 pb-4">
          {items.length === 0 ? (
            <p className="px-2" style={{ color: 'var(--bs-muted)' }}>
              No chats, notes, or pages on this board yet.
            </p>
          ) : (
            items.map((node) => {
              const selected = node.id === activeId;
              return (
                <button
                  key={node.id}
                  type="button"
                  aria-pressed={selected}
                  className="mb-1 flex w-full flex-col rounded-xl px-2.5 py-2 text-left"
                  style={{ background: selected ? 'var(--bs-card)' : 'transparent', boxShadow: selected ? 'var(--bs-node-shadow)' : undefined }}
                  onClick={() => choose(node.id)}
                >
                  <span className="truncate font-medium">
                    {node.data.kind === 'page' ? pageViews[node.data.pageId]?.title.trim() || node.data.title?.trim() || 'Page' : canvasNodeLabel(node)}
                  </span>
                  <span style={{ color: 'var(--bs-muted)', fontSize: 12 }}>{node.type === 'chat' ? 'Chat' : node.type === 'note' ? 'Note' : 'Page'}</span>
                </button>
              );
            })
          )}
        </div>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label="Linear reading">
        {active && chat ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{chat.title?.trim() || 'Chat'}</h1>
              <button
                type="button"
                className="inline-flex items-center gap-1.5 rounded-full px-3 py-1"
                style={{ background: 'var(--bs-well)', color: 'var(--bs-ink)' }}
                onClick={() => void createBranch(active.id)}
              >
                <GitBranch {...icon} />
                Branch
              </button>
            </header>
            <div ref={scrollerRef} className="min-h-0 flex-1 overflow-auto px-6 py-4" role="log" aria-live="polite">
              <div className="mx-auto flex max-w-2xl flex-col gap-4">
                {chat.messages.length === 0 ? (
                  <p style={{ color: 'var(--bs-muted)' }}>Send a message to start this thread.</p>
                ) : (
                  chat.messages.map((message) => (
                    <MessageItem
                      key={message.id}
                      nodeId={active.id}
                      message={message}
                      onEditSave={(messageId, text) => {
                        const current = readChat(active.id);
                        if (!current) return;
                        void updateNodeData(active.id, {
                          ...current,
                          messages: current.messages.map((item) => {
                            if (item.id !== messageId) return item;
                            const rest = item.parts.filter((part) => part.kind !== 'text');
                            return { ...item, parts: [{ kind: 'text', text }, ...rest] };
                          }),
                        });
                      }}
                      onRegenerate={(messageId) => {
                        const current = readChat(active.id);
                        if (!current || busy) return;
                        const index = current.messages.findIndex((item) => item.id === messageId);
                        if (index < 0) return;
                        let userIndex = current.messages[index]?.role === 'user' ? index : -1;
                        if (userIndex < 0) {
                          for (let cursor = index; cursor >= 0; cursor -= 1) {
                            if (current.messages[cursor]?.role === 'user') {
                              userIndex = cursor;
                              break;
                            }
                          }
                        }
                        const source = userIndex >= 0 ? current.messages[userIndex] : undefined;
                        if (!source) return;
                        const assistant = makeMessage('assistant', '', true);
                        void run(active.id, current, [...current.messages.slice(0, userIndex + 1), assistant], messageText(source), assistant.id);
                      }}
                      onEditInBranch={(messageId) => void createBranch(active.id, messageId)}
                      onBranchRight={() => void createBranch(active.id)}
                    />
                  ))
                )}
              </div>
            </div>
            <form
              className="px-6 pb-6"
              onSubmit={(event) => {
                event.preventDefault();
                void send();
              }}
            >
              <div
                className="mx-auto flex max-w-2xl items-end gap-2 rounded-2xl px-3 py-2"
                style={{ background: 'var(--bs-well)' }}
              >
                <textarea
                  value={draft}
                  aria-label="Message"
                  rows={2}
                  placeholder="Message this thread"
                  className="max-h-36 min-h-10 flex-1 resize-none bg-transparent outline-none"
                  style={{ color: 'var(--bs-ink)', fontSize: 'var(--bs-prose-size)', lineHeight: 'var(--bs-prose-leading)' }}
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeConfirm(event)) return;
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      void send();
                    }
                  }}
                />
                {streaming ? (
                  <button
                    type="button"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full"
                    style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                    aria-label="Stop"
                    onClick={() => void stop()}
                  >
                    <Square strokeWidth={1.75} size={14} />
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="inline-flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-40"
                    style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                    aria-label="Send"
                    disabled={draft.trim().length === 0 || busy}
                  >
                    <ArrowUp {...icon} />
                  </button>
                )}
              </div>
            </form>
          </>
        ) : active && note ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{canvasNodeLabel(active)}</h1>
              <span className="flex gap-2">
                <button
                  type="button"
                  className="rounded-full px-3 py-1"
                  style={{ background: 'var(--bs-well)' }}
                  onClick={() => setActiveNoteId(active.id)}
                >
                  Edit
                </button>
                <button
                  type="button"
                  className="inline-flex items-center gap-1.5 rounded-full px-3 py-1"
                  style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)' }}
                  onClick={() => void createBranch(active.id)}
                >
                  <GitBranch {...icon} />
                  Branch
                </button>
              </span>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto max-w-2xl">
                {note.markdown.trim().length > 0 ? <SafeMarkdown text={note.markdown} /> : <p style={{ color: 'var(--bs-muted)' }}>This note is empty.</p>}
              </article>
            </div>
          </>
        ) : active && page ? (
          <>
            <header className="flex items-center justify-between px-6 py-3" style={{ borderBottom: '1px solid var(--bs-border)' }}>
              <h1 className="truncate text-sm font-medium">{pageTitle}</h1>
              <button
                type="button"
                className="rounded-full px-3 py-1"
                style={{ background: 'var(--bs-well)' }}
                onClick={() => void openPage(page.pageId)}
              >
                Open
              </button>
            </header>
            <div className="min-h-0 flex-1 overflow-auto px-6 py-5">
              <article className="bs-prose mx-auto flex max-w-2xl flex-col gap-3">
                {livePage ? (
                  <>
                    {pageStatus ? <p style={{ color: 'var(--bs-secondary)' }}>상태: {pageStatus}</p> : null}
                    {livePage.tags.length > 0 ? <p style={{ color: 'var(--bs-secondary)' }}>태그: {livePage.tags.join(', ')}</p> : null}
                    <p style={{ color: 'var(--bs-secondary)' }}>완료: {pageDone}/{livePage.tasks.length}</p>
                    {livePage.markdown.trim().length > 0 ? <SafeMarkdown text={livePage.markdown} /> : null}
                  </>
                ) : (
                  <p style={{ color: 'var(--bs-muted)' }}>이 기기에 없는 문서</p>
                )}
              </article>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center" style={{ color: 'var(--bs-muted)' }}>
            Select a chat, note, or page.
          </div>
        )}
      </section>
    </div>
  );
}
