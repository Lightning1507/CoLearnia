import { describe, expect, it } from 'vitest';
import { containVideoRect } from '../room/stageVideoContentRect';
import {
  bitmapSize,
  localBoardBudget,
  pointOnContent,
  quantizePoint,
  simplifyStroke,
  toPixels,
} from './boardGeometry';

describe('board coordinate spaces', () => {
  it.each([
    [1600, 900, 1600, 900, { x: 0, y: 0, width: 1600, height: 900 }],
    [1600, 1200, 1600, 900, { x: 0, y: 150, width: 1600, height: 900 }],
    [1600, 900, 1200, 900, { x: 200, y: 0, width: 1200, height: 900 }],
  ])(
    'maps actual contained media and rejects points beyond its edges',
    (width, height, videoWidth, videoHeight, expected) => {
      const rect = containVideoRect(width, height, videoWidth, videoHeight)!;
      expect(rect).toEqual(expected);
      const content = {
        left: 16 + rect.x,
        top: 72 + rect.y,
        width: rect.width,
        height: rect.height,
      };
      for (const x of [0, 1])
        for (const y of [0, 1]) {
          expect(
            pointOnContent(
              content.left + x * content.width,
              content.top + y * content.height,
              content,
            ),
          ).toEqual({ x, y });
        }
      expect(pointOnContent(content.left - 0.01, content.top, content)).toBeNull();
      expect(pointOnContent(content.left + content.width + 0.01, content.top, content)).toBeNull();
      expect(pointOnContent(content.left, content.top - 0.01, content)).toBeNull();
      expect(pointOnContent(content.left, content.top + content.height + 0.01, content)).toBeNull();
    },
  );

  it('preserves relative position through resize and round trips within local quantization error', () => {
    const point = { x: 0.140059, y: 0.987451 };
    for (const [width, height] of [
      [1280, 720],
      [399.5, 224.719],
    ] as const) {
      const offset = { left: 33.25, top: 252.8, width, height };
      const pixel = toPixels(point, width, height);
      const restored = pointOnContent(offset.left + pixel.x, offset.top + pixel.y, offset)!;
      const quantized = quantizePoint(restored);
      expect(Math.abs(quantized.x - point.x)).toBeLessThanOrEqual(0.5 / localBoardBudget.precision);
      expect(Math.abs(quantized.y - point.y)).toBeLessThanOrEqual(0.5 / localBoardBudget.precision);
    }
  });

  it('separates CSS layout from bitmap DPR and caps area and side', () => {
    for (const dpr of [1, 1.5, 2]) {
      expect(bitmapSize(800, 400, dpr)).toEqual({ width: 800 * dpr, height: 400 * dpr });
    }
    const large = bitmapSize(7680, 4320, 8);
    expect(large.width * large.height).toBeLessThanOrEqual(localBoardBudget.bitmapPixels);
    expect(bitmapSize(90000, 1, 4)).toEqual({ width: 4096, height: 1 });
    for (const value of [NaN, Infinity, 0, -1]) {
      expect(bitmapSize(value, 30, 2)).toEqual({ width: 0, height: 0 });
      expect(pointOnContent(0, 0, { left: 0, top: 0, width: value, height: 30 })).toBeNull();
    }
  });

  it('simplifies redundant samples and keeps both ends and corners', () => {
    const samples = [
      { x: 0, y: 0 },
      { x: 0.2, y: 0.0003 },
      { x: 0.5, y: 0 },
      { x: 0.5, y: 0.8 },
      { x: 0.5, y: 1 },
    ];
    expect(simplifyStroke(samples)).toEqual([samples[0], samples[2], samples[4]]);
    expect(simplifyStroke([samples[0]!])).toEqual([samples[0]]);
  });
});
