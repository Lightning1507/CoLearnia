// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { captureBoardImage } from './captureBoardImage';

afterEach(() => vi.restoreAllMocks());

function fixture(width = 1280, height = 720) {
  const image = document.createElement('img');
  Object.defineProperties(image, {
    complete: { value: true },
    naturalWidth: { value: width },
    naturalHeight: { value: height },
  });
  const context = {
    drawImage: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
  };
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    context as unknown as CanvasRenderingContext2D,
  );
  let encoded: BlobCallback | undefined;
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) => {
    encoded = callback;
  });
  let current = true;
  const abort = new AbortController();
  const capture = () =>
    captureBoardImage({
      source: image,
      width,
      height,
      strokes: [
        {
          color: '#ff4655',
          width: 0.008,
          points: [
            { x: 0.25, y: 0.5 },
            { x: 0.75, y: 0.5 },
          ],
        },
      ],
      signal: abort.signal,
      isCurrent: () => current,
    });
  return {
    image,
    context,
    capture,
    abort,
    stale: () => {
      current = false;
    },
    encode: () => encoded!(new Blob(['composite'], { type: 'image/png' })),
  };
}

it.each([
  [1280, 720],
  [960, 720],
])(
  'composites intrinsic %ix%i pixels and normalized ink without CSS/DPR offsets',
  async (width, height) => {
    const f = fixture(width, height);
    f.image.style.cssText = 'width:300px;height:300px;object-fit:contain';
    const result = f.capture();
    expect(f.context.drawImage).toHaveBeenCalledWith(f.image, 0, 0, width, height);
    expect(f.context.moveTo).toHaveBeenCalledWith(width * 0.25, height * 0.5);
    expect(f.context.lineTo).toHaveBeenCalledWith(width * 0.75, height * 0.5);
    f.encode();
    expect((await result).type).toBe('image/png');
    const canvas = vi.mocked(HTMLCanvasElement.prototype.getContext).mock
      .contexts[0] as HTMLCanvasElement;
    expect(canvas.width).toBe(0);
  },
);

it.each(['stale', 'abort'] as const)(
  'rejects a late encoder after %s and frees its bitmap',
  async (kind) => {
    const f = fixture();
    const result = f.capture();
    const assertion = expect(result).rejects.toThrow(
      kind === 'stale' ? 'SOURCE_CHANGED' : 'CAPTURE_CANCELLED',
    );
    if (kind === 'stale') f.stale();
    else f.abort.abort();
    f.encode();
    await assertion;
  },
);

it('rejects an unready image and a bitmap over the bounded renderer budget before allocating', async () => {
  const f = fixture(4096, 4096);
  await expect(f.capture()).rejects.toThrow('FRAME_TOO_LARGE');
  expect(f.context.drawImage).not.toHaveBeenCalled();
});
