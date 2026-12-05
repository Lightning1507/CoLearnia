// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { containVideoRect, observeStageVideoContentRect } from './stageVideoContentRect';

afterEach(() => vi.unstubAllGlobals());

it('fits both landscape and portrait sources without rounding away letterbox offsets', () => {
  expect(containVideoRect(400, 400, 1920, 1080)).toEqual({
    x: 0,
    y: 87.5,
    width: 400,
    height: 225,
  });
  expect(containVideoRect(400, 200, 720, 1280)).toEqual({
    x: 143.75,
    y: 0,
    width: 112.5,
    height: 200,
  });
  expect(containVideoRect(0, 400, 1920, 1080)).toBeNull();
  expect(containVideoRect(400, 400, 0, 0)).toBeNull();
});

it('observes letterboxing after metadata, panel resize, and source dimension changes', () => {
  let resize!: (entries: Pick<ResizeObserverEntry, 'contentRect'>[]) => void;
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: typeof resize) {
        resize = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  const video = document.createElement('video');
  let videoWidth = 0;
  let videoHeight = 0;
  let readyState: number = HTMLMediaElement.HAVE_NOTHING;
  Object.defineProperties(video, {
    videoWidth: { get: () => videoWidth },
    videoHeight: { get: () => videoHeight },
    readyState: { get: () => readyState },
  });
  const report = vi.fn();
  const cleanup = observeStageVideoContentRect(video, report);
  const resizeTo = (width: number, height: number) =>
    resize([{ contentRect: DOMRectReadOnly.fromRect({ width, height }) }]);

  expect(observe).toHaveBeenCalledWith(video);
  resizeTo(400, 400);
  expect(report).not.toHaveBeenCalled();
  videoWidth = 1920;
  videoHeight = 1080;
  readyState = HTMLMediaElement.HAVE_METADATA;
  video.dispatchEvent(new Event('loadedmetadata'));
  expect(report).toHaveBeenLastCalledWith({ x: 0, y: 87.5, width: 400, height: 225 });
  resizeTo(320, 400);
  expect(report).toHaveBeenLastCalledWith({ x: 0, y: 110, width: 320, height: 180 });
  resizeTo(320, 400);
  expect(report).toHaveBeenCalledTimes(2);
  videoWidth = 720;
  videoHeight = 1280;
  video.dispatchEvent(new Event('resize'));
  expect(report).toHaveBeenLastCalledWith({ x: 47.5, y: 0, width: 225, height: 400 });
  resizeTo(0, 0);
  expect(report).toHaveBeenLastCalledWith(null);
  resizeTo(320, 400);
  video.dispatchEvent(new Event('emptied'));
  expect(report).toHaveBeenLastCalledWith(null);
  video.dispatchEvent(new Event('loadedmetadata'));
  cleanup();
  expect(report).toHaveBeenLastCalledWith(null);
  expect(disconnect).toHaveBeenCalledOnce();
  video.dispatchEvent(new Event('resize'));
  expect(report).toHaveBeenCalledTimes(8);
});
