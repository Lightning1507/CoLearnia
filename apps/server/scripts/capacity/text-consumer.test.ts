import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { io } from 'socket.io-client';
import type { TextHistoryMessage, TextMessageHistoryQuery } from '@colearnia/contracts';
import {
  createTextCapacityConsumer,
  textConsumer,
  textSubscriptionCommands,
} from './text-consumer.js';
import { CapacityRequestError, Deliveries } from './client.js';
import { Measurements } from './measure.js';
import { MessageIntegrity } from './message-integrity.js';

const scope = {
  channelId: '000000000000000000000001',
  conversationId: '000000000000000000000002',
  rootMessageId: null,
};
const row = (seq: number): TextHistoryMessage => ({
  ...scope,
  id: seq.toString(16).padStart(24, '0'),
  senderId: '000000000000000000000003',
  clientMessageId: randomUUID(),
  text: 'Synthetic TEXT',
  createdAt: new Date().toISOString(),
  commitSeq: seq,
  replyCount: 0,
});
const ack = (id: string, through = 'opaque.H') => ({
  requestId: randomUUID(),
  data: { scope, subscriptionId: id, syncToken: 'opaque.token', throughCheckpoint: through },
});
const page = (
  mode: 'snapshot' | 'catch-up' = 'snapshot',
  items: TextHistoryMessage[] = [],
  through = 'opaque.H',
  nextCursor: string | null = null,
) => ({
  requestId: randomUUID(),
  data: { mode, scope, items, throughCheckpoint: through, nextCursor },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { resolve, promise };
}
function fixture() {
  const id = randomUUID(),
    abort = new AbortController();
  let message!: (raw: unknown) => void, invalid!: (raw: unknown) => void, disconnect!: () => void;
  const unlisten = vi.fn();
  const port = {
    listen(m: typeof message, i: typeof invalid, d: typeof disconnect) {
      message = m;
      invalid = i;
      disconnect = d;
      return unlisten;
    },
    subscribe: vi.fn<(after: string | undefined, signal: AbortSignal) => Promise<unknown>>(
      async () => ack(id),
    ),
    history: vi.fn<(query: TextMessageHistoryQuery, signal: AbortSignal) => Promise<unknown>>(
      async (q) => page(q.mode === 'catch-up' ? 'catch-up' : 'snapshot'),
    ),
    unsubscribe: vi.fn<(id: string) => void>(),
  };
  const deliver = vi.fn<
    (message: TextHistoryMessage, source: 'live' | 'snapshot' | 'catch-up') => boolean
  >(() => true);
  const consumer = createTextCapacityConsumer({ scope, signal: abort.signal, port, deliver });
  return {
    id,
    abort,
    port,
    deliver,
    consumer,
    unlisten,
    event: (lease: string, item = row(1)) => message({ subscriptionId: lease, message: item }),
    invalid: (lease: string, reason = 'RESYNC_REQUIRED') =>
      invalid({ subscriptionId: lease, reason }),
    disconnect: () => disconnect(),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('takes a snapshot then drains catch-up with fixed opaque L/H, allowing shared-counter gaps and empty pages', async () => {
  const f = fixture(),
    next = randomUUID();
  await f.consumer.reconcile();
  f.event(f.id, row(13));
  expect(f.consumer.getSnapshot().checkpoint).toBe('opaque.H');
  f.port.subscribe.mockResolvedValueOnce(ack(next, 'opaque.new'));
  f.port.history
    .mockResolvedValueOnce(page('catch-up', [row(3), row(7)], 'opaque.new', 'cursor.1'))
    .mockResolvedValueOnce(page('catch-up', [], 'opaque.new'));
  f.invalid(f.id);
  await vi.waitFor(() =>
    expect(f.consumer.getSnapshot()).toEqual({ phase: 'live', checkpoint: 'opaque.new' }),
  );
  expect(f.port.subscribe.mock.calls[1]?.[0]).toBe('opaque.H');
  expect(f.port.history.mock.calls.slice(1).map(([q]) => q)).toEqual([
    {
      mode: 'catch-up',
      afterCheckpoint: 'opaque.H',
      throughCheckpoint: 'opaque.new',
      syncToken: 'opaque.token',
      limit: 30,
    },
    {
      mode: 'catch-up',
      afterCheckpoint: 'opaque.H',
      throughCheckpoint: 'opaque.new',
      syncToken: 'opaque.token',
      limit: 30,
      cursor: 'cursor.1',
    },
  ]);
  expect(f.consumer.stats).toMatchObject({
    resyncNotices: 1,
    catchupPages: 2,
    catchupRows: 2,
    recoveryFailures: 0,
  });
  const n = f.deliver.mock.calls.length;
  f.event(f.id);
  f.invalid(f.id, 'ACCESS_REVOKED');
  expect(f.deliver).toHaveBeenCalledTimes(n);
  expect(f.consumer.getSnapshot().phase).toBe('live');
  f.consumer.stop();
});

it('buffers events before ACK and history; only promotes H after all pages complete', async () => {
  const f = fixture(),
    pending = deferred<unknown>(),
    history = deferred<unknown>();
  f.port.subscribe.mockReturnValueOnce(pending.promise);
  f.port.history.mockReturnValueOnce(history.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.subscribe).toHaveBeenCalled());
  f.event(f.id, row(9));
  pending.resolve(ack(f.id));
  await vi.waitFor(() => expect(f.port.history).toHaveBeenCalled());
  expect(f.consumer.getSnapshot().checkpoint).toBeUndefined();
  expect(f.deliver).not.toHaveBeenCalled();
  history.resolve(page());
  await task;
  expect(f.deliver.mock.calls[0]?.[1]).toBe('live');
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'live', checkpoint: 'opaque.H' });
  f.consumer.stop();
});

