// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { localBoardBudget } from './boardGeometry';
import { attachLocalBoard } from './localBoard';

function mountBoard() {
  const canvas = document.createElement('canvas');
  const callbacks = new Map<number, FrameRequestCallback>();
  const captured = new Set<number>();
  let nextFrameId = 0;
  const report = vi.fn();
  const draw = {
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    beginPath: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
  };
  const observer = { observe: vi.fn(), disconnect: vi.fn() };
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = observer.observe;
      disconnect = observer.disconnect;
    },
  );
  vi.stubGlobal('matchMedia', () => ({ addEventListener: vi.fn(), removeEventListener: vi.fn() }));
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    callbacks.set(++nextFrameId, callback);
    return nextFrameId;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    callbacks.delete(id);
  });
  vi.spyOn(canvas, 'getContext').mockReturnValue(draw as unknown as CanvasRenderingContext2D);
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 20, 100, 50));
  canvas.setPointerCapture = (id) => {
    captured.add(id);
  };
  canvas.releasePointerCapture = (id) => {
    captured.delete(id);
  };
  canvas.hasPointerCapture = (id) => captured.has(id);
  const board = attachLocalBoard(canvas, report)!;
  const pointer = (
    type: string,
    clientX: number,
    clientY: number,
    pointerId = 1,
    isPrimary = true,
  ) =>
    canvas.dispatchEvent(
      new PointerEvent(type, { clientX, clientY, pointerId, isPrimary, button: 0 }),
    );
  const paint = () => {
    const latest = [...callbacks.values()];
    callbacks.clear();
    for (const callback of latest) callback(performance.now());
  };
  return { board, callbacks, canvas, captured, draw, observer, paint, pointer, report };
}

afterEach(() => vi.unstubAllGlobals());

describe('local board pointer and resource lifecycle', () => {
  it('rejects letterbox and secondary pointers, cancels the active draft and disposes resources', () => {
    const { board, callbacks, canvas, captured, draw, observer, paint, pointer } = mountBoard();
    try {
      board.enable(true);
      pointer('pointerdown', 9, 35);
      pointer('pointerdown', 30, 35, 2, false);
      expect(captured.size).toBe(0);
      pointer('pointerdown', 30, 35);
      pointer('pointermove', 100, 55, 2);
      paint();
      expect(draw.arc).toHaveBeenCalledOnce();
      expect(draw.lineTo).not.toHaveBeenCalled();
      pointer('pointermove', 90, 40);
      pointer('pointercancel', 90, 40);
      paint();
      expect(draw.stroke).not.toHaveBeenCalled();
      expect(captured.size).toBe(0);
      pointer('pointerdown', 30, 35);
      pointer('lostpointercapture', 30, 35);
      expect(captured.size).toBe(0);
      pointer('pointerdown', 30, 35);
      expect(callbacks.size).toBe(1);
    } finally {
      board.dispose();
    }
    expect(captured.size).toBe(0);
    expect(callbacks.size).toBe(0);
    expect(observer.disconnect).toHaveBeenCalledOnce();
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('bounds stroke points and pending frames under rapid input, then drops retained strokes on clear', () => {
    const { board, callbacks, draw, paint, pointer, report } = mountBoard();
    try {
      board.enable(true);
      pointer('pointerdown', 12, 35);
      for (let index = 0; index < localBoardBudget.pointsPerStroke * 3; index++) {
        pointer('pointermove', 12 + (index % 80), 35 + (index % 2) * 10);
      }
      pointer('pointerup', 100, 30);
      expect(callbacks.size).toBe(1);
      paint();
      expect(draw.stroke).toHaveBeenCalledOnce();
      expect(draw.lineTo.mock.calls.length).toBeLessThan(localBoardBudget.pointsPerStroke);
      for (let index = 0; index < localBoardBudget.strokes; index++) {
        pointer('pointerdown', 30, 45);
        pointer('pointerup', 30, 45);
      }
      expect(report).toHaveBeenLastCalledWith('full');
      paint();
      expect(draw.arc).toHaveBeenCalledTimes(localBoardBudget.strokes - 1);
      board.clear();
      paint();
      expect(draw.arc).toHaveBeenCalledTimes(localBoardBudget.strokes - 1);
      expect(report).toHaveBeenLastCalledWith('ready');
    } finally {
      board.dispose();
    }
  });
});
