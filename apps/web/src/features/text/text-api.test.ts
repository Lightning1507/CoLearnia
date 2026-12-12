import { expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io-client';
import { createTextApi } from './text-api';

it('uses the reply history path and sends only the bound root', async () => {
  const root = '100000000000000000000099';
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
  const api = createTextApi(
    {} as Socket,
    '100000000000000000000001',
    'csrf',
    '/api/v1',
    fetcher,
    root,
  );
  await api.sync.history(
    '100000000000000000000001',
    { mode: 'history', limit: 30 },
    new AbortController().signal,
  );
  expect(String(fetcher.mock.calls[0]![0])).toContain(`/messages/${root}/replies?`);
  await expect(
    api.send(
      {
        text: 'reply',
        clientMessageId: crypto.randomUUID(),
        rootMessageId: '100000000000000000000098',
      },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it('releases a subscription whose ACK arrives after its consumer has aborted', async () => {
  let receive: ((error: Error | null, packet: unknown) => void) | undefined;
  const emit = vi.fn(
    (event: string, _input: unknown, ack: (error: Error | null, packet: unknown) => void) => {
      if (event === 'conversation.subscribe') receive = ack;
    },
  );
  const socket = { connected: true, emit, timeout: vi.fn() };
  socket.timeout.mockReturnValue(socket);
  const api = createTextApi(socket as unknown as Socket, '100000000000000000000001', 'test-csrf');
  const abort = new AbortController();
  const pending = api.sync.subscribe(
    { channelId: '100000000000000000000001', rootMessageId: null },
    abort.signal,
  );
  const rejected = expect(pending).rejects.toThrow('Scope changed');
  abort.abort(new Error('Scope changed'));
  await rejected;
  receive?.(null, {
    requestId: '10000000-0000-4000-8000-000000000001',
    data: {
      subscriptionId: '10000000-0000-4000-8000-000000000002',
      scope: {
        channelId: '100000000000000000000001',
        conversationId: '100000000000000000000002',
        rootMessageId: null,
      },
      syncToken: 'sync.token',
      throughCheckpoint: 'checkpoint.1',
    },
  });
  expect(emit).toHaveBeenLastCalledWith(
    'conversation.unsubscribe',
    {
      requestId: expect.any(String),
      payload: { subscriptionId: '10000000-0000-4000-8000-000000000002' },
    },
    expect.any(Function),
  );
});

it('preserves authorization denial when an HTTP proxy returns a non-JSON 401', async () => {
  const api = createTextApi(
    {} as Socket,
    '100000000000000000000001',
    'test-csrf',
    '/api/v1',
    async () => new Response('Unauthorized', { status: 401 }),
  );
  await expect(
    api.send(
      { clientMessageId: '10000000-0000-4000-8000-000000000003', text: 'hello' },
      new AbortController().signal,
    ),
  ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
});

it('retries busy read admission without retrying message writes', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 'SERVER_BUSY', message: 'busy' }, requestId: crypto.randomUUID() },
        { status: 503 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ data: {} }));
  const api = createTextApi({} as Socket, '100000000000000000000001', 'csrf', '/api/v1', fetcher);
  await api.sync.history(
    '100000000000000000000001',
    { mode: 'history', limit: 30 },
    new AbortController().signal,
  );
  expect(fetcher).toHaveBeenCalledTimes(2);
  fetcher.mockResolvedValue(
    Response.json(
      { error: { code: 'SERVER_BUSY', message: 'busy' }, requestId: crypto.randomUUID() },
      { status: 503 },
    ),
  );
  await expect(
    api.send({ clientMessageId: crypto.randomUUID(), text: 'write' }, new AbortController().signal),
  ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
  expect(fetcher).toHaveBeenCalledTimes(3);
});

it('cancels a busy read retry when the root consumer unmounts', async () => {
  const abort = new AbortController();
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      Response.json(
        { requestId: crypto.randomUUID(), error: { code: 'SERVER_BUSY', message: 'busy' } },
        { status: 503 },
      ),
    );
  const api = createTextApi({} as Socket, '100000000000000000000001', 'csrf', '/api/v1', fetcher);
  const running = api.sync.history(
    '100000000000000000000001',
    { mode: 'history', limit: 30 },
    abort.signal,
  );
  const denied = expect(running).rejects.toThrow('Root closed');
  await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
  abort.abort(new Error('Root closed'));
  await denied;
  expect(fetcher).toHaveBeenCalledOnce();
});
