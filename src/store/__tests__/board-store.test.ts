import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, type PendingApproval } from '../../lib/api';
import { uniqueBoardName } from '../../lib/board-names';
import { resetBoardSessionForTests, useBoardStore } from '../board-store';

interface NodeProcessEvents {
  on(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
  off(event: 'unhandledRejection', listener: (reason: unknown) => void): void;
}

describe('board session', () => {
  beforeEach(() => {
    resetBoardSessionForTests();
  });

  it('preserves remote markdown when a stale note save rebases after CAS conflict', async () => {
    await useBoardStore.getState().loadInitial();
    const board = useBoardStore.getState().document!;
    const note = board.nodes.find((node) => node.data.kind === 'note')!;
    if (note.data.kind !== 'note') throw new Error('missing note');
    const expected = note.data.markdown;
    const remote = structuredClone(board);
    const remoteNote = remote.nodes.find((node) => node.id === note.id)!;
    if (remoteNote.data.kind !== 'note') throw new Error('missing note');
    remoteNote.data.markdown = 'Remote edit';
    await api.boardSave(remote, board.revision);
    const result = await useBoardStore.getState().updateNoteMarkdownSafe(board.id, note.id, expected, 'Local draft');
    expect(result).toEqual({ status: 'conflict', remoteMarkdown: 'Remote edit' });
    expect((await api.boardLoad(board.id)).nodes.find((node) => node.id === note.id)?.data).toMatchObject({ markdown: 'Remote edit' });
  });

  it('keeps the active board when a different board finishes reloading', async () => {
    await useBoardStore.getState().loadInitial();
    const boardA = useBoardStore.getState().document!;
    const boardB = await useBoardStore.getState().createBoard('Board B');
    useBoardStore.getState().adoptReloadedBoard({ ...boardA, name: 'Updated A' });
    expect(useBoardStore.getState().document?.id).toBe(boardB);
    expect(useBoardStore.getState().boards.find((board) => board.id === boardA.id)?.name).toBe('Updated A');
  });

  it('flushes a note to its captured board without changing the active board', async () => {
    await useBoardStore.getState().loadInitial();
    const boardA = useBoardStore.getState().document!;
    const note = boardA.nodes.find((node) => node.data.kind === 'note')!;
    if (note.data.kind !== 'note') throw new Error('missing note');
    const boardB = await useBoardStore.getState().createBoard('Board B');
    expect(await useBoardStore.getState().updateNoteMarkdownSafe(boardA.id, note.id, note.data.markdown, 'A draft')).toEqual({ status: 'saved' });
    expect(useBoardStore.getState().document?.id).toBe(boardB);
    expect((await api.boardLoad(boardA.id)).nodes.find((node) => node.id === note.id)?.data).toMatchObject({ markdown: 'A draft' });
  });

  it('seeds Studio / Research Canvas and supports revision-checked undo', async () => {
    await useBoardStore.getState().loadInitial();
    const seeded = useBoardStore.getState().document;
    expect(seeded?.folder).toBe('Studio');
    expect(seeded?.name).toBe('Research Canvas');
    expect(seeded?.nodes.map((node) => node.type).sort()).toEqual(['chat', 'document', 'note', 'webpage']);
    expect(seeded?.edges).toHaveLength(3);

    const chat = seeded?.nodes.find((node) => node.type === 'chat');
    expect(chat).toBeTruthy();
    if (!chat) return;
    useBoardStore.getState().setNodeStreaming(chat.id, true);
    expect(useBoardStore.getState().animatedEdgeIds.length).toBeGreaterThan(0);

    await useBoardStore.getState().addNode('sketch');
    expect(useBoardStore.getState().document?.nodes).toHaveLength(5);
    await useBoardStore.getState().undo();
    expect(useBoardStore.getState().document?.nodes).toHaveLength(4);
    await useBoardStore.getState().redo();
    expect(useBoardStore.getState().document?.nodes).toHaveLength(5);

    const current = useBoardStore.getState().document;
    if (!current) throw new Error('missing board');
    await expect(api.boardSave(current, 1)).rejects.toBeInstanceOf(ApiError);
  });

  it('branches to the right at width 600 and searches message text', async () => {
    await useBoardStore.getState().loadInitial();
    const chat = useBoardStore.getState().document?.nodes.find((node) => node.type === 'chat');
    if (!chat) throw new Error('missing chat');
    const branchId = await useBoardStore.getState().createBranchFromSelection(chat.id, 'A passage worth its own path');
    const branch = useBoardStore.getState().document?.nodes.find((node) => node.id === branchId);
    expect(branch?.width).toBe(600);
    expect(branch?.position.x).toBe(chat.position.x + (chat.width ?? 0) + 64);
    const hits = await api.boardSearch('passage');
    expect(hits.some((hit) => hit.nodeId === branchId)).toBe(true);
  });

  it('picks a unique default name in the same folder', async () => {
    await useBoardStore.getState().loadInitial();
    const first = await useBoardStore.getState().createBoard();
    const second = await useBoardStore.getState().createBoard();
    const third = await useBoardStore.getState().createBoard(undefined, 'Studio');
    const fourth = await useBoardStore.getState().createBoard(undefined, 'Studio');
    const boards = useBoardStore.getState().boards;
    expect(boards.find((board) => board.id === first)?.name).toBe('Untitled board');
    expect(boards.find((board) => board.id === second)?.name).toBe('Untitled board 2');
    expect(boards.find((board) => board.id === third)?.name).toBe('Untitled board');
    expect(boards.find((board) => board.id === fourth)?.name).toBe('Untitled board 2');
    expect(uniqueBoardName('Café', undefined, [{ name: 'cafe\u0301'.normalize('NFC') }])).toBe('Café 2');
    expect(uniqueBoardName('Plan', 'Studio', [{ name: 'plan', folder: 'studio' }])).toBe('Plan 2');
    expect(uniqueBoardName('Plan', undefined, [{ name: 'Plan', folder: 'Studio' }])).toBe('Plan');
  });

  it('dedupes approvals and clamps the active index', async () => {
    const first = pending('a1', 'read');
    const replacement = pending('a1', 'glob');
    const second = pending('b2', 'grep');
    useBoardStore.getState().pushPendingApproval(first);
    useBoardStore.getState().pushPendingApproval(replacement);
    expect(useBoardStore.getState().pendingApprovals).toHaveLength(1);
    expect(useBoardStore.getState().pendingApprovals[0]?.toolName).toBe('glob');
    useBoardStore.getState().pushPendingApproval(second);
    expect(useBoardStore.getState().activeApprovalIndex).toBe(1);
    useBoardStore.setState({ activeApprovalIndex: 8 });
    useBoardStore.getState().setPendingApprovals([replacement, second]);
    expect(useBoardStore.getState().activeApprovalIndex).toBe(1);
    await useBoardStore.getState().resolveApproval('decline');
    expect(useBoardStore.getState().pendingApprovals).toHaveLength(1);
    expect(useBoardStore.getState().activeApprovalIndex).toBe(0);
    await useBoardStore.getState().resolveApproval('accept');
    expect(useBoardStore.getState().pendingApprovals).toHaveLength(0);
    expect(useBoardStore.getState().activeApprovalIndex).toBe(0);
  });

  it('keeps Rust-saved AI messages when undoing a node move', async () => {
    await useBoardStore.getState().loadInitial();
    const before = useBoardStore.getState().document!;
    const chat = before.nodes.find((node) => node.type === 'chat')!;
    if (chat.data.kind !== 'chat') throw new Error('missing chat');
    const beforeMessages = chat.data.messages.length;

    await useBoardStore.getState().updateNodePosition(chat.id, {
      x: chat.position.x + 40,
      y: chat.position.y + 30,
    });

    const moved = useBoardStore.getState().document!;
    const draft = structuredClone(moved);
    const draftChat = draft.nodes.find((node) => node.id === chat.id)!;
    if (draftChat.data.kind !== 'chat') throw new Error('missing chat');
    draftChat.data.messages = [
      ...draftChat.data.messages,
      {
        id: 'm_rust_answer',
        role: 'assistant',
        parts: [{ kind: 'text', text: 'Answer saved by Rust' }],
        createdAt: Date.now(),
        isStreaming: false,
      },
    ];
    const saved = await api.boardSave(draft, moved.revision);
    useBoardStore.getState().adoptReloadedBoard(saved);

    await useBoardStore.getState().undo();

    const restored = useBoardStore.getState().document!;
    const restoredChat = restored.nodes.find((node) => node.id === chat.id)!;
    if (restoredChat.data.kind !== 'chat') throw new Error('missing chat');
    expect(restoredChat.position).toEqual(chat.position);
    expect(restoredChat.data.messages).toHaveLength(beforeMessages + 1);
    expect(restoredChat.data.messages.at(-1)?.id).toBe('m_rust_answer');
  });

  it('keeps undo history while a stream checkpoint replaces the board', async () => {
    await useBoardStore.getState().loadInitial();
    await useBoardStore.getState().addNode('sketch');
    const undo = useBoardStore.getState().undoStack;
    expect(undo.length).toBeGreaterThan(0);
    const document = useBoardStore.getState().document;
    const chat = document?.nodes.find((node) => node.type === 'chat');
    if (!document || !chat) throw new Error('missing board');
    useBoardStore.getState().setNodeStreaming(chat.id, true);
    const renamed = await api.boardRename(document.id, 'Renamed externally', document.revision);
    await useBoardStore.getState().syncFromBackendChanged({ boardId: document.id, revision: renamed.revision });
    expect(useBoardStore.getState().document?.name).toBe('Renamed externally');
    expect(useBoardStore.getState().undoStack).toEqual(undo);
    expect(useBoardStore.getState().redoStack).toEqual([]);
    useBoardStore.getState().setNodeStreaming(chat.id, false);
    const current = useBoardStore.getState().document;
    if (!current) throw new Error('missing board');
    const settled = await api.boardRename(current.id, 'Settled', current.revision);
    await useBoardStore.getState().syncFromBackendChanged({ boardId: current.id, revision: settled.revision });
    expect(useBoardStore.getState().undoStack).toEqual([]);
    expect(useBoardStore.getState().redoStack).toEqual([]);
  });

  it('deletes the active board when boardChanged arrives without throwing', async () => {
    const processEvents = (globalThis as { process?: NodeProcessEvents }).process;
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => {
      rejections.push(reason);
    };
    processEvents?.on('unhandledRejection', onRejection);
    try {
      await useBoardStore.getState().loadInitial();
      const active = useBoardStore.getState().document;
      if (!active) throw new Error('missing board');
      const otherId = await useBoardStore.getState().createBoard('Second canvas', 'Studio');
      await useBoardStore.getState().selectBoard(active.id);
      await useBoardStore.getState().deleteBoard(active.id);
      await useBoardStore.getState().syncFromBackendChanged({ boardId: active.id, revision: 0 });
      expect(rejections).toEqual([]);
      expect(useBoardStore.getState().document?.id).toBe(otherId);
      expect(useBoardStore.getState().boards.some((board) => board.id === active.id)).toBe(false);

      const remaining = useBoardStore.getState().document;
      if (!remaining) throw new Error('missing board');
      await useBoardStore.getState().deleteBoard(remaining.id);
      await useBoardStore.getState().syncFromBackendChanged({ boardId: remaining.id, revision: 0 });
      expect(useBoardStore.getState().document).toBeNull();
      expect(useBoardStore.getState().boards.some((board) => board.id === remaining.id)).toBe(false);
      expect(rejections).toEqual([]);
    } finally {
      processEvents?.off('unhandledRejection', onRejection);
    }
  });

  it('restores the open board and list when deleteBoard fails', async () => {
    await useBoardStore.getState().loadInitial();
    const active = useBoardStore.getState().document;
    if (!active) throw new Error('missing board');
    const otherId = await useBoardStore.getState().createBoard('Second canvas', 'Studio');
    if (!otherId) throw new Error('missing board');
    await useBoardStore.getState().selectBoard(active.id);
    await useBoardStore.getState().addNode('sketch');
    const undoLength = useBoardStore.getState().undoStack.length;
    const boardsBefore = useBoardStore.getState().boards.map((board) => board.id);

    const deleteSpy = vi.spyOn(api, 'boardDelete').mockRejectedValueOnce(new Error('delete failed'));
    try {
      await expect(useBoardStore.getState().deleteBoard(active.id)).rejects.toThrow('delete failed');
    } finally {
      deleteSpy.mockRestore();
    }
    expect(useBoardStore.getState().document?.id).toBe(active.id);
    expect(useBoardStore.getState().document?.name).toBe(active.name);
    expect(useBoardStore.getState().boards.map((board) => board.id)).toEqual(boardsBefore);
    expect(useBoardStore.getState().undoStack).toHaveLength(undoLength);
    expect((await api.boardList()).some((board) => board.id === active.id)).toBe(true);
    await useBoardStore.getState().syncFromBackendChanged({ boardId: active.id, revision: active.revision + 1 });
    expect(useBoardStore.getState().document?.id).toBe(active.id);

    await useBoardStore.getState().selectBoard(otherId);
    const loadSpy = vi.spyOn(api, 'boardLoad').mockRejectedValueOnce(new Error('open failed'));
    try {
      await expect(useBoardStore.getState().deleteBoard(otherId)).rejects.toThrow('open failed');
    } finally {
      loadSpy.mockRestore();
    }
    expect(useBoardStore.getState().document?.id).toBe(otherId);
    expect(useBoardStore.getState().boards.map((board) => board.id)).toEqual(boardsBefore);
    expect((await api.boardList()).some((board) => board.id === otherId)).toBe(true);
    const otherRevision = useBoardStore.getState().document?.revision ?? 0;
    await useBoardStore.getState().syncFromBackendChanged({ boardId: otherId, revision: otherRevision + 1 });
    expect(useBoardStore.getState().document?.id).toBe(otherId);
  });

  it('keeps the sidebar summary in step with rename, move, undo, and redo', async () => {
    await useBoardStore.getState().loadInitial();
    const id = useBoardStore.getState().document?.id;
    if (!id) throw new Error('missing board');
    await useBoardStore.getState().moveBoard(id, 'Archive');
    await useBoardStore.getState().renameBoard(id, 'Field notes');
    expect(useBoardStore.getState().boards.find((board) => board.id === id)).toMatchObject({
      name: 'Field notes',
      folder: 'Archive',
    });
    expect(useBoardStore.getState().folders).toContain('Archive');
    await useBoardStore.getState().undo();
    expect(useBoardStore.getState().boards.find((board) => board.id === id)?.name).toBe('Research Canvas');
    expect(useBoardStore.getState().boards.find((board) => board.id === id)?.folder).toBe('Archive');
    await useBoardStore.getState().undo();
    expect(useBoardStore.getState().document?.name).toBe('Research Canvas');
    expect(useBoardStore.getState().document?.folder).toBe('Studio');
    expect(useBoardStore.getState().boards.find((board) => board.id === id)?.folder).toBe('Studio');
    await useBoardStore.getState().redo();
    expect(useBoardStore.getState().boards.find((board) => board.id === id)?.folder).toBe('Archive');
  });

  it('stores a fetched page on the webpage node in browser preview', async () => {
    await useBoardStore.getState().loadInitial();
    const nodeId = await useBoardStore.getState().addNode('webpage');
    const board = useBoardStore.getState().document;
    if (!nodeId || !board) throw new Error('missing board');
    const saved = await api.webScrape(board.id, nodeId, 'https://example.com/notes', board.revision);
    useBoardStore.getState().adoptReloadedBoard(saved);
    const node = useBoardStore.getState().document?.nodes.find((item) => item.id === nodeId);
    if (!node || node.data.kind !== 'webpage') throw new Error('missing page');
    expect(node.data.url).toBe('https://example.com/notes');
    expect(node.data.title).toBe('example.com');
    expect(node.data.markdown?.includes('example.com')).toBe(true);
    const loaded = await api.boardLoad(board.id);
    const stored = loaded.nodes.find((item) => item.id === nodeId);
    expect(stored?.data.kind).toBe('webpage');
  });

  it('preserves undo history when restore runs during a stream', async () => {
    await useBoardStore.getState().loadInitial();
    await useBoardStore.getState().addNode('sketch');
    const undo = useBoardStore.getState().undoStack;
    expect(undo.length).toBeGreaterThan(0);
    const document = useBoardStore.getState().document;
    const chat = document?.nodes.find((node) => node.type === 'chat');
    if (!document || !chat) throw new Error('missing board');
    useBoardStore.getState().setNodeStreaming(chat.id, true);
    useBoardStore.setState({ document: { ...document, revision: document.revision + 1 } });
    await useBoardStore.getState().undo();
    expect(useBoardStore.getState().undoStack).toEqual(undo);
    expect(useBoardStore.getState().redoStack).toEqual([]);
  });
});

function pending(approvalId: string, toolName: string): PendingApproval {
  return {
    approvalId,
    turnId: 'turn',
    serverId: 'branchspace_board',
    toolName,
    input: { q: 1 },
    inputSha256: `hash-${approvalId}`,
    byteLen: 1,
  };
}
