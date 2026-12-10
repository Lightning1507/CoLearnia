// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { TextTimeline } from '../text/TextTimeline';
import { createTextMemory } from '../text/text-memory';
import { newTextIntent } from '../text/text-intent';
import { createTextAttachmentApi } from '../text/text-attachment-api';

it('allows DIRECT file-only messages while keeping ordinary TEXT validation unchanged', () => {
  const file = { fileId: 'a'.repeat(24), originalName: 'Bài tập.txt' };
  expect(newTextIntent('', [file], true).payload).toMatchObject({
    text: '',
    attachmentIds: [file.fileId],
  });
  expect(() => newTextIntent('', [file])).toThrow();
});
it('submits a file-only DM and retries the same intent after lost ACK', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const memory = createTextMemory(),
    scope = 'direct-local';
  const staged = {
    fileId: 'a'.repeat(24),
    originalName: 'Bài tập.txt',
    mimeType: 'text/plain' as const,
    byteSize: 3,
    uploadId: crypto.randomUUID(),
    expiresAt: '2099-01-01T00:00:00Z',
    state: 'STAGED' as const,
    dimensions: null,
  };
  memory.update(scope, () => ({
    draft: '',
    outbox: [],
    attachments: [
      { id: staged.uploadId, name: staged.originalName, state: 'staged', progress: 100, staged },
    ],
  }));
  const send = vi
    .fn(async (payload) => ({
      id: 'b'.repeat(24),
      channelId: 'c'.repeat(24),
      conversationId: 'c'.repeat(24),
      rootMessageId: null,
      replyCount: 0,
      senderId: 'd'.repeat(24),
      clientMessageId: payload.clientMessageId,
      text: '',
      attachments: [staged],
      createdAt: '2026-12-08T00:00:00Z',
      commitSeq: 1,
    }))
    .mockRejectedValueOnce(new Error('lost ACK'));
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        createElement(TextTimeline, {
          direct: true,
          scope,
          memory,
          senderId: 'd'.repeat(24),
          displayName: 'Người gửi',
          projection: [],
          port: { history: async () => [], send },
          attachmentApi: {
            available: async () => true,
            upload: vi.fn(),
            check: vi.fn(),
            download: vi.fn(),
          },
        }),
      ),
    );
    const click = async (text: string) =>
      act(async () =>
        [...container.querySelectorAll('button')].find((b) => b.textContent === text)!.click(),
      );
    await click('Gửi tin');
    expect(send).toHaveBeenCalledOnce();
    await click('Thử gửi lại');
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toEqual(send.mock.calls[0]![0]);
    expect(send.mock.calls[0]![0]).toMatchObject({ text: '', attachmentIds: [staged.fileId] });
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
it('downloads DIRECT attachments through its own ACL endpoint', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response('abc', { headers: { 'Content-Length': '3' } }));
  vi.stubGlobal('fetch', fetcher);
  try {
    const api = createTextAttachmentApi('/api/v1', '', 'csrf', undefined, {
      workspaceId: 'a'.repeat(24),
      conversationId: 'b'.repeat(24),
    });
    await api.download('c'.repeat(24), new AbortController().signal);
    expect(fetcher.mock.calls[0]![0]).toBe(
      `/api/v1/workspaces/${'a'.repeat(24)}/direct-conversations/${'b'.repeat(24)}/files/${'c'.repeat(24)}/content`,
    );
  } finally {
    vi.unstubAllGlobals();
  }
});
it('checks DIRECT capability through the authenticated API when proxy blocks health', async () => {
  const path = `/api/v1/workspaces/${'a'.repeat(24)}/direct-conversations/${'b'.repeat(24)}/uploads`;
  const fetcher = vi.fn<typeof fetch>(async (url) =>
    String(url).includes('/health/')
      ? new Response(null, { status: 404 })
      : Response.json({ data: { ready: true } }),
  );
  vi.stubGlobal('fetch', fetcher);
  try {
    const api = createTextAttachmentApi('/api/v1', '', 'csrf', undefined, {
      workspaceId: 'a'.repeat(24),
      conversationId: 'b'.repeat(24),
    });
    expect(await api.available(new AbortController().signal)).toBe(true);
    expect(fetcher.mock.calls[0]![0]).toBe(path);
    expect(fetcher.mock.calls[0]![1]).toMatchObject({ credentials: 'include', cache: 'no-store' });
  } finally {
    vi.unstubAllGlobals();
  }
});
