import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { TextHistoryMessage, TextMessageHistoryQuery } from '@colearnia/contracts';
import { createTextSynchronizer, type TextSyncPort, type TextSyncState } from './text-sync';

const channelId = '100000000000000000000001';
const scope = { channelId, conversationId: '100000000000000000000002', rootMessageId: null };
const limits = {
  events: 20,
  messages: 200,
  bytes: 100_000,
  pages: 20,
  roundMs: 1000,
};
const disposers: (() => void)[] = [];
afterEach(() => {
  for (const stop of disposers.splice(0)) stop();
  vi.useRealTimers();
});
function message(seq: number): TextHistoryMessage {
  return {
    ...scope,
    id: seq.toString(16).padStart(24, '0'),
    senderId: '100000000000000000000003',
    clientMessageId: randomUUID(),
    text: 'Message ' + seq,
    createdAt: '2026-11-18T00:00:00Z',
    replyCount: 0,
    commitSeq: seq,
  };
}
function fixture(rootMessageId: string | null = null) {
  const targetScope = { ...scope, rootMessageId };
  let onMessage = (_value: unknown) => {};
  let onInvalidation = (_value: unknown) => {};
  let onDisconnect = () => {};
  let onCount = (_value: unknown) => {};
  let id = randomUUID();
  let high = 1;
  const initial = message(1);
  const rows = [rootMessageId ? { ...initial, rootMessageId, replyCount: undefined } : initial];
  const historyQueries: TextMessageHistoryQuery[] = [];
  const unsubscribe = vi.fn();
  const hooks: {
    subscribed?: () => void;
    page?: (query: TextMessageHistoryQuery) => Promise<void> | void;
    error?: { code: string; message: string };
  } = {};
  const port: TextSyncPort = {
    listenCounts(receive) {
      onCount = receive;
      return () => {
        onCount = () => {};
      };
    },
    listen: (received, invalidated, disconnect) => {
      onMessage = received;
      onInvalidation = invalidated;
      onDisconnect = disconnect;
      return () => {
        onMessage = () => {};
        onInvalidation = () => {};
        onDisconnect = () => {};
      };
    },
    async subscribe() {
      id = randomUUID();
      high = Math.max(...rows.map((row) => row.commitSeq!));
      hooks.subscribed?.();
      return {
        requestId: randomUUID(),
        data: {
          scope: targetScope,
          subscriptionId: id,
          syncToken: 'sync.token',
          throughCheckpoint: 'cp.' + high,
        },
      };
    },
    async history(_channel, query) {
      historyQueries.push(query);
      await hooks.page?.(query);
      if (hooks.error) return { requestId: randomUUID(), error: hooks.error };
      const lower = query.mode === 'catch-up' ? Number(query.afterCheckpoint.split('.')[1]) : 0;
      const offset = 'cursor' in query && query.cursor ? Number(query.cursor.split('.')[1]) : 0;
      const eligible = rows.filter((row) => row.commitSeq! > lower && row.commitSeq! <= high);
      if (query.mode === 'snapshot') eligible.reverse();
      const items = eligible.slice(offset, offset + query.limit);
      return {
        requestId: randomUUID(),
        data: {
          mode: query.mode,
          scope: targetScope,
          throughCheckpoint: 'cp.' + high,
          items,
          nextCursor:
            offset + query.limit < eligible.length ? 'cursor.' + (offset + query.limit) : null,
        },
      };
    },
    unsubscribe,
  };
  const push = (row: TextHistoryMessage) => onMessage({ subscriptionId: id, message: row });
  const sync = createTextSynchronizer(port, channelId, limits, () => {}, undefined, rootMessageId);
  disposers.push(sync.stop);
  return {
    rows,
    sync,
    push,
    port,
    hooks,
    historyQueries,
    unsubscribe,
    invalidate: (reason: string) => onInvalidation({ subscriptionId: id, reason }),
    disconnect: () => onDisconnect(),
    count: (replyCount: number, revision: number, rootMessageId = rows[0]!.id) =>
      onCount({
        subscriptionId: id,
        channelId,
        conversationId: scope.conversationId,
        rootMessageId,
        replyCount,
        revision,
      }),
  };
}

