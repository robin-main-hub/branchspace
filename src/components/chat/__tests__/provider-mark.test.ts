import { describe, expect, it } from 'vitest';
import type { ModelGroupKind } from '../../../lib/api';
import { PROVIDER_MARK_DEFAULT_SIZE, PROVIDER_MARK_KINDS, providerMarkShapes } from '../provider-marks';
import { formatToolLabel, matchesToolApproval, toolBadge, toolTone, type ToolApprovalMatch } from '../tool-label';
import { mentionId } from '../MessageItem';

const GROUP_KINDS: readonly ModelGroupKind[] = [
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
];

describe('provider marks', () => {
  it('covers every provider group plus auto at the default 14px size', () => {
    expect(PROVIDER_MARK_DEFAULT_SIZE).toBe(14);
    expect(PROVIDER_MARK_KINDS).toContain('auto');
    for (const kind of GROUP_KINDS) {
      expect(PROVIDER_MARK_KINDS).toContain(kind);
      expect(providerMarkShapes(kind).length).toBeGreaterThan(0);
    }
    expect(providerMarkShapes('auto').length).toBeGreaterThan(0);
  });

  it('uses a terracotta starburst, a terminal block, and a four-color sparkle', () => {
    const anthropic = JSON.stringify(providerMarkShapes('anthropic'));
    const claudeCode = providerMarkShapes('claudeCode');
    const google = providerMarkShapes('google');
    expect(anthropic).toContain('#D97757');
    expect(claudeCode.some((shape) => shape.tag === 'rect' && shape.fill === '#D97757')).toBe(true);
    expect(google.map((shape) => shape.fill)).toEqual(['#4285F4', '#EA4335', '#FBBC05', '#34A853']);
    expect(providerMarkShapes('openAi').every((shape) => shape.stroke === 'currentColor' || shape.fill === 'currentColor' || shape.fill === 'none')).toBe(true);
  });
});

describe('tool labels', () => {
  it('formats server pills from a server id, a colon, or a double underscore', () => {
    expect(formatToolLabel('pull_data', 'ahrefs')).toEqual({ server: 'Ahrefs', title: 'Pull Data' });
    expect(formatToolLabel('glob', 'ahrefs')).toEqual({ server: 'Ahrefs', title: 'Glob' });
    expect(formatToolLabel('board:create_node')).toEqual({ server: 'Board', title: 'Create Node' });
    expect(formatToolLabel('mcp__read_file')).toEqual({ server: 'Mcp', title: 'Read File' });
    expect(formatToolLabel('WebSearch')).toEqual({ server: null, title: 'Web Search' });
    expect(formatToolLabel('   ')).toEqual({ server: null, title: 'Tool' });
    expect(formatToolLabel('mcp__github__search_repos')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github/search_repos')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github:search_repos')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github__search_repos')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github/search_repos', 'github')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('mcp__github__search_repos', 'github')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github:search_repos', 'github')).toEqual({ server: 'Github', title: 'Search Repos' });
    expect(formatToolLabel('github/github__search_repos', 'github')).toEqual({ server: 'Github', title: 'Search Repos' });
  });

  it('matches an active approval to slash, colon, and mcp tool names', () => {
    const approval: ToolApprovalMatch = { nodeId: 'node-1', serverId: 'github', toolName: 'search_repos' };
    expect(matchesToolApproval({ status: 'pending', toolName: 'search_repos', serverId: 'github' }, approval, 'node-1')).toBe(true);
    expect(matchesToolApproval({ status: 'pending', toolName: 'search_repos' }, approval, 'node-1')).toBe(true);
    expect(matchesToolApproval({ status: 'running', toolName: 'github/search_repos' }, approval, 'node-1')).toBe(true);
    expect(matchesToolApproval({ status: 'pending', toolName: 'github:search_repos' }, approval, 'node-1')).toBe(true);
    expect(matchesToolApproval({ status: 'running', toolName: 'mcp__github__search_repos' }, approval, 'node-1')).toBe(true);
    expect(matchesToolApproval({ status: 'succeeded', toolName: 'github/search_repos' }, approval, 'node-1')).toBe(false);
    expect(matchesToolApproval({ status: 'failed', toolName: 'search_repos', serverId: 'github' }, approval, 'node-1')).toBe(false);
    expect(matchesToolApproval({ status: 'pending', toolName: 'search_repos', serverId: 'other' }, approval, 'node-1')).toBe(false);
    expect(matchesToolApproval({ status: 'pending', toolName: 'github/search_repos' }, approval, 'node-2')).toBe(false);
  });

  it('keeps a malformed node mention from throwing', () => {
    expect(mentionId('node://%E0')).toBe('%E0');
    expect(mentionId('node://abc%20def')).toBe('abc def');
    expect(mentionId('node://')).toBeNull();
    expect(mentionId('https://example.test')).toBeNull();
  });

  it('maps running, pending, succeeded, failed, and denied states', () => {
    expect(toolTone('running', true)).toBe('pending');
    expect(toolBadge('running', true)).toBe('Pending');
    expect(toolTone('running')).toBe('running');
    expect(toolBadge('running')).toBe('Running');
    expect(toolTone('pending')).toBe('pending');
    expect(toolBadge('succeeded', true)).toBe('Pending');
    expect(toolTone('succeeded')).toBe('succeeded');
    expect(toolBadge('succeeded')).toBe('Succeeded');
    expect(toolTone('failed')).toBe('failed');
    expect(toolBadge('failed')).toBe('Failed');
    expect(toolTone('denied')).toBe('failed');
    expect(toolBadge('denied')).toBe('Denied');
  });
});
