import type { HistorySnapshot, PageRestoreRequest, PageRevisionSnapshot, VellotePage } from "./types";

export const HISTORY_LIMIT = 50;

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

export function excerptFromMarkdown(markdown: string, limit = 120): string {
  const line = markdown
    .split("\n")
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  if (!line) return "내용 없음";
  return line.length > limit ? `${line.slice(0, limit)}…` : line;
}

export function toRevisionSnapshot(snapshot: HistorySnapshot): PageRevisionSnapshot {
  return { ...snapshot, excerpt: excerptFromMarkdown(snapshot.markdown) };
}

export function currentSnapshot(page: VellotePage, operationId = "current"): HistorySnapshot {
  return {
    revision: page.revision,
    title: page.title,
    markdown: page.markdown,
    author: page.author,
    tags: page.tags,
    contentSha256: page.contentSha256,
    savedAt: page.updatedAt,
    operationId,
  };
}

export function revisionPoints(page: VellotePage): PageRevisionSnapshot[] {
  const byRevision = new Map<number, HistorySnapshot>();
  for (const snapshot of page.history) byRevision.set(snapshot.revision, snapshot);
  byRevision.set(page.revision, currentSnapshot(page));
  return [...byRevision.values()].sort((left, right) => left.revision - right.revision).map(toRevisionSnapshot);
}

export function diffLines(current: string, snapshot: string): DiffLine[] {
  const left = current.split("\n");
  const right = snapshot.split("\n");
  if (left.length * right.length > 250_000) {
    return [
      ...left.slice(0, 80).map((text) => ({ kind: "remove" as const, text })),
      ...right.slice(0, 80).map((text) => ({ kind: "add" as const, text })),
    ];
  }
  const dp: number[][] = Array.from({ length: left.length + 1 }, () => Array<number>(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      const leftRow = dp[i] ?? [];
      const nextRow = dp[i + 1] ?? [];
      leftRow[j] = left[i] === right[j] ? (nextRow[j + 1] ?? 0) + 1 : Math.max(nextRow[j] ?? 0, leftRow[j + 1] ?? 0);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      lines.push({ kind: "same", text: left[i] ?? "" });
      i += 1;
      j += 1;
      continue;
    }
    const down = dp[i + 1]?.[j] ?? 0;
    const across = dp[i]?.[j + 1] ?? 0;
    if (down >= across) {
      lines.push({ kind: "remove", text: left[i] ?? "" });
      i += 1;
    } else {
      lines.push({ kind: "add", text: right[j] ?? "" });
      j += 1;
    }
  }
  while (i < left.length) {
    lines.push({ kind: "remove", text: left[i] ?? "" });
    i += 1;
  }
  while (j < right.length) {
    lines.push({ kind: "add", text: right[j] ?? "" });
    j += 1;
  }
  return lines;
}

/**
 * Append-only preview. The selected snapshot becomes the next page body and the
 * previous current state is pushed onto history. Prior snapshots are not rewritten.
 */
export function previewRestore(page: VellotePage, targetRevision: number, savedAt: string, operationId: string): VellotePage | { error: "not_found" | "overflow" } {
  const target = targetRevision === page.revision
    ? currentSnapshot(page, operationId)
    : page.history.find((snapshot) => snapshot.revision === targetRevision);
  if (!target) return { error: "not_found" };
  if (!Number.isSafeInteger(page.revision) || page.revision + 1 > Number.MAX_SAFE_INTEGER) return { error: "overflow" };
  const previous = currentSnapshot(page, operationId);
  const history = [...page.history, previous];
  const trimmed = history.length > HISTORY_LIMIT ? history.slice(history.length - HISTORY_LIMIT) : history;
  return {
    ...page,
    title: target.title,
    markdown: target.markdown,
    author: target.author,
    tags: [...target.tags],
    contentSha256: target.contentSha256,
    revision: page.revision + 1,
    updatedAt: savedAt,
    history: trimmed,
  };
}

export function restoreRequest(page: VellotePage, targetRevision: number, operationId: string): PageRestoreRequest {
  return {
    pageId: page.pageId,
    targetRevision,
    expectedRevision: page.revision,
    operationId,
    createsNewRevision: true,
    overwritesHistory: false,
  };
}
