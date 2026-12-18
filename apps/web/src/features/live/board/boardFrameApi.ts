import {
  boardFrameConfigSchema,
  boardFrozenFrameSchema,
  commonErrorCodeSchema,
  mainBoardEventSchema,
} from '@colearnia/contracts';
import type {
  BoardFrameRequest,
  BoardFramePrepare,
  BoardFrameCommit,
  BoardFrameResume,
} from '@colearnia/contracts';
import { BoardFrameFailure } from './boardFrameFailure';
import { authApi } from '../../auth/session';

export type FrameRequest = Omit<BoardFrameRequest, 'socketId'>;
export type BoardFrameApi = ReturnType<typeof createBoardFrameApi>;
export function createBoardFrameApi(base: string, socketId: () => string) {
  const url = `${base}/live-sessions/board/frames`;
  async function csrf(signal: AbortSignal) {
    try {
      return await authApi.csrf(signal);
    } catch (error) {
      signal.throwIfAborted();
      throw new BoardFrameFailure(
        error instanceof Error && error.name === 'TimeoutError' ? 'CSRF_TIMEOUT' : 'CSRF_FAILED',
      );
    }
  }

  async function fetchFrame(path: string, options: RequestInit, signal: AbortSignal) {
    try {
      return await fetch(url + path, { ...options, signal });
    } catch (error) {
      throw new BoardFrameFailure(
        error instanceof Error && error.name === 'TimeoutError'
          ? 'REQUEST_TIMEOUT'
          : 'NETWORK_FAILED',
      );
    }
  }

  async function readResponse(response: Response) {
    const body = (await response.json().catch(() => null)) as {
      data?: unknown;
      requestId?: unknown;
      error?: { code?: unknown };
    } | null;
    const requestId =
      typeof body?.requestId === 'string' && /^[a-f0-9-]{36}$/i.test(body.requestId)
        ? body.requestId
        : undefined;
    if (!response.ok) {
      const parsed = commonErrorCodeSchema.safeParse(body?.error?.code);
      throw new BoardFrameFailure(
        parsed.success ? parsed.data : 'HTTP_ERROR',
        response.status,
        requestId,
      );
    }
    if (body?.data === undefined)
      throw new BoardFrameFailure('INVALID_FRAME_RESPONSE', response.status, requestId);
    return { data: body.data, requestId };
  }

  async function send(path: string, body: object, signal: AbortSignal) {
    const csrfToken = await csrf(signal);
    const response = await fetchFrame(
      path,
      {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
        body: JSON.stringify({ ...body, socketId: socketId() }),
      },
      AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
    );
    return readResponse(response);
  }
  async function commitFrame(input: Omit<BoardFrameCommit, 'socketId'>, signal: AbortSignal) {
    const result = await send('/commit', input, signal);
    const event = mainBoardEventSchema.safeParse(result.data);
    if (!event.success)
      throw new BoardFrameFailure('INVALID_FRAME_RESPONSE', 200, result.requestId);
    return event.data;
  }
  return {
    async prepare(input: Omit<BoardFramePrepare, 'socketId'>, signal: AbortSignal) {
      const response = await send('/prepare', input, signal);
      const result = response.data as { fileId?: unknown; limits?: unknown } | null;
      const limits = boardFrameConfigSchema.safeParse(result?.limits);
      if (typeof result?.fileId !== 'string' || !/^[a-f0-9]{24}$/.test(result.fileId))
        throw new BoardFrameFailure('INVALID_FILE_ID', 200, response.requestId);
      if (!limits.success)
        throw new BoardFrameFailure('INVALID_FRAME_LIMITS', 200, response.requestId);
      return { fileId: result.fileId, limits: limits.data };
    },
    async upload(fileId: string, request: FrameRequest, blob: Blob, signal: AbortSignal) {
      const csrfToken = await csrf(signal);
      let hash: ArrayBuffer;
      try {
        hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      } catch {
        throw new BoardFrameFailure('UPLOAD_HASH_FAILED');
      }
      const sha256 = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      signal.throwIfAborted();
      const data = new FormData();
      data.append('file', blob, 'frame.png');
      const response = await fetchFrame(
        `/${encodeURIComponent(fileId)}`,
        {
          method: 'PUT',
          credentials: 'include',
          cache: 'no-store',
          body: data,
          headers: {
            'X-CSRF-Token': csrfToken,
            'X-Upload-Bytes': String(blob.size),
            'X-Upload-Sha256': sha256,
            'X-Board-Context': JSON.stringify({ ...request, socketId: socketId() }),
          },
        },
        AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      );
      const result = await readResponse(response);
      const frame = boardFrozenFrameSchema.safeParse(result.data);
      if (!frame.success)
        throw new BoardFrameFailure('INVALID_FRAME_RESPONSE', 200, result.requestId);
      return frame.data;
    },
    async commit(input: Omit<BoardFrameCommit, 'socketId'>, signal: AbortSignal) {
      // Retry the exact operation after a lost response. Server publication is
      // fenced and idempotent by intent/file/context, not by a new BEGIN.
      try {
        return await commitFrame(input, signal);
      } catch {
        signal.throwIfAborted();
        return await commitFrame(input, signal);
      }
    },
    async resume(input: Omit<BoardFrameResume, 'socketId'>, signal: AbortSignal) {
      try {
        return (await send('/resume', input, signal)).data;
      } catch {
        signal.throwIfAborted();
        return (await send('/resume', input, signal)).data;
      }
    },
    async download(fileId: string, request: FrameRequest, signal: AbortSignal) {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        readSignal.throwIfAborted();
        response = await fetchFrame(
          `/${encodeURIComponent(fileId)}/content`,
          {
            credentials: 'include',
            cache: 'no-store',
            headers: { 'X-Board-Context': JSON.stringify({ ...request, socketId: socketId() }) },
          },
          readSignal,
        );
        // Concurrent groups may temporarily occupy the shared FRAME slots. Retry
        // reads only, within one deadline; denied/stale contexts fail immediately.
        if (response.status !== 503 || attempt >= 2) break;
        await response.body?.cancel();
        await new Promise<void>((resolve, reject) => {
          const abort = () => {
            clearTimeout(timer);
            reject(readSignal.reason);
          };
          const timer = setTimeout(
            () => {
              readSignal.removeEventListener('abort', abort);
              resolve();
            },
            250 * (attempt + 1),
          );
          readSignal.addEventListener('abort', abort, { once: true });
          if (readSignal.aborted) abort();
        });
      }
      if (!response.ok) await readResponse(response);
      const size = Number(response.headers.get('Content-Length'));
      if (
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 10 * 1024 * 1024 ||
        response.headers.get('Content-Type') !== 'image/png'
      ) {
        await response.body?.cancel();
        throw new BoardFrameFailure('INVALID_FRAME_CONTENT', response.status);
      }
      const blob = await response.blob();
      if (blob.size !== size) throw new BoardFrameFailure('INVALID_FRAME_CONTENT', response.status);
      return blob;
    },
  };
}
