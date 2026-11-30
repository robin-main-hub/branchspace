import type { StatusColor } from '../types';

export const STATUS_COLOR_LIST: readonly StatusColor[] = [
  'stone',
  'sky',
  'sage',
  'warm',
  'rose',
  'lavender',
  'paper',
] as const;

export type StatusColorTokens = {
  dot: string;
  bg: string;
  border: string;
  label: string;
};

const STONE: StatusColorTokens = {
  dot: '#78716C',
  bg: 'rgba(120, 113, 108, 0.12)',
  border: 'rgba(120, 113, 108, 0.28)',
  label: 'var(--bs-ink)',
};

const TOKENS: Record<StatusColor, StatusColorTokens> = {
  stone: STONE,
  sky: {
    dot: '#0369A1',
    bg: 'rgba(3, 105, 161, 0.12)',
    border: 'rgba(3, 105, 161, 0.28)',
    label: 'var(--bs-ink)',
  },
  sage: {
    dot: '#3F6212',
    bg: 'rgba(63, 98, 18, 0.12)',
    border: 'rgba(63, 98, 18, 0.28)',
    label: 'var(--bs-ink)',
  },
  warm: {
    dot: '#A16207',
    bg: 'rgba(161, 98, 7, 0.14)',
    border: 'rgba(161, 98, 7, 0.30)',
    label: 'var(--bs-ink)',
  },
  rose: {
    dot: '#BE123C',
    bg: 'rgba(190, 18, 60, 0.10)',
    border: 'rgba(190, 18, 60, 0.26)',
    label: 'var(--bs-ink)',
  },
  lavender: {
    dot: '#6D28D9',
    bg: 'rgba(109, 40, 217, 0.10)',
    border: 'rgba(109, 40, 217, 0.26)',
    label: 'var(--bs-ink)',
  },
  paper: {
    dot: '#A8A29E',
    bg: 'var(--bs-well)',
    border: 'var(--bs-border)',
    label: 'var(--bs-secondary)',
  },
};

export function isStatusColor(color: string): color is StatusColor {
  return (STATUS_COLOR_LIST as readonly string[]).includes(color);
}

export function statusColorTokens(color: string): StatusColorTokens {
  return isStatusColor(color) ? TOKENS[color] : STONE;
}
