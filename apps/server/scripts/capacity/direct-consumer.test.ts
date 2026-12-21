import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { createDirectCapacityConsumer, directConsumer } from './direct-consumer.js';
import { CapacityRequestError, Deliveries } from './client.js';
import { Measurements } from './measure.js';
import { MessageIntegrity } from './message-integrity.js';
import { io } from 'socket.io-client';
import type { DirectMessage } from '@colearnia/contracts';

const scope = {
  workspaceId: '000000000000000000000001',
  conversationId: '000000000000000000000002',
};
const message = (seq: number): DirectMessage => ({
  ...scope,
  id: seq.toString(16).padStart(24, '0'),
  senderId: '000000000000000000000003',
  clientMessageId: randomUUID(),
  text: 'Synthetic capacity test',
  createdAt: new Date().toISOString(),
  commitSeq: seq,
});
const ack = (subscriptionId: string, through = 0) => ({
  requestId: randomUUID(),
  data: { ...scope, subscriptionId, through },
});
const page = (through: number, messages: DirectMessage[], nextAfter: number | null = null) => ({
  requestId: randomUUID(),
  data: { mode: 'catch-up', through, messages, nextAfter },
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture() {
  const id = randomUUID(),
    abort = new AbortController();
  let onMessage!: (raw: unknown) => void,
    onInvalid!: (raw: unknown) => void,
    onDisconnect!: () => void;
  const port = {
    listen: (m: typeof onMessage, i: typeof onInvalid, d: typeof onDisconnect) => {
      onMessage = m;
      onInvalid = i;
      onDisconnect = d;
      return unlisten;
    },
    subscribe: vi.fn<(signal: AbortSignal) => Promise<unknown>>(async () => ack(id)),
    history: vi.fn<(after: number, through: number, signal: AbortSignal) => Promise<unknown>>(
      async (_after, through) => page(through, []),
    ),
    unsubscribe: vi.fn<(id: string) => void>(),
  };
  const unlisten = vi.fn(),
    deliver = vi.fn<(message: DirectMessage, source: 'live' | 'catch-up') => boolean>(() => true);
  const consumer = createDirectCapacityConsumer({ scope, port, signal: abort.signal, deliver });
  return {
    id,
    abort,
    port,
    consumer,
    deliver,
    unlisten,
    event: (lease: string, row: DirectMessage) =>
      onMessage({ subscriptionId: lease, message: row }),
    invalid: (lease: string, reason = 'RESYNC_REQUIRED') =>
      onInvalid({ subscriptionId: lease, reason }),
    disconnect: () => onDisconnect(),
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('uses the real HTTP adapter with the UI page size and includes catch-up in delivery latency', async () => {
  const row = message(1),
    socket = io('http://127.0.0.1:1', { autoConnect: false });
  vi.spyOn(socket, 'emitWithAck').mockResolvedValue(ack(randomUUID(), 1));
  const fetcher = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify(page(1, [row]))));
  const measurements = new Measurements(),
    deliveries = new Deliveries(measurements);
  const done = deliveries.expect(row.clientMessageId, 'directDelivery', [1], performance.now());
  const consumer = directConsumer({
    origin: 'http://127.0.0.1:1',
    socket,
    scope,
    actor: {
      id: row.senderId,
      email: 'synthetic@example.test',
      password: 'synthetic',
      cookie: 'synthetic',
      csrfToken: 'synthetic',
    },
    actorIndex: 1,
    deliveries,
    integrity: new MessageIntegrity(),
    signal: new AbortController().signal,
  });
  try {
    await consumer.reconcile();
    await done;
    const url = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      mode: 'catch-up',
      after: '0',
      through: '1',
      limit: '30',
    });
    expect(consumer.getSnapshot()).toEqual({ phase: 'live', checkpoint: 1 });
    expect(consumer.stats.recoveredDeliveries).toBe(1);
    expect(measurements.summary().directDelivery?.outcomes.ok).toBe(1);
  } finally {
    consumer.stop();
    socket.disconnect();
    deliveries.close();
  }
});

