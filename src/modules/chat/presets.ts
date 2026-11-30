import type { BoardEdge, BoardNode, ChatMessage } from '../../lib/bindings';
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
    advisor: [
      'Role',
      'Opposing advisor. Challenge the parent claim instead of polishing it.',
      '',
      'Evidence',
      '- Read only the parent node on the incoming evidence edge.',
      '- Do not copy the parent draft into this node.',
      '- Do not invent sources.',
      '',
      'Task',
      '- Lead with the strongest objection.',
      '- Name the evidence that would change the conclusion.',
      '',
      'Output',
      '- Objection',
      '- Missing evidence',
      '- What to keep',
    ].join('\n'),
    'reviewer-a': [
      'Role',
      'Independent blind reviewer A. Reviewer B stays unread until synthesis.',
      '',
      'Evidence',
      '- Read only the shared parent evidence edge.',
      '- Do not open, request, or assume the other reviewer draft.',
      '',
      'Task',
      '- Review the parent on its own evidence.',
      '',
      'Output',
      '- Findings',
      '- Risks',
      '- Open questions',
    ].join('\n'),
    'reviewer-b': [
      'Role',
      'Independent blind reviewer B. Reviewer A stays unread until synthesis.',
      '',
      'Evidence',
      '- Read only the shared parent evidence edge.',
      '- Do not open, request, or assume the other reviewer draft.',
      '',
      'Task',
      '- Review the parent on its own evidence.',
      '',
      'Output',
      '- Findings',
      '- Risks',
      '- Open questions',
    ].join('\n'),
    synthesis: [
      'Role',
      'Synthesis writer. Read both reviews only after they exist as separate branches.',
      '',
      'Evidence',
      '- Read Reviewer A and Reviewer B through their incoming edges.',
      '- The reviewers never shared drafts with each other before synthesis.',
      '- Do not treat either review as a revision of the other.',
      '',
      'Task',
      '- Compare both reviews against the parent evidence and write one synthesis.',
      '',
      'Output',
      '- Agreements',
      '- Conflicts',
      '- Next step',
    ].join('\n'),
  },
  ko: {
    advisor: [
      '역할',
      '반대 검토자. 부모 노드의 주장을 다듬지 말고 반박한다.',
      '',
      '근거',
      '- 들어오는 증거 엣지로 연결된 부모 노드만 읽는다.',
      '- 부모 초안을 이 노드의 초안으로 복사하지 않는다.',
      '- 없는 출처를 만들지 않는다.',
      '',
      '할 일',
      '- 가장 강한 반론을 먼저 말한다.',
      '- 결론을 바꾸려면 어떤 증거가 필요한지 적는다.',
      '',
      '출력',
      '- 반론',
      '- 빠진 증거',
      '- 유지할 부분',
    ].join('\n'),
    'reviewer-a': [
      '역할',
      '독립 맹검 검토 A. 검토 B의 초안은 종합 전까지 읽지 않는다.',
      '',
      '근거',
      '- 부모 노드의 증거 엣지만 읽는다.',
      '- 다른 검토자의 초안을 열거나 요청하거나 있다고 가정하지 않는다.',
      '',
      '할 일',
      '- 부모 근거만으로 따로 검토한다.',
      '',
      '출력',
      '- 발견',
      '- 위험',
      '- 열린 질문',
    ].join('\n'),
    'reviewer-b': [
      '역할',
      '독립 맹검 검토 B. 검토 A의 초안은 종합 전까지 읽지 않는다.',
      '',
      '근거',
      '- 부모 노드의 증거 엣지만 읽는다.',
      '- 다른 검토자의 초안을 열거나 요청하거나 있다고 가정하지 않는다.',
      '',
      '할 일',
      '- 부모 근거만으로 따로 검토한다.',
      '',
      '출력',
      '- 발견',
      '- 위험',
      '- 열린 질문',
    ].join('\n'),
    synthesis: [
      '역할',
      '종합 작성자. 두 검토가 별도 가지로 생긴 뒤에만 양쪽을 읽는다.',
      '',
      '근거',
      '- 검토 A와 검토 B에서 들어오는 엣지만 읽는다.',
      '- 두 검토자는 종합 전에 서로의 초안을 공유하지 않았다.',
      '- 한쪽 검토를 다른 쪽의 수정본으로 보지 않는다.',
      '',
      '할 일',
      '- 부모 근거에 대한 두 검토를 비교해 하나의 종합을 쓴다.',
      '',
      '출력',
      '- 일치',
      '- 충돌',
      '- 다음 조치',
    ].join('\n'),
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

function chatNode(id: string, role: PresetRole, locale: PresetLocale, position: { x: number; y: number }, now: number): BoardNode {
  const text = promptFor(locale, role);
  const message: ChatMessage = {
    id: `${id}:prompt`,
    role: 'user',
    parts: [{ kind: 'text', text }],
    createdAt: now,
    isStreaming: false,
  };
  return {
    id,
    type: 'chat',
    position,
    width: PRESET_BRANCH_WIDTH,
    height: PRESET_BRANCH_HEIGHT,
    data: {
      kind: 'chat',
      chatMode: 'chat',
      contextMode: 'smart',
      title: ROLE_TITLE[locale][role],
      messages: [message],
      isStreaming: false,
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
  const now = input.now ?? 0;
  const idFor = ids(input, 'advisor');
  const id = idFor('advisor');
  const node = chatNode(
    id,
    'advisor',
    input.locale,
    {
      x: input.parent.position.x + parentWidth(input.parent) + PRESET_BRANCH_GAP,
      y: input.parent.position.y,
    },
    now,
  );
  const edge = evidenceEdge(edgeId('advisor', 'parent'), input.parent.id, id);
  return {
    kind: 'advisor',
    locale: input.locale,
    nodes: [node],
    edges: [edge],
    prompts: { [id]: promptFor(input.locale, 'advisor') },
  };
}

export function buildCommitteePreset(input: PresetBuildInput): CanvasPreset {
  requireParent(input.parent);
  const now = input.now ?? 0;
  const idFor = ids(input, 'committee');
  const reviewerA = idFor('reviewer-a');
  const reviewerB = idFor('reviewer-b');
  const synthesis = idFor('synthesis');
  const originX = input.parent.position.x + parentWidth(input.parent) + PRESET_BRANCH_GAP;
  const originY = input.parent.position.y;
  const nodes = [
    chatNode(reviewerA, 'reviewer-a', input.locale, { x: originX, y: originY }, now),
    chatNode(
      reviewerB,
      'reviewer-b',
      input.locale,
      { x: originX, y: originY + PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP },
      now,
    ),
    chatNode(
      synthesis,
      'synthesis',
      input.locale,
      {
        x: originX + PRESET_BRANCH_WIDTH + PRESET_BRANCH_GAP,
        y: originY + Math.round((PRESET_BRANCH_HEIGHT + PRESET_ROW_GAP) / 2),
      },
      now,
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
