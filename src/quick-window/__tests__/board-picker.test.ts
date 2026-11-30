import { describe, expect, it } from 'vitest';
import { defaultBoardActiveIndex, initialQuickComposeState } from '../QuickWindowApp';

describe('defaultBoardActiveIndex', () => {
  it('selects the first matching board when a search query has matches', () => {
    expect(defaultBoardActiveIndex('plan', 3)).toBe(1);
  });
  it('keeps New canvas selected without a query or without matches', () => {
    expect(defaultBoardActiveIndex('', 3)).toBe(0);
    expect(defaultBoardActiveIndex('   ', 2)).toBe(0);
    expect(defaultBoardActiveIndex('zzz', 0)).toBe(0);
  });
});

describe('initialQuickComposeState', () => {
  it('resets to a blank compose state so no stale saved screen survives a hide', () => {
    expect(initialQuickComposeState()).toEqual({ mode: 'compose', text: '', answer: '', saved: null });
  });
});
