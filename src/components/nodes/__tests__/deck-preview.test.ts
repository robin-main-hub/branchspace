import { describe, expect, it } from 'vitest';
import type { BoardNode, NodeData } from '../../../lib/bindings';
import { fanSlots, resolveDeckStack, resolveImageUrl } from '../deck-preview';

function node(id: string, data: NodeData): BoardNode {
  return { id, type: data.kind, position: { x: 0, y: 0 }, data };
}

describe('deck preview resolution', () => {
  it('keeps data urls and otherwise asks for the images folder', () => {
    const calls: Array<[string, string, string]> = [];
    const assetUrl = (boardId: string, storageName: string, folder: 'images') => {
      calls.push([boardId, storageName, folder]);
      return `asset:${folder}:${boardId}:${storageName}`;
    };
    expect(resolveImageUrl('data:image/png;base64,abc', '', assetUrl)).toBe('data:image/png;base64,abc');
    expect(resolveImageUrl('still.png', '', assetUrl)).toBe('');
    expect(resolveImageUrl('still.png', 'board-1', assetUrl)).toBe('asset:images:board-1:still.png');
    expect(calls).toEqual([['board-1', 'still.png', 'images']]);
  });

  it('fans up to three image thumbnails ahead of other members', () => {
    const members = [
      node('note', { kind: 'note', markdown: '# Field notes\nA quiet excerpt', size: 'portrait', version: 1 }),
      node('a', { kind: 'image', alt: 'One', storageName: 'data:image/png;base64,one' }),
      node('b', { kind: 'image', alt: 'Two', storageName: 'two.png' }),
      node('c', { kind: 'image', alt: 'Three', storageName: 'three.png' }),
      node('d', { kind: 'image', alt: 'Four', storageName: 'four.png' }),
    ];
    const stack = resolveDeckStack(members, 'board-1', (boardId, storageName) => `${boardId}:${storageName}`);
    expect(stack).toEqual({
      mode: 'photos',
      layers: [
        { id: 'a', url: 'data:image/png;base64,one', alt: 'One' },
        { id: 'b', url: 'board-1:two.png', alt: 'Two' },
        { id: 'c', url: 'board-1:three.png', alt: 'Three' },
      ],
    });
    expect(fanSlots(stack?.mode === 'photos' ? stack.layers : [])).toMatchObject({
      front: { id: 'a' },
      right: { id: 'b' },
      left: { id: 'c' },
    });
  });

  it('builds layered title and excerpt cards for notes, documents, and chats', () => {
    const members = [
      node('note', { kind: 'note', markdown: '# Studio\nSoft light across the desk', size: 'letter', version: 1 }),
      node('doc', { kind: 'document', meta: { displayName: 'Brief.pdf' }, text: 'Opening paragraph' }),
      node('chat', {
        kind: 'chat',
        title: 'Research',
        chatMode: 'chat',
        contextMode: 'smart',
        isStreaming: false,
        messages: [
          {
            id: 'm',
            role: 'user',
            createdAt: 1,
            isStreaming: false,
            parts: [{ kind: 'text', text: 'Reading the customer profile' }],
          },
        ],
      }),
      node('blank', { kind: 'image', alt: 'Missing' }),
    ];
    const stack = resolveDeckStack(members, '', () => '');
    expect(stack?.mode).toBe('cards');
    if (stack?.mode !== 'cards') return;
    expect(stack.layers.map((layer) => layer.title)).toEqual(['Studio', 'Brief.pdf', 'Research']);
    expect(stack.layers.map((layer) => layer.excerpt)).toEqual([
      'Soft light across the desk',
      'Opening paragraph',
      'Reading the customer profile',
    ]);
    const slots = fanSlots(stack.layers.slice(0, 1));
    expect(slots?.left.title).toBe('Studio');
    expect(slots?.right.title).toBe('Studio');
    expect(fanSlots([])).toBeNull();
  });
});
