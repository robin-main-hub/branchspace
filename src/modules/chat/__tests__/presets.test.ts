import { describe, expect, it } from 'vitest';
import type { BoardNode } from '../../../lib/bindings';
import { buildContextPlan } from '../../../lib/context-plan';
import {
  PRESET_BRANCH_GAP,
  PRESET_BRANCH_HEIGHT,
  PRESET_BRANCH_WIDTH,
  PRESET_PARENT_WIDTH,
  PRESET_ROW_GAP,
  buildAdvisorPreset,
  buildCommitteePreset,
  mergeCanvasPreset,
  presetAncestorIds,
} from '../presets';

const parent = { id: 'parent-node', position: { x: 40, y: 80 } };

function contextNode(node: BoardNode) {
  return {
    id: node.id,
    type: node.type,
    position: { x: node.position.x, y: node.position.y },
    data: { isStreaming: false, label: node.data.kind === 'chat' ? node.data.title : undefined },
  };
}

describe('canvas presets', () => {
  it('builds one advisor branch on the parent evidence edge', () => {
    const preset = buildAdvisorPreset({ parent, locale: 'en' });
    expect(preset.kind).toBe('advisor');
    expect(preset.nodes).toHaveLength(1);
    const advisor = preset.nodes[0];
    if (!advisor || advisor.data.kind !== 'chat') throw new Error('Missing advisor node');
    expect(advisor.position).toEqual({
      x: parent.position.x + PRESET_PARENT_WIDTH + PRESET_BRANCH_GAP,
      y: parent.position.y,
    });
    expect(advisor.width).toBe(PRESET_BRANCH_WIDTH);
    expect(advisor.height).toBe(PRESET_BRANCH_HEIGHT);
    expect(advisor.data.contextMode).toBe('smart');
    expect(advisor.data.chatMode).toBe('chat');
    expect(advisor.data.messages).toEqual([]);
    expect(preset.stages).toEqual([[advisor.id]]);
    expect(preset.edges).toEqual([{ id: 'preset_advisor_edge_parent', source: parent.id, target: advisor.id }]);
    expect(preset.prompts[advisor.id]).toContain('Strongest objection');
    expect(preset.prompts[advisor.id]).toContain('Missing evidence');

    const plan = buildContextPlan(
      [contextNode({ ...advisor, id: parent.id, position: parent.position }), contextNode(advisor)],
      preset.edges,
      advisor.id,
      'smart',
      '',
    );
    expect(plan.orderedNodeIds).toEqual([parent.id]);
    expect(presetAncestorIds(preset, advisor.id)).toEqual([]);
  });

  it('inherits an explicit parent model and reasoning effort', () => {
    const preset = buildAdvisorPreset({
      parent: {
        ...parent,
        model: { providerId: 'openai', modelId: 'gpt-5.1' },
        reasoningEffort: 'high',
      },
      locale: 'ko',
    });
    const advisor = preset.nodes[0];
    if (!advisor || advisor.data.kind !== 'chat') throw new Error('Missing advisor node');
    expect(advisor.data.providerId).toBe('openai');
    expect(advisor.data.modelId).toBe('gpt-5.1');
    expect(advisor.data.reasoningEffort).toBe('high');
    expect(advisor.data.messages).toEqual([]);
  });

  it('keeps preset chats in smart context mode even when parent is isolated', () => {
    const isolated = buildAdvisorPreset({ parent: { ...parent, contextMode: 'isolated' }, locale: 'en' });
    const isolatedAdvisor = isolated.nodes[0];
    if (!isolatedAdvisor || isolatedAdvisor.data.kind !== 'chat') throw new Error('Missing advisor node');
    expect(isolatedAdvisor.data.contextMode).toBe('smart');

    const defaulted = buildAdvisorPreset({ parent, locale: 'en' });
    const defaultAdvisor = defaulted.nodes[0];
    if (!defaultAdvisor || defaultAdvisor.data.kind !== 'chat') throw new Error('Missing advisor node');
    expect(defaultAdvisor.data.contextMode).toBe('smart');
  });

  it('keeps committee reviewers blind until synthesis', () => {
    const preset = buildCommitteePreset({
      parent: { ...parent, width: 480 },
      locale: 'ko',
      now: 9,
      idFor: (role) => `id-${role}`,
    });
    expect(preset.nodes.map((node) => node.id)).toEqual(['id-reviewer-a', 'id-reviewer-b', 'id-synthesis']);
    const [reviewerA, reviewerB, synthesis] = preset.nodes;
    if (!reviewerA || !reviewerB || !synthesis) throw new Error('Missing committee nodes');
    const originX = parent.position.x + 480 + PRESET_BRANCH_GAP;
    expect(reviewerA.position).toEqual({ x: originX, y: parent.position.y });
    expect(reviewerB.position).toEqual({
      x: originX,
      y: parent.position.y + PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP,
    });
    expect(synthesis.position).toEqual({
      x: originX + PRESET_BRANCH_WIDTH + PRESET_BRANCH_GAP,
      y: parent.position.y + Math.round((PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP) / 2),
    });
    expect(preset.nodes.every((node) => node.data.kind === 'chat' && node.data.messages.length === 0)).toBe(true);
    expect(preset.stages).toEqual([[reviewerA.id, reviewerB.id], [synthesis.id]]);
    expect(preset.edges.map((edge) => [edge.source, edge.target])).toEqual([
      [parent.id, reviewerA.id],
      [parent.id, reviewerB.id],
      [reviewerA.id, synthesis.id],
      [reviewerB.id, synthesis.id],
    ]);
    expect(preset.edges.some((edge) => edge.source === reviewerA.id && edge.target === reviewerB.id)).toBe(false);
    expect(preset.edges.some((edge) => edge.source === reviewerB.id && edge.target === reviewerA.id)).toBe(false);
    expect(preset.prompts[reviewerA.id]).toContain('다른 검토자의 의견과 무관하게 이 자료만 보고 판단');
    expect(preset.prompts[reviewerB.id]).toContain('다른 검토자의 의견과 무관하게 다른 시각에서 교차 검증');
    expect(preset.prompts[reviewerB.id]).not.toContain(reviewerA.id);
    expect(preset.prompts[reviewerA.id]).not.toContain(reviewerB.id);
    expect(preset.prompts[synthesis.id]).toContain('두 검토가 일치하는 핵심 포인트');

    expect(presetAncestorIds(preset, reviewerA.id)).not.toContain(reviewerB.id);
    expect(presetAncestorIds(preset, reviewerB.id)).not.toContain(reviewerA.id);
    expect(presetAncestorIds(preset, synthesis.id)).toEqual([reviewerA.id, reviewerB.id]);

    const plan = buildContextPlan(
      [{ id: parent.id, type: 'chat', position: parent.position, data: { isStreaming: false } }, ...preset.nodes.map(contextNode)],
      preset.edges,
      synthesis.id,
      'smart',
      '',
    );
    expect(plan.orderedNodeIds).toEqual([parent.id, reviewerA.id, reviewerB.id]);
    const reviewerPlan = buildContextPlan(
      [{ id: parent.id, type: 'chat', position: parent.position, data: { isStreaming: false } }, ...preset.nodes.map(contextNode)],
      preset.edges,
      reviewerA.id,
      'smart',
      '',
    );
    expect(reviewerPlan.orderedNodeIds).toEqual([parent.id]);
    expect(reviewerPlan.orderedNodeIds).not.toContain(reviewerB.id);

    const merged = mergeCanvasPreset([], [], preset);
    expect(merged.nodes).toHaveLength(3);
    expect(merged.edges).toHaveLength(4);
  });

  it('rejects a parent without an id', () => {
    expect(() => buildAdvisorPreset({ parent: { id: '  ', position: { x: 0, y: 0 } }, locale: 'en' })).toThrow(
      'Preset parent id is required',
    );
  });
});
