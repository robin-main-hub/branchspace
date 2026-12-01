import { api } from '../../lib/api';
import type { ChatMessage, MessagePart, NodeData, StreamEvent } from '../../lib/bindings';
import { useBoardStore } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import { useSettingsStore } from '../../store/settings-store';
import { queueScopeKey, type LastTurnOutcome } from './queue/pending-queue';
import { resolveChatModel } from './model-resolution';
import type { CanvasPreset } from './presets';

type ChatData = Extract<NodeData, { kind: 'chat' }>;
type StreamDraft = { text: string; reasoning: string };
type NodeRunResult = { outcome: LastTurnOutcome; error?: string };
type ActiveRun = { key: string; boardId: string; nodeId: string; cancelled: boolean };

const STOPPED_TEXT = '응답이 중지되었습니다.';
const ACTIVE_RUN_CAP = 512;
const activeRuns = new Map<string, ActiveRun>();

function runKey(boardId: string, nodeId: string): string {
  return `${boardId}:${nodeId}`;
}

function registerRun(boardId: string, nodeId: string): ActiveRun {
  const key = runKey(boardId, nodeId);
  if (activeRuns.size >= ACTIVE_RUN_CAP) {
    const oldest = activeRuns.keys().next();
    if (!oldest.done) activeRuns.delete(oldest.value);
  }
  const run: ActiveRun = { key, boardId, nodeId, cancelled: false };
  activeRuns.set(key, run);
  return run;
}

function unregisterRun(run: ActiveRun): void {
  if (activeRuns.get(run.key) === run) activeRuns.delete(run.key);
}

function liveRun(boardId: string, nodeId: string): ActiveRun | undefined {
  return activeRuns.get(runKey(boardId, nodeId));
}

