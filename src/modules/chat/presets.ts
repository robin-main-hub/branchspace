import type { BoardEdge, BoardNode, ContextMode, ModelConfig, ReasoningEffort } from '../../lib/bindings';
import { buildContextPlan, type ContextNodeInput } from '../../lib/context-plan';

export const PRESET_PARENT_WIDTH = 520;
export const PRESET_BRANCH_WIDTH = 600;
export const PRESET_BRANCH_HEIGHT = 500;
export const PRESET_BRANCH_GAP = 64;
export const PRESET_ROW_GAP = 48;

export type PresetLocale = 'ko' | 'en';
export type PresetKind = 'advisor' | 'committee';
export type PresetRole = 'advisor' | 'reviewer-a' | 'reviewer-b' | 'synthesis';

export type PresetParent = {
  id: string;
  position: { x: number; y: number };
  width?: number;
  height?: number;
  model?: ModelConfig;
  reasoningEffort?: ReasoningEffort;
  contextMode?: ContextMode;
};

export type PresetBuildInput = {
  parent: PresetParent;
  locale: PresetLocale;
  now?: number;
  idFor?: (role: PresetRole) => string;
};

export type CanvasPreset = {
  kind: PresetKind;
  locale: PresetLocale;
  nodes: BoardNode[];
  edges: BoardEdge[];
  prompts: Record<string, string>;
  stages: readonly (readonly string[])[];
};

const ROLE_TITLE: Record<PresetLocale, Record<PresetRole, string>> = {
  en: {
    advisor: 'Advisor',
    'reviewer-a': 'Reviewer A',
    'reviewer-b': 'Reviewer B',
    synthesis: 'Synthesis',
  },
  ko: {
    advisor: '반대 검토',
    'reviewer-a': '검토 A',
    'reviewer-b': '검토 B',
    synthesis: '종합',
  },
};

const PROMPTS: Record<PresetLocale, Record<PresetRole, string>> = {
  en: {
    advisor:
      'Challenge the connected content instead of polishing it. Offer the sharpest possible counterargument.\n\n' +
      '1. Strongest objection\n' +
      '2. Missing evidence that would change the conclusion\n' +
      '3. What is still worth keeping',
    'reviewer-a':
      'Review the connected original content independently. (Judge only this material, regardless of any other reviewer.)\n\n' +
      '1. Key findings\n' +
      '2. Easy-to-miss risks and weaknesses\n' +
      '3. Open questions that still need checking',
    'reviewer-b':
      'Review the connected original content independently. (Cross-check from a different angle, regardless of any other reviewer.)\n\n' +
      '1. Key findings\n' +
      '2. Easy-to-miss risks and weaknesses\n' +
      '3. Open questions that still need checking',
    synthesis:
      'Compare the independent reviews A and B from the connected nodes and turn them into one conclusion.\n\n' +
      '1. Key points where both reviews agree\n' +
      '2. Where the views diverge or conflict\n' +
      '3. The next action to take right now',
  },
  ko: {
    advisor:
      '연결된 내용의 핵심 주장을 다듬지 말고 가장 날카로운 반론을 제시해 주세요.\n\n' +
      '1. 가장 강한 반론\n' +
      '2. 결론을 바꾸기 위해 확인해야 할 빠진 증거\n' +
      '3. 그럼에도 유지할 가치가 있는 부분',
    'reviewer-a':
      '연결된 원본 내용을 기준으로 독립적으로 검토해 주세요. (다른 검토자의 의견과 무관하게 이 자료만 보고 판단)\n\n' +
      '1. 핵심 발견\n' +
      '2. 놓치기 쉬운 위험·허점\n' +
      '3. 추가로 확인해야 할 열린 질문',
    'reviewer-b':
      '연결된 원본 내용을 기준으로 독립적으로 검토해 주세요. (다른 검토자의 의견과 무관하게 다른 시각에서 교차 검증)\n\n' +
      '1. 핵심 발견\n' +
      '2. 놓치기 쉬운 위험·허점\n' +
      '3. 추가로 확인해야 할 열린 질문',
    synthesis:
      '연결된 검토 A와 검토 B의 독립 검토 결과를 비교해 하나의 결론으로 종합해 주세요.\n\n' +
      '1. 두 검토가 일치하는 핵심 포인트\n' +
      '2. 시각이 갈리거나 충돌하는 지점\n' +
      '3. 지금 바로 실행할 다음 조치',
  },
};

function defaultId(kind: PresetKind, role: PresetRole): string {
  return `preset_${kind}_${role}`;
}

function edgeId(kind: PresetKind, name: string): string {
  return `preset_${kind}_edge_${name}`;
}

function promptFor(locale: PresetLocale, role: PresetRole): string {
  return PROMPTS[locale][role];
}

