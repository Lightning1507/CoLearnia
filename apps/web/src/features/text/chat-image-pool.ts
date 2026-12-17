import { meetingChatImageMimeSchema } from '@colearnia/contracts';
import type { createTextAttachmentApi } from './text-attachment-api';
export type ImageApi = Pick<ReturnType<typeof createTextAttachmentApi>, 'download'>;
type Entry = { refs: number; controller: AbortController; result: Promise<string>; url?: string };
const pools = new WeakMap<
  ImageApi,
  { tail: Promise<unknown>; bytes: number; entries: Map<string, Entry> }
>();

export function acquireChatImage(api: ImageApi, fileId: string, byteSize: number) {
  const pool = pools.get(api) ?? {
    tail: Promise.resolve(),
    bytes: 0,
    entries: new Map<string, Entry>(),
  };
  pools.set(api, pool);
  const key = `${fileId}:${byteSize}`;
  let entry = pool.entries.get(key);
  if (!entry) {
    const controller = new AbortController();
    const fresh: Entry = { refs: 0, controller, result: Promise.resolve('') };
    pool.entries.set(key, fresh);
    fresh.result = pool.tail
      .catch(() => {})
      .then(async () => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        signal.throwIfAborted();
        if (
          !Number.isSafeInteger(byteSize) ||
          byteSize < 1 ||
          byteSize > 10 * 1024 * 1024 ||
          pool.bytes + byteSize > 20 * 1024 * 1024
        )
          throw new Error('IMAGE_BUDGET');
        const blob = await api.download(fileId, signal);
        signal.throwIfAborted();
        if (blob.size !== byteSize || !meetingChatImageMimeSchema.safeParse(blob.type).success)
          throw new Error('INVALID_IMAGE');
        fresh.url = URL.createObjectURL(blob);
        pool.bytes += byteSize;
        return fresh.url;
      });
    pool.tail = fresh.result.catch(() => {});
    entry = fresh;
  }
  entry.refs++;
  const held = entry;
  let released = false;
  return {
    result: held.result,
    release() {
      if (released) return;
      released = true;
      if (--held.refs) return;
      held.controller.abort();
      if (held.url) {
        URL.revokeObjectURL(held.url);
        pool.bytes -= byteSize;
      }
      if (pool.entries.get(key) === held) pool.entries.delete(key);
    },
  };
}
