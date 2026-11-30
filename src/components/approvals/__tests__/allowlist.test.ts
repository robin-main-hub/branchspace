import { describe, expect, it } from 'vitest';
import { READ_ONLY_TOOLTIP, sessionAllowBlocked } from '../ApprovalStackBar';

describe('session allow allowlist', () => {
  it('enables Allow for this reply only for read-only tools on known servers', () => {
    expect(READ_ONLY_TOOLTIP).toBe('Allow for this reply is only available for read-only tools');
    expect(sessionAllowBlocked('branchspace_board', 'board_list_notes')).toBe(false);
    expect(sessionAllowBlocked('Claude-Code', 'Read')).toBe(false);
    expect(sessionAllowBlocked('codex', 'grep')).toBe(false);
    expect(sessionAllowBlocked('CODEX', 'TodoRead')).toBe(false);
    expect(sessionAllowBlocked('branchspace_board', 'list_dir')).toBe(false);
    expect(sessionAllowBlocked('claude-code', 'search_files')).toBe(false);

    for (const toolName of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Bash', 'WebSearch', 'WebFetch', 'Task', 'board_patch_note', 'board_create_node']) {
      expect(sessionAllowBlocked('branchspace_board', toolName)).toBe(true);
    }
    expect(sessionAllowBlocked('third-party', 'board_list_notes')).toBe(true);
    expect(sessionAllowBlocked('claude-code', 'bash')).toBe(true);
  });
});
