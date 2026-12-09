import { attachmentBytes } from '@colearnia/contracts';
import type { MainBoardStroke } from '@colearnia/contracts';
import { localBoardBudget } from './boardGeometry';
import { BoardFrameCaptureError } from './captureBoardFrame';

// Composite at intrinsic source dimensions: independent of CSS letterbox/DPR.
// Only committed, currently visible strokes are supplied by the stage adapter.
export async function captureBoardImage({
  source,
  width,
  height,
  strokes,
  signal,
  isCurrent,
}: {
  source: HTMLVideoElement | HTMLImageElement;
  width: number;
  height: number;
  strokes: readonly Pick<MainBoardStroke, 'color' | 'width' | 'points'>[];
  signal: AbortSignal;
  isCurrent(): boolean;
}): Promise<Blob> {
  const check = () => {
    signal.throwIfAborted();
    if (!isCurrent()) throw new BoardFrameCaptureError('SOURCE_CHANGED');
    if (source instanceof HTMLVideoElement) {
      const stream = source.srcObject;
      const track = stream instanceof MediaStream ? stream.getVideoTracks()[0] : undefined;
      if (
        !track ||
        track.readyState !== 'live' ||
        track.muted ||
        source.ended ||
        source.readyState < source.HAVE_CURRENT_DATA ||
        source.videoWidth !== width ||
        source.videoHeight !== height
      )
        throw new BoardFrameCaptureError('VIDEO_NOT_READY');
    } else if (
      !source.complete ||
      source.naturalWidth !== width ||
      source.naturalHeight !== height
    ) {
      throw new BoardFrameCaptureError('VIDEO_NOT_READY');
    }
  };
  check();
  if (
    ![width, height].every((value) => Number.isSafeInteger(value) && value > 0) ||
    Math.max(width, height) > localBoardBudget.bitmapSide ||
    width * height > localBoardBudget.bitmapPixels
  )
    throw new BoardFrameCaptureError('FRAME_TOO_LARGE');
  const canvas = source.ownerDocument.createElement('canvas');
  try {
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new BoardFrameCaptureError('ENCODE_FAILED');
    context.drawImage(source, 0, 0, width, height);
    context.lineCap = 'round';
    context.lineJoin = 'round';
    for (const stroke of strokes) {
      const first = stroke.points[0];
      if (!first) continue;
      context.lineWidth = stroke.width * Math.min(width, height);
      context.beginPath();
      if (stroke.points.length === 1) {
        context.fillStyle = stroke.color;
        context.arc(first.x * width, first.y * height, context.lineWidth / 2, 0, 2 * Math.PI);
        context.fill();
      } else {
        context.strokeStyle = stroke.color;
        context.moveTo(first.x * width, first.y * height);
        for (const point of stroke.points.slice(1))
          context.lineTo(point.x * width, point.y * height);
        context.stroke();
      }
    }
    const blob = await new Promise<Blob>((resolve, reject) => {
      let done = false;
      const finish = (value: Blob | Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (value instanceof Error) reject(value);
        else resolve(value);
      };
      const abort = () => finish(new BoardFrameCaptureError('CAPTURE_CANCELLED'));
      const timer = setTimeout(() => finish(new BoardFrameCaptureError('ENCODE_FAILED')), 5000);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      try {
        canvas.toBlob(
          (value) => finish(value ?? new BoardFrameCaptureError('ENCODE_FAILED')),
          'image/png',
        );
      } catch {
        finish(new BoardFrameCaptureError('ENCODE_FAILED'));
      }
    });
    check();
    if (!blob.size || blob.type !== 'image/png') throw new BoardFrameCaptureError('ENCODE_FAILED');
    if (blob.size > attachmentBytes) throw new BoardFrameCaptureError('FRAME_TOO_LARGE');
    return blob;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