it('isolates reply snapshot, duplicate live events and reconnect to the selected root', async () => {
  const root = '100000000000000000000099';
  const f = fixture(root);
  await f.sync.reconcile();
  expect(f.sync.snapshot().phase).toBe('live');
  const reply = { ...message(2), rootMessageId: root };
  delete reply.replyCount;
  f.push(reply);
  f.push(reply);
  expect(f.sync.snapshot().messages.map((m) => m.id)).toEqual([message(1).id, reply.id]);
  f.rows.push(reply);
  f.disconnect();
  await f.sync.reconcile();
  expect(f.sync.snapshot().messages).toHaveLength(2);
  expect(f.historyQueries.at(-1)?.mode).toBe('catch-up');
});

it('keeps newer live counts over a late snapshot and rehydrates counts after disconnect', async () => {
  const f = fixture();
  let finish!: (value: Awaited<ReturnType<NonNullable<TextSyncPort['counts']>>>) => void;
  f.port.counts = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<NonNullable<TextSyncPort['counts']>>>>((resolve) => {
        finish = resolve;
      }),
  );
  const running = f.sync.reconcile();
  await vi.waitFor(() => expect(f.port.counts).toHaveBeenCalledOnce());
  f.count(3, 8);
  f.count(3, 8);
  f.count(2, 7);
  finish({
    channelId,
    conversationId: scope.conversationId,
    counts: [{ rootMessageId: message(1).id, replyCount: 1, revision: 1 }],
  });
  await running;
  expect(f.sync.snapshot().messages[0]?.replyCount).toBe(3);
  f.disconnect();
  f.port.counts = async () => ({
    channelId,
    conversationId: scope.conversationId,
    counts: [{ rootMessageId: message(1).id, replyCount: 5, revision: 10 }],
  });
  await f.sync.reconcile();
  await vi.waitFor(() => expect(f.sync.snapshot().messages[0]?.replyCount).toBe(5));
});

it('does not revive a revoked projection with a late count snapshot or send receipt', async () => {
  const f = fixture();
  let finish!: (value: Awaited<ReturnType<NonNullable<TextSyncPort['counts']>>>) => void;
  f.port.counts = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<NonNullable<TextSyncPort['counts']>>>>((resolve) => {
        finish = resolve;
      }),
  );
  const running = f.sync.reconcile();
  await vi.waitFor(() => expect(f.port.counts).toHaveBeenCalledOnce());
  f.invalidate('ACCESS_REVOKED');
  finish({
    channelId,
    conversationId: scope.conversationId,
    counts: [{ rootMessageId: message(1).id, replyCount: 9, revision: 9 }],
  });
  await running;
  f.sync.confirm(message(2));
  expect(f.sync.snapshot()).toMatchObject({ phase: 'revoked', messages: [] });
});

it('merges an ACK without replacing the live lease and rejects a different thread ACK', async () => {
  const f = fixture();
  await f.sync.reconcile();
  const queries = f.historyQueries.length;
  f.sync.confirm(message(2));
  f.push(message(2));
  expect(f.sync.snapshot().messages).toHaveLength(2);
  expect(f.historyQueries).toHaveLength(queries);
  expect(f.unsubscribe).not.toHaveBeenCalled();
  f.sync.stop();
  f.sync.confirm(message(3));
  expect(f.sync.snapshot().messages).toEqual([]);
  const reply = fixture('100000000000000000000099');
  const original = reply.port.subscribe;
  reply.port.subscribe = async (...args) => {
    const ack = (await original(...args)) as { data: { scope: { rootMessageId: string } } };
    ack.data.scope.rootMessageId = '100000000000000000000098';
    return ack;
  };
  await reply.sync.reconcile();
  expect(reply.sync.snapshot().phase).toBe('resync');
  expect(reply.unsubscribe).toHaveBeenCalledOnce();
});

it('recovers a smaller snapshot when a successful receipt reaches projection capacity first', async () => {
  const f = fixture();
  const controller = createTextSynchronizer(
    f.port,
    channelId,
    { ...limits, messages: 1 },
    () => {},
  );
  disposers.push(controller.stop);
  await controller.reconcile();
  f.rows.push(message(2));
  controller.confirm(message(2));
  await vi.waitFor(() => expect(controller.snapshot().phase).toBe('live'));
  expect(controller.snapshot().messages.map((m) => m.id)).toEqual([message(2).id]);
});

