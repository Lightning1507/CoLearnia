import type { BoardPoint } from '@colearnia/contracts';

// This budget bounds local preview only. It does not define a wire format.
export function hitStroke(
  point: BoardPoint,
  stroke: { width: number; points: readonly BoardPoint[] },
  width: number,
  height: number,
): boolean {
  const cursor = toPixels(point, width, height);
  const radius = Math.max(8, (stroke.width * Math.min(width, height)) / 2);
  let previous: BoardPoint | undefined;
  for (const point of stroke.points) {
    const end = toPixels(point, width, height);
    const start = previous ?? end;
    if (distanceToSegment(cursor, start, end) <= radius) return true;
    previous = end;
  }
  return false;
}

export const localBoardBudget = {
  pointsPerStroke: 500,
  bytesPerStroke: 16 * 1024,
  strokes: 64,
  points: 4_000,
  bytes: 128 * 1024,
  bitmapPixels: 4_194_304,
  bitmapSide: 4_096,
  precision: 10_000,
  simplifyTolerance: 0.001,
} as const;

export function pointOnContent(
  clientX: number,
  clientY: number,
  { left, top, width, height }: Pick<DOMRectReadOnly, 'left' | 'top' | 'width' | 'height'>,
): BoardPoint | null {
  if (
    ![clientX, clientY, left, top, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0
  )
    return null;
  const x = (clientX - left) / width;
  const y = (clientY - top) / height;
  return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
}

export function quantizePoint({ x, y }: BoardPoint): BoardPoint {
  const scale = localBoardBudget.precision;
  return { x: Math.round(x * scale) / scale, y: Math.round(y * scale) / scale };
}

export function toPixels({ x, y }: BoardPoint, width: number, height: number): BoardPoint {
  return { x: x * width, y: y * height };
}

export function bitmapSize(width: number, height: number, dpr: number) {
  if (![width, height, dpr].every(Number.isFinite) || width <= 0 || height <= 0 || dpr <= 0)
    return { width: 0, height: 0 };
  const scale = Math.min(
    dpr,
    localBoardBudget.bitmapSide / Math.max(width, height),
    Math.sqrt(localBoardBudget.bitmapPixels / (width * height)),
  );
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

function distanceToSegment(point: BoardPoint, start: BoardPoint, end: BoardPoint) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared
    ? Math.min(
        1,
        Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared),
      )
    : 0;
  return Math.hypot(point.x - start.x - fraction * dx, point.y - start.y - fraction * dy);
}

// Iterative Ramer–Douglas–Peucker. The input is already bounded by the stroke budget.
export function simplifyStroke(points: readonly BoardPoint[]) {
  if (points.length <= 2) return [...points];
  const keep = new Set([0, points.length - 1]);
  const ranges: Array<[number, number]> = [[0, points.length - 1]];
  while (ranges.length) {
    const [start, end] = ranges.pop()!;
    let split: number = start;
    let farthest: number = localBoardBudget.simplifyTolerance;
    for (let index = start + 1; index < end; index++) {
      const distance = distanceToSegment(points[index]!, points[start]!, points[end]!);
      if (distance > farthest) {
        farthest = distance;
        split = index;
      }
    }
    if (split !== start) {
      keep.add(split);
      ranges.push([start, split], [split, end]);
    }
  }
  return points.filter((_, index) => keep.has(index));
}
