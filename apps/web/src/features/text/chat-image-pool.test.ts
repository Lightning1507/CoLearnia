import { afterEach, expect, it, vi } from 'vitest';
import { acquireChatImage } from './chat-image-pool';
afterEach(() => vi.restoreAllMocks());
it('shares duplicate reads, serializes other images, and releases only the last reference', async () => {
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:image');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  let finish!: () => void;
  const download = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return new Blob(['x'], { type: 'image/png' });
  });
  const api = { download };
  const a = acquireChatImage(api, 'one', 1),
    duplicate = acquireChatImage(api, 'one', 1),
    b = acquireChatImage(api, 'two', 1);
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
  finish();
  await a.result;
  expect(await duplicate.result).toBe('blob:image');
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(2));
  a.release();
  expect(revoke).not.toHaveBeenCalled();
  duplicate.release();
  expect(revoke).toHaveBeenCalledTimes(1);
  finish();
  await b.result;
  b.release();
  expect(create).toHaveBeenCalledTimes(2);
  expect(revoke).toHaveBeenCalledTimes(2);
});
it('does not revive an aborted image and frees its queue for the next read', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  let finish!: () => void;
  const api = {
    download: vi.fn(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return new Blob(['x'], { type: 'image/png' });
    }),
  };
  const held = acquireChatImage(api, 'old', 1);
  const rejected = expect(held.result).rejects.toBeDefined();
  await vi.waitFor(() => expect(api.download).toHaveBeenCalledOnce());
  held.release();
  finish();
  await rejected;
  expect(create).not.toHaveBeenCalled();
});
it('rejects invalid MIME or byte receipts before creating a URL', async () => {
  const create = vi.spyOn(URL, 'createObjectURL');
  for (const [type, size] of [
    ['text/html', 1],
    ['image/png', 2],
  ] as const) {
    const held = acquireChatImage({ download: async () => new Blob(['x'], { type }) }, 'bad', size);
    await expect(held.result).rejects.toThrow('INVALID_IMAGE');
    held.release();
  }
  expect(create).not.toHaveBeenCalled();
});
