import { expect, it, vi } from 'vitest';
import { createDirectApi } from './direct-api';
const workspaceId = 'a'.repeat(24),
  conversationId = 'b'.repeat(24),
  recipientId = 'c'.repeat(24);
it('opens the exact recipient with CSRF and rejects a mismatched response scope', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        requestId: crypto.randomUUID(),
        data: { id: conversationId, workspaceId, recipientId },
      }),
    ),
  );
  const api = createDirectApi('csrf-test', '/api/v1', fetcher);
  expect(await api.open(workspaceId, recipientId, new AbortController().signal)).toMatchObject({
    id: conversationId,
    recipientId,
  });
  expect(fetcher).toHaveBeenCalledWith(
    `/api/v1/workspaces/${workspaceId}/direct-conversations`,
    expect.objectContaining({
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'csrf-test' },
      body: JSON.stringify({ recipientId }),
    }),
  );
  fetcher.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        requestId: crypto.randomUUID(),
        data: { id: conversationId, workspaceId: recipientId, recipientId },
      }),
    ),
  );
  await expect(
    api.open(workspaceId, recipientId, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('keeps the same message intent after unknown send outcome and never switches to a channel endpoint', async () => {
  const payload = { clientMessageId: crypto.randomUUID(), text: 'Tin riêng' };
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          requestId: crypto.randomUUID(),
          data: {
            outcome: 'existing',
            message: {
              ...payload,
              workspaceId,
              conversationId,
              id: 'd'.repeat(24),
              senderId: 'e'.repeat(24),
              createdAt: '2026-12-08T00:00:00Z',
              commitSeq: 1,
            },
          },
        }),
      ),
    );
  const api = createDirectApi('csrf', '/api/v1', fetcher),
    signal = new AbortController().signal;
  await expect(api.send({ workspaceId, conversationId }, payload, signal)).rejects.toThrow(
    'lost response',
  );
  await api.send({ workspaceId, conversationId }, payload, signal);
  expect(fetcher.mock.calls[0]![0]).toBe(
    `/api/v1/workspaces/${workspaceId}/direct-conversations/${conversationId}/messages`,
  );
  expect(fetcher.mock.calls[0]![1]!.body).toBe(fetcher.mock.calls[1]![1]!.body);
});