it('does not exhaust visible count state from replies to many unloaded roots', async () => {
  const f = fixture();
  await f.sync.reconcile();
  f.count(4, 4);
  for (let n = 0; n < 300; n++) f.count(1, 10 + n, (1000 + n).toString(16).padStart(24, '0'));
  expect(f.sync.snapshot().phase).toBe('live');
  expect(f.sync.snapshot().messages[0]?.replyCount).toBe(4);
});

it('keeps snapshot and older messages live while counts are busy, then retries counts separately', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const counts = vi.fn().mockRejectedValue({ code: 'SERVER_BUSY' });
  f.port.counts = counts;
  await f.sync.reconcile();
  expect(f.sync.snapshot().phase).toBe('live');
  expect(f.sync.snapshot().messages).toHaveLength(1);
  expect(f.unsubscribe).not.toHaveBeenCalled();
  counts.mockResolvedValue({
    channelId,
    conversationId: scope.conversationId,
    counts: [{ rootMessageId: message(1).id, replyCount: 7, revision: 7 }],
  });
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sync.snapshot().messages[0]?.replyCount).toBe(7);
  f.sync.stop();
  await vi.advanceTimersByTimeAsync(10000);
  expect(counts).toHaveBeenCalledTimes(2);
});

it('publishes older history while count requests remain busy and bounds background retries', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.rows.push(message(2), message(3));
  const history = f.port.history;
  f.port.history = async (...args) => {
    const response = (await history(...args)) as {
      data: { mode: string; throughCheckpoint?: string };
    };
    if (response.data.mode === 'history') delete response.data.throughCheckpoint;
    return response;
  };
  const counts = vi.fn().mockRejectedValue({ code: 'SERVER_BUSY' });
  f.port.counts = counts;
  const controller = createTextSynchronizer(
    f.port,
    channelId,
    { ...limits, pageSize: 1 },
    () => {},
  );
  disposers.push(controller.stop);
  await controller.reconcile();
  expect(controller.snapshot().olderCursor).not.toBeNull();
  await controller.loadOlder();
  expect(controller.snapshot().messages).toHaveLength(2);
  expect(controller.snapshot().phase).toBe('live');
  await vi.advanceTimersByTimeAsync(20000);
  const calls = counts.mock.calls.length;
  expect(calls).toBeLessThanOrEqual(5);
  await vi.advanceTimersByTimeAsync(20000);
  expect(counts).toHaveBeenCalledTimes(calls);
  expect(f.unsubscribe).not.toHaveBeenCalled();
});

it.each(['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'])(
  'revokes live history on count ACL failure %s',
  async (code) => {
    const f = fixture();
    f.port.counts = async () => {
      throw { code };
    };
    await f.sync.reconcile();
    await vi.waitFor(() => expect(f.sync.snapshot().phase).toBe('revoked'));
    expect(f.sync.snapshot().messages).toEqual([]);
  },
);

it('buffers events before ACK, drains all catch-up pages, deduplicates and keeps the fixed H checkpoint', async () => {
  const f = fixture();
  await f.sync.reconcile();
  expect(f.sync.snapshot().checkpoint).toBe('cp.1');
  for (let seq = 2; seq <= 152; seq++) f.rows.push(message(seq));
  f.hooks.subscribed = () => {
    f.push(f.rows[3]!);
    f.push(message(153));
  };
  await f.sync.reconcile();
  const state = f.sync.snapshot();
  expect(state.phase).toBe('live');
  expect(state.messages.map((row) => row.commitSeq).sort((a, b) => a! - b!)).toEqual(
    Array.from({ length: 153 }, (_, i) => i + 1),
  );
  expect(state.checkpoint).toBe('cp.152');
  const pages = f.historyQueries.filter((q) => q.mode === 'catch-up');
  expect(pages).toHaveLength(4);
  expect(
    pages.every(
      (q) =>
        q.mode === 'catch-up' && q.afterCheckpoint === 'cp.1' && q.throughCheckpoint === 'cp.152',
    ),
  ).toBe(true);
});