it('revoke before ACK wins over buffered messages and blocks all later reads/retry', async () => {
  const f = fixture(),
    pending = deferred<unknown>();
  f.port.subscribe.mockReturnValueOnce(pending.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.subscribe).toHaveBeenCalled());
  f.event(f.id);
  f.invalid(f.id, 'ACCESS_REVOKED');
  pending.resolve(ack(f.id));
  await task;
  await f.consumer.reconcile();
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'revoked', checkpoint: undefined });
  expect(f.port.history).not.toHaveBeenCalled();
  expect(f.deliver).not.toHaveBeenCalled();
  expect(f.port.subscribe).toHaveBeenCalledTimes(1);
  f.consumer.stop();
});

it('discards late history after revoke and returns a late ACK lease after stop', async () => {
  const f = fixture(),
    history = deferred<unknown>();
  f.port.history.mockReturnValueOnce(history.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.history).toHaveBeenCalled());
  f.invalid(f.id, 'ACCESS_REVOKED');
  history.resolve(page('snapshot', [row(1)]));
  await task;
  expect(f.deliver).not.toHaveBeenCalled();
  expect(f.consumer.getSnapshot().checkpoint).toBeUndefined();
  f.consumer.stop();
  const g = fixture(),
    pending = deferred<unknown>();
  g.port.subscribe.mockReturnValueOnce(pending.promise);
  const old = g.consumer.reconcile();
  await vi.waitFor(() => expect(g.port.subscribe).toHaveBeenCalled());
  g.consumer.stop();
  pending.resolve(ack(g.id));
  await old;
  expect(g.port.unsubscribe).toHaveBeenCalledWith(g.id);
  expect(g.port.history).not.toHaveBeenCalled();
});

it.each(['scope', 'through', 'mode', 'order', 'cursor'])(
  'rejects a malformed %s page without promoting the prior checkpoint',
  async (kind) => {
    const f = fixture(),
      next = randomUUID();
    await f.consumer.reconcile();
    f.port.subscribe.mockResolvedValueOnce(ack(next, 'opaque.new'));
    const data = page(
      'catch-up',
      [row(4), row(8)],
      'opaque.new',
      kind === 'cursor' ? 'repeat' : null,
    );
    if (kind === 'scope') data.data.scope = { ...scope, channelId: '000000000000000000000009' };
    if (kind === 'through') data.data.throughCheckpoint = 'wrong.H';
    if (kind === 'mode') data.data.mode = 'snapshot';
    if (kind === 'order') data.data.items.reverse();
    f.port.history.mockResolvedValue(data);
    await f.consumer.reconcile();
    expect(f.consumer.getSnapshot()).toEqual({ phase: 'blocked', checkpoint: 'opaque.H' });
    expect(f.consumer.stats.recoveryFailures).toBe(1);
    f.consumer.stop();
  },
);

