import {
  apiErrorSchema,
  attachmentBytes,
  attachmentUploadStatusSchema,
} from '@colearnia/contracts';

export class AttachmentApiError extends Error {
  constructor(
    readonly code: string,
    message = code,
  ) {
    super(message);
  }
}

export function attachmentUploadId() {
  const timestamp = Date.now().toString(16).padStart(12, '0');
  return `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${crypto.randomUUID().slice(15)}`;
}

function receipt(status: number, body: unknown) {
  if (status >= 200 && status < 300 && body && typeof body === 'object' && 'data' in body)
    return attachmentUploadStatusSchema.parse(body.data);
  const parsed = apiErrorSchema.safeParse(body);
  if (parsed.success)
    throw new AttachmentApiError(parsed.data.error.code, parsed.data.error.message);
  if (status === 413) throw new AttachmentApiError('PAYLOAD_TOO_LARGE');
  throw new AttachmentApiError('DEPENDENCY_UNAVAILABLE');
}

export function createTextAttachmentApi(
  base: string,
  channelId: string,
  csrfToken: string,
  headers?: Record<string, string>,
  directScope?: { workspaceId: string; conversationId: string },
) {
  const scopePath = directScope
    ? `${base}/workspaces/${encodeURIComponent(directScope.workspaceId)}/direct-conversations/${encodeURIComponent(directScope.conversationId)}`
    : `${base}/channels/${encodeURIComponent(channelId)}`;
  const uploads = scopePath + '/uploads';
  const url = (id: string) => `${uploads}/${id}`;
  let downloading = false;
  return {
    async download(id: string, signal: AbortSignal) {
      if (downloading) throw new AttachmentApiError('SERVER_BUSY');
      downloading = true;
      try {
        const response = await fetch(scopePath + '/files/' + encodeURIComponent(id) + '/content', {
          credentials: 'include',
          cache: 'no-store',
          signal,
          ...(headers && { headers }),
        });
        const length = Number(response.headers.get('Content-Length'));
        if (
          !response.ok ||
          !Number.isSafeInteger(length) ||
          length < 1 ||
          length > attachmentBytes
        ) {
          await response.body?.cancel();
          throw new AttachmentApiError('DEPENDENCY_UNAVAILABLE');
        }
        const blob = await response.blob();
        if (blob.size !== length) throw new AttachmentApiError('DEPENDENCY_UNAVAILABLE');
        return blob;
      } finally {
        downloading = false;
      }
    },
    async available(signal: AbortSignal) {
      // Readiness is capability only; each DIRECT request still checks both memberships.
      const response = await fetch(
        directScope
          ? new URL('/health/uploads', new URL(base, window.location.href)).href
          : uploads,
        {
          credentials: 'include',
          cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        },
      );
      const body: unknown = response.ok ? await response.json() : null;
      return Boolean(
        body &&
        typeof body === 'object' &&
        'data' in body &&
        body.data &&
        typeof body.data === 'object' &&
        'ready' in body.data &&
        body.data.ready === true,
      );
    },
    async check(id: string, signal: AbortSignal) {
      const response = await fetch(url(id), {
        ...(headers && { headers }),
        credentials: 'include',
        cache: 'no-store',
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      const body: unknown = await response.json().catch(() => null);
      return receipt(response.status, body);
    },
    async upload(id: string, file: File, signal: AbortSignal, progress: (percent: number) => void) {
      const hash = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      const sha = Array.from(new Uint8Array(hash), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      signal.throwIfAborted();
      const data = new FormData();
      data.append('file', file);
      return new Promise<ReturnType<typeof receipt>>((resolve, reject) => {
        const request = new XMLHttpRequest();
        const abort = () => request.abort();
        request.open('PUT', url(id));
        request.withCredentials = true;
        request.timeout = 120_000;
        for (const [name, value] of Object.entries(headers ?? {}))
          request.setRequestHeader(name, value);
        request.setRequestHeader('X-CSRF-Token', csrfToken);
        request.setRequestHeader('X-Upload-Bytes', String(file.size));
        request.setRequestHeader('X-Upload-Sha256', sha);
        request.responseType = 'json';
        request.upload.onprogress = (event) => {
          if (event.lengthComputable) progress(Math.round((event.loaded * 100) / event.total));
        };
        request.onload = () => {
          try {
            resolve(receipt(request.status, request.response));
          } catch (error) {
            reject(error);
          }
        };
        request.onerror = request.ontimeout = () =>
          reject(new AttachmentApiError('DEPENDENCY_UNAVAILABLE'));
        request.onabort = () => reject(signal.reason);
        request.onloadend = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        try {
          request.send(data);
        } catch (error) {
          signal.removeEventListener('abort', abort);
          reject(error);
        }
      });
    },
  };
}
