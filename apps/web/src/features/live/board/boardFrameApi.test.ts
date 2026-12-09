import { afterEach, expect, it, vi } from 'vitest';
import { createBoardFrameApi } from './boardFrameApi';
import type { FrameRequest } from './boardFrameApi';

const epoch = crypto.randomUUID();
const groupId = crypto.randomUUID();
const request: FrameRequest = {
  requestId: crypto.randomUUID(),
  sessionId: '1'.repeat(24),
  epoch,
  callGeneration: 1,
  audienceEpoch: 1,
  expectedPolicyRevision: 1,
  payload: {
    board: {
      sessionId: '1'.repeat(24),
      epoch,
      boardId: crypto.randomUUID(),
      contextVersion: 1,
      scope: { type: 'GROUP', groupId, mode: 'ACTIVITY' },
      source: {
        scope: { type: 'GROUP', groupId },
        sourceId: crypto.randomUUID(),
        sourceRevision: 1,
        sourceGeneration: 1,
      },
    },
  },
};
const api = createBoardFrameApi('/api/v1', () => 'socket');
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('recovers a busy FRAME read using the same context without retrying a write', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(
      new Response('png', { headers: { 'Content-Type': 'image/png', 'Content-Length': '3' } }),
    );
  vi.stubGlobal('fetch', fetch);
  const result = api.download('a'.repeat(24), request, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(250);
  expect((await result).size).toBe(3);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]).toEqual(fetch.mock.calls[0]);
});

it.each([403, 409])('does not retry FRAME permission/context denial %s', async (status) => {
  const fetch = vi.fn().mockResolvedValue(new Response('', { status }));
  vi.stubGlobal('fetch', fetch);
  await expect(api.download('a'.repeat(24), request, new AbortController().signal)).rejects.toThrow(
    'FRAME_DOWNLOAD_FAILED',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('cancels the retry when help/scope access changes during backoff', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn().mockResolvedValue(new Response('', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const result = api.download('a'.repeat(24), request, controller.signal);
  const rejected = expect(result).rejects.toThrow('Scope changed');
  await vi.advanceTimersByTimeAsync(0);
  controller.abort(new Error('Scope changed'));
  await rejected;
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('bounds repeated FRAME dependency failures', async () => {
  vi.useFakeTimers();
  const fetch = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response('', { status: 503 })));
  vi.stubGlobal('fetch', fetch);
  const rejected = expect(
    api.download('a'.repeat(24), request, new AbortController().signal),
  ).rejects.toThrow('FRAME_DOWNLOAD_FAILED');
  await vi.advanceTimersByTimeAsync(750);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(3);
});
