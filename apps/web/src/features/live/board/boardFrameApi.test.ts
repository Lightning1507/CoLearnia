import { afterEach, expect, it, vi } from 'vitest';
import { authApi } from '../../auth/session';
import { describeBoardFreezeFailure } from './boardFrameFailure';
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
  vi.restoreAllMocks();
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
  await expect(
    api.download('a'.repeat(24), request, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'HTTP_ERROR', status });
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
  ).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 });
  await vi.advanceTimersByTimeAsync(750);
  await rejected;
  expect(fetch).toHaveBeenCalledTimes(3);
});

it.each([
  [{ fileId: 'invalid', limits: {} }, 'INVALID_FILE_ID'],
  [{ fileId: 'a'.repeat(24), limits: {} }, 'INVALID_FRAME_LIMITS'],
])('identifies invalid HTTP 200 prepare payloads', async (data, code) => {
  vi.spyOn(authApi, 'csrf').mockResolvedValue('test-csrf');
  const requestId = crypto.randomUUID();
  const fetch = vi.fn().mockResolvedValue(Response.json({ data, requestId }));
  vi.stubGlobal('fetch', fetch);
  const now = new Date().toISOString();
  await expect(
    api.prepare(
      {
        ...request,
        intent: {
          context: request.payload.board,
          owner: {
            participantId: '2'.repeat(24),
            callGeneration: 1,
            audienceEpoch: 1,
            policyRevision: 1,
          },
          intentId: crypto.randomUUID(),
          operationId: crypto.randomUUID(),
          state: 'RESERVED',
          createdAt: now,
          expiresAt: now,
        },
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code, status: 200, requestId });
});

it('preserves the upload response code and safe request ID without exposing the server message', async () => {
  vi.spyOn(authApi, 'csrf').mockResolvedValue('test-csrf');
  const requestId = crypto.randomUUID();
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      Response.json(
        {
          error: { code: 'CONFLICT', message: 'private server detail' },
          requestId,
        },
        { status: 409 },
      ),
    ),
  );
  const result = await api
    .upload(
      'a'.repeat(24),
      request,
      new Blob(['png'], { type: 'image/png' }),
      new AbortController().signal,
    )
    .catch((error) => error);
  expect(describeBoardFreezeFailure('upload', result)).toBe(
    `Tải ảnh lên thất bại [CONFLICT · HTTP 409 · ${requestId}].`,
  );
});

it('recognizes a CSRF failure before issuing the upload request', async () => {
  vi.spyOn(authApi, 'csrf').mockRejectedValue(new DOMException('private detail', 'TimeoutError'));
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  await expect(
    api.upload('a'.repeat(24), request, new Blob(['png']), new AbortController().signal),
  ).rejects.toMatchObject({ code: 'CSRF_TIMEOUT' });
  expect(fetch).not.toHaveBeenCalled();
});