it('bounds repeated early resync and SERVER_BUSY retry', async () => {
  const f = fixture();
  f.port.subscribe.mockImplementation(async () => {
    const id = randomUUID();
    f.invalid(id);
    return ack(id);
  });
  await f.consumer.reconcile();
  expect(f.port.subscribe).toHaveBeenCalledTimes(4);
  expect(f.consumer.stats.lastError).toBe('TEXT_RECOVERY_BOUND');
  f.consumer.stop();
  vi.useFakeTimers();
  const g = fixture();
  g.port.subscribe.mockRejectedValue(new CapacityRequestError('SERVER_BUSY'));
  const task = g.consumer.reconcile();
  await vi.advanceTimersByTimeAsync(1000);
  await task;
  expect(g.port.subscribe).toHaveBeenCalledTimes(4);
  expect(g.consumer.stats.lastError).toBe('SERVER_BUSY');
  g.consumer.stop();
});

it('bounds pre-ACK buffering and handles disconnect/cancellation without reopening', async () => {
  const f = fixture(),
    pending = deferred<unknown>();
  f.port.subscribe.mockReturnValueOnce(pending.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.subscribe).toHaveBeenCalled());
  for (let i = 0; i < 129; i++) f.event(f.id);
  pending.resolve(ack(f.id));
  await task;
  expect(f.consumer.stats.lastError).toBe('TEXT_BUFFER_BOUND');
  f.consumer.stop();
  const g = fixture();
  await g.consumer.reconcile();
  g.disconnect();
  await g.consumer.reconcile();
  expect(g.consumer.stats.lastError).toBe('TEXT_DISCONNECTED');
  expect(g.port.subscribe).toHaveBeenCalledTimes(1);
  g.consumer.stop();
  const h = fixture();
  await h.consumer.reconcile();
  h.abort.abort();
  await h.consumer.reconcile();
  expect(h.consumer.getSnapshot().phase).toBe('stopped');
  expect(h.unlisten).toHaveBeenCalledTimes(1);
});

it('serializes subscribe/unsubscribe wire ACKs across root/thread and cancels queued work before send', async () => {
  const socket = io('http://127.0.0.1:1', { autoConnect: false }),
    pending = deferred<unknown>();
  const emit = vi
    .spyOn(socket, 'emitWithAck')
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue(ack(randomUUID()));
  const send = textSubscriptionCommands(socket),
    abort = new AbortController();
  const first = send('conversation.subscribe', {}),
    second = send('conversation.subscribe', {}, abort.signal);
  const rejected = expect(second).rejects.toThrow();
  await vi.waitFor(() => expect(emit).toHaveBeenCalledTimes(1));
  abort.abort();
  pending.resolve(ack(randomUUID()));
  await first;
  await rejected;
  expect(emit).toHaveBeenCalledTimes(1);
  socket.disconnect();
});

