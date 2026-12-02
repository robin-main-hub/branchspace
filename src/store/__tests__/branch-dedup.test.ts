import { beforeEach, describe, expect, it } from 'vitest';
import { resetBoardSessionForTests, useBoardStore } from '../board-store';

describe('branch dedup pairing', () => {
  beforeEach(() => {
    resetBoardSessionForTests();
  });

  it('records branchFromMessageId on full-copy branches', async () => {
    await useBoardStore.getState().loadInitial();
    const chat = useBoardStore.getState().document?.nodes.find((node) => node.type === 'chat');
    if (!chat || chat.data.kind !== 'chat') throw new Error('missing chat');
    const lastId = chat.data.messages[chat.data.messages.length - 1]?.id;
    expect(lastId).toBeTruthy();
    const branchId = await useBoardStore.getState().createBranch(chat.id);
    expect(branchId).toBeTruthy();
    const branch = useBoardStore.getState().document?.nodes.find((node) => node.id === branchId);
    if (!branch || branch.data.kind !== 'chat') throw new Error('missing branch');
    expect(branch.data.branchFromMessageId).toBe(lastId);
    expect(branch.data.messages.map((message) => message.id)).toEqual(
      chat.data.messages.map((message) => message.id),
    );
  });

  it('keeps the explicit mid-message branch point', async () => {
    await useBoardStore.getState().loadInitial();
    const chat = useBoardStore.getState().document?.nodes.find((node) => node.type === 'chat');
    if (!chat || chat.data.kind !== 'chat') throw new Error('missing chat');
    const firstId = chat.data.messages[0]?.id;
    expect(firstId).toBeTruthy();
    const branchId = await useBoardStore.getState().createBranch(chat.id, firstId);
    const branch = useBoardStore.getState().document?.nodes.find((node) => node.id === branchId);
    if (!branch || branch.data.kind !== 'chat') throw new Error('missing branch');
    expect(branch.data.branchFromMessageId).toBe(firstId);
    expect(branch.data.messages.map((message) => message.id)).toEqual([firstId]);
  });
});
