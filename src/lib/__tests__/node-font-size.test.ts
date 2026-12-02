import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NODE_FONT_SIZE,
  MAX_NODE_FONT_SIZE,
  MIN_NODE_FONT_SIZE,
  clampNodeFontSize,
  readNodeFontSize,
  withNodeFontSize,
} from '../node-font-size';

describe('node font size helper', () => {
  it('clamps into range with a fallback default', () => {
    expect(DEFAULT_NODE_FONT_SIZE).toBe(13);
    expect(MIN_NODE_FONT_SIZE).toBe(10);
    expect(MAX_NODE_FONT_SIZE).toBe(20);
    expect(clampNodeFontSize(9)).toBe(10);
    expect(clampNodeFontSize(13)).toBe(13);
    expect(clampNodeFontSize(21)).toBe(20);
    expect(clampNodeFontSize(Number.NaN)).toBe(13);
  });

  it('reads per-node size and falls back when unset', () => {
    expect(readNodeFontSize(null)).toBe(13);
    expect(readNodeFontSize({})).toBe(13);
    expect(readNodeFontSize({ fontSize: 11 })).toBe(11);
    expect(readNodeFontSize({ fontSize: 99 })).toBe(20);
  });

  it('patches node data without touching other fields', () => {
    const base = { kind: 'note', markdown: 'hi', fontSize: 12 } as {
      kind: string;
      markdown: string;
      fontSize?: number;
    };
    expect(withNodeFontSize(base, 18)).toMatchObject({ fontSize: 18, markdown: 'hi' });
    const cleared = withNodeFontSize(base, undefined);
    expect('fontSize' in cleared).toBe(false);
    expect(cleared.markdown).toBe('hi');
  });
});
