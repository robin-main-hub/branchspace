export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

function separated(left: Rect, right: Rect, gap: number): boolean {
  return (
    left.x + left.width + gap <= right.x ||
    right.x + right.width + gap <= left.x ||
    left.y + left.height + gap <= right.y ||
    right.y + right.height + gap <= left.y
  );
}

function overlaps(candidate: Rect, existing: readonly Rect[], gap: number): boolean {
  return existing.some((rect) => !separated(candidate, rect, gap));
}

/** Deterministic right-then-down scan. Touching at exactly `gap` is free. */
export function findFreeSpot(
  existing: readonly Rect[],
  desired: { x: number; y: number },
  width: number,
  height: number,
  gap = 24,
): { x: number; y: number } {
  const stepX = Math.max(1, width + gap);
  const stepY = Math.max(1, height + gap);
  for (let row = 0; row < 64; row += 1) {
    for (let col = 0; col < 64; col += 1) {
      const spot = { x: desired.x + col * stepX, y: desired.y + row * stepY };
      if (!overlaps({ ...spot, width, height }, existing, gap)) return spot;
    }
  }
  let y = desired.y;
  for (const rect of existing) y = Math.max(y, rect.y + rect.height + gap);
  return { x: desired.x, y };
}
