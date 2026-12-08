export type BoardFrameCaptureLimits = {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  maxWidth: number;
  maxHeight: number;
  maxPixels: number;
  maxBytes: number;
  encodeTimeoutMs: number;
};

type CaptureErrorCode =
  | 'INVALID_CAPTURE_LIMITS'
  | 'CAPTURE_BUSY'
  | 'CAPTURE_CANCELLED'
  | 'VIDEO_NOT_READY'
  | 'SOURCE_CHANGED'
  | 'FRAME_TOO_LARGE'
  | 'ENCODE_FAILED';

export class BoardFrameCaptureError extends Error {
  constructor(readonly code: CaptureErrorCode) {
    super(code);
    this.name = 'BoardFrameCaptureError';
  }
}

const active = new WeakSet<HTMLVideoElement>();
function fail(code: CaptureErrorCode): never {
  throw new BoardFrameCaptureError(code);
}

// Local capture only. The caller supplies the current stage stream, a fence for
// intent/context/source/access changes, and the reviewed M2 format/budget.
// This does not grant upload/commit permission or change media ownership.
export async function captureBoardFrame({
  video,
  stream,
  isCurrent,
  signal,
  limits,
}: {
  video: HTMLVideoElement;
  stream: MediaStream;
  isCurrent: () => boolean;
  signal: AbortSignal;
  limits: BoardFrameCaptureLimits;
}): Promise<{ blob: Blob; width: number; height: number }> {
  const { mimeType, maxWidth, maxHeight, maxPixels, maxBytes, encodeTimeoutMs } = limits;
  if (
    !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType) ||
    ![maxWidth, maxHeight, maxPixels, maxBytes, encodeTimeoutMs].every(
      (value) => Number.isSafeInteger(value) && value > 0,
    ) ||
    encodeTimeoutMs > 2_147_483_647
  )
    fail('INVALID_CAPTURE_LIMITS');
  if (signal.aborted) fail('CAPTURE_CANCELLED');
  if (active.has(video)) fail('CAPTURE_BUSY');
  active.add(video);
  let canvas: HTMLCanvasElement | undefined;
  try {
    const track = stream.getVideoTracks()[0];
    const width = video.videoWidth;
    const height = video.videoHeight;
    const check = () => {
      if (signal.aborted) fail('CAPTURE_CANCELLED');
      if (!isCurrent() || video.srcObject !== stream || stream.getVideoTracks()[0] !== track)
        fail('SOURCE_CHANGED');
      if (
        !track ||
        track.readyState !== 'live' ||
        track.muted ||
        video.ended ||
        video.readyState < video.HAVE_CURRENT_DATA ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0
      )
        fail('VIDEO_NOT_READY');
      if (video.videoWidth !== width || video.videoHeight !== height) fail('SOURCE_CHANGED');
    };
    check();
    if (width > maxWidth || height > maxHeight || width > maxPixels / height)
      fail('FRAME_TOO_LARGE');

    canvas = video.ownerDocument.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) fail('ENCODE_FAILED');
    // Intrinsic dimensions capture the decoded source, without CSS letterbox,
    // overlay ink, labels or toolbar. Black source pixels are valid content.
    context.drawImage(video, 0, 0, width, height);
    const bitmap = canvas;
    const blob = await new Promise<Blob>((resolve, reject) => {
      let settled = false;
      const finish = (result: Blob | BoardFrameCaptureError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (result instanceof BoardFrameCaptureError) reject(result);
        else resolve(result);
      };
      const cancel = () => finish(new BoardFrameCaptureError('CAPTURE_CANCELLED'));
      const timer = setTimeout(
        () => finish(new BoardFrameCaptureError('ENCODE_FAILED')),
        encodeTimeoutMs,
      );
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) {
        cancel();
        return;
      }
      try {
        bitmap.toBlob(
          (result) => finish(result ?? new BoardFrameCaptureError('ENCODE_FAILED')),
          mimeType,
        );
      } catch {
        finish(new BoardFrameCaptureError('ENCODE_FAILED'));
      }
    });
    check();
    if (blob.size === 0 || blob.type !== mimeType) fail('ENCODE_FAILED');
    if (blob.size > maxBytes) fail('FRAME_TOO_LARGE');
    return { blob, width, height };
  } catch (error) {
    if (error instanceof BoardFrameCaptureError) throw error;
    // Do not surface browser exceptions containing private media details.
    throw new BoardFrameCaptureError('ENCODE_FAILED');
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    active.delete(video);
  }
}
