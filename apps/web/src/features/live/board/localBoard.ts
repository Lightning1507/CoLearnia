import type { BoardPoint } from '@colearnia/contracts';
import {
  bitmapSize,
  localBoardBudget,
  pointOnContent,
  quantizePoint,
  simplifyStroke,
  toPixels,
} from './boardGeometry';

type Brush = { color: string; width: number; points: BoardPoint[] };
type Stroke = Brush & { id: string };
type RemoteDrawing = {
  brush(): Pick<Brush, 'color' | 'width'>;
  commit(stroke: Brush): void;
  preview(stroke: Brush): void;
  erase?(point: BoardPoint, width: number, height: number): boolean;
};
type Draft = { pointerId: number; stroke: Stroke; bytes: number };

export function attachLocalBoard(
  canvas: HTMLCanvasElement,
  report: (state: 'ready' | 'full' | 'error') => void,
  remote?: RemoteDrawing,
) {
  const context = canvas.getContext('2d');
  if (!context) {
    report('error');
    return;
  }
  const view = canvas.ownerDocument.defaultView!;
  const strokes: Stroke[] = [];
  let projected: readonly Brush[] = [];
  let committedPaths = new WeakMap<Brush, Path2D>();
  let preview: Brush | undefined;
  let draft: Draft | undefined;
  let frame: number | undefined;
  let totalPoints = 0;
  let totalBytes = 0;
  let cssWidth = 0;
  let cssHeight = 0;
  let enabled = false;
  let dprQuery: MediaQueryList;
  let dpr = view.devicePixelRatio;

  const paint = () => {
    frame = undefined;
    if (!canvas.width || !canvas.height || !cssWidth || !cssHeight) return;
    context.setTransform(canvas.width / cssWidth, 0, 0, canvas.height / cssHeight, 0, 0);
    context.clearRect(0, 0, cssWidth, cssHeight);
    context.lineCap = 'round';
    context.lineJoin = 'round';
    const render = ({ color, width, points }: Brush) => {
      if (!points.length) return;
      const first = toPixels(points[0]!, cssWidth, cssHeight);
      context.lineWidth = width * Math.min(cssWidth, cssHeight);
      context.beginPath();
      if (points.length === 1) {
        context.fillStyle = color;
        context.arc(first.x, first.y, context.lineWidth / 2, 0, Math.PI * 2);
        context.fill();
        return;
      }
      context.strokeStyle = color;
      context.moveTo(first.x, first.y);
      for (let index = 1; index < points.length; index++) {
        const next = toPixels(points[index]!, cssWidth, cssHeight);
        context.lineTo(next.x, next.y);
      }
      context.stroke();
    };
    for (const stroke of remote ? projected : strokes) {
      if (!remote || stroke.points.length < 2 || !view.Path2D) {
        render(stroke);
        continue;
      }
      let path = committedPaths.get(stroke);
      if (!path) {
        path = new view.Path2D();
        const first = toPixels(stroke.points[0]!, cssWidth, cssHeight);
        path.moveTo(first.x, first.y);
        for (const point of stroke.points.slice(1)) {
          const next = toPixels(point, cssWidth, cssHeight);
          path.lineTo(next.x, next.y);
        }
        committedPaths.set(stroke, path);
      }
      context.lineWidth = stroke.width * Math.min(cssWidth, cssHeight);
      context.strokeStyle = stroke.color;
      context.stroke(path);
    }
    if (preview) render(preview);
    if (draft) render(draft.stroke);
  };
  const schedule = () => {
    frame ??= view.requestAnimationFrame(paint);
  };
  function finish(commit: boolean) {
    if (!draft) return;
    const { pointerId, stroke } = draft;
    draft = undefined;
    if (commit) {
      stroke.points = simplifyStroke(stroke.points);
      if (remote) {
        const { id: _id, ...brush } = stroke;
        void _id;
        remote.commit(brush);
      } else {
        totalPoints += stroke.points.length;
        // Local stroke JSON is ASCII. Its string length equals its encoded byte length.
        totalBytes += JSON.stringify(stroke).length;
        strokes.push(stroke);
      }
    }
    if (canvas.hasPointerCapture(pointerId)) canvas.releasePointerCapture(pointerId);
    schedule();
  }
  const resize = () => {
    const { width, height } = canvas.getBoundingClientRect();
    if (width !== cssWidth || height !== cssHeight) committedPaths = new WeakMap();
    cssWidth = width;
    cssHeight = height;
    if (!cssWidth || !cssHeight) finish(false);
    const size = bitmapSize(cssWidth, cssHeight, view.devicePixelRatio);
    if (canvas.width !== size.width) canvas.width = size.width;
    if (canvas.height !== size.height) canvas.height = size.height;
    schedule();
  };
  const watchDpr = () => {
    dprQuery?.removeEventListener('change', watchDpr);
    dpr = view.devicePixelRatio;
    dprQuery = view.matchMedia(`(resolution: ${dpr}dppx)`);
    dprQuery.addEventListener('change', watchDpr);
    resize();
  };
  const readPoint = (event: PointerEvent) => {
    const point = pointOnContent(event.clientX, event.clientY, canvas.getBoundingClientRect());
    return point && quantizePoint(point);
  };
  const pointerDown = (event: PointerEvent) => {
    if (!enabled || draft || event.button !== 0 || !event.isPrimary) return;
    const point = readPoint(event);
    if (!point) return;
    if (remote?.erase?.(point, cssWidth, cssHeight)) {
      event.preventDefault();
      return;
    }
    const stroke = {
      id: view.crypto.randomUUID(),
      color: '#ff4655',
      width: 0.008,
      ...remote?.brush(),
      points: [point],
    };
    const bytes = JSON.stringify(stroke).length;
    if (
      strokes.length >= localBoardBudget.strokes ||
      totalPoints >= localBoardBudget.points ||
      totalBytes + bytes > localBoardBudget.bytes
    ) {
      report('full');
      return;
    }
    try {
      canvas.setPointerCapture(event.pointerId);
    } catch {
      return;
    }
    draft = { pointerId: event.pointerId, stroke, bytes };
    event.preventDefault();
    schedule();
  };
  const pointerMove = (event: PointerEvent) => {
    if (draft?.pointerId !== event.pointerId) return;
    const point = readPoint(event);
    if (!point) {
      // End this segment on exit so a later re-entry cannot connect across a letterbox.
      finish(true);
      return;
    }
    const { points } = draft.stroke;
    const last = points.at(-1)!;
    if (point.x === last.x && point.y === last.y) return;
    const bytes = draft.bytes + 1 + JSON.stringify(point).length;
    if (
      points.length >= localBoardBudget.pointsPerStroke ||
      bytes > localBoardBudget.bytesPerStroke ||
      totalPoints + points.length >= localBoardBudget.points ||
      totalBytes + bytes > localBoardBudget.bytes
    ) {
      finish(true);
      return;
    }
    points.push(point);
    draft.bytes = bytes;
    remote?.preview({ color: draft.stroke.color, width: draft.stroke.width, points });
    schedule();
  };
  const pointerUp = (event: PointerEvent) => {
    if (draft?.pointerId !== event.pointerId) return;
    pointerMove(event);
    finish(true);
  };
  const cancel = (event: PointerEvent) => {
    if (draft?.pointerId === event.pointerId) finish(false);
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  view.addEventListener('resize', resize);
  watchDpr();
  // Chromium can change DPR without dispatching a resolution or CSS size event.
  const checkDpr = view.setInterval(() => {
    if (view.devicePixelRatio !== dpr) watchDpr();
  }, 250);
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', cancel);
  canvas.addEventListener('lostpointercapture', cancel);

  return {
    project(strokes: readonly Brush[], transient?: Brush) {
      projected = strokes;
      preview = transient;
      schedule();
    },
    enable(next: boolean, preserveDraft = false) {
      enabled = next;
      if (!next && !preserveDraft) finish(false);
    },
    clear() {
      finish(false);
      strokes.length = totalPoints = totalBytes = 0;
      report('ready');
      schedule();
    },
    dispose() {
      finish(false);
      if (frame !== undefined) view.cancelAnimationFrame(frame);
      observer.disconnect();
      view.removeEventListener('resize', resize);
      view.clearInterval(checkDpr);
      dprQuery.removeEventListener('change', watchDpr);
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointercancel', cancel);
      canvas.removeEventListener('lostpointercapture', cancel);
      strokes.length = 0;
      canvas.width = 0;
      canvas.height = 0;
    },
  };
}