it('keeps the channel live without polling and catches up after reconnect', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.reconcile();
  const dropped = message(2);
  const delivered = message(3);
  f.rows.push(dropped, delivered);
  f.push(delivered);
  expect(f.sync.snapshot().checkpoint).toBe('cp.1');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.historyQueries).toHaveLength(1);
  expect(f.sync.snapshot().phase).toBe('live');
  expect(f.sync.snapshot().messages.map((row) => row.id)).toEqual([f.rows[0]!.id, delivered.id]);
  f.disconnect();
  await f.sync.reconcile();
  expect(f.sync.snapshot().messages.map((row) => row.id)).toEqual([
    f.rows[0]!.id,
    dropped.id,
    delivered.id,
  ]);
  expect(f.sync.snapshot().checkpoint).toBe('cp.3');
});

it.each([false, true])(
  'bounds quota recovery and skips retries when the channel is no longer selected (%s)',
  async (switchAway) => {
    vi.useFakeTimers();
    const f = fixture();
    const subscribe = vi.spyOn(f.port, 'subscribe').mockResolvedValue({
      requestId: randomUUID(),
      error: { code: 'SERVER_BUSY', message: 'Quota full' },
    });
    let selected = true;
    const releaseHidden = vi.fn(() => () => selected);
    const sync = createTextSynchronizer(f.port, channelId, limits, () => {}, releaseHidden);
    disposers.push(sync.stop);
    const pending = sync.reconcile();
    await vi.advanceTimersByTimeAsync(0);
    if (switchAway) selected = false;
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(releaseHidden).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledTimes(switchAway ? 1 : 4);
    expect(f.historyQueries).toHaveLength(0);
    expect(sync.snapshot().phase).toBe('resync');
  },
);

it.each(['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'])(
  'clears private cache and refuses completion on %s between catch-up pages',
  async (code) => {
    const f = fixture();
    await f.sync.reconcile();
    for (let seq = 2; seq <= 60; seq++) f.rows.push(message(seq));
    f.hooks.page = (query) => {
      if ('cursor' in query && query.cursor) f.hooks.error = { code, message: 'Denied' };
    };
    await f.sync.reconcile();
    expect(f.sync.snapshot()).toMatchObject({
      phase: 'revoked',
      checkpoint: undefined,
      messages: [],
    });
  },
);

it('never promotes a checkpoint on expiry/conflict or a pre-ACK invalidation', async () => {
  const f = fixture();
  await f.sync.reconcile();
  f.hooks.error = { code: 'CONFLICT', message: 'Expired sync token' };
  await f.sync.reconcile();
  expect(f.sync.snapshot()).toMatchObject({ phase: 'resync', checkpoint: undefined });
  delete f.hooks.error;
  f.hooks.subscribed = () => f.invalidate('ACCESS_REVOKED');
  const requests = f.historyQueries.length;
  await f.sync.reconcile();
  expect(f.historyQueries).toHaveLength(requests);
  expect(f.sync.snapshot()).toMatchObject({ phase: 'revoked', messages: [] });
});

it('fails closed on event/byte overflow, timeout, disconnect and stale responses', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const bounded = createTextSynchronizer(f.port, channelId, { ...limits, events: 1 }, () => {});
  disposers.push(bounded.stop);
  f.hooks.subscribed = () => {
    f.push(message(2));
    f.push(message(3));
  };
  await bounded.reconcile();
  expect(bounded.snapshot()).toMatchObject({ phase: 'resync', checkpoint: undefined });
  expect(f.unsubscribe).toHaveBeenCalled(); // Late ACK resource is closed too.
  bounded.stop();
  delete f.hooks.subscribed;
  await f.sync.reconcile();
  f.disconnect();
  expect(f.sync.snapshot().phase).toBe('resync');
  const tiny = createTextSynchronizer(f.port, channelId, { ...limits, bytes: 10 }, () => {});
  disposers.push(tiny.stop);
  await tiny.reconcile();
  expect(tiny.snapshot()).toMatchObject({ phase: 'blocked', reason: 'PROJECTION_CAPACITY' });
  tiny.stop();
  let release = () => {};
  f.hooks.page = () =>
    new Promise<void>((resolve) => {
      release = resolve;
    });
  const pending = f.sync.reconcile();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(limits.roundMs);
  expect(f.sync.snapshot().phase).toBe('resync');
  f.sync.stop();
  release();
  await pending;
  expect(f.sync.snapshot()).toMatchObject({ phase: 'idle', messages: [], checkpoint: undefined });
});

