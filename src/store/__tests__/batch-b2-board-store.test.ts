import { beforeEach, describe, expect, it } from 'vitest';
import { api } from '../../lib/api';
import { resetBoardSessionForTests, useBoardStore } from '../board-store';

describe('batch B2 board store regressions', () => {
  beforeEach(() => {
    resetBoardSessionForTests();
  });

  it('resizes a node and moves it in one undoable publish', async () => {
    await useBoardStore.getState().loadInitial();
    const id = await useBoardStore.getState().addNode('sketch', { x: 20, y: 30 });
    if (!id) throw new Error('missing node');
    const before = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
    if (!before) throw new Error('missing node');
    const undoBefore = useBoardStore.getState().undoStack.length;

    await useBoardStore.getState().resizeNode(id, 500, 420, undefined, { x: 80, y: 90 });

    const resized = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
    expect(resized).toMatchObject({ position: { x: 80, y: 90 }, width: 500, height: 420 });
    expect(useBoardStore.getState().undoStack.length).toBe(undoBefore + 1);

    await useBoardStore.getState().undo();
    const restored = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
    expect(restored?.position).toEqual(before.position);
    expect(restored?.width).toBe(before.width);
    expect(restored?.height).toBe(before.height);
  });

  it('offsets repeated pastes by an accumulating 32px step', async () => {
    await useBoardStore.getState().loadInitial();
    const id = await useBoardStore.getState().addNode('note', { x: 100, y: 200 });
    if (!id) throw new Error('missing node');
    const source = useBoardStore.getState().document?.nodes.find((node) => node.id === id);
    if (!source) throw new Error('missing node');

    useBoardStore.getState().setSelectedNodeIds([id]);
    useBoardStore.getState().copySelected();
    await useBoardStore.getState().pasteNodes();
    const firstIds = new Set(useBoardStore.getState().document?.nodes.map((node) => node.id));
    expect(firstIds.size).toBe((useBoardStore.getState().document?.nodes.length ?? 0));
    await useBoardStore.getState().pasteNodes();

    const pasted = useBoardStore.getState().document?.nodes.filter((node) => node.id !== id && node.type === 'note') ?? [];
    const added = pasted.filter((node) => !firstIds.has(node.id) || node.id !== id);
    const positions = pasted.map((node) => node.position);
    expect(positions).toEqual(
      expect.arrayContaining([
        { x: source.position.x + 32, y: source.position.y + 32 },
        { x: source.position.x + 64, y: source.position.y + 64 },
      ]),
    );
    expect(added.length).toBeGreaterThan(0);
  });

  it('rebases the top undo frame when a reload only advances revision', async () => {
    await useBoardStore.getState().loadInitial();
    await useBoardStore.getState().addNode('sketch');
    const document = useBoardStore.getState().document;
    if (!document) throw new Error('missing board');
    const undoBefore = useBoardStore.getState().undoStack;
    expect(undoBefore.length).toBeGreaterThan(0);
    const reloaded = { ...structuredClone(document), revision: document.revision + 1 };

    useBoardStore.getState().adoptReloadedBoard(reloaded);

    expect(useBoardStore.getState().document?.revision).toBe(reloaded.revision);
    expect(useBoardStore.getState().undoStack).toHaveLength(undoBefore.length);
    expect(useBoardStore.getState().undoStack.at(-1)?.expectedRevision).toBe(reloaded.revision);
  });

  it('toggles deck expansion from persisted data', async () => {
    await useBoardStore.getState().loadInitial();
    const id = await useBoardStore.getState().addNode('deck');
    if (!id) throw new Error('missing deck');
    const expanded = (): boolean | undefined => {
      const data = useBoardStore.getState().document?.nodes.find((node) => node.id === id)?.data;
      return data?.kind === 'deck' ? data.expanded : undefined;
    };
    expect(expanded()).toBe(false);
    await useBoardStore.getState().toggleDeckExpanded(id);
    expect(expanded()).toBe(true);
    await useBoardStore.getState().toggleDeckExpanded(id);
    expect(expanded()).toBe(false);
  });

  it('keeps group children in parent-relative coordinates after tidy', async () => {
    await useBoardStore.getState().loadInitial();
    const groupId = await useBoardStore.getState().addNode('group', { x: 300, y: 300 });
    const childId = await useBoardStore.getState().addNode('note', { x: 340, y: 340 });
    if (!groupId || !childId) throw new Error('missing nodes');
    const document = useBoardStore.getState().document;
    if (!document) throw new Error('missing board');
    const draft = structuredClone(document);
    const group = draft.nodes.find((node) => node.id === groupId);
    const child = draft.nodes.find((node) => node.id === childId);
    if (!group || !child) throw new Error('missing nodes');
    child.parentId = groupId;
    child.position = { x: 20, y: 30 };
    group.width = 240;
    group.height = 160;
    const saved = await api.boardSave(draft, document.revision);
    useBoardStore.getState().adoptReloadedBoard(saved);

    await useBoardStore.getState().tidyUpLayout([childId]);

    const after = useBoardStore.getState().document;
    const afterGroup = after?.nodes.find((node) => node.id === groupId);
    const afterChild = after?.nodes.find((node) => node.id === childId);
    if (!afterGroup || !afterChild) throw new Error('missing nodes');
    expect(afterChild.parentId).toBe(groupId);
    expect(afterChild.position.x).toBeGreaterThanOrEqual(0);
    expect(afterChild.position.y).toBeGreaterThanOrEqual(0);
    expect(afterGroup.width).toBeGreaterThanOrEqual(afterChild.position.x + (afterChild.width ?? 0));
    expect(afterGroup.height).toBeGreaterThanOrEqual(afterChild.position.y + (afterChild.height ?? 0));
  });
});
