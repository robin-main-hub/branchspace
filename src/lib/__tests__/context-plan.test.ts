import { describe, expect, it } from 'vitest';
import {
  buildContextPlan,
  collectAncestorEdgeIds,
  parseMentions,
  stripMentionsToPlain,
  type ContextEdgeInput,
  type ContextNodeData,
  type ContextNodeInput,
} from '../context-plan';

function node(
  id: string,
  type: string,
  x: number,
  y: number,
  data: ContextNodeData = {},
  parentId?: string,
): ContextNodeInput {
  return {
    id,
    type,
    position: { x, y },
    ...(parentId === undefined ? {} : { parentId }),
    data,
  };
}

function edge(id: string, source: string, target: string): ContextEdgeInput {
  return { id, source, target };
}

describe('context plan', () => {
  it('parses [@Name](node://id) mentions and rewrites them to plain @Name', () => {
    const text = 'Use [@My Note](node://note-1) plus [@$1](node://id_2) and @plain.';
    expect(parseMentions(text)).toEqual([
      { label: 'My Note', nodeId: 'note-1' },
      { label: '$1', nodeId: 'id_2' },
    ]);
    expect(stripMentionsToPlain(text)).toBe('Use @My Note plus @$1 and @plain.');
    expect(parseMentions('no mention [Name](https://example.com)')).toEqual([]);
  });

  it('sorts incoming nodes by y, then x, then id', () => {
    const nodes = [
      node('right', 'note', 10, 0),
      node('tie-b', 'image', 1, 0),
      node('left', 'note', 1, 0),
      node('low', 'sketch', 0, 4),
      node('target', 'chat', 0, 20),
    ];
    const edges = [
      edge('e-low', 'low', 'target'),
      edge('e-right', 'right', 'target'),
      edge('e-tie-b', 'tie-b', 'target'),
      edge('e-left', 'left', 'target'),
    ];
    const plan = buildContextPlan(nodes, edges, 'target', 'smart', '');
    expect(plan.orderedNodeIds).toEqual(['left', 'tie-b', 'right', 'low']);
    expect(plan.orderedNodeIds).not.toContain('target');
    expect(plan.imageReferenceNodeIds).toEqual(['tie-b']);
    expect(plan.sketchNodeIds).toEqual(['low']);
    expect(plan.ancestorEdgeIds).toEqual(['e-left', 'e-tie-b', 'e-right', 'e-low']);
  });

  it('breaks cycles and still emits each ancestor once', () => {
    const nodes = [
      node('a', 'note', 0, 0),
      node('b', 'note', 0, 1),
      node('target', 'chat', 0, 2),
      node('stream', 'chat', 0, 3, { isStreaming: true }),
      node('root', 'note', 0, -1),
    ];
    const edges = [
      edge('b-to-a', 'b', 'a'),
      edge('a-to-b', 'a', 'b'),
      edge('b-to-target', 'b', 'target'),
      edge('root-to-stream', 'root', 'stream'),
      edge('stream-to-target', 'stream', 'target'),
      edge('elsewhere', 'root', 'a'),
    ];
    const plan = buildContextPlan(nodes, edges, 'target', 'smart', '');
    expect(plan.orderedNodeIds).toEqual(['root', 'a', 'b']);
    expect(plan.ancestorEdgeIds).toEqual([
      'b-to-target',
      'a-to-b',
      'elsewhere',
      'b-to-a',
      'stream-to-target',
      'root-to-stream',
    ]);
  });

  it('expands group children by (y, x, id) and deck children by memberOrder', () => {
    const nodes = [
      node('g', 'group', 0, 0),
      node('g-b', 'note', 2, 1, {}, 'g'),
      node('g-a', 'image', 0, 1, {}, 'g'),
      node('g-c', 'note', 0, 0, {}, 'g'),
      node('same-b', 'note', 3, 4, {}, 'g'),
      node('same-a', 'sketch', 3, 4, {}, 'g'),
      node('d', 'deck', 0, 10),
      node('late', 'note', 0, 0, { memberOrder: 2 }, 'd'),
      node('early', 'note', 9, 9, { memberOrder: 0 }, 'd'),
      node('o1-b', 'note', 0, 2, { memberOrder: 1 }, 'd'),
      node('o1-a', 'note', 5, 0, { memberOrder: 1 }, 'd'),
      node('fallback-b', 'note', 1, 3, {}, 'd'),
      node('fallback-a', 'image', 0, 1, {}, 'd'),
      node('target', 'chat', 0, 30),
    ];
    const edges = [edge('e-d', 'd', 'target'), edge('e-g', 'g', 'target')];
    const plan = buildContextPlan(nodes, edges, 'target', 'smart', '');
    expect(plan.orderedNodeIds).toEqual([
      'g',
      'g-c',
      'g-a',
      'g-b',
      'same-a',
      'same-b',
      'd',
      'early',
      'o1-a',
      'o1-b',
      'late',
      'fallback-a',
      'fallback-b',
    ]);
    expect(plan.imageReferenceNodeIds).toEqual(['g-a', 'fallback-a']);
    expect(plan.sketchNodeIds).toEqual(['same-a']);
  });

  it('keeps explicit @mentions in isolated mode and skips the ancestor walk', () => {
    const nodes = [
      node('root', 'note', 0, 0),
      node('up', 'note', 0, 1),
      node('extra', 'sketch', 2, 2),
      node('target', 'chat', 0, 3, { branchFromMessageId: 'm9' }),
    ];
    const edges = [edge('root-up', 'root', 'up'), edge('up-target', 'up', 'target')];
    const prompt = 'Look at [@Up](node://up) and [@Extra](node://extra) [@Up](node://up).';
    const isolated = buildContextPlan(nodes, edges, 'target', 'isolated', prompt);
    expect(isolated.mentionedNodeIds).toEqual(['up', 'extra']);
    expect(isolated.orderedNodeIds).toEqual(['up', 'extra']);
    expect(isolated.ancestorEdgeIds).toEqual([]);
    expect(isolated.sketchNodeIds).toEqual(['extra']);
    expect(isolated.parentChatSlices).toEqual({ up: 'm9' });

    const mentionOnly = buildContextPlan(
      nodes,
      edges,
      'target',
      'isolated',
      'Only [@Extra](node://extra).',
    );
    expect(mentionOnly.orderedNodeIds).toEqual(['extra']);
    expect(mentionOnly.orderedNodeIds).not.toContain('root');
    expect(mentionOnly.orderedNodeIds).not.toContain('up');
  });

  it('includes non-ancestor @mentions in smart mode without duplicating ancestors', () => {
    const nodes = [
      node('root', 'note', 0, 0),
      node('up', 'image', 0, 1),
      node('extra', 'note', 4, 4),
      node('target', 'chat', 0, 5),
    ];
    const edges = [edge('root-up', 'root', 'up'), edge('up-target', 'up', 'target')];
    const prompt = '[@Up](node://up) [@Extra](node://extra) [@Missing](node://nope)';
    const plan = buildContextPlan(nodes, edges, 'target', 'smart', prompt);
    expect(plan.mentionedNodeIds).toEqual(['up', 'extra']);
    expect(plan.orderedNodeIds).toEqual(['root', 'up', 'extra']);
    expect(plan.imageReferenceNodeIds).toEqual(['up']);
  });

  it('records branchFromMessageId cutoffs on direct parent chats', () => {
    const nodes = [
      node('root', 'chat', 0, 0),
      node('mid', 'chat', 0, 1, { branchFromMessageId: 'm-mid' }),
      node('target', 'chat', 0, 2, { branchFromMessageId: 'm-target' }),
    ];
    const edges = [edge('root-mid', 'root', 'mid'), edge('mid-target', 'mid', 'target')];
    const plan = buildContextPlan(nodes, edges, 'target', 'smart', '');
    expect(plan.orderedNodeIds).toEqual(['root', 'mid']);
    expect(plan.parentChatSlices).toEqual({ root: 'm-mid', mid: 'm-target' });
  });

  it('lights ancestor edges that feed the active node and drops other components', () => {
    const edges = [
      edge('a-b', 'a', 'b'),
      edge('b-a', 'b', 'a'),
      edge('b-t', 'b', 'target'),
      edge('c-other', 'c', 'other'),
      edge('out', 'target', 'elsewhere'),
    ];
    expect(collectAncestorEdgeIds(edges, 'target')).toEqual(['b-t', 'a-b', 'b-a']);
    expect(collectAncestorEdgeIds(edges, 'other')).toEqual(['c-other']);
  });
});