it('opens a new turn after RESYNC_REQUIRED but never automatically reopens revoked access', async () => {
  vi.useFakeTimers();
  const f = fixture();
  await f.sync.reconcile();
  f.rows.push(message(2));
  f.invalidate('RESYNC_REQUIRED');
  await f.sync.reconcile();
  expect(f.sync.snapshot()).toMatchObject({ phase: 'live', checkpoint: 'cp.2' });
  f.invalidate('ACCESS_REVOKED');
  const count = f.historyQueries.length;
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.sync.snapshot()).toMatchObject({
    phase: 'revoked',
    messages: [],
    checkpoint: undefined,
  });
  expect(f.historyQueries).toHaveLength(count);
});

it('falls back to a bounded snapshot after catch-up exceeds the projection capacity', async () => {
  const f = fixture();
  const bounded = createTextSynchronizer(f.port, channelId, { ...limits, messages: 3 }, () => {});
  disposers.push(bounded.stop);
  await bounded.reconcile();
  for (let seq = 2; seq <= 6; seq++) f.rows.push(message(seq));
  await bounded.reconcile();
  expect(bounded.snapshot()).toMatchObject({ phase: 'live', checkpoint: 'cp.6' });
  expect(bounded.snapshot().messages.map((row) => row.commitSeq)).toEqual([4, 5, 6]);
  expect(bounded.snapshot().olderCursor).not.toBeNull();
});

const encodedBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

it('requests a real 30-row snapshot from 60 messages, retaining the older cursor and deferring H until completion', async () => {
  const f = fixture();
  for (let seq = 2; seq <= 60; seq++) f.rows.push(message(seq));
  const states: TextSyncState[] = [];
  const bounded = createTextSynchronizer(f.port, channelId, { ...limits, messages: 30 }, (state) =>
    states.push(state),
  );
  disposers.push(bounded.stop);
  let release = () => {};
  let reached = () => {};
  const ready = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.hooks.page = () => {
    reached();
    return gate;
  };
  const pending = bounded.reconcile();
  await ready;
  expect(f.historyQueries.map((query) => query.limit)).toEqual([30]);
  expect(bounded.snapshot()).toMatchObject({ phase: 'syncing', checkpoint: undefined });
  expect(states.some((state) => state.phase === 'live')).toBe(false);
  release();
  await pending;
  expect(bounded.snapshot()).toMatchObject({
    phase: 'live',
    checkpoint: 'cp.60',
    olderCursor: 'cursor.30',
  });
  expect(bounded.snapshot().messages.map((row) => row.commitSeq)).toEqual(
    Array.from({ length: 30 }, (_, i) => i + 31),
  );
  expect(encodedBytes(bounded.snapshot().messages)).toBeLessThanOrEqual(limits.bytes);
  delete f.hooks.page;
  await bounded.reconcile(); // A catch-up query also respects the projection row limit.
  expect(f.historyQueries.map((query) => query.limit)).toEqual([30, 30]);
  expect(bounded.snapshot().messages).toHaveLength(30);
});

