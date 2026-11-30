import { describe, expect, it } from 'vitest';
import { hasActiveToolHints, type ChatToolHints } from '../api';

const idle: ChatToolHints = { webSearch: false, imageGen: false, codeExec: false };

describe('hasActiveToolHints', () => {
  it('is false when every flag is off', () => {
    expect(hasActiveToolHints(idle)).toBe(false);
    expect(hasActiveToolHints(undefined)).toBe(false);
  });

  it('is true when any flag is on', () => {
    expect(hasActiveToolHints({ ...idle, webSearch: true })).toBe(true);
    expect(hasActiveToolHints({ ...idle, imageGen: true })).toBe(true);
    expect(hasActiveToolHints({ ...idle, codeExec: true })).toBe(true);
    expect(hasActiveToolHints({ webSearch: true, imageGen: true, codeExec: true })).toBe(true);
  });
});
