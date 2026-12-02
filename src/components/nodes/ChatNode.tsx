import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { GitBranch, Sparkles } from 'lucide-react';
import { type Node, type NodeProps } from '@xyflow/react';
import type { AppConfig, BoardDocument, ChatMessage, ChatMode, GenerateImageRequest, MessagePart, ModelConfig, NodeData, ToolInvocationView } from '../../lib/bindings';
import { api, hasActiveToolHints, type ChatToolHints, type ModelGroup } from '../../lib/api';
import { personaIdFromNode } from '../../lib/chat-persona';
import { useBoardStore } from '../../store/board-store';
import { useSettingsStore } from '../../store/settings-store';
import {
  FlushComposer,
  imageModelOptions,
  isImageCapableModel,
  quoteChatComposer,
  readChatExtras,
  returnToRestingChat,
  toolHintsFromTools,
} from '../chat/FlushComposer';
import { MessageItem, messageText } from '../chat/MessageItem';
import { NodeShell, readKind } from './NodeShell';
import { readNodeFontSize, withNodeFontSize } from '../../lib/node-font-size';
import { pendingQueue, useModulesStore, reportModuleError } from '../../store/modules-store';
import { PendingQueueBar } from '../../modules/chat/queue/PendingQueueBar';
import { autoDrainHaltReason, queueScopeKey, type QueueItem, type LastTurnOutcome } from '../../modules/chat/queue/pending-queue';
import { resolveChatModel } from '../../modules/chat/model-resolution';
import { cancelPresetNode } from '../../modules/chat/preset-runner';
import { isImeConfirm } from '../../lib/ime';
import { editLockRegistry } from '../ui/useEditGuard';
import { generateChatTitle } from '../../lib/generate-title';
import { shouldClearStreamingForBoard, shouldClearStreamingOnFinish } from '../../lib/chat-stream-state';

const EMPTY_QUEUE: QueueItem[] = [];

const PROMPTS = ['연결된 컨텍스트 요약하기', '미해결 질문 나열하기', '다음 단계 초안 작성하기'];
const STOPPED_TEXT = '응답이 중지되었습니다.';

type ChatData = Extract<NodeData, { kind: 'chat' }>;

type StreamDraft = {
  text: string;
  reasoning: string;
  tools: ToolInvocationView[];
  images: Array<{ storageName: string; alt?: string }>;
  mode: ChatMode;
  priorMode?: ChatMode;
  modeSwitched: boolean;
};

type AttachmentNotice = { label: string; reason: string };

type ImageReference = {
  nodeId: string;
  storageName?: string;
  filePath?: string;
  alt?: string;
};

type GenerateImageWithRefs = GenerateImageRequest & { references?: ImageReference[] };

type ChatBodyProps = {
  id: string;
  data: Record<string, unknown>;
  selected?: boolean;
  embedded?: boolean;
};

export function ChatNode({ id, data, selected }: NodeProps<Node<Record<string, unknown>, 'chat'>>) {
  return <ChatBody id={id} data={data} selected={selected} />;
}

export function ChatContent({ id, data, selected }: { id: string; data: object; selected?: boolean }) {
  return <ChatBody id={id} data={data as Record<string, unknown>} selected={selected} embedded />;
}