it('shrinks a snapshot to fit its byte budget using the same lease/H and preserves unread history', async () => {
  const f = fixture();
  for (let seq = 2; seq <= 60; seq++) f.rows.push({ ...message(seq), text: 'x'.repeat(200) });
  const byteLimit = encodedBytes(f.rows.slice(-2)) + 5;
  const states: TextSyncState[] = [];
  const bounded = createTextSynchronizer(
    f.port,
    channelId,
    { ...limits, bytes: byteLimit },
    (state) => states.push(state),
  );
  disposers.push(bounded.stop);
  f.hooks.page = () => {
    expect(bounded.snapshot().phase).toBe('syncing');
    expect(bounded.snapshot().checkpoint).toBeUndefined();
  };
  await bounded.reconcile();
  expect(f.historyQueries[0]?.limit).toBe(50);
  expect(f.historyQueries.length).toBeGreaterThan(1);
  expect(f.historyQueries.length).toBeLessThanOrEqual(6);
  expect(
    f.historyQueries.every(
      (query) =>
        query.mode === 'snapshot' &&
        query.throughCheckpoint === 'cp.60' &&
        query.syncToken === 'sync.token',
    ),
  ).toBe(true);
  expect(bounded.snapshot()).toMatchObject({ phase: 'live', checkpoint: 'cp.60' });
  expect(bounded.snapshot().olderCursor).not.toBeNull();
  expect(encodedBytes(bounded.snapshot().messages)).toBeLessThanOrEqual(byteLimit);
  expect(bounded.snapshot().messages.length).toBeLessThan(50);
  expect(states.filter((state) => state.phase === 'live')).toHaveLength(1);
});

it('also reserves projection space for an event arriving before ACK with a 30-row window', async () => {
  const f = fixture();
  for (let seq = 2; seq <= 60; seq++) f.rows.push(message(seq));
  f.hooks.subscribed = () => f.push(message(61));
  const bounded = createTextSynchronizer(f.port, channelId, { ...limits, messages: 30 }, () => {});
  disposers.push(bounded.stop);
  await bounded.reconcile();
  expect(bounded.snapshot()).toMatchObject({ phase: 'live', checkpoint: 'cp.60' });
  expect(bounded.snapshot().messages.length).toBeLessThanOrEqual(30);
  expect(bounded.snapshot().messages.some((row) => row.commitSeq === 61)).toBe(true);
  expect(bounded.snapshot().olderCursor).not.toBeNull();
  expect(f.historyQueries.some((query) => query.limit < 30)).toBe(true);
});

it.each([1, 20])(
  'terminates when even one message cannot fit, including a %i-page round budget',
  async (pages) => {
    vi.useFakeTimers();
    const f = fixture();
    for (let seq = 2; seq <= 60; seq++) f.rows.push(message(seq));
    const states: TextSyncState[] = [];
    const bounded = createTextSynchronizer(
      f.port,
      channelId,
      { ...limits, messages: 30, bytes: 10, pages },
      (state) => states.push(state),
    );
    disposers.push(bounded.stop);
    await bounded.reconcile();
    await vi.advanceTimersByTimeAsync(1000);
    expect(bounded.snapshot()).toMatchObject({
      phase: 'blocked',
      reason: 'PROJECTION_CAPACITY',
      checkpoint: undefined,
      messages: [],
    });
    const requests = f.historyQueries.length;
    expect(requests).toBeGreaterThan(0);
    expect(requests).toBeLessThanOrEqual(6);
    expect(f.historyQueries.at(-1)?.limit).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);
    await bounded.reconcile();
    expect(f.historyQueries).toHaveLength(requests);
    expect(states.some((state) => state.phase === 'live')).toBe(false);
    expect(f.unsubscribe).toHaveBeenCalled();
  },
);

it('rejects a configuration that cannot encode an empty projection before any I/O', () => {
  const f = fixture();
  expect(() =>
    createTextSynchronizer(f.port, channelId, { ...limits, bytes: 1 }, () => {}),
  ).toThrow('empty projection');
  expect(f.historyQueries).toEqual([]);
});

it.each(['FORBIDDEN', 'CONFLICT'] as const)(
  'withdraws stale history when an older-page request returns %s',
  async (code) => {
    const f = fixture();
    f.rows.push(message(2));
    const sync = createTextSynchronizer(f.port, channelId, { ...limits, pageSize: 1 }, () => {});
    disposers.push(sync.stop);
    await sync.reconcile();
    expect(sync.snapshot().olderCursor).not.toBeNull();
    f.hooks.error = { code, message: 'Page no longer authorized or current' };
    await sync.loadOlder();
    expect(sync.snapshot()).toMatchObject({
      phase: code === 'FORBIDDEN' ? 'revoked' : 'resync',
      messages: [],
      checkpoint: undefined,
      olderCursor: null,
    });
  },
);