it('fences early events behind ACK, catches up fixed pages, then advances a continuous checkpoint', async () => {
  const f = fixture(),
    pending = deferred<unknown>(),
    row3 = message(3);
  f.port.subscribe.mockReturnValueOnce(pending.promise);
  f.port.history
    .mockResolvedValueOnce(page(2, [message(1)], 1))
    .mockResolvedValueOnce(page(2, [message(2)]));
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.subscribe).toHaveBeenCalledTimes(1));
  f.event(f.id, row3);
  expect(f.deliver).not.toHaveBeenCalled();
  pending.resolve(ack(f.id, 2));
  await task;
  expect(f.port.history.mock.calls.map((args) => args.slice(0, 2))).toEqual([
    [0, 2],
    [1, 2],
  ]);
  expect(f.deliver.mock.calls.map((args) => args[1])).toEqual(['catch-up', 'catch-up', 'live']);
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'live', checkpoint: 3 });
  f.consumer.stop();
});

it('resubscribes after RESYNC_REQUIRED and recovers missing messages from the checkpoint', async () => {
  const f = fixture(),
    next = randomUUID();
  await f.consumer.reconcile();
  f.event(f.id, message(1));
  f.port.subscribe.mockResolvedValueOnce(ack(next, 3));
  f.port.history.mockResolvedValueOnce(page(3, [message(2), message(3)]));
  f.invalid(f.id);
  await vi.waitFor(() =>
    expect(f.consumer.getSnapshot()).toEqual({ phase: 'live', checkpoint: 3 }),
  );
  expect(f.port.history.mock.calls[0]?.slice(0, 2)).toEqual([1, 3]);
  expect(f.consumer.stats).toMatchObject({
    resyncNotices: 1,
    recoveredDeliveries: 2,
    recoveryFailures: 0,
  });
  const before = f.deliver.mock.calls.length;
  f.event(f.id, message(4)); // Retired lease.
  f.invalid(f.id, 'ACCESS_REVOKED');
  expect(f.deliver).toHaveBeenCalledTimes(before);
  expect(f.consumer.getSnapshot().phase).toBe('live');
  f.consumer.stop();
});

it('revoke received before subscribe ACK blocks history and cannot be revived by retry', async () => {
  const f = fixture(),
    pending = deferred<unknown>();
  f.port.subscribe.mockReturnValueOnce(pending.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.subscribe).toHaveBeenCalled());
  f.invalid(f.id, 'ACCESS_REVOKED');
  pending.resolve(ack(f.id, 1));
  await task;
  await f.consumer.reconcile();
  expect(f.consumer.getSnapshot().phase).toBe('revoked');
  expect(f.port.history).not.toHaveBeenCalled();
  expect(f.deliver).not.toHaveBeenCalled();
  expect(f.port.subscribe).toHaveBeenCalledTimes(1);
  f.consumer.stop();
});

it('ignores a history page resolving after revoke and cleans up a late subscribe ACK after stop', async () => {
  const f = fixture(),
    pending = deferred<unknown>();
  f.port.subscribe.mockResolvedValueOnce(ack(f.id, 1));
  f.port.history.mockReturnValueOnce(pending.promise);
  const task = f.consumer.reconcile();
  await vi.waitFor(() => expect(f.port.history).toHaveBeenCalled());
  f.invalid(f.id, 'ACCESS_REVOKED');
  pending.resolve(page(1, [message(1)]));
  await task;
  expect(f.deliver).not.toHaveBeenCalled();
  expect(f.consumer.getSnapshot().phase).toBe('revoked');
  f.consumer.stop();

  const g = fixture(),
    late = deferred<unknown>();
  g.port.subscribe.mockReturnValueOnce(late.promise);
  const old = g.consumer.reconcile();
  await vi.waitFor(() => expect(g.port.subscribe).toHaveBeenCalled());
  g.consumer.stop();
  late.resolve(ack(g.id, 1));
  await old;
  expect(g.port.unsubscribe).toHaveBeenCalledWith(g.id);
  expect(g.port.history).not.toHaveBeenCalled();
  expect(g.unlisten).toHaveBeenCalledTimes(1);
});

