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
import { authApi } from '../../auth/session';

export type FrameRequest = Omit<BoardFrameRequest, 'socketId'>;
export type BoardFrameApi = ReturnType<typeof createBoardFrameApi>;
export function createBoardFrameApi(base: string, socketId: () => string) {
  const url = `${base}/live-sessions/board/frames`;
  async function send(path: string, body: object, signal: AbortSignal) {
    const csrf = await authApi.csrf(signal);
    const response = await fetch(url + path, {
      method: 'POST',
      credentials: 'include',
      cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: JSON.stringify({ ...body, socketId: socketId() }),
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as {
        error?: { code?: unknown };
      } | null;
      const code = commonErrorCodeSchema.safeParse(failure?.error?.code);
      throw new Error(
        code.success
          ? code.data
          : path === '/prepare' && response.status === 404
            ? 'DEPENDENCY_UNAVAILABLE'
            : 'FRAME_REQUEST_FAILED',
      );
    }
    const result = (await response.json()) as { data: unknown };
    return result.data;
  }
  return {
    async prepare(input: Omit<BoardFramePrepare, 'socketId'>, signal: AbortSignal) {
      const result = (await send('/prepare', input, signal)) as { fileId: string; limits: unknown };
      if (!/^[a-f0-9]{24}$/.test(result.fileId)) throw new Error('INVALID_FRAME_RESPONSE');
      return { fileId: result.fileId, limits: boardFrameConfigSchema.parse(result.limits) };
    },
    async upload(fileId: string, request: FrameRequest, blob: Blob, signal: AbortSignal) {
      const csrf = await authApi.csrf(signal);
      const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
      const sha256 = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      signal.throwIfAborted();
      const data = new FormData();
      data.append('file', blob, 'frame.png');
      const response = await fetch(`${url}/${encodeURIComponent(fileId)}`, {
        method: 'PUT',
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        body: data,
        headers: {
          'X-CSRF-Token': csrf,
          'X-Upload-Bytes': String(blob.size),
          'X-Upload-Sha256': sha256,
          'X-Board-Context': JSON.stringify({ ...request, socketId: socketId() }),
        },
      });
      if (!response.ok) throw new Error('FRAME_UPLOAD_FAILED');
      const result = (await response.json()) as { data: unknown };
      return boardFrozenFrameSchema.parse(result.data);
    },
    async commit(input: Omit<BoardFrameCommit, 'socketId'>, signal: AbortSignal) {
      // Retry the exact operation after a lost response. Server publication is
      // fenced and idempotent by intent/file/context, not by a new BEGIN.
      try {
        return mainBoardEventSchema.parse(await send('/commit', input, signal));
      } catch {
        signal.throwIfAborted();
        return mainBoardEventSchema.parse(await send('/commit', input, signal));
      }
    },
    async resume(input: Omit<BoardFrameResume, 'socketId'>, signal: AbortSignal) {
      try {
        return await send('/resume', input, signal);
      } catch {
        signal.throwIfAborted();
        return send('/resume', input, signal);
      }
    },
    async download(fileId: string, request: FrameRequest, signal: AbortSignal) {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        readSignal.throwIfAborted();
        response = await fetch(`${url}/${encodeURIComponent(fileId)}/content`, {
          credentials: 'include',
          cache: 'no-store',
          signal: readSignal,
          headers: { 'X-Board-Context': JSON.stringify({ ...request, socketId: socketId() }) },
        });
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
      const size = Number(response.headers.get('Content-Length'));
      if (
        !response.ok ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        size > 10 * 1024 * 1024 ||
        response.headers.get('Content-Type') !== 'image/png'
      ) {
        await response.body?.cancel();
        throw new Error('FRAME_DOWNLOAD_FAILED');
      }
      const blob = await response.blob();
      if (blob.size !== size) throw new Error('FRAME_DOWNLOAD_FAILED');
      return blob;
    },
  };
}