function chatNode(
  id: string,
  role: PresetRole,
  locale: PresetLocale,
  parent: PresetParent,
  position: { x: number; y: number },
): BoardNode {
  // Preset reviewers and synthesis MUST read incoming evidence edges, so never inherit 'isolated'.
  const contextMode: ContextMode = 'smart';
  return {
    id,
    type: 'chat',
    position,
    width: PRESET_BRANCH_WIDTH,
    height: PRESET_BRANCH_HEIGHT,
    data: {
      kind: 'chat',
      chatMode: 'chat',
      contextMode,
      title: ROLE_TITLE[locale][role],
      messages: [],
      isStreaming: false,
      ...(parent.model ? { providerId: parent.model.providerId, modelId: parent.model.modelId } : {}),
      ...(parent.reasoningEffort ? { reasoningEffort: parent.reasoningEffort } : {}),
    },
  };
}

function evidenceEdge(id: string, source: string, target: string): BoardEdge {
  return { id, source, target };
}

function parentWidth(parent: PresetParent): number {
  return parent.width ?? PRESET_PARENT_WIDTH;
}

function requireParent(parent: PresetParent): void {
  if (parent.id.trim().length === 0) throw new Error('Preset parent id is required');
  if (!Number.isFinite(parent.position.x) || !Number.isFinite(parent.position.y)) {
    throw new Error('Preset parent position must be finite');
  }
}

function ids(input: PresetBuildInput, kind: PresetKind): (role: PresetRole) => string {
  return (role) => input.idFor?.(role) ?? defaultId(kind, role);
}

export function buildAdvisorPreset(input: PresetBuildInput): CanvasPreset {
  requireParent(input.parent);
  const idFor = ids(input, 'advisor');
  const id = idFor('advisor');
  const node = chatNode(
    id,
    'advisor',
    input.locale,
    input.parent,
    {
      x: input.parent.position.x + parentWidth(input.parent) + PRESET_BRANCH_GAP,
      y: input.parent.position.y,
    },
  );
  const edge = evidenceEdge(edgeId('advisor', 'parent'), input.parent.id, id);
  return {
    kind: 'advisor',
    locale: input.locale,
    nodes: [node],
    edges: [edge],
    prompts: { [id]: promptFor(input.locale, 'advisor') },
    stages: [[id]],
  };
}

export function buildCommitteePreset(input: PresetBuildInput): CanvasPreset {
  requireParent(input.parent);
  const idFor = ids(input, 'committee');
  const reviewerA = idFor('reviewer-a');
  const reviewerB = idFor('reviewer-b');
  const synthesis = idFor('synthesis');
  const originX = input.parent.position.x + parentWidth(input.parent) + PRESET_BRANCH_GAP;
  const originY = input.parent.position.y;
  const nodes = [
    chatNode(reviewerA, 'reviewer-a', input.locale, input.parent, { x: originX, y: originY }),
    chatNode(
      reviewerB,
      'reviewer-b',
      input.locale,
      input.parent,
      { x: originX, y: originY + PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP },
    ),
    chatNode(
      synthesis,
      'synthesis',
      input.locale,
      input.parent,
      {
        x: originX + PRESET_BRANCH_WIDTH + PRESET_BRANCH_GAP,
        y: originY + Math.round((PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP) / 2),
      },
    ),
  ];
  const edges = [
    evidenceEdge(edgeId('committee', 'parent-a'), input.parent.id, reviewerA),
    evidenceEdge(edgeId('committee', 'parent-b'), input.parent.id, reviewerB),
    evidenceEdge(edgeId('committee', 'a-synthesis'), reviewerA, synthesis),
    evidenceEdge(edgeId('committee', 'b-synthesis'), reviewerB, synthesis),
  ];
  return {
    kind: 'committee',
    locale: input.locale,
    nodes,
    edges,
    prompts: {
      [reviewerA]: promptFor(input.locale, 'reviewer-a'),
      [reviewerB]: promptFor(input.locale, 'reviewer-b'),
      [synthesis]: promptFor(input.locale, 'synthesis'),
    },
    stages: [[reviewerA, reviewerB], [synthesis]],
  };
}

export function mergeCanvasPreset(
  nodes: readonly BoardNode[],
  edges: readonly BoardEdge[],
  preset: CanvasPreset,
): { nodes: BoardNode[]; edges: BoardEdge[] } {
  return {
    nodes: [...nodes, ...preset.nodes],
    edges: [...edges, ...preset.edges],
  };
}

export function presetAncestorIds(preset: CanvasPreset, targetId: string): string[] {
  const contextNodes: ContextNodeInput[] = preset.nodes.map((node) => ({
    id: node.id,
    type: node.type,
    position: { x: node.position.x, y: node.position.y },
    data: {
      isStreaming: node.data.kind === 'chat' ? node.data.isStreaming : false,
      label: node.data.kind === 'chat' ? node.data.title : undefined,
    },
  }));
  return buildContextPlan(contextNodes, preset.edges, targetId, 'smart', '').orderedNodeIds;
}
