// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureBoardFrame } from './captureBoardFrame';
import type { BoardFrameCaptureLimits } from './captureBoardFrame';

const limits: BoardFrameCaptureLimits = {
  mimeType: 'image/png',
  maxWidth: 1920,
  maxHeight: 1080,
  maxPixels: 1920 * 1080,
  maxBytes: 100,
  encodeTimeoutMs: 1000,
};

function fixture() {
  const video = document.createElement('video');
  Object.defineProperties(video, {
    videoWidth: { value: 1280, configurable: true },
    videoHeight: { value: 720, configurable: true },
    readyState: { value: video.HAVE_CURRENT_DATA, configurable: true },
  });
  const stop = vi.fn();
  const track = { readyState: 'live', muted: false, stop };
  const getVideoTracks = vi.fn(() => [track]);
  // jsdom has no MediaStream or decoded video; this fixture tests the capture
  // boundary and races only, not real pixels, WebRTC, audio or FRAME storage.
  const stream = { getVideoTracks } as unknown as MediaStream;
  video.srcObject = stream;
  const cancellation = new AbortController();
  const current = { value: true };
  const args = {
    video,
    stream,
    isCurrent: () => current.value,
    signal: cancellation.signal,
    limits: { ...limits },
  };
  return { args, video, track, stop, current, cancellation, getVideoTracks };
}

