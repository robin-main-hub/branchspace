export const DEFAULT_NODE_FONT_SIZE = 13;
export const MIN_NODE_FONT_SIZE = 10;
export const MAX_NODE_FONT_SIZE = 20;

export function clampNodeFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_NODE_FONT_SIZE;
  return Math.min(
    MAX_NODE_FONT_SIZE,
    Math.max(MIN_NODE_FONT_SIZE, Math.round(value)),
  );
}

export function readNodeFontSize(
  data: { fontSize?: unknown } | null | undefined,
): number {
  if (!data || typeof data.fontSize !== 'number') return DEFAULT_NODE_FONT_SIZE;
  return clampNodeFontSize(data.fontSize);
}

export function withNodeFontSize<T extends { fontSize?: number }>(
  data: T,
  next: number | undefined,
): T {
  if (next === undefined) {
    const copy = { ...data };
    delete copy.fontSize;
    return copy;
  }
  return { ...data, fontSize: clampNodeFontSize(next) };
}