it('uses canonical HTTP queries and delivery dedupe without resetting latency or hiding duplicate live packets', async () => {
  const item = row(8),
    socket = io('http://127.0.0.1:1', { autoConnect: false });
  socket.connected = true;
  const lease = randomUUID(),
    lease2 = randomUUID();
  vi.spyOn(socket, 'emitWithAck')
    .mockResolvedValueOnce(ack(lease))
    .mockResolvedValueOnce({ requestId: randomUUID(), data: null })
    .mockResolvedValueOnce(ack(lease2, 'opaque.new'));
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(JSON.stringify(page())))
    .mockResolvedValueOnce(new Response(JSON.stringify(page('catch-up', [item], 'opaque.new'))));
  const measurements = new Measurements(),
    deliveries = new Deliveries(measurements);
  const done = deliveries.expect(
    item.clientMessageId,
    'textDelivery',
    [1],
    performance.now() - 100,
  );
  const consumer = textConsumer({
    origin: 'http://127.0.0.1:1',
    socket,
    scope,
    actor: {
      id: item.senderId,
      email: 'synthetic@example.test',
      password: 'synthetic',
      cookie: 'synthetic',
      csrfToken: 'synthetic',
    },
    actorIndex: 1,
    deliveries,
    integrity: new MessageIntegrity(),
    signal: new AbortController().signal,
    subscriptionCommand: textSubscriptionCommands(socket),
  });
  try {
    await consumer.reconcile();
    await consumer.reconcile();
    await done;
    const url = new URL(String(fetcher.mock.calls[1]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      mode: 'catch-up',
      afterCheckpoint: 'opaque.H',
      throughCheckpoint: 'opaque.new',
      syncToken: 'opaque.token',
      limit: '30',
    });
    expect(consumer.stats.recoveredDeliveries).toBe(1);
    for (const listener of socket.listeners('message.created'))
      listener({ subscriptionId: lease2, message: item });
    for (const listener of socket.listeners('message.created'))
      listener({ subscriptionId: lease2, message: item });
    expect(measurements.summary().textDelivery?.outcomes.ok).toBe(1);
    expect(measurements.summary().textDelivery?.latencySloMs.p95).toBeGreaterThanOrEqual(100);
    expect(deliveries.duplicateEvents).toBe(1);
  } finally {
    consumer.stop();
    socket.connected = false;
    socket.disconnect();
    deliveries.close();
  }
});

it('keeps the prior checkpoint when a later catch-up page fails', async () => {
  const f = fixture();
  await f.consumer.reconcile();
  f.port.subscribe.mockResolvedValueOnce(ack(randomUUID(), 'opaque.next'));
  f.port.history
    .mockResolvedValueOnce(page('catch-up', [row(3)], 'opaque.next', 'cursor.next'))
    .mockRejectedValueOnce(new CapacityRequestError('CONFLICT'));
  await f.consumer.reconcile();
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'blocked', checkpoint: 'opaque.H' });
  expect(f.consumer.stats.lastError).toBe('CONFLICT');
  expect(f.deliver.mock.calls.map(([m]) => m.commitSeq)).toEqual([3]);
  f.consumer.stop();
});

it('rejects a wrong-scope live event on the current lease', async () => {
  const f = fixture();
  await f.consumer.reconcile();
  f.event(f.id, { ...row(3), channelId: '000000000000000000000009' });
  expect(f.consumer.stats.protocolErrors).toBe(1);
  expect(f.consumer.getSnapshot().phase).toBe('revoked');
  expect(f.deliver).not.toHaveBeenCalled();
  f.consumer.stop();
});

it('allows one new-lease copy of an old observed row but still flags its second live copy', async () => {
  const metrics = new Measurements(),
    deliveries = new Deliveries(metrics),
    id = randomUUID();
  const done = deliveries.expect(id, 'textDelivery', [1], performance.now());
  deliveries.receive(id, 1, true);
  await done;
  expect(deliveries.reconcile(id, 1, true, true)).toBe(false);
  deliveries.receive(id, 1, true);
  expect(deliveries.duplicateEvents).toBe(0);
  deliveries.receive(id, 1, true);
  expect(deliveries.duplicateEvents).toBe(1);
  expect(metrics.summary().textDelivery?.attempts).toBe(1);
  deliveries.close();
});

it('retries SERVER_BUSY history only a bounded number of times and keeps failures visible', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.port.history.mockRejectedValue(new CapacityRequestError('SERVER_BUSY'));
  const task = f.consumer.reconcile();
  await vi.advanceTimersByTimeAsync(1000);
  await task;
  expect(f.port.history).toHaveBeenCalledTimes(4);
  expect(f.consumer.stats).toMatchObject({
    serverBusyRetries: 3,
    recoveryFailures: 1,
    lastError: 'SERVER_BUSY',
  });
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'blocked', checkpoint: undefined });
  f.consumer.stop();
});

it('records a round deadline even if a late HTTP adapter resolves instead of rejecting', async () => {
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const f = fixture();
  f.port.history.mockImplementationOnce(async () => {
    deadline.abort();
    return page();
  });
  await f.consumer.reconcile();
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'blocked', checkpoint: undefined });
  expect(f.consumer.stats.recoveryFailures).toBe(1);
  expect(f.deliver).not.toHaveBeenCalled();
  f.consumer.stop();
});
