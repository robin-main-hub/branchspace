import type { ModelGroupKind } from '../../lib/api';

export const PROVIDER_MARK_DEFAULT_SIZE = 14;

export const PROVIDER_MARK_KINDS = [
  'anthropic',
  'openAi',
  'google',
  'xAi',
  'deepSeek',
  'groq',
  'openRouter',
  'perplexity',
  'fal',
  'ollama',
  'custom',
  'claudeCode',
  'codex',
  'auto',
] as const satisfies readonly (ModelGroupKind | 'auto')[];

export type ProviderMarkKind = (typeof PROVIDER_MARK_KINDS)[number];

export type MarkShape = {
  tag: 'path' | 'circle' | 'rect' | 'polygon';
  d?: string;
  points?: string;
  cx?: number;
  cy?: number;
  r?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rx?: number;
  fill?: string;
  stroke?: string;
  strokeWidth?: number;
  strokeLinecap?: 'round' | 'butt' | 'square';
  strokeLinejoin?: 'round' | 'miter' | 'bevel';
};

const ink = 'currentColor';
const terracotta = '#D97757';

export function providerMarkShapes(kind: ProviderMarkKind): readonly MarkShape[] {
  switch (kind) {
    case 'anthropic':
      return starburst(false);
    case 'claudeCode':
      return starburst(true);
    case 'openAi':
      return [
        hexagon(ink, 1.3),
        {
          tag: 'path',
          d: 'M6.05 9.15c.15-2.15 1.85-3.15 3.15-2.15 1.05.8 1.05 2.25 0 3.05-1.15.9-2.7.35-3.05-.9M9.95 6.85c-.15 2.15-1.85 3.15-3.15 2.15',
          fill: 'none',
          stroke: ink,
          strokeWidth: 1.25,
          strokeLinecap: 'round',
        },
      ];
    case 'codex':
      return [hexagon(ink, 1.25), hexagon(ink, 1.15, 3.15)];
    case 'google':
      return [
        { tag: 'polygon', points: '8,1.35 9.35,6.65 6.65,6.65', fill: '#4285F4' },
        { tag: 'polygon', points: '14.65,8 9.35,9.35 9.35,6.65', fill: '#EA4335' },
        { tag: 'polygon', points: '8,14.65 6.65,9.35 9.35,9.35', fill: '#FBBC05' },
        { tag: 'polygon', points: '1.35,8 6.65,6.65 6.65,9.35', fill: '#34A853' },
      ];
    case 'xAi':
      return [
        { tag: 'circle', cx: 8, cy: 8, r: 5.55, fill: 'none', stroke: ink, strokeWidth: 1.35 },
        {
          tag: 'path',
          d: 'M5.45 5.45 L10.55 10.55 M10.55 5.45 L5.45 10.55',
          fill: 'none',
          stroke: ink,
          strokeWidth: 1.35,
          strokeLinecap: 'round',
        },
      ];
    case 'deepSeek':
      return [
        {
          tag: 'path',
          d: 'M3.15 5.15 L8 11.7 L12.85 5.15',
          fill: 'none',
          stroke: '#4D6BFE',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
        {
          tag: 'path',
          d: 'M5.05 4.15 L8 8.15 L10.95 4.15',
          fill: 'none',
          stroke: '#4D6BFE',
          strokeWidth: 1.35,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
      ];
    case 'groq':
      return [
        { tag: 'rect', x: 2.2, y: 2.2, width: 11.6, height: 11.6, rx: 2.5, fill: 'none', stroke: ink, strokeWidth: 1.3 },
        {
          tag: 'path',
          d: 'M4.9 8.15 H8.15 L7.25 10.55 H11.1',
          fill: 'none',
          stroke: ink,
          strokeWidth: 1.3,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        },
      ];
    case 'openRouter':
      return [
        { tag: 'circle', cx: 3.55, cy: 8, r: 1.3, fill: ink },
        {
          tag: 'path',
          d: 'M4.95 8 H8.15 M8.15 8 L11.15 4.75 M8.15 8 L11.15 11.25',
          fill: 'none',
          stroke: ink,
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        },
        { tag: 'circle', cx: 12.45, cy: 4.35, r: 1.15, fill: ink },
        { tag: 'circle', cx: 12.45, cy: 11.65, r: 1.15, fill: ink },
      ];
    case 'perplexity':
      return [
        { tag: 'circle', cx: 8, cy: 8, r: 1.35, fill: '#20808D' },
        {
          tag: 'path',
          d: 'M8 4.15 A3.85 3.85 0 0 1 11.85 8',
          fill: 'none',
          stroke: '#20808D',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        },
        {
          tag: 'path',
          d: 'M8 2.25 A5.75 5.75 0 0 1 13.75 8',
          fill: 'none',
          stroke: '#20808D',
          strokeWidth: 1.3,
          strokeLinecap: 'round',
        },
      ];
    case 'fal':
      return [
        {
          tag: 'path',
          d: 'M2.45 12.25 L8 3.05 L13.55 12.25 L11.35 12.25 L8 6.35 L4.65 12.25 Z',
          fill: ink,
        },
      ];
    case 'ollama':
      return [
        {
          tag: 'path',
          d: 'M4.35 11.85c.25-2.25 1.95-3.45 3.85-3.5.15-1.25.85-2.65 2.05-3.35.65.85 1.55 1.15 2.35.95.25-1.15 1.3-1.75 2.2-1.2.15.85.55 1.5 1.25 1.85.65.4 1.05 1.15 1.05 1.95 0 1.35-1.25 2.35-2.85 2.35H6.55c-1.45.05-2.45-.45-2.2-1.05z',
          fill: ink,
        },
        { tag: 'path', d: 'M11.55 4.45 L12.25 2.9 L13.4 4.3 Z', fill: ink },
        { tag: 'circle', cx: 13.05, cy: 6.65, r: 0.42, fill: 'var(--bs-card)' },
      ];
    case 'custom':
      return [
        { tag: 'rect', x: 2, y: 2, width: 12, height: 12, rx: 3.2, fill: 'none', stroke: ink, strokeWidth: 1.3 },
        { tag: 'polygon', points: '8,4.7 10.5,8 8,11.3 5.5,8', fill: ink },
      ];
    case 'auto':
      return [
        { tag: 'path', d: 'M8 1.45 L9.05 6.15 L13.85 8 L9.05 9.85 L8 14.55 L6.95 9.85 L2.15 8 L6.95 6.15 Z', fill: ink },
        { tag: 'path', d: 'M12.45 2.05 L12.85 3.45 L14.25 3.85 L12.85 4.25 L12.45 5.65 L12.05 4.25 L10.65 3.85 L12.05 3.45 Z', fill: ink },
      ];
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function starburst(terminal: boolean): readonly MarkShape[] {
  const rays = terminal
    ? 'M8 1.45 V5.05 M8 10.7 V13.05 M1.45 8 H5.05 M10.95 8 H14.15 M3.35 3.35 L5.85 5.85 M10.15 10.05 L11.15 11.05 M12.65 3.35 L10.15 5.85 M5.85 10.15 L3.35 12.65'
    : 'M8 1.45 V5.05 M8 10.95 V14.55 M1.45 8 H5.05 M10.95 8 H14.55 M3.35 3.35 L5.85 5.85 M10.15 10.15 L12.65 12.65 M12.65 3.35 L10.15 5.85 M5.85 10.15 L3.35 12.65';
  const shapes: MarkShape[] = [
    { tag: 'path', d: rays, fill: 'none', stroke: terracotta, strokeWidth: 1.45, strokeLinecap: 'round' },
    { tag: 'circle', cx: 8, cy: 8, r: 1.15, fill: terracotta },
  ];
  if (terminal) {
    shapes.push({ tag: 'rect', x: 10.7, y: 10.7, width: 3.05, height: 3.05, rx: 0.55, fill: terracotta });
  }
  return shapes;
}

function hexagon(stroke: string, strokeWidth: number, inset = 0): MarkShape {
  const top = 1.7 + inset;
  const bottom = 14.3 - inset;
  const side = 4.7 + inset * 0.55;
  const sideBottom = 11.3 - inset * 0.55;
  const left = 2.9 + inset;
  const right = 13.1 - inset;
  return {
    tag: 'polygon',
    points: `8,${top} ${right},${side} ${right},${sideBottom} 8,${bottom} ${left},${sideBottom} ${left},${side}`,
    fill: 'none',
    stroke,
    strokeWidth,
  };
}
