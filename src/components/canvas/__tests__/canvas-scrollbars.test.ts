import { describe, expect, it } from 'vitest';
import { computeWorldBounds, thumbOffset, thumbSize, viewportStartFromThumb } from '../CanvasScrollbars';

describe('CanvasScrollbars geometry', () => {
  it('unions node bounds with the visible viewport and applies margin', () => {
    const bounds = computeWorldBounds(
      [
        { position: { x: 0, y: 0 }, width: 100, height: 50 },
        { position: { x: 600, y: 300 }, measured: { width: 200, height: 100 } },
      ],
      { x: 0, y: 0, zoom: 1 },
      { width: 400, height: 300 },
      400,
    );
    expect(bounds).toEqual({ minX: -400, minY: -400, maxX: 1200, maxY: 800 });
  });

  it('keeps the visible viewport inside the world bounds', () => {
    const bounds = computeWorldBounds([], { x: -900, y: -300, zoom: 2 }, { width: 800, height: 600 });
    expect(bounds.minX).toBe(450);
    expect(bounds.maxX).toBe(850);
    expect(bounds.minY).toBe(150);
    expect(bounds.maxY).toBe(450);
  });

  it('uses proportional thumb sizes with a 36px minimum', () => {
    expect(thumbSize(1000, 500, 400)).toBe(200);
    expect(thumbSize(1000, 100, 400)).toBe(40);
    expect(thumbSize(1000, 10, 400)).toBe(36);
    expect(thumbSize(1000, 500, 20)).toBe(20);
  });

  it('maps thumb offsets and drag starts back to viewport world starts', () => {
    expect(thumbOffset(0, 2000, 500, 1000, 400, 200)).toBe(100);
    expect(thumbOffset(0, 2000, 0, 1000, 400, 200)).toBe(0);
    expect(thumbOffset(0, 2000, 1000, 1000, 400, 200)).toBe(200);
    expect(viewportStartFromThumb(100, 200, 0, 2000, 1000)).toBe(500);
    expect(viewportStartFromThumb(200, 200, 0, 2000, 1000)).toBe(1000);
    expect(viewportStartFromThumb(999, 0, 50, 500, 500)).toBe(50);
  });
});
