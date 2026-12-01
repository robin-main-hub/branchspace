import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BoardDocument, ChatMessage, StreamEvent } from '../../../lib/bindings';
import { api } from '../../../lib/api';
import { resetBoardSessionForTests, useBoardStore } from '../../../store/board-store';
import { useModulesStore } from '../../../store/modules-store';
import { queueScopeKey } from '../queue/pending-queue';
import { buildAdvisorPreset, buildCommitteePreset, mergeCanvasPreset, type CanvasPreset } from '../presets';
import { cancelPresetNode, runCanvasPreset } from '../preset-runner';

type PendingStream = {
  nodeId: string;
  baseRevision: number;
  onEvent: (event: StreamEvent) => void;
  resolve: (revision: number) => void;
};

function message(role: ChatMessage['role'], text: string): ChatMessage {
  return {
    id: `m_${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64),
    role,
    parts: [{ kind: 'text', text }],
    createdAt: 1,
    isStreaming: false,
  };
}

async function createParentChat(): Promise<string> {
  const parentId = await useBoardStore.getState().addNode('chat', { x: 0, y: 0 });
  if (!parentId) throw new Error('failed to create parent chat');
  return parentId;
}

async function installPreset(
  build: (input: Parameters<typeof buildAdvisorPreset>[0]) => CanvasPreset,
  prefix: string,
): Promise<{ boardId: string; preset: CanvasPreset; reviewerA: string; reviewerB: string; synthesis: string }> {
  const parentId = await createParentChat();
  const board = useBoardStore.getState().document;
  if (!board) throw new Error('missing board');
  const parent = board.nodes.find((node) => node.id === parentId);
  if (!parent) throw new Error('missing parent node');
  const preset = build({
    parent: {
      id: parent.id,
      position: { x: parent.position.x, y: parent.position.y },
      ...(parent.width !== undefined ? { width: parent.width } : {}),
      ...(parent.height !== undefined ? { height: parent.height } : {}),
    },
    locale: 'en',
    idFor: (role) => `${prefix}-${role}`,
  });
  const merged = mergeCanvasPreset(board.nodes, board.edges, preset);
  const saved = await api.boardSave({ ...board, nodes: merged.nodes, edges: merged.edges }, board.revision);
  useBoardStore.getState().adoptReloadedBoard(saved);
  return {
    boardId: saved.id,
    preset,
    reviewerA: `${prefix}-reviewer-a`,
    reviewerB: `${prefix}-reviewer-b`,
    synthesis: `${prefix}-synthesis`,
  };
}

function chatDocument(board: BoardDocument, nodeId: string) {
  const node = board.nodes.find((item) => item.id === nodeId);
  if (!node || node.data.kind !== 'chat') throw new Error(`missing chat node ${nodeId}`);
  return node.data;
}

function complete(pending: Map<string, PendingStream>, nodeId: string, text: string): void {
  const stream = pending.get(nodeId);
  if (!stream) throw new Error(`no pending stream for ${nodeId}`);
  stream.onEvent({ type: 'textDelta', text });
  stream.onEvent({ type: 'done', finishReason: 'stop' });
  stream.resolve(stream.baseRevision);
  pending.delete(nodeId);
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetBoardSessionForTests();
});

describe('preset runner stop ownership', () => {
  it('cancels cleanly when stop lands during the initial save, before chatStream', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset } = await installPreset(
      (input) => buildAdvisorPreset({ ...input, idFor: (role) => `early-${role}` }),
      'early',
    );
    const advisorId = 'early-advisor';
    const stream = vi.spyOn(api, 'chatStream').mockImplementation(async (request, onEvent) => {
      onEvent({ type: 'textDelta', text: 'should never stream' });
      onEvent({ type: 'done', finishReason: 'stop' });
      return request.baseRevision;
    });
    const originalUpdate = useBoardStore.getState().updateNodeData;
    let interrupted = false;
    vi.spyOn(useBoardStore.getState(), 'updateNodeData').mockImplementation(async (nodeId, data) => {
      if (nodeId === advisorId && !interrupted) {
        interrupted = true;
        expect(cancelPresetNode(boardId, advisorId)).toBe(true);
      }
      return originalUpdate(nodeId, data);
    });

    await runCanvasPreset(boardId, preset);

    expect(interrupted).toBe(true);
    expect(stream).not.toHaveBeenCalled();
    const node = chatDocument(useBoardStore.getState().document!, advisorId);
    expect(node.isStreaming).toBe(false);
    expect(node.messages.map((item) => item.role)).toEqual(['user', 'assistant']);
    expect(node.messages[1]?.isStreaming).toBe(false);
    expect(node.messages[1]?.parts).toEqual([{ kind: 'text', text: '응답이 중지되었습니다.' }]);
    expect(useBoardStore.getState().streamingNodeIds).not.toContain(advisorId);
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, advisorId)]).toBe('cancelled');
  });

  it('returns true only when the runner owns a live node', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset, reviewerA, reviewerB } = await installPreset(
      (input) => buildCommitteePreset({ ...input, idFor: (role) => `own-${role}` }),
      'own',
    );
    const pending = new Map<string, PendingStream>();
    vi.spyOn(api, 'chatStream').mockImplementation((request, onEvent) => new Promise<number>((resolve) => {
      pending.set(request.nodeId, { nodeId: request.nodeId, baseRevision: request.baseRevision, onEvent, resolve });
    }));

    const running = runCanvasPreset(boardId, preset);
    await vi.waitFor(() => {
      expect(pending.has(reviewerA)).toBe(true);
      expect(pending.has(reviewerB)).toBe(true);
    });

    expect(cancelPresetNode(boardId, 'not-a-live-node')).toBe(false);
    expect(cancelPresetNode(boardId, reviewerA)).toBe(true);
    expect(cancelPresetNode(boardId, reviewerA)).toBe(true);

    complete(pending, reviewerA, 'partial reviewer A');
    complete(pending, reviewerB, 'reviewer B survives');
    await running;

    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, reviewerA)]).toBe('cancelled');
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, reviewerB)]).toBe('completed');
  });

  it('reloads through boardLoad and adopts on the Tauri path without a browser overwrite', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset } = await installPreset(
      (input) => buildAdvisorPreset({ ...input, idFor: (role) => `tauri-${role}` }),
      'tauri',
    );
    const advisorId = 'tauri-advisor';
    vi.spyOn(api, 'isTauriRuntime').mockReturnValue(true);
    vi.spyOn(api, 'chatStream').mockImplementation(async (request, onEvent) => {
      onEvent({ type: 'textDelta', text: 'native answer' });
      onEvent({ type: 'done', finishReason: 'stop' });
      return request.baseRevision;
    });
    const load = vi.spyOn(api, 'boardLoad');
    const adopt = vi.spyOn(useBoardStore.getState(), 'adoptReloadedBoard');
    const update = vi.spyOn(useBoardStore.getState(), 'updateNodeData');

    await runCanvasPreset(boardId, preset);

    expect(load).toHaveBeenCalledWith(boardId);
    expect(adopt).toHaveBeenCalledWith(expect.objectContaining({ id: boardId }), advisorId);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0]?.[0]).toBe(advisorId);
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, advisorId)]).toBe('completed');
  });
});

describe('preset runner', () => {
  it('auto-streams one advisor node to completion', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset } = await installPreset(
      (input) => buildAdvisorPreset({ ...input, idFor: (role) => `advisor-${role}` }),
      'advisor',
    );
    const advisorId = 'advisor-advisor';
    const stream = vi.spyOn(api, 'chatStream').mockImplementation(async (request, onEvent) => {
      onEvent({ type: 'textDelta', text: 'A real streamed objection.' });
      onEvent({ type: 'done', finishReason: 'stop' });
      return request.baseRevision;
    });

    await runCanvasPreset(boardId, preset);

    expect(stream).toHaveBeenCalledTimes(1);
    const node = chatDocument(useBoardStore.getState().document!, advisorId);
    expect(node.messages.map((item) => item.role)).toEqual(['user', 'assistant']);
    expect(node.messages[0]?.parts).toEqual([{ kind: 'text', text: preset.prompts[advisorId] }]);
    expect(node.messages[1]?.parts).toEqual([{ kind: 'text', text: 'A real streamed objection.' }]);
    expect(node.messages[1]?.isStreaming).toBe(false);
    expect(node.isStreaming).toBe(false);
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, advisorId)]).toBe('completed');
  });

  it('runs reviewer A and B in parallel, then synthesis only after both complete', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset, reviewerA, reviewerB, synthesis } = await installPreset(
      (input) => buildCommitteePreset({ ...input, idFor: (role) => `committee-${role}` }),
      'committee',
    );
    const pending = new Map<string, PendingStream>();
    const order: string[] = [];
    vi.spyOn(api, 'chatStream').mockImplementation((request, onEvent) => new Promise<number>((resolve) => {
      order.push(request.nodeId);
      pending.set(request.nodeId, { nodeId: request.nodeId, baseRevision: request.baseRevision, onEvent, resolve });
    }));

    const running = runCanvasPreset(boardId, preset);
    await vi.waitFor(() => {
      expect(pending.has(reviewerA)).toBe(true);
      expect(pending.has(reviewerB)).toBe(true);
    });
    expect(pending.has(synthesis)).toBe(false);
    expect(order.slice(0, 2).sort()).toEqual([reviewerA, reviewerB].sort());

    complete(pending, reviewerA, 'Reviewer A result');
    expect(pending.has(synthesis)).toBe(false);
    complete(pending, reviewerB, 'Reviewer B result');
    await vi.waitFor(() => expect(pending.has(synthesis)).toBe(true));
    expect(order).toEqual([reviewerA, reviewerB, synthesis]);

    complete(pending, synthesis, 'Synthesis result');
    await running;

    const doc = useBoardStore.getState().document!;
    expect(chatDocument(doc, reviewerA).messages[1]?.parts).toEqual([{ kind: 'text', text: 'Reviewer A result' }]);
    expect(chatDocument(doc, reviewerB).messages[1]?.parts).toEqual([{ kind: 'text', text: 'Reviewer B result' }]);
    expect(chatDocument(doc, synthesis).messages[1]?.parts).toEqual([{ kind: 'text', text: 'Synthesis result' }]);
    for (const nodeId of [reviewerA, reviewerB, synthesis]) {
      expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, nodeId)]).toBe('completed');
    }
  });

  it('does not run synthesis when reviewer A errors', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset, reviewerA, synthesis } = await installPreset(
      (input) => buildCommitteePreset({ ...input, idFor: (role) => `error-${role}` }),
      'error',
    );
    const synthesisCalls: string[] = [];
    vi.spyOn(api, 'chatStream').mockImplementation(async (request, onEvent) => {
      if (request.nodeId === reviewerA) {
        onEvent({ type: 'error', message: 'reviewer A failed' });
      } else if (request.nodeId === synthesis) {
        synthesisCalls.push(request.nodeId);
        onEvent({ type: 'textDelta', text: 'should not happen' });
      } else {
        onEvent({ type: 'textDelta', text: 'reviewer B result' });
      }
      onEvent({ type: 'done', finishReason: 'stop' });
      return request.baseRevision;
    });

    await expect(runCanvasPreset(boardId, preset)).rejects.toThrow('프리셋 실행을 중단했습니다');
    expect(synthesisCalls).toEqual([]);
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, reviewerA)]).toBe('error');
    const synthesisNode = chatDocument(useBoardStore.getState().document!, synthesis);
    expect(synthesisNode.messages).toEqual([]);
  });

  it('does not run synthesis when reviewer A is cancelled', async () => {
    await useBoardStore.getState().loadInitial();
    const { boardId, preset, reviewerA, reviewerB, synthesis } = await installPreset(
      (input) => buildCommitteePreset({ ...input, idFor: (role) => `cancel-${role}` }),
      'cancel',
    );
    const pending = new Map<string, PendingStream>();
    vi.spyOn(api, 'chatStream').mockImplementation((request, onEvent) => new Promise<number>((resolve) => {
      pending.set(request.nodeId, { nodeId: request.nodeId, baseRevision: request.baseRevision, onEvent, resolve });
    }));

    const running = runCanvasPreset(boardId, preset);
    await vi.waitFor(() => {
      expect(pending.has(reviewerA)).toBe(true);
      expect(pending.has(reviewerB)).toBe(true);
    });

    cancelPresetNode(boardId, reviewerA);
    complete(pending, reviewerA, 'partial');
    complete(pending, reviewerB, 'reviewer B result');
    await running;

    expect(pending.has(synthesis)).toBe(false);
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, reviewerA)]).toBe('cancelled');
    expect(useModulesStore.getState().turnOutcomes[queueScopeKey(boardId, reviewerB)]).toBe('completed');
    expect(chatDocument(useBoardStore.getState().document!, synthesis).messages).toEqual([]);
  });

  it('preserves another parallel streaming node when adopting a reloaded board', async () => {
    await useBoardStore.getState().loadInitial();
    const firstId = await createParentChat();
    const secondId = await createParentChat();
    const base = useBoardStore.getState().document;
    if (!base) throw new Error('missing board');

    const live = structuredClone(base);
    const liveFirst = chatDocument(live, firstId);
    liveFirst.messages = [message('user', 'question A'), message('assistant', 'live answer A')];
    liveFirst.isStreaming = true;
    const liveSecond = chatDocument(live, secondId);
    liveSecond.messages = [message('user', 'question B'), message('assistant', 'live answer B')];
    liveSecond.isStreaming = true;
    useBoardStore.setState({ document: live, streamingNodeIds: [firstId, secondId] });

    const disk = structuredClone(base);
    const diskFirst = chatDocument(disk, firstId);
    diskFirst.messages = [message('assistant', 'stale answer A')];
    diskFirst.isStreaming = false;
    const diskSecond = chatDocument(disk, secondId);
    diskSecond.messages = [message('assistant', 'stale answer B')];
    diskSecond.isStreaming = false;
    disk.revision = base.revision + 1;

    useBoardStore.getState().adoptReloadedBoard(disk, firstId);

    const after = useBoardStore.getState().document;
    if (!after) throw new Error('missing adopted board');
    const afterFirst = chatDocument(after, firstId);
    const afterSecond = chatDocument(after, secondId);
    expect(afterFirst.messages.map((item) => item.parts)).toEqual([[{ kind: 'text', text: 'stale answer A' }]]);
    expect(afterFirst.isStreaming).toBe(false);
    expect(afterSecond.messages.map((item) => item.parts)).toEqual([
      [{ kind: 'text', text: 'question B' }],
      [{ kind: 'text', text: 'live answer B' }],
    ]);
    expect(afterSecond.isStreaming).toBe(true);
  });

  it('preserves parallel streaming node messages on syncFromBackendChanged', async () => {
    await useBoardStore.getState().loadInitial();
    const firstId = await createParentChat();
    const secondId = await createParentChat();
    const base = useBoardStore.getState().document;
    if (!base) throw new Error('missing board');

    const live = structuredClone(base);
    const liveFirst = chatDocument(live, firstId);
    liveFirst.messages = [message('user', 'question A'), message('assistant', 'live answer A')];
    liveFirst.isStreaming = true;
    const liveSecond = chatDocument(live, secondId);
    liveSecond.messages = [message('user', 'question B'), message('assistant', 'live answer B')];
    liveSecond.isStreaming = true;
    useBoardStore.setState({ document: live, streamingNodeIds: [firstId, secondId] });

    const fresh = structuredClone(base);
    const freshFirst = chatDocument(fresh, firstId);
    freshFirst.messages = [message('assistant', 'stale answer A')];
    freshFirst.isStreaming = false;
    const freshSecond = chatDocument(fresh, secondId);
    freshSecond.messages = [message('assistant', 'stale answer B')];
    freshSecond.isStreaming = false;
    fresh.revision = base.revision + 1;

    vi.spyOn(api, 'boardLoad').mockResolvedValue(fresh);
    await useBoardStore.getState().syncFromBackendChanged({ boardId: base.id, revision: fresh.revision });

    const after = useBoardStore.getState().document;
    if (!after) throw new Error('missing synced board');
    const afterFirst = chatDocument(after, firstId);
    const afterSecond = chatDocument(after, secondId);
    expect(afterFirst.messages.map((item) => item.parts)).toEqual([
      [{ kind: 'text', text: 'question A' }],
      [{ kind: 'text', text: 'live answer A' }],
    ]);
    expect(afterFirst.isStreaming).toBe(true);
    expect(afterSecond.messages.map((item) => item.parts)).toEqual([
      [{ kind: 'text', text: 'question B' }],
      [{ kind: 'text', text: 'live answer B' }],
    ]);
    expect(afterSecond.isStreaming).toBe(true);
  });

  it('adoptReloadedBoard ignores a strictly older revision', async () => {
    await useBoardStore.getState().loadInitial();
    const nodeId = await createParentChat();
    const base = useBoardStore.getState().document;
    if (!base) throw new Error('missing board');

    const live = structuredClone(base);
    chatDocument(live, nodeId).messages = [message('assistant', 'current answer')];
    live.revision = base.revision + 5;
    useBoardStore.setState({ document: live });

    const older = structuredClone(base);
    chatDocument(older, nodeId).messages = [message('assistant', 'older answer')];
    older.revision = live.revision - 1;

    useBoardStore.getState().adoptReloadedBoard(older);

    const after = useBoardStore.getState().document;
    if (!after) throw new Error('missing board after stale adopt');
    expect(after.revision).toBe(live.revision);
    expect(chatDocument(after, nodeId).messages.map((item) => item.parts)).toEqual([
      [{ kind: 'text', text: 'current answer' }],
    ]);
  });
});
