/**
 * Terminal image-generation state must be written whenever the request's board
 * is still open. A mounted component that started a newer generation (or was
 * cancelled) must not let the old generation overwrite the newer state.
 */
export function shouldWriteImageTerminal(args: {
  mounted: boolean;
  documentId: string | null | undefined;
  requestBoardId: string;
  generationCurrent: boolean;
}): boolean {
  if (args.documentId !== args.requestBoardId) return false;
  if (args.mounted && !args.generationCurrent) return false;
  return true;
}
