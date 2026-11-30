export type ActiveTurnIdentity = { turn: number } | null;

/**
 * A finished turn must always clear the node's streaming flag when its board is
 * still open, even if the component unmounted mid-stream. A different active
 * turn (for example a queued follow-up) owns the flag and must not be cleared.
 */
export function shouldClearStreamingOnFinish(args: {
  documentId: string | null | undefined;
  targetBoardId: string;
  activeTurn: ActiveTurnIdentity;
  finishedTurn: number;
}): boolean {
  if (args.documentId !== args.targetBoardId) return false;
  if (args.activeTurn === null) return true;
  return args.activeTurn.turn === args.finishedTurn;
}

export function shouldClearStreamingForBoard(
  documentId: string | null | undefined,
  boardId: string,
): boolean {
  return documentId === boardId;
}
