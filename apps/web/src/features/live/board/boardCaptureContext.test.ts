import { expect, it } from 'vitest';
import { createBoardCaptureBridge } from './boardCaptureContext';
import type { BoardCapture } from './boardCaptureContext';

it('fences late capture completions and ignores stale unregister callbacks', async () => {
  const bridge = createBoardCaptureBridge();
  const signal = new AbortController().signal;
  await expect(bridge.capture(signal)).rejects.toThrow('VIDEO_NOT_READY');
  let release!: (capture: BoardCapture) => void;
  const unregister = bridge.register(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = bridge.capture(signal);
  const result = { isCurrent: () => true } as BoardCapture;
  bridge.register(async () => result);
  unregister();
  release(result);
  await expect(pending).rejects.toThrow('SOURCE_CHANGED');
  expect((await bridge.capture(signal)).isCurrent()).toBe(true);
});
