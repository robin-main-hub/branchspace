import { describe, expect, it } from 'vitest';
import {
  codeToKeyName,
  DEFAULT_CLAUDE_CODE_OPTIONS,
  DEFAULT_CODEX_OPTIONS,
  isDangerousCliSelection,
  normalizeClaudeMaxTurns,
  recordShortcutStep,
} from '../SettingsModal';

describe('codeToKeyName', () => {
  it('maps KeyA..KeyZ by code even when the produced glyph differs (macOS Option layouts)', () => {
    expect(codeToKeyName('KeyA', 'å')).toBe('A');
    expect(codeToKeyName('KeyQ', 'œ')).toBe('Q');
    expect(codeToKeyName('KeyZ', 'Ω')).toBe('Z');
  });
  it('maps Digit0..Digit9 by code', () => {
    expect(codeToKeyName('Digit0', ')')).toBe('0');
    expect(codeToKeyName('Digit5', '%')).toBe('5');
  });
  it('maps punctuation codes', () => {
    expect(codeToKeyName('Slash', '÷')).toBe('/');
    expect(codeToKeyName('Backslash', '«')).toBe('\\');
    expect(codeToKeyName('Period', '…')).toBe('.');
    expect(codeToKeyName('Comma', '¿')).toBe(',');
    expect(codeToKeyName('Semicolon', '…')).toBe(';');
    expect(codeToKeyName('BracketLeft', '“')).toBe('[');
    expect(codeToKeyName('BracketRight', '‘')).toBe(']');
    expect(codeToKeyName('Space', ' ')).toBe('Space');
  });
  it('falls back to the key for anything else', () => {
    expect(codeToKeyName('F5', 'F5')).toBe('F5');
    expect(codeToKeyName('ArrowLeft', 'ArrowLeft')).toBe('ArrowLeft');
  });
});

describe('recordShortcutStep', () => {
  it('records CommandOrControl for meta-modified keys', () => {
    expect(
      recordShortcutStep({ key: 'a', code: 'KeyA', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, composing: false }),
    ).toEqual({ kind: 'recorded', value: 'CommandOrControl+A' });
  });
  it('records Option-modified slash by code instead of the ÷ glyph', () => {
    expect(
      recordShortcutStep({ key: '÷', code: 'Slash', metaKey: false, ctrlKey: false, altKey: true, shiftKey: false, composing: false }),
    ).toEqual({ kind: 'recorded', value: 'Alt+/' });
  });
  it('requires a non-Shift modifier and rejects bare keys', () => {
    expect(
      recordShortcutStep({ key: 'a', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, composing: false }),
    ).toEqual({ kind: 'needs-modifier' });
    expect(
      recordShortcutStep({ key: 'Shift', code: 'ShiftLeft', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, composing: false }),
    ).toEqual({ kind: 'ignored' });
    expect(
      recordShortcutStep({ key: 'A', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: true, composing: false }),
    ).toEqual({ kind: 'needs-modifier' });
  });
  it('lets Tab exit so focus can move naturally', () => {
    expect(
      recordShortcutStep({ key: 'Tab', code: 'Tab', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, composing: false }),
    ).toEqual({ kind: 'tab-exit' });
  });
  it('cancels on Escape and ignores bare modifiers and IME composition', () => {
    const base = { code: 'Escape', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, composing: false };
    expect(recordShortcutStep({ ...base, key: 'Escape' })).toEqual({ kind: 'cancelled' });
    expect(recordShortcutStep({ ...base, key: 'Control', code: 'ControlLeft' })).toEqual({ kind: 'ignored' });
    expect(
      recordShortcutStep({ key: 'a', code: 'KeyA', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, composing: true }),
    ).toEqual({ kind: 'ignored' });
  });
});

describe('CLI option safety', () => {
  it('flags unattended combinations as dangerous', () => {
    expect(isDangerousCliSelection({ permissionMode: 'bypassPermissions', approvalPolicy: 'on-request', sandboxMode: 'workspace-write' })).toBe(true);
    expect(isDangerousCliSelection({ permissionMode: 'default', approvalPolicy: 'never', sandboxMode: 'workspace-write' })).toBe(true);
    expect(isDangerousCliSelection({ permissionMode: 'default', approvalPolicy: 'on-request', sandboxMode: 'danger-full-access' })).toBe(true);
  });
  it('treats the defaults as safe', () => {
    expect(
      isDangerousCliSelection({
        permissionMode: DEFAULT_CLAUDE_CODE_OPTIONS.permissionMode,
        approvalPolicy: DEFAULT_CODEX_OPTIONS.approvalPolicy,
        sandboxMode: DEFAULT_CODEX_OPTIONS.sandboxMode,
      }),
    ).toBe(false);
  });
  it('clamps max turns to the 0..10000 contract', () => {
    expect(normalizeClaudeMaxTurns(0)).toBe(0);
    expect(normalizeClaudeMaxTurns(-7)).toBe(0);
    expect(normalizeClaudeMaxTurns(100)).toBe(100);
    expect(normalizeClaudeMaxTurns(500)).toBe(500);
    expect(normalizeClaudeMaxTurns(10_001)).toBe(10_000);
    expect(normalizeClaudeMaxTurns(Number.NaN)).toBe(DEFAULT_CLAUDE_CODE_OPTIONS.maxTurns);
  });
});