function ChatBody({ id, data: raw, selected, embedded = false }: ChatBodyProps) {
  const boardId = useBoardStore((state) => state.document?.id ?? '');
  const scope = queueScopeKey(boardId, id);
  const data = readKind(raw, 'chat');
  const streamingIds = useBoardStore((state) => state.streamingNodeIds);
  const pending = useBoardStore((state) => state.pendingApprovals.some((item) => item.nodeId === id && item.boardId === boardId));
  const updateNodeData = useBoardStore((state) => state.updateNodeData);
  const setNodeStreaming = useBoardStore((state) => state.setNodeStreaming);
  const createBranch = useBoardStore((state) => state.createBranch);
  const modelGroups = useSettingsStore((state) => state.modelGroups);
  const config = useSettingsStore((state) => state.config);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const busyRef = useRef(false);
  const titleBusyRef = useRef(false);
  const titleTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const turnSeqRef = useRef(0);
  const activeTurnRef = useRef<{ turn: number; boardId: string; nodeId: string; history: ChatMessage[]; assistantId: string; draft: StreamDraft } | null>(null);
  const [attachmentNotices, setAttachmentNotices] = useState<AttachmentNotice[]>([]);
  const [generatingTitle, setGeneratingTitle] = useState(false);
  const queued = useModulesStore((state) => state.pendingQueues[scope] ?? EMPTY_QUEUE);
  const editLocked = useSyncExternalStore((listener) => editLockRegistry.subscribe(listener), () => editLockRegistry.isHeld(`chat-edit:${scope}`));
  const outcome = useModulesStore((state) => state.turnOutcomes[scope] ?? 'completed');
  const queueOwner = useRef(`composer:${scope}:${crypto.randomUUID()}`);
  const sendRef = useRef<(text: string, hints?: ChatToolHints) => Promise<void>>(async () => undefined);
  const queueHints = useRef(new Map<string, ChatToolHints>());
  const cancelled = useRef(false);
  const streaming = streamingIds.includes(id) || Boolean(data?.isStreaming);
  const refreshQueue = () => useModulesStore.getState().refreshQueue(scope);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelled.current = true;
      activeTurnRef.current = null;
    };
  }, []);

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
    if (!selected) return;
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (isImeConfirm(event)) return;
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'b') return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const typing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable;
        if (typing) return;
      }
      event.preventDefault();
      void useBoardStore.getState().createBranch(id);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected, id]);

  useEffect(() => {
    const element = scrollerRef.current;
    if (!element || !stickRef.current) return;
    element.scrollTop = element.scrollHeight;
  }, [data?.messages, streamingIds]);

  if (!data) return null;

  const hasUserMessages = data.messages.some((message) => message.role === 'user');
  const selectedModel = resolveChatModel(data, modelGroups, config);
  const toolsSupported = modelSupportsTools(modelGroups, selectedModel);

  async function send(text: string, toolHints?: ChatToolHints) {
    const prompt = text.trim();
    if (!prompt || busyRef.current) return;
    const chat = readChat(id);
    if (!chat) return;
    const user = makeMessage('user', prompt, false);
    const assistant = makeMessage('assistant', '', true);
    if (chat.chatMode === 'image') {
      await runImage(chat, [...chat.messages, user, assistant], prompt, assistant.id);
      return;
    }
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
    if (busyRef.current || readChat(id)?.isStreaming) return;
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
    let lastUserIndex = -1;
    for (let cursor = chat.messages.length - 1; cursor >= 0; cursor -= 1) {
      if (chat.messages[cursor]?.role === 'user') {
        lastUserIndex = cursor;
        break;
      }
    }
    if (userIndex < lastUserIndex) {
      // Regenerating an older turn must not discard later messages. Fork the
      // conversation first and replay the regeneration inside the new branch.
      const created = await createBranch(id, messageId);
      if (!created) return;
      const child = readChat(created);
      if (!child) return;
      const childIndex = child.messages.findIndex((message) => message.id === messageId);
      let childUserIndex = child.messages[childIndex]?.role === 'user' ? childIndex : -1;
      if (childUserIndex < 0) {
        for (let cursor = childIndex; cursor >= 0; cursor -= 1) {
          if (child.messages[cursor]?.role === 'user') {
            childUserIndex = cursor;
            break;
          }
        }
      }
      const childSource = child.messages[childUserIndex];
      if (!childSource) return;
      const assistant = makeMessage('assistant', '', true);
      const history = [...child.messages.slice(0, childUserIndex + 1), assistant];
      const childScope = queueScopeKey(boardId, created);
      if (child.chatMode === 'image') {
        await runImage(child, history, messageText(childSource), assistant.id, created, childScope);
        return;
      }
      await run(child, history, messageText(childSource), assistant.id, undefined, created, childScope);
      return;
    }
    const assistant = makeMessage('assistant', '', true);
    if (chat.chatMode === 'image') {
      await runImage(chat, [...chat.messages.slice(0, userIndex + 1), assistant], messageText(source), assistant.id);
      return;
    }
    await run(chat, [...chat.messages.slice(0, userIndex + 1), assistant], messageText(source), assistant.id);
  }

  async function run(chat: ChatData, history: ChatMessage[], prompt: string, assistantId: string, toolHints?: ChatToolHints, targetId = id, targetScope = scope) {
    const board = useBoardStore.getState().document;
    if (!board) return;
    const boardIdCaptured = board.id;
    const nodeIdCaptured = targetId;
    const turn = (turnSeqRef.current += 1);
    busyRef.current = true;
    cancelled.current = false;
    let terminal: LastTurnOutcome = 'incomplete';
    useModulesStore.getState().setOutcome(targetScope, 'incomplete');
    pendingQueue.armAutoDrain({ nodeId: targetScope, streaming: true, pendingToolApprovals: 0, lastTurnOutcome: 'incomplete' }, () => undefined);
    setNodeStreaming(targetId, true);
    setAttachmentNotices([]);
    const draft: StreamDraft = { text: '', reasoning: '', tools: [], images: [], mode: chat.chatMode, modeSwitched: false };
    activeTurnRef.current = { turn, boardId: boardIdCaptured, nodeId: nodeIdCaptured, history, assistantId, draft };
    const isActive = () => mountedRef.current && activeTurnRef.current?.turn === turn && useBoardStore.getState().document?.id === boardIdCaptured;
    try {
      await updateNodeData(targetId, { ...chat, messages: history, isStreaming: true });
      if (!isActive() || !readChat(nodeIdCaptured)) return;
      useSettingsStore.getState().playUiSound('sendMessage');
      const fresh = readChat(targetId) ?? chat;
      const revision = useBoardStore.getState().document?.revision ?? board.revision;
      const settings = useSettingsStore.getState();
      draft.mode = fresh.chatMode;
      const personaId = personaIdFromNode(fresh);
      const publish = () => {
        if (!isActive()) return;
        livePatch(targetId, history.map((message) => (
          message.id === assistantId
            ? { ...message, parts: partsFrom(draft), isStreaming: true }
            : message
        )));
      };
      const resolvedHints = toolHints ?? toolHintsFromTools(readChatExtras(fresh).activeTools ?? []);
      const hasActiveHint = hasActiveToolHints(resolvedHints);
      const streamedRevision = await api.chatStream(
        {
          boardId: board.id,
          nodeId: targetId,
          text: prompt,
          model: resolveChatModel(fresh, settings.modelGroups, settings.config),
          chatMode: fresh.chatMode,
          contextMode: fresh.contextMode,
          baseRevision: revision,
          ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
          ...(personaId ? { personaId } : {}),
          ...(hasActiveHint ? { toolHints: resolvedHints } : {}),
        },
        (event) => {
          if (!isActive()) return;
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
              tool.status = toolOutputFailed(event.output) ? 'failed' : 'succeeded';
            }
          } else if (event.type === 'approvalRequest') {
            const tool = [...draft.tools].reverse().find((item) => item.toolName === event.approval.toolName);
            if (tool) tool.status = 'pending';
            useBoardStore.getState().pushPendingApproval({ ...event.approval, nodeId: targetId, boardId: board.id });
          } else if (event.type === 'modeSwitch') {
            draft.mode = event.mode;
            draft.priorMode = event.priorMode;
            draft.modeSwitched = true;
          } else if (event.type === 'attachmentSkipped') {
            const notice = { label: event.label, reason: event.reason };
            if (!mountedRef.current) return;
            setAttachmentNotices((current) => (
              current.some((item) => item.label === notice.label && item.reason === notice.reason)
                ? current
                : [...current, notice]
            ));
          } else if (event.type === 'error') {
            terminal = 'error';
            if (!draft.text.includes(event.message)) {
              draft.text = draft.text.length > 0 ? `${draft.text}\n\n${event.message}` : event.message;
            }
          } else if (event.type === 'done' && terminal !== 'error') {
            terminal = event.finishReason === 'cancelled' ? 'cancelled' : isCompletedFinishReason(event.finishReason) ? 'completed' : 'incomplete';
          }
          publish();
        },
      );
      if (!isActive() || !readChat(nodeIdCaptured)) return;
      if (api.isTauriRuntime()) {
        const reloaded = await api.boardLoad(board.id);
        if (!isActive()) return;
        useBoardStore.getState().adoptReloadedBoard(reloaded, targetId);
      } else {
        await alignPreviewRevision(board.id, streamedRevision, targetId);
        if (!isActive() || !readChat(nodeIdCaptured)) return;
        const latest = readChat(targetId) ?? fresh;
        await updateNodeData(targetId, finishedChat(latest, draft, history, assistantId));
      }
    } catch (error) {
      if (!mountedRef.current) return;
      if (activeTurnRef.current?.turn !== turn) return;
      if (useBoardStore.getState().document?.id !== boardIdCaptured) return;
      terminal = cancelled.current ? 'cancelled' : 'error';
      await reloadBeforePatch(board.id, targetId);
      if (!mountedRef.current || activeTurnRef.current?.turn !== turn) return;
      if (useBoardStore.getState().document?.id !== boardIdCaptured || !readChat(nodeIdCaptured)) return;
      const latest = readChat(targetId) ?? chat;
      const text = stoppedText(draft.text, error);
      const partial = draft.text.trim().length > 0 || draft.images.length > 0;
      await updateNodeData(targetId, {
        ...finishedChat(latest, { ...draft, text }, history, assistantId),
        messages: history.map((item) => (
          item.id === assistantId
            ? { ...item, isStreaming: false, parts: partial ? partsFrom({ ...draft, text }) : [{ kind: 'text', text }] }
            : item
        )),
      });
    } finally {
      const active = activeTurnRef.current;
      if (active?.turn === turn) activeTurnRef.current = null;
      useModulesStore.getState().setOutcome(targetScope, cancelled.current ? 'cancelled' : terminal);
      busyRef.current = false;
      if (shouldClearStreamingOnFinish({
        documentId: useBoardStore.getState().document?.id,
        targetBoardId: boardIdCaptured,
        activeTurn: active,
        finishedTurn: turn,
      })) setNodeStreaming(targetId, false);
      const done = cancelled.current ? 'cancelled' : terminal;
      if (mountedRef.current && done === ('completed' as LastTurnOutcome)) void maybeAutoTitle(targetId);
    }
  }

  async function runImage(chat: ChatData, history: ChatMessage[], prompt: string, assistantId: string, targetId = id, targetScope = scope) {
    const board = useBoardStore.getState().document;
    if (!board) return;
    const boardIdCaptured = board.id;
    const nodeIdCaptured = targetId;
    const turn = (turnSeqRef.current += 1);
    busyRef.current = true;
    cancelled.current = false;
    let terminal: LastTurnOutcome = 'incomplete';
    useModulesStore.getState().setOutcome(targetScope, 'incomplete');
    pendingQueue.armAutoDrain({ nodeId: targetScope, streaming: true, pendingToolApprovals: 0, lastTurnOutcome: 'incomplete' }, () => undefined);
    setNodeStreaming(targetId, true);
    setAttachmentNotices([]);
    const draft: StreamDraft = { text: '', reasoning: '', tools: [], images: [], mode: 'image', modeSwitched: false };
    activeTurnRef.current = { turn, boardId: boardIdCaptured, nodeId: nodeIdCaptured, history, assistantId, draft };
    const isActive = () => mountedRef.current && activeTurnRef.current?.turn === turn && useBoardStore.getState().document?.id === boardIdCaptured;
    try {
      await updateNodeData(targetId, { ...chat, chatMode: 'image', messages: history, isStreaming: true });
      if (!isActive() || !readChat(nodeIdCaptured)) return;
      useSettingsStore.getState().playUiSound('sendMessage');
      const fresh = readChat(targetId) ?? chat;
      const revision = useBoardStore.getState().document?.revision ?? board.revision;
      const model = resolveImageModel(fresh, useSettingsStore.getState().modelGroups, useSettingsStore.getState().config);
      const aspectRatio = readChatExtras(fresh).imageAspectRatio ?? '1:1';
      const publish = () => {
        if (!isActive()) return;
        livePatch(targetId, history.map((message) => (
          message.id === assistantId ? { ...message, parts: partsFrom(draft), isStreaming: true } : message
        )));
      };
      let imageError = '';
      const references = collectImageReferences(board, targetId);
      const promptWithRefs = references.length > 0
        ? `${prompt}\n\nReference images (native image input supports text only; attached identifiers are descriptive):\n${references.map((ref) => {
            const value = ref.storageName ?? ref.filePath ?? ref.nodeId;
            const label = typeof value === 'string' && value.startsWith('data:') ? (ref.alt?.trim() ? ref.alt.trim() : `node ${ref.nodeId}`) : value;
            const alt = ref.alt?.trim() ?? '';
            const duplicateName = alt.length === 0 || alt === label || label.endsWith(alt) || alt.endsWith(label);
            return `- ${label}${typeof value === 'string' && value.startsWith('data:') || duplicateName ? '' : ` (${alt})`}`;
          }).join('\n')}`
        : prompt;
      // The Rust generate_image command only honors the text prompt; `references`
      // is a typed forward-compatible extension the native layer currently ignores.
      const imageRequest: GenerateImageWithRefs = {
        boardId: board.id,
        nodeId: targetId,
        prompt: promptWithRefs,
        aspectRatio,
        model,
        baseRevision: revision,
        ...(references.length > 0 ? { references } : {}),
      };
      await api.generateImage(
        imageRequest,
        (event) => {
          if (!isActive()) return;
          if (event.type === 'imageGenerated') {
            draft.images.push({ storageName: event.storageName, alt: prompt });
            if (terminal === 'incomplete') terminal = 'completed';
          } else if (event.type === 'error') {
            terminal = 'error';
            imageError = event.message;
          } else if (event.type === 'done' && terminal === 'incomplete') {
            terminal = event.finishReason === 'cancelled' ? 'cancelled' : 'completed';
          }
          publish();
        },
      );
      if (!isActive() || !readChat(nodeIdCaptured)) return;
      if (cancelled.current) {
        terminal = 'cancelled';
        draft.text = draft.text.length > 0 ? draft.text : STOPPED_TEXT;
      } else if (imageError) {
        terminal = 'error';
        if (draft.images.length === 0) draft.text = imageError;
      }
      if (api.isTauriRuntime()) {
        const reloaded = await api.boardLoad(board.id);
        if (!isActive()) return;
        useBoardStore.getState().adoptReloadedBoard(reloaded, targetId);
      } else {
        await alignPreviewRevision(board.id, revision, targetId);
      }
      if (!isActive() || !readChat(nodeIdCaptured)) return;
      const latest = readChat(targetId) ?? fresh;
      await updateNodeData(targetId, finishedChat(latest, draft, history, assistantId));
    } catch (error) {
      if (!mountedRef.current) return;
      if (activeTurnRef.current?.turn !== turn) return;
      if (useBoardStore.getState().document?.id !== boardIdCaptured) return;
      terminal = cancelled.current ? 'cancelled' : 'error';
      await reloadBeforePatch(board.id, targetId);
      if (!mountedRef.current || activeTurnRef.current?.turn !== turn) return;
      if (useBoardStore.getState().document?.id !== boardIdCaptured || !readChat(nodeIdCaptured)) return;
      const latest = readChat(targetId) ?? chat;
      const text = draft.images.length > 0 ? draft.text : stoppedText(draft.text, error);
      const partial = draft.text.trim().length > 0 || draft.images.length > 0;
      await updateNodeData(targetId, {
        ...finishedChat(latest, { ...draft, text }, history, assistantId),
        messages: history.map((item) => (
          item.id === assistantId
            ? { ...item, isStreaming: false, parts: partial ? partsFrom({ ...draft, text }) : [{ kind: 'text', text }] }
            : item
        )),
      });
    } finally {
      const active = activeTurnRef.current;
      if (active?.turn === turn) activeTurnRef.current = null;
      useModulesStore.getState().setOutcome(targetScope, cancelled.current ? 'cancelled' : terminal);
      busyRef.current = false;
      if (shouldClearStreamingOnFinish({
        documentId: useBoardStore.getState().document?.id,
        targetBoardId: boardIdCaptured,
        activeTurn: active,
        finishedTurn: turn,
      })) setNodeStreaming(targetId, false);
      const done = cancelled.current ? 'cancelled' : terminal;
      if (mountedRef.current && done === ('completed' as LastTurnOutcome)) void maybeAutoTitle(targetId);
    }
  }

  async function saveAndRerun(messageId: string, text: string) {
    if (busyRef.current || readChat(id)?.isStreaming) return;
    const chat = readChat(id);
    if (!chat) return;
    await updateNodeData(id, {
      ...chat,
      messages: chat.messages.map((item) => {
        if (item.id !== messageId) return item;
        const rest = item.parts.filter((part) => part.kind !== 'text');
        return { ...item, parts: [{ kind: 'text', text }, ...rest] };
      }),
    });
    await regenerate(messageId);
  }

  async function submitInNewBranch(messageId: string, text: string) {
    if (busyRef.current || readChat(id)?.isStreaming) return;
    const source = readChat(id);
    if (!source) return;
    const index = source.messages.findIndex((message) => message.id === messageId);
    if (index < 0) return;
    const edited = source.messages[index];
    if (!edited) return;
    const created = await createBranch(id, messageId);
    if (!created) return;
    const before = source.messages.slice(0, index);
    const trimmed = text.trim();
    if (!trimmed) return;
    let childHistory: ChatMessage[];
    let prompt = trimmed;
    if (edited.role === 'assistant') {
      childHistory = [...before, makeMessage('user', trimmed, false)];
    } else {
      const rest = edited.parts.filter((part) => part.kind !== 'text');
      childHistory = [...before, { ...edited, parts: [{ kind: 'text' as const, text: trimmed }, ...rest] }];
    }
    const extras = readChatExtras(source);
    const seeded = readChat(created);
    if (seeded) {
      const merged: ChatData = {
        ...seeded,
        chatMode: source.chatMode,
        contextMode: source.contextMode,
        ...(source.providerId ? { providerId: source.providerId } : {}),
        ...(source.modelId ? { modelId: source.modelId } : {}),
        ...(source.reasoningEffort ? { reasoningEffort: source.reasoningEffort } : {}),
        ...(extras.personaId ? { personaId: extras.personaId } : {}),
        ...(extras.disabledConnectors ? { disabledConnectors: [...extras.disabledConnectors] } : {}),
        ...(extras.activeTools ? { activeTools: [...extras.activeTools] } : {}),
        ...(typeof extras.imageAspectRatio === 'string' ? { imageAspectRatio: extras.imageAspectRatio } : {}),
        ...(typeof extras.titleAutoGenerated === 'boolean' ? { titleAutoGenerated: extras.titleAutoGenerated } : {}),
        messages: childHistory,
        isStreaming: false,
      } as ChatData;
      await updateNodeData(created, merged);
    } else {
      await updateNodeData(created, { ...source, messages: childHistory, isStreaming: false });
    }
    const child = readChat(created) ?? source;
    const assistant = makeMessage('assistant', '', true);
    const history = [...childHistory, assistant];
    const childScope = queueScopeKey(boardId, created);
    if (child.chatMode === 'image') {
      await runImage(child, history, prompt, assistant.id, created, childScope);
      return;
    }
    await run(child, history, prompt, assistant.id, undefined, created, childScope);
  }

  async function generateTitleNow(auto: boolean, targetId: string = id) {
    if (titleBusyRef.current) return;
    const token = (titleTokenRef.current += 1);
    const chat = readChat(targetId);
    if (!chat) return;
    if (!chat.messages.some((message) => message.role === 'user')) {
      if (!auto) useBoardStore.getState().pushToast('먼저 메시지를 보내세요', 'warning');
      return;
    }
    titleBusyRef.current = true;
    if (mountedRef.current && targetId === id) setGeneratingTitle(true);
    try {
      await generateChatTitle({
        nodeId: targetId,
        messages: chat.messages,
        ...(config.defaultTitleModel ? { model: config.defaultTitleModel } : {}),
        isStale: () => token !== titleTokenRef.current,
      });
    } catch (error) {
      if (token === titleTokenRef.current && mountedRef.current && !auto) {
        useBoardStore.getState().pushToast(error instanceof Error ? error.message : '제목을 생성하지 못했습니다', 'warning');
      }
    } finally {
      if (token === titleTokenRef.current) {
        titleBusyRef.current = false;
        if (mountedRef.current && targetId === id) setGeneratingTitle(false);
      }
    }
  }

  async function maybeAutoTitle(targetId: string) {
    const chat = readChat(targetId);
    if (!chat) return;
    if (readChatExtras(chat).titleAutoGenerated) return;
    const assistants = chat.messages.filter((message) => message.role === 'assistant' && !message.isStreaming);
    if (assistants.length !== 1) return;
    if (!isDefaultTitle(chat.title)) return;
    await generateTitleNow(true, targetId);
  }

  async function stop() {
    cancelled.current = true;
    const activeBoardId = useBoardStore.getState().document?.id;
    if (activeBoardId) {
      const ownedByPreset = cancelPresetNode(activeBoardId, id);
      if (ownedByPreset) {
        useModulesStore.getState().setOutcome(scope, 'cancelled');
        return;
      }
    }
    const active = activeTurnRef.current;
    if (active && useBoardStore.getState().document?.id === active.boardId) {
      const turn = active.turn;
      const boardId = active.boardId;
      const nodeId = active.nodeId;
      const targetScope = queueScopeKey(boardId, nodeId);
      let nativeIds: string[] = [];
      try {
        const turnsActive = await api.turnsListActive();
        nativeIds = turnsActive
          .filter((item) => item.boardId === boardId && item.nodeId === nodeId)
          .map((item) => item.turnId);
      } catch {
        nativeIds = [];
      }
      if (activeTurnRef.current?.turn === turn) activeTurnRef.current = null;
      useModulesStore.getState().setOutcome(targetScope, 'cancelled');
      const latest = readChat(nodeId);
      if (latest) {
        const assistant = [...active.history].reverse().find((message) => message.role === 'assistant');
        if (assistant) {
          const text = active.draft.text.trim().length > 0 || active.draft.images.length > 0
            ? active.draft.text
            : STOPPED_TEXT;
          const partial = active.draft.text.trim().length > 0 || active.draft.images.length > 0;
          const finished = finishedChat(latest, { ...active.draft, text }, active.history, assistant.id);
          const messages = partial
            ? finished.messages
            : active.history.map((item) => (item.id === assistant.id ? { ...item, isStreaming: false, parts: [{ kind: 'text' as const, text }] } : item));
          await updateNodeData(nodeId, { ...finished, messages });
        }
      }
      if (activeTurnRef.current === null) {
        busyRef.current = false;
        if (shouldClearStreamingForBoard(useBoardStore.getState().document?.id, boardId)) setNodeStreaming(nodeId, false);
      }
      if (activeTurnRef.current !== null) return;
      try {
        await Promise.all(nativeIds.map((turnId) => api.chatCancel(turnId)));
      } catch {
        // Native cancel is best-effort once the captured turn is finalized locally.
      }
      return;
    }
    useModulesStore.getState().setOutcome(scope, 'cancelled');
    const boardId = useBoardStore.getState().document?.id;
    if (!boardId) return;
    let nativeIds: string[] = [];
    try {
      const turnsActive = await api.turnsListActive();
      nativeIds = turnsActive
        .filter((item) => item.boardId === boardId && item.nodeId === id)
        .map((item) => item.turnId);
    } catch {
      // Native cancel is best-effort when listing fails.
    }
    await Promise.all(nativeIds.map((turnId) => api.chatCancel(turnId)));
    if (shouldClearStreamingForBoard(useBoardStore.getState().document?.id, boardId)) setNodeStreaming(id, false);
    const fallbackChat = readChat(id);
    if (fallbackChat?.isStreaming) await updateNodeData(id, { ...fallbackChat, isStreaming: false });
  }

  const chatContent = (
    <>
      <div
        ref={scrollerRef}
        className="nodrag nowheel nopan overscroll-contain flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-2"
        role="log"
        aria-live="polite"
      onScroll={(event) => {
          const element = event.currentTarget;
          stickRef.current = element.scrollHeight - element.scrollTop - element.clientHeight < 48;
      }}
      >
        {data.chatMode === 'image' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5" style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}>
            <span className="truncate" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
              이미지: 입력한 내용으로 이미지를 만듭니다.
            </span>
            <button
              type="button"
              className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 11 }}
              onClick={() => void updateNodeData(id, returnToRestingChat(data))}
            >
              대화로 돌아가기
            </button>
          </div>
        ) : data.chatMode === 'agent' && !toolsSupported ? (
          <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5" role="status" style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}>
            <span className="truncate" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
              이 모델은 도구를 사용할 수 없습니다
            </span>
          </div>
        ) : data.chatMode !== 'agent' ? (
          <div className="flex items-center justify-between gap-2 rounded-xl px-2.5 py-1.5" style={{ background: 'var(--bs-well)', border: '1px solid var(--bs-border)' }}>
            <span className="truncate" style={{ color: 'var(--bs-secondary)', fontSize: 12 }}>
              {data.chatMode === 'chat' ? '일반 대화 — 도구 없이 답변합니다' : '캔버스 에이전트 — 노드를 만들고 연결하고 업데이트합니다'}
            </span>
            <button
              type="button"
              className="shrink-0 whitespace-nowrap rounded-full px-2 py-0.5"
              style={{ background: 'var(--bs-cta)', color: 'var(--bs-cta-text)', fontSize: 11 }}
              onClick={() => void updateNodeData(id, { ...data, chatMode: data.chatMode === 'chat' ? 'agent' : 'chat' })}
            >
              {data.chatMode === 'chat' ? '도구 켜기' : '대화로 돌아가기'}
            </button>
          </div>
        ) : null}
        {data.messages.length === 0 ? (
          <div className="flex flex-1 flex-col justify-center gap-2">
            <p style={{ color: 'var(--bs-muted)', fontSize: 13 }}>분기 대화를 시작하세요</p>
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
              onEditSaveAndRerun={(messageId, text) => void saveAndRerun(messageId, text).catch(reportModuleError)}
              onSubmitInNewBranch={(messageId, text) => void submitInNewBranch(messageId, text).catch(reportModuleError)}
              onAskHere={(text) => quoteChatComposer(id, text)}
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
                  <strong>{notice.label}</strong> 첨부를 건너뛰었습니다: {notice.reason}
                </p>
              ))}
            </div>
            <button type="button" className="nodrag nopan shrink-0" aria-label="건너뛴 첨부 알림 닫기" onClick={() => setAttachmentNotices([])}>×</button>
          </div>
        </div>
      ) : null}
      <PendingQueueBar nodeId={scope} items={queued} paused={pendingQueue.isPaused(scope)} haltReason={queued.length ? autoDrainHaltReason(outcome) : null} ownerId={queueOwner.current}
        onStartEdit={(itemId, owner) => { const ok = pendingQueue.startEdit(itemId, owner); refreshQueue(); return ok; }}
        onSaveEdit={(itemId, owner, text) => { const ok = pendingQueue.saveEdit(itemId, owner, text); refreshQueue(); return ok; }}
        onCancelEdit={(itemId, owner) => { const ok = pendingQueue.cancelEdit(itemId, owner); refreshQueue(); return ok; }}
        onPause={() => { pendingQueue.pause(scope); refreshQueue(); }}
        onResume={() => {
          pendingQueue.resume(scope);
          useModulesStore.getState().setOutcome(scope, 'completed');
          refreshQueue();
        }}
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
        <FlushComposer nodeId={id} streaming={streaming} onSend={submit} onStop={() => void stop().catch(reportModuleError)} />
      </div>
    </>
  );

  if (embedded) {
    return (
      <div className="flex h-full min-h-0 flex-col" style={{ color: 'var(--bs-ink)' }}>
        <div className="flex items-center justify-end px-3 pt-2">
          <button
            type="button"
            aria-label="제목 생성"
            title={hasUserMessages ? (generatingTitle ? '제목 생성 중…' : '제목 생성') : '먼저 메시지를 보내세요'}
            disabled={!hasUserMessages || generatingTitle}
            style={{ color: 'var(--bs-secondary)', fontSize: 12, opacity: !hasUserMessages || generatingTitle ? 0.5 : 1 }}
            onClick={() => void generateTitleNow(false, id)}
          >
            {generatingTitle ? '제목 생성 중…' : '제목 생성'}
          </button>
        </div>
        {chatContent}
      </div>
    );
  }

  return (
    <NodeShell
      id={id}
      selected={selected}
      streaming={streaming}
      pendingApproval={pending}
      bottomHandle
      title={data.title?.trim() || 'AI 채팅'}
      menuItems={[
        {
          label: '제목 생성',
          onClick: () => void generateTitleNow(false, id),
          disabled: !hasUserMessages || generatingTitle,
          title: !hasUserMessages ? '먼저 메시지를 보내세요' : generatingTitle ? '제목 생성 중…' : '제목 생성',
        },
      ]}
      minWidth={420}
      minHeight={380}
      fontSize={data ? readNodeFontSize(data) : undefined}
      onFontSizeChange={data ? (next) => void updateNodeData(id, withNodeFontSize(data, next)) : undefined}
      onTitleChange={(title) => void updateNodeData(id, { ...data, title })}
      headerExtra={
        <div className="bs-card-actions">
          <span>
            <button
              type="button"
              className="inline-flex h-6 w-6 items-center justify-center"
              aria-label="제목 생성"
              title={hasUserMessages ? (generatingTitle ? '제목 생성 중…' : '제목 생성') : '먼저 메시지를 보내세요'}
              disabled={!hasUserMessages || generatingTitle}
              style={{ color: 'var(--bs-secondary)', opacity: !hasUserMessages || generatingTitle ? 0.5 : 1 }}
              onClick={() => void generateTitleNow(false, id)}
            >
              <Sparkles strokeWidth={1.75} size={14} />
            </button>
          </span>
          <button
            type="button"
            className="inline-flex h-6 w-6 items-center justify-center"
            aria-label="오른쪽으로 분기"
            style={{ color: 'var(--bs-secondary)' }}
            onClick={() => void createBranch(id)}
          >
            <GitBranch strokeWidth={1.75} size={14} />
          </button>
        </div>
      }
    >
      {chatContent}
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

const COMPLETED_FINISH_REASONS = ['stop', 'end_turn', 'completed', 'success'];

export function isCompletedFinishReason(reason: string | undefined): boolean {
  return COMPLETED_FINISH_REASONS.includes((reason ?? '').toLowerCase());
}

export function toolOutputFailed(output: unknown): boolean {
  if (!output || typeof output !== 'object') return false;
  const record = output as Record<string, unknown>;
  if (record.error !== undefined && record.error !== null && record.error !== false && record.error !== '') return true;
  const status = typeof record.status === 'string' ? record.status.toLowerCase() : '';
  return status === 'failed' || status === 'error';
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
  const message = error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : STOPPED_TEXT;
  if (streamed.trim().length === 0) return message;
  if (message === STOPPED_TEXT) return streamed;
  if (streamed.includes(message)) return streamed;
  return `${streamed.trimEnd()}\n\n${message}`;
}

function collectImageReferences(board: BoardDocument, targetId: string): ImageReference[] {
  const seen = new Set<string>();
  const refs: ImageReference[] = [];
  const push = (ref: ImageReference) => {
    if (refs.length >= 32) return;
    const key = ref.storageName ?? ref.filePath ?? ref.nodeId;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(ref);
  };
  const incoming = new Set(
    board.edges.filter((edge) => edge.target === targetId && edge.source !== targetId).map((edge) => edge.source),
  );
  for (const sourceId of incoming) {
    if (refs.length >= 32) break;
    const node = board.nodes.find((item) => item.id === sourceId);
    if (!node || node.data.kind !== 'image') continue;
    const rawStorage = (node.data as { storageName?: unknown }).storageName;
    const storageName = typeof rawStorage === 'string' && rawStorage.length > 0 ? rawStorage : undefined;
    const rawGenerated = (node.data as { generation?: { storageName?: unknown } }).generation?.storageName;
    const generated = typeof rawGenerated === 'string' && rawGenerated.length > 0 ? rawGenerated : undefined;
    const filePath = storageName ?? generated;
    if (typeof filePath !== 'string' || filePath.length === 0) continue;
    const rawAlt = (node.data as { alt?: unknown }).alt;
    const alt = typeof rawAlt === 'string' && rawAlt.trim().length > 0 ? rawAlt : undefined;
    const rawPath = (node.data as { filePath?: unknown }).filePath;
    const validatedPath = typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : undefined;
    push({
      nodeId: sourceId,
      storageName: filePath,
      ...(validatedPath ? { filePath: validatedPath } : { filePath }),
      ...(alt ? { alt } : {}),
    });
  }
  return refs;
}

async function alignPreviewRevision(boardId: string, streamedRevision: number, targetId: string): Promise<void> {
  if (useBoardStore.getState().document?.id !== boardId) return;
  const local = useBoardStore.getState().document?.revision;
  if (local === streamedRevision) return;
  const reloaded = await api.boardLoad(boardId);
  if (useBoardStore.getState().document?.id !== boardId) return;
  useBoardStore.getState().adoptReloadedBoard(reloaded, targetId);
}

async function reloadBeforePatch(boardId: string, targetId: string): Promise<void> {
  try {
    if (useBoardStore.getState().document?.id !== boardId) return;
    const reloaded = await api.boardLoad(boardId);
    if (useBoardStore.getState().document?.id !== boardId) return;
    const local = useBoardStore.getState().document;
    if (api.isTauriRuntime() || !local || local.revision !== reloaded.revision) {
      useBoardStore.getState().adoptReloadedBoard(reloaded, targetId);
    }
  } catch {
    // Keep the open document when the reload itself fails.
  }
}

function partsFrom(draft: StreamDraft): MessagePart[] {
  const parts: MessagePart[] = [];
  if (draft.reasoning.length > 0) parts.push({ kind: 'reasoning', text: draft.reasoning });
  parts.push({ kind: 'text', text: draft.text });
  for (const image of draft.images) {
    parts.push({ kind: 'image', storageName: image.storageName, ...(image.alt ? { alt: image.alt } : {}) });
  }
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

function resolveImageModel(chat: ChatData, groups: ModelGroup[], config: AppConfig): ModelConfig {
  const options = imageModelOptions(groups, config);
  const selected = options.find((option) => option.providerId === chat.providerId && option.modelId === chat.modelId);
  if (selected) return { providerId: selected.providerId, modelId: selected.modelId, displayName: selected.displayName };
  const fallback = options[0];
  if (fallback) return { providerId: fallback.providerId, modelId: fallback.modelId, displayName: fallback.displayName };
  return resolveChatModel(chat, groups, config);
}

export function modelSupportsTools(groups: ModelGroup[], model: ModelConfig): boolean {
  const group = groups.find((item) => item.id === model.providerId);
  if (!group) return true;
  if (group.kind === 'claudeCode' || group.kind === 'codex') return true;
  return !isImageCapableModel(group.kind, model.modelId);
}

function isDefaultTitle(title: string | undefined): boolean {
  const normalized = title?.trim() ?? '';
  return normalized.length === 0 || normalized === 'Chat' || normalized === 'AI 채팅' || normalized === 'Untitled' || normalized === '제목 없음';
}
