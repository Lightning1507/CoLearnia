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
  | 'ENCODE_TIMEOUT'
  | 'CAPTURE_SECURITY'
  | 'ENCODE_FAILED';

export class BoardFrameCaptureError extends Error {
  constructor(readonly code: CaptureErrorCode) {
    super(code);
    this.name = 'BoardFrameCaptureError';
  }
}

const active = new WeakSet<HTMLVideoElement>();
function encodingFailure(error: unknown): CaptureErrorCode {
  return error instanceof DOMException && error.name === 'SecurityError'
    ? 'CAPTURE_SECURITY'
    : 'ENCODE_FAILED';
}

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
    const scale = Math.min(
      1,
      maxWidth / width,
      maxHeight / height,
      Math.sqrt(maxPixels / width / height),
    );
    const deadline = performance.now() + encodeTimeoutMs;
    canvas = video.ownerDocument.createElement('canvas');
    canvas.width = Math.min(maxPixels, Math.max(1, Math.floor(width * scale)));
    canvas.height = Math.min(
      Math.max(1, Math.floor(height * scale)),
      Math.floor(maxPixels / canvas.width),
    );
    const context = canvas.getContext('2d');
    if (!context) fail('ENCODE_FAILED');
    // Draw the decoded source once, without CSS letterbox or board overlays.
    context.drawImage(video, 0, 0, canvas.width, canvas.height);

    async function encode(bitmap: HTMLCanvasElement): Promise<Blob> {
      check();
      const remaining = Math.ceil(deadline - performance.now());
      if (remaining <= 0) fail('ENCODE_TIMEOUT');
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
          () => finish(new BoardFrameCaptureError('ENCODE_TIMEOUT')),
          remaining,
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
        } catch (error) {
          finish(new BoardFrameCaptureError(encodingFailure(error)));
        }
      });
      check();
      if (performance.now() >= deadline) fail('ENCODE_TIMEOUT');
      if (blob.size === 0 || blob.type !== mimeType) fail('ENCODE_FAILED');
      return blob;
    }

    let blob = await encode(canvas);
    if (blob.size > maxBytes) {
      // Retry once using the same sampled image and the remaining time budget.
      const first = canvas;
      const ratio = Math.min(0.8, Math.sqrt(maxBytes / blob.size) * 0.9);
      const retryWidth = Math.max(1, Math.floor(first.width * ratio));
      const retryHeight = Math.max(1, Math.floor(first.height * ratio));
      if (retryWidth === first.width && retryHeight === first.height) fail('FRAME_TOO_LARGE');
      try {
        canvas = video.ownerDocument.createElement('canvas');
        canvas.width = retryWidth;
        canvas.height = retryHeight;
        const smaller = canvas.getContext('2d');
        if (!smaller) fail('ENCODE_FAILED');
        smaller.drawImage(first, 0, 0, retryWidth, retryHeight);
      } finally {
        first.width = 0;
        first.height = 0;
      }
      blob = await encode(canvas);
      if (blob.size > maxBytes) fail('FRAME_TOO_LARGE');
    }
    return { blob, width: canvas.width, height: canvas.height };
  } catch (error) {
    if (error instanceof BoardFrameCaptureError) throw error;
    // Do not surface browser exceptions containing private media details.
    throw new BoardFrameCaptureError(encodingFailure(error));
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    active.delete(video);
  }
}