describe('decoded board frame capture boundary (SCRUM-136)', () => {
  let encoded: BlobCallback;
  const drawImage = vi.fn();
  const canvas = () =>
    vi.mocked(HTMLCanvasElement.prototype.getContext).mock.contexts.at(-1) as HTMLCanvasElement;
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
      encoded = callback;
    });
  });
  afterEach(() => vi.useRealTimers());

  it('captures only intrinsic pixels and releases the bitmap without touching tracks', async () => {
    const s = fixture();
    s.video.style.width = '400px';
    s.video.style.height = '400px';
    const capture = captureBoardFrame(s.args);
    expect([canvas().width, canvas().height]).toEqual([1280, 720]);
    expect(drawImage).toHaveBeenCalledWith(s.video, 0, 0, 1280, 720);
    const blob = new Blob(['black pixels are valid'], { type: 'image/png' });
    encoded(blob);
    expect(await capture).toEqual({ blob, width: 1280, height: 720 });
    expect([canvas().width, canvas().height]).toEqual([0, 0]);
    expect(s.stop).not.toHaveBeenCalled();
    expect(s.video.srcObject).toBe(s.args.stream);
  });

  it.each(['source', 'stream', 'track', 'dimensions', 'ended'] as const)(
    'discards encoding completion after a %s change',
    async (change) => {
      const s = fixture();
      const capture = captureBoardFrame(s.args);
      if (change === 'source') s.current.value = false;
      if (change === 'stream') s.video.srcObject = null;
      if (change === 'track') s.getVideoTracks.mockReturnValue([{ ...s.track }]);
      if (change === 'dimensions') Object.defineProperty(s.video, 'videoWidth', { value: 640 });
      if (change === 'ended') s.track.readyState = 'ended';
      encoded(new Blob(['frame'], { type: 'image/png' }));
      await expect(capture).rejects.toMatchObject({
        code: change === 'ended' ? 'VIDEO_NOT_READY' : 'SOURCE_CHANGED',
      });
      expect(canvas().width).toBe(0);
      expect(s.stop).not.toHaveBeenCalled();
    },
  );

  it.each(['not decoded', 'muted', 'zero dimensions', 'no track', 'stale'])(
    'rejects %s before allocating a canvas',
    async (state) => {
      const s = fixture();
      if (state === 'not decoded')
        Object.defineProperty(s.video, 'readyState', { value: s.video.HAVE_METADATA });
      if (state === 'muted') s.track.muted = true;
      if (state === 'zero dimensions') Object.defineProperty(s.video, 'videoWidth', { value: 0 });
      if (state === 'no track') s.getVideoTracks.mockReturnValue([]);
      if (state === 'stale') s.current.value = false;
      await expect(captureBoardFrame(s.args)).rejects.toMatchObject({
        code: state === 'stale' ? 'SOURCE_CHANGED' : 'VIDEO_NOT_READY',
      });
      expect(HTMLCanvasElement.prototype.getContext).not.toHaveBeenCalled();
    },
  );

  it('scales a 2560 × 1600 share to the staging limits without cropping', async () => {
    const s = fixture();
    Object.defineProperties(s.video, { videoWidth: { value: 2560 }, videoHeight: { value: 1600 } });
    const capture = captureBoardFrame(s.args);
    expect(drawImage).toHaveBeenLastCalledWith(s.video, 0, 0, 1728, 1080);
    const blob = new Blob(['frame'], { type: 'image/png' });
    encoded(blob);
    await expect(capture).resolves.toEqual({ blob, width: 1728, height: 1080 });
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('fits a narrower pixel limit while maintaining the aspect ratio', async () => {
    const s = fixture();
    s.args.limits.maxPixels = 640 * 360;
    const capture = captureBoardFrame(s.args);
    expect(drawImage).toHaveBeenLastCalledWith(s.video, 0, 0, 640, 360);
    encoded(new Blob(['frame'], { type: 'image/png' }));
    await expect(capture).resolves.toMatchObject({ width: 640, height: 360 });
  });

  it.each([null, new Blob([]), new Blob(['fallback'], { type: 'image/jpeg' })])(
    'rejects failed, empty or unexpected MIME encoding',
    async (blob) => {
      const s = fixture();
      const capture = captureBoardFrame(s.args);
      encoded(blob);
      await expect(capture).rejects.toMatchObject({ code: 'ENCODE_FAILED' });
      expect(canvas().width).toBe(0);
    },
  );

  it('re-encodes the same sampled pixels once at a smaller size', async () => {
    vi.useFakeTimers();
    const s = fixture();
    const capture = captureBoardFrame(s.args);
    const first = canvas();
    encoded(new Blob(['x'.repeat(400)], { type: 'image/png' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(drawImage).toHaveBeenLastCalledWith(first, 0, 0, 576, 324);
    expect([first.width, first.height]).toEqual([0, 0]);
    const blob = new Blob(['frame'], { type: 'image/png' });
    encoded(blob);
    await expect(capture).resolves.toEqual({ blob, width: 576, height: 324 });
  });

  it('rejects when both encodes exceed the byte limit', async () => {
    vi.useFakeTimers();
    const capture = captureBoardFrame(fixture().args);
    const oversize = new Blob(['x'.repeat(limits.maxBytes + 1)], { type: 'image/png' });
    encoded(oversize);
    await vi.advanceTimersByTimeAsync(0);
    encoded(oversize);
    await expect(capture).rejects.toMatchObject({ code: 'FRAME_TOO_LARGE' });
  });

  it('shares one deadline across both encodes', async () => {
    vi.useFakeTimers();
    const capture = captureBoardFrame(fixture().args);
    const rejection = expect(capture).rejects.toMatchObject({ code: 'ENCODE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(900);
    encoded(new Blob(['x'.repeat(limits.maxBytes + 1)], { type: 'image/png' }));
    await vi.advanceTimersByTimeAsync(100);
    await rejection;
    expect(HTMLCanvasElement.prototype.toBlob).toHaveBeenCalledTimes(2);
  });

  it('bounds a missing encoder callback, ignores late completion and permits retry', async () => {
    vi.useFakeTimers();
    const s = fixture();
    const capture = captureBoardFrame(s.args);
    const late = encoded;
    const rejection = expect(capture).rejects.toMatchObject({ code: 'ENCODE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(limits.encodeTimeoutMs);
    await rejection;
    expect(canvas().width).toBe(0);
    const retry = captureBoardFrame(s.args);
    late(new Blob(['old'], { type: 'image/png' }));
    expect(canvas().width).toBe(1280);
    encoded(new Blob(['new'], { type: 'image/png' }));
    expect((await retry).blob.size).toBe(3);
  });

  it('cancels encoding, removes listeners, and prevents parallel captures on one video', async () => {
    const s = fixture();
    const remove = vi.spyOn(s.args.signal, 'removeEventListener');
    const capture = captureBoardFrame(s.args);
    await expect(captureBoardFrame(s.args)).rejects.toMatchObject({ code: 'CAPTURE_BUSY' });
    s.cancellation.abort();
    await expect(capture).rejects.toMatchObject({ code: 'CAPTURE_CANCELLED' });
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(canvas().width).toBe(0);
    expect(s.stop).not.toHaveBeenCalled();
    await expect(captureBoardFrame(s.args)).rejects.toMatchObject({ code: 'CAPTURE_CANCELLED' });
  });

  it('normalizes browser security errors and frees capture admission', async () => {
    const s = fixture();
    drawImage.mockImplementationOnce(() => {
      throw new DOMException('private source details', 'SecurityError');
    });
    await expect(captureBoardFrame(s.args)).rejects.toMatchObject({
      code: 'CAPTURE_SECURITY',
      message: 'CAPTURE_SECURITY',
    });
    expect(canvas().width).toBe(0);
    const retry = captureBoardFrame(s.args);
    encoded(new Blob(['ok'], { type: 'image/png' }));
    await expect(retry).resolves.toMatchObject({ width: 1280 });
  });

  it.each([0, -1, Infinity, NaN, 1.5, 2_147_483_648])(
    'rejects invalid encoding deadlines (%s)',
    async (encodeTimeoutMs) => {
      const s = fixture();
      s.args.limits.encodeTimeoutMs = encodeTimeoutMs;
      await expect(captureBoardFrame(s.args)).rejects.toMatchObject({
        code: 'INVALID_CAPTURE_LIMITS',
      });
    },
  );
});
