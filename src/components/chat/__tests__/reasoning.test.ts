import { describe, expect, it } from 'vitest';
import { supportsReasoning } from '../ModelPicker';

describe('supportsReasoning', () => {
  it('accepts series ids and named reasoning models', () => {
    expect(supportsReasoning('o3-mini')).toBe(true);
    expect(supportsReasoning('o1-preview')).toBe(true);
    expect(supportsReasoning('o4-mini')).toBe(true);
    expect(supportsReasoning('claude-haiku-4-5')).toBe(true);
    expect(supportsReasoning('claude-haiku-4')).toBe(true);
    expect(supportsReasoning('claude-opus-4')).toBe(true);
    expect(supportsReasoning('claude-sonnet-4-5')).toBe(true);
    expect(supportsReasoning('deepseek-r1')).toBe(true);
    expect(supportsReasoning('deepseek-reasoner')).toBe(true);
    expect(supportsReasoning('grok-3')).toBe(true);
    expect(supportsReasoning('gemini-2.5-pro')).toBe(true);
    expect(supportsReasoning('gpt-5')).toBe(true);
    expect(supportsReasoning('codex-mini')).toBe(true);
  });

  it('rejects ids that only look like a reasoning series', () => {
    expect(supportsReasoning('gpt-4o1-fake')).toBe(false);
    expect(supportsReasoning('foo1bar')).toBe(false);
    expect(supportsReasoning('gpt-4o')).toBe(false);
    expect(supportsReasoning('claude-haiku-3')).toBe(false);
  });
});