function isChatNode(document: ReturnType<typeof useBoardStore.getState>['document'], nodeId: string): ChatData | null {
  const node = document?.nodes.find((item) => item.id === nodeId);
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

function partsFrom(draft: StreamDraft): MessagePart[] {
  const parts: MessagePart[] = [];
  if (draft.reasoning.length > 0) parts.push({ kind: 'reasoning', text: draft.reasoning });
  parts.push({ kind: 'text', text: draft.text });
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

function completedFinish(reason: string | undefined): boolean {
  return ['stop', 'end_turn', 'completed', 'success'].includes((reason ?? '').toLowerCase());
}

function finalizeChat(latest: ChatData, history: ChatMessage[], assistantId: string, draft: StreamDraft, outcome: LastTurnOutcome): ChatData {
  const text = draft.text.trim().length > 0 ? draft.text : outcome === 'cancelled' || outcome === 'error' ? STOPPED_TEXT : '';
  return {
    ...latest,
    isStreaming: false,
    messages: history.map((message) => (
      message.id === assistantId ? { ...message, parts: partsFrom({ ...draft, text }), isStreaming: false } : message
    )),
  };
}

async function cancelNativeTurns(boardId: string, nodeId: string): Promise<void> {
  try {
    const turns = await api.turnsListActive();
    const ids = turns
      .filter((turn) => turn.boardId === boardId && turn.nodeId === nodeId)
      .map((turn) => turn.turnId);
    await Promise.all(ids.map((turnId) => api.chatCancel(turnId)));
  } catch {
    // Native cancellation is best-effort; the local cancellation flag always wins.
  }
}

export function cancelPresetNode(boardId: string, nodeId: string): boolean {
  const run = liveRun(boardId, nodeId);
  if (!run) return false;
  run.cancelled = true;
  void cancelNativeTurns(boardId, nodeId);
  return true;
}

async function runPresetNode(boardId: string, preset: CanvasPreset, nodeId: string): Promise<NodeRunResult> {
  if (liveRun(boardId, nodeId)) return { outcome: 'cancelled' };
  const preBoard = useBoardStore.getState().document;
  if (preBoard && preBoard.id === boardId) {
    const preChat = isChatNode(preBoard, nodeId);
    if (preChat?.isStreaming || useBoardStore.getState().streamingNodeIds.includes(nodeId)) {
      return { outcome: 'cancelled' };
    }
  }
  const run = registerRun(boardId, nodeId);
  const scope = queueScopeKey(boardId, nodeId);
  const draft: StreamDraft = { text: '', reasoning: '' };
  let outcome: LastTurnOutcome = 'incomplete';
  let errorMessage: string | undefined;
  let assistantId = '';
  let history: ChatMessage[] = [];
  try {
    const board = useBoardStore.getState().document;
    if (!board || board.id !== boardId) return { outcome: 'cancelled' };
    const chat = isChatNode(board, nodeId);
    if (!chat) return { outcome: 'cancelled' };
    const prompt = preset.prompts[nodeId];
    if (!prompt) throw new Error('프리셋 프롬프트를 찾을 수 없습니다.');

    const user = makeMessage('user', prompt, false);
    const assistant = makeMessage('assistant', '', true);
    assistantId = assistant.id;
    history = [...chat.messages, user, assistant];
    useBoardStore.getState().setNodeStreaming(nodeId, true);
    await useBoardStore.getState().updateNodeData(nodeId, { ...chat, messages: history, isStreaming: true });

    if (run.cancelled) {
      const latest = isChatNode(useBoardStore.getState().document, nodeId) ?? chat;
      try {
        await useBoardStore.getState().updateNodeData(
          nodeId,
          finalizeChat(latest, history, assistant.id, draft, 'cancelled'),
        );
      } catch {
        // The node is already marked non-streaming in the local store; a lost
        // save here must not start a turn the user already cancelled.
      }
      return { outcome: 'cancelled' };
    }
    useModulesStore.getState().setOutcome(scope, 'incomplete');

    const freshBoard = useBoardStore.getState().document;
    if (!freshBoard || freshBoard.id !== boardId) return { outcome: 'cancelled' };
    const fresh = isChatNode(freshBoard, nodeId);
    if (!fresh) return { outcome: 'cancelled' };
    const settings = useSettingsStore.getState();
    const model = resolveChatModel(fresh, settings.modelGroups, settings.config);
    const publish = () => {
      if (useBoardStore.getState().document?.id !== boardId || !isChatNode(useBoardStore.getState().document, nodeId)) return;
      livePatch(nodeId, history.map((message) => (
        message.id === assistant.id ? { ...message, parts: partsFrom(draft), isStreaming: true } : message
      )));
    };

    const streamedRevision = await api.chatStream(
      {
        boardId,
        nodeId,
        text: prompt,
        model,
        chatMode: 'chat',
        contextMode: fresh.contextMode,
        baseRevision: freshBoard.revision,
        ...(fresh.reasoningEffort ? { reasoningEffort: fresh.reasoningEffort } : {}),
      },
      (event: StreamEvent) => {
        if (run.cancelled) return;
        if (useBoardStore.getState().document?.id !== boardId) return;
        if (event.type === 'textDelta') draft.text += event.text;
        else if (event.type === 'reasoningDelta') draft.reasoning += event.text;
        else if (event.type === 'error') {
          outcome = 'error';
          errorMessage = event.message;
          if (!draft.text.includes(event.message)) {
            draft.text = draft.text.length > 0 ? `${draft.text}\n\n${event.message}` : event.message;
          }
        } else if (event.type === 'done' && outcome !== 'error') {
          outcome = event.finishReason === 'cancelled' ? 'cancelled' : completedFinish(event.finishReason) ? 'completed' : 'incomplete';
        }
        publish();
      },
    );

    if (useBoardStore.getState().document?.id !== boardId || !isChatNode(useBoardStore.getState().document, nodeId)) {
      return { outcome: 'cancelled' };
    }
    if (run.cancelled) outcome = 'cancelled';

    if (api.isTauriRuntime()) {
      const reloaded = await api.boardLoad(boardId);
      if (useBoardStore.getState().document?.id === boardId) {
        useBoardStore.getState().adoptReloadedBoard(reloaded, nodeId);
      }
    } else {
      if (useBoardStore.getState().document?.revision !== streamedRevision) {
        const reloaded = await api.boardLoad(boardId);
        if (useBoardStore.getState().document?.id === boardId) {
          useBoardStore.getState().adoptReloadedBoard(reloaded, nodeId);
        }
      }
      if (useBoardStore.getState().document?.id !== boardId) return { outcome: 'cancelled' };
      const latest = isChatNode(useBoardStore.getState().document, nodeId) ?? fresh;
      await useBoardStore.getState().updateNodeData(nodeId, finalizeChat(latest, history, assistant.id, draft, outcome));
    }
    return { outcome, ...(errorMessage ? { error: errorMessage } : {}) };
  } catch (error) {
    const boardActive = useBoardStore.getState().document?.id === boardId;
    if (!boardActive) return { outcome: 'cancelled' };
    outcome = run.cancelled ? 'cancelled' : 'error';
    errorMessage = error instanceof Error ? error.message : String(error);
    try {
      const reloaded = await api.boardLoad(boardId);
      if (useBoardStore.getState().document?.id === boardId) {
        useBoardStore.getState().adoptReloadedBoard(reloaded, nodeId);
      }
    } catch {
      // Reloading is a best-effort rebase; the fallback save below still runs.
    }
    const latest = isChatNode(useBoardStore.getState().document, nodeId);
    if (latest && assistantId) {
      try {
        await useBoardStore.getState().updateNodeData(
          nodeId,
          finalizeChat(latest, history, assistantId, { ...draft, text: draft.text.trim().length > 0 ? draft.text : errorMessage }, outcome),
        );
      } catch {
        // Keep the streamed text visible even if the final save loses a race.
      }
    }
    return { outcome, ...(errorMessage ? { error: errorMessage } : {}) };
  } finally {
    if (useBoardStore.getState().document?.id === boardId) useBoardStore.getState().setNodeStreaming(nodeId, false);
    useModulesStore.getState().setOutcome(scope, run.cancelled ? 'cancelled' : outcome);
    unregisterRun(run);
  }
}

export async function runCanvasPreset(boardId: string, preset: CanvasPreset): Promise<void> {
  for (const stage of preset.stages) {
    if (useBoardStore.getState().document?.id !== boardId) return;
    const results = await Promise.allSettled(stage.map((nodeId) => runPresetNode(boardId, preset, nodeId)));
    if (useBoardStore.getState().document?.id !== boardId) return;

    let cancelled = false;
    let failure: string | undefined;
    for (const result of results) {
      if (result.status === 'rejected') {
        failure = failure ?? (result.reason instanceof Error ? result.reason.message : String(result.reason));
        continue;
      }
      if (result.value.outcome === 'cancelled') cancelled = true;
      else if (result.value.outcome !== 'completed') failure = failure ?? result.value.error ?? '프리셋 노드가 완료되지 않았습니다.';
    }
    if (cancelled) return;
    if (failure) throw new Error(`프리셋 실행을 중단했습니다: ${failure}`);
  }
}
