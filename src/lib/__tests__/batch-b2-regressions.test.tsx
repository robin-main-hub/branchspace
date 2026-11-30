/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isBlockedCanvasShortcut } from '../../components/canvas/BranchCanvas';
import { isCompletedFinishReason, toolOutputFailed } from '../../components/nodes/ChatNode';
import { useBoardStore, resetBoardSessionForTests } from '../../store/board-store';
import { useModulesStore } from '../../store/modules-store';
import { autoDrainHaltReason, shouldAutoDrain } from '../../modules/chat/queue/pending-queue';

describe('batch B2 canvas and chat regressions', () => {
  beforeEach(() => {
    resetBoardSessionForTests();
    useModulesStore.setState({ activePageId: null, activeTableId: null, openModal: null });
  });

  afterEach(() => {
    useBoardStore.setState({ shareOpen: false, remixOpen: false, activeNoteId: null });
    useModulesStore.setState({ activePageId: null, activeTableId: null, openModal: null });
  });

  it('blocks Backspace and Cmd+D shortcuts while modal or drawer surfaces are open', () => {
    const target = document.createElement('div');
    expect(isBlockedCanvasShortcut(target)).toBe(false);

    for (const state of [
      { shareOpen: true },
      { remixOpen: true },
      { activeNoteId: 'note-1' },
    ]) {
      useBoardStore.setState(state);
      expect(isBlockedCanvasShortcut(target)).toBe(true);
      useBoardStore.setState({ shareOpen: false, remixOpen: false, activeNoteId: null });
    }

    useModulesStore.setState({ activePageId: 'page-1' });
    expect(isBlockedCanvasShortcut(target)).toBe(true);
    useModulesStore.setState({ activePageId: null, activeTableId: 'table-1' });
    expect(isBlockedCanvasShortcut(target)).toBe(true);
    useModulesStore.setState({ activeTableId: null });

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const child = document.createElement('button');
    dialog.appendChild(child);
    expect(isBlockedCanvasShortcut(child)).toBe(true);
  });

  it('treats normalized terminal reasons and failed tools correctly for queue draining', () => {
    expect(isCompletedFinishReason('STOP')).toBe(true);
    expect(isCompletedFinishReason('end_turn')).toBe(true);
    expect(isCompletedFinishReason('completed')).toBe(true);
    expect(isCompletedFinishReason('success')).toBe(true);
    expect(isCompletedFinishReason(undefined)).toBe(false);
    expect(isCompletedFinishReason('error')).toBe(false);

    expect(toolOutputFailed({ error: 'boom' })).toBe(true);
    expect(toolOutputFailed({ status: 'failed' })).toBe(true);
    expect(toolOutputFailed({ ok: true })).toBe(false);

    expect(autoDrainHaltReason('completed')).toBeNull();
    expect(shouldAutoDrain({
      headStatus: 'queued',
      streaming: false,
      pendingToolApprovals: 0,
      lastTurnOutcome: 'completed',
      editLockHeld: false,
    })).toBe(true);
  });
});
