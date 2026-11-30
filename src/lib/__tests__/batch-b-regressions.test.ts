import { describe, expect, it } from 'vitest';
import type { BoardDocument, ChatMessage } from '../bindings';
import { shouldClearStreamingForBoard, shouldClearStreamingOnFinish } from '../chat-stream-state';
import { composerCanSubmit, messageShortcut, shouldOfferSaveAndRerun } from '../chat-ui-state';
import { generateChatTitle, shouldApplyGeneratedTitle, titleSourceText } from '../generate-title';
import { shouldWriteImageTerminal } from '../image-generation-state';
import { withLeadingTitle } from '../note-title';
import { searchKeyAction } from '../search-key';
import { planReverseEdge } from '../../store/board-store';

function doc(edges: BoardDocument['edges']): BoardDocument {
  return {
    id: 'board-1',
    name: 'Board',
    revision: 1,
    viewMode: 'canvas',
    lastViewport: { x: 0, y: 0, zoom: 1 },
    createdAt: 1,
    updatedAt: 1,
    nodes: [],
    edges,
  };
}

function chatMessage(role: ChatMessage['role'], text: string, reasoning?: string): ChatMessage {
  return {
    id: `${role}-${text}`,
    role,
    parts: [
      ...(reasoning ? [{ kind: 'reasoning' as const, text: reasoning }] : []),
      { kind: 'text' as const, text },
    ],
    createdAt: 1,
    isStreaming: false,
  };
}

describe('batch B P0-1 streaming terminal state', () => {
  it('clears the stream after unmount when the board is still open', () => {
    expect(shouldClearStreamingOnFinish({
      documentId: 'b1',
      targetBoardId: 'b1',
      activeTurn: null,
      finishedTurn: 7,
    })).toBe(true);
  });

  it('does not clear a newer turn or another board', () => {
    expect(shouldClearStreamingOnFinish({
      documentId: 'b1',
      targetBoardId: 'b1',
      activeTurn: { turn: 8 },
      finishedTurn: 7,
    })).toBe(false);
    expect(shouldClearStreamingOnFinish({
      documentId: 'b2',
      targetBoardId: 'b1',
      activeTurn: null,
      finishedTurn: 7,
    })).toBe(false);
    expect(shouldClearStreamingForBoard('b2', 'b1')).toBe(false);
    expect(shouldClearStreamingForBoard('b1', 'b1')).toBe(true);
  });
});

describe('batch B P1-1/2/3 chat composer and edit affordances', () => {
  it('allows queueing non-empty text while streaming', () => {
    expect(composerCanSubmit('follow-up')).toBe(true);
    expect(composerCanSubmit('   \n ')).toBe(false);
  });

  it('only treats Alt+code shortcuts as regenerate / edit-in-branch', () => {
    expect(messageShortcut({ code: 'KeyR', metaKey: false, ctrlKey: false, altKey: true })).toBe('regenerate');
    expect(messageShortcut({ code: 'KeyE', metaKey: false, ctrlKey: false, altKey: true })).toBe('editInBranch');
    // Korean layout still reports the physical code.
    expect(messageShortcut({ code: 'KeyR', metaKey: false, ctrlKey: false, altKey: true })).toBe('regenerate');
    expect(messageShortcut({ code: 'KeyR', metaKey: false, ctrlKey: false, altKey: false })).toBeNull();
    expect(messageShortcut({ code: 'KeyE', metaKey: false, ctrlKey: true, altKey: true })).toBeNull();
  });

  it('offers Save & Re-run only for user messages', () => {
    expect(shouldOfferSaveAndRerun('user')).toBe(true);
    expect(shouldOfferSaveAndRerun('assistant')).toBe(false);
  });
});

describe('batch B P1-4 reverse edge planning', () => {
  it('maps a bottom source handle back to the source side only', () => {
    const plan = planReverseEdge(doc([
      { id: 'e1', source: 'a', target: 'b', sourceHandle: 'bottom', targetHandle: 'in' },
    ]), 'e1');
    expect(plan).toEqual({
      kind: 'reverse',
      source: 'b',
      target: 'a',
      sourceHandle: 'out',
      targetHandle: 'in',
    });
  });

  it('returns duplicate/missing without a publishable reversal', () => {
    const duplicate = planReverseEdge(doc([
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ]), 'e1');
    expect(duplicate).toEqual({ kind: 'duplicate' });
    expect(planReverseEdge(doc([]), 'nope')).toEqual({ kind: 'missing' });
  });
});

describe('batch B P1-5 search navigation', () => {
  it('moves highlight on arrows and jumps on Enter', () => {
    expect(searchKeyAction({ key: 'ArrowDown' })).toBe('next');
    expect(searchKeyAction({ key: 'ArrowUp' })).toBe('prev');
    expect(searchKeyAction({ key: 'Enter' })).toBe('jump');
    expect(searchKeyAction({ key: 'Escape' })).toBe('close');
  });
});

describe('batch B P1-9 shared title generation', () => {
  it('uses only user/assistant text parts, never reasoning', () => {
    const text = titleSourceText([
      chatMessage('user', 'Ship the sample board', 'secret chain of thought'),
      chatMessage('assistant', 'Done', 'more private reasoning'),
      chatMessage('system', 'ignored system text'),
    ]);
    expect(text).toContain('Ship the sample board');
    expect(text).toContain('Done');
    expect(text).not.toContain('reasoning');
    expect(text).not.toContain('ignored');
  });

  it('applies only a non-empty result when the board and title are unchanged', () => {
    const base = { boardMatches: true, initialTitle: 'Chat', latestTitle: 'Chat', nextTitle: 'Sample board plan' };
    expect(shouldApplyGeneratedTitle(base)).toBe(true);
    expect(shouldApplyGeneratedTitle({ ...base, latestTitle: 'Manual rename' })).toBe(false);
    expect(shouldApplyGeneratedTitle({ ...base, boardMatches: false })).toBe(false);
    expect(shouldApplyGeneratedTitle({ ...base, nextTitle: '   ' })).toBe(false);
  });

  it('exports the same routine used by the chat node and canvas menu', () => {
    expect(typeof generateChatTitle).toBe('function');
  });
});

describe('batch B P1-10 image terminal state', () => {
  it('writes a terminal state after unmount when the board still matches', () => {
    expect(shouldWriteImageTerminal({
      mounted: false,
      documentId: 'b1',
      requestBoardId: 'b1',
      generationCurrent: false,
    })).toBe(true);
  });

  it('does not let a superseded mounted generation overwrite newer state', () => {
    expect(shouldWriteImageTerminal({
      mounted: true,
      documentId: 'b1',
      requestBoardId: 'b1',
      generationCurrent: false,
    })).toBe(false);
    expect(shouldWriteImageTerminal({
      mounted: false,
      documentId: 'b2',
      requestBoardId: 'b1',
      generationCurrent: false,
    })).toBe(false);
  });
});

describe('batch B P2 note title normalization', () => {
  it('replaces a real heading but preserves a first-line tag', () => {
    expect(withLeadingTitle('# Old\nBody', 'New')).toBe('# New\n\nBody');
    expect(withLeadingTitle('#tag text\nBody', 'New')).toBe('# New\n\n#tag text\nBody');
    expect(withLeadingTitle('Body', 'New')).toBe('# New\n\nBody');
  });
});