it.each(['scope', 'through', 'cursor', 'order'])(
  'rejects an invalid catch-up %s without delivering its rows',
  async (kind) => {
    const f = fixture(),
      a = message(1),
      b = message(2);
    f.port.subscribe.mockResolvedValueOnce(ack(f.id, 2));
    if (kind === 'scope') a.conversationId = '000000000000000000000009';
    f.port.history.mockResolvedValueOnce(
      page(
        kind === 'through' ? 3 : 2,
        kind === 'order' ? [b, a] : [a, b],
        kind === 'cursor' ? 0 : null,
      ),
    );
    await f.consumer.reconcile();
    expect(f.consumer.getSnapshot().phase).toBe('blocked');
    expect(f.consumer.stats.recoveryFailures).toBe(1);
    expect(f.deliver).not.toHaveBeenCalled();
    f.consumer.stop();
  },
);

it('bounds SERVER_BUSY retries, instead of hiding load with an infinite retry loop', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.port.subscribe.mockRejectedValue(new CapacityRequestError('SERVER_BUSY'));
  const task = f.consumer.reconcile();
  await vi.advanceTimersByTimeAsync(1000);
  await task;
  expect(f.port.subscribe).toHaveBeenCalledTimes(4);
  expect(f.consumer.getSnapshot().phase).toBe('blocked');
  expect(f.consumer.stats.lastError).toBe('SERVER_BUSY');
  f.consumer.stop();
});

it('bounds repeated resync notices during ACK and does not accumulate listeners', async () => {
  const f = fixture();
  f.port.subscribe.mockImplementation(async () => {
    const lease = randomUUID();
    f.invalid(lease);
    return ack(lease);
  });
  await f.consumer.reconcile();
  expect(f.port.subscribe).toHaveBeenCalledTimes(4);
  expect(f.consumer.stats.lastError).toBe('DM_RECOVERY_BOUND');
  f.consumer.stop();
  f.consumer.stop();
  expect(f.unlisten).toHaveBeenCalledTimes(1);
});

it('cancellation and disconnect stop reads and never create another subscription', async () => {
  const f = fixture();
  await f.consumer.reconcile();
  f.abort.abort();
  f.invalid(f.id);
  await f.consumer.reconcile();
  expect(f.port.subscribe).toHaveBeenCalledTimes(1);
  expect(f.consumer.getSnapshot().phase).toBe('stopped');

  const g = fixture();
  await g.consumer.reconcile();
  g.disconnect();
  await g.consumer.reconcile();
  expect(g.consumer.stats.lastError).toBe('DM_DISCONNECTED');
  expect(g.port.subscribe).toHaveBeenCalledTimes(1);
  g.consumer.stop();
});

it.each([
  { name: 'first sequence', pages: [page(2, [message(2)])], checkpoint: 0 },
  { name: 'middle sequence', pages: [page(3, [message(1), message(3)])], checkpoint: 0 },
  {
    name: 'page boundary',
    pages: [page(3, [message(1)], 1), page(3, [message(3)])],
    checkpoint: 1,
  },
  { name: 'through sequence', pages: [page(2, [message(1)])], checkpoint: 0 },
])('never jumps checkpoint over a missing $name', async ({ pages, checkpoint }) => {
  const f = fixture();
  f.port.subscribe.mockResolvedValueOnce(ack(f.id, pages[0]!.data.through));
  for (const result of pages) f.port.history.mockResolvedValueOnce(result);
  await f.consumer.reconcile();
  expect(f.consumer.getSnapshot()).toEqual({ phase: 'blocked', checkpoint });
  expect(f.consumer.stats.recoveryFailures).toBe(1);
  expect(f.port.unsubscribe).toHaveBeenCalledWith(f.id);
  expect(f.deliver.mock.calls.map(([row]) => row.commitSeq)).toEqual(checkpoint ? [1] : []);
  f.consumer.stop();
});
