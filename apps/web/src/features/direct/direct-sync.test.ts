import { expect, it, vi } from 'vitest';
import { createDirectSync } from './direct-sync';
import type { DirectMessage } from '@colearnia/contracts';
const scope = { workspaceId: 'a'.repeat(24), conversationId: 'b'.repeat(24) };
const message = (seq: number): DirectMessage => ({
  ...scope,
  id: String(seq).padStart(24, '0'),
  senderId: 'c'.repeat(24),
  clientMessageId: crypto.randomUUID(),
  text: 'Tin ' + seq,
  createdAt: '2026-12-08T00:00:00Z',
  commitSeq: seq,
});
function fixture() {
  let receive = (_: unknown) => {},
    invalid = (_: unknown) => {};
  const unsubscribe = vi.fn(),
    changed = vi.fn();
  const port = {
    listen(a: typeof receive, b: typeof invalid) {
      receive = a;
      invalid = b;
      return () => {};
    },
    subscribe: vi.fn<() => Promise<unknown>>(async () => ({
      requestId: crypto.randomUUID(),
      data: { ...scope, subscriptionId: '00000000-0000-4000-8000-000000000001', through: 1 },
    })),
    unsubscribe,
    history: vi.fn<Parameters<typeof createDirectSync>[1]['history']>(async (query) => ({
      mode: query.mode,
      messages: [message(1)],
      nextBefore: null,
      through: 1,
      nextAfter: null,
    })),
  };
  const sync = createDirectSync(scope, port, changed);
  return {
    sync,
    port,
    changed,
    unsubscribe,
    emit: (row: DirectMessage) =>
      receive({ subscriptionId: '00000000-0000-4000-8000-000000000001', message: row }),
    revoke: () =>
      invalid({ subscriptionId: '00000000-0000-4000-8000-000000000001', reason: 'ACCESS_REVOKED' }),
  };
}
it('buffers events during snapshot, catches up and deduplicates committed messages', async () => {
  const f = fixture();
  f.port.history.mockImplementationOnce(async (query) => {
    f.emit(message(2));
    return {
      mode: query.mode,
      messages: [message(1)],
      nextBefore: null,
      through: 1,
      nextAfter: null,
    };
  });
  await f.sync.reconcile();
  expect(f.sync.getSnapshot().messages.map((row) => row.commitSeq)).toEqual([1, 2]);
  f.emit(message(2));
  expect(f.sync.getSnapshot().messages).toHaveLength(2);
  f.revoke();
  expect(f.sync.getSnapshot()).toMatchObject({ phase: 'revoked', messages: [] });
  f.sync.stop();
});
it('returns a subscription ACK received after stop and ignores its private history', async () => {
  const f = fixture();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const original = f.port.subscribe.getMockImplementation()!;
  f.port.subscribe.mockImplementationOnce(async () => {
    await wait;
    return original();
  });
  const run = f.sync.reconcile();
  f.sync.stop();
  release();
  await run;
  expect(f.unsubscribe).toHaveBeenCalledOnce();
  expect(f.port.history).not.toHaveBeenCalled();
  expect(f.sync.getSnapshot().messages).toEqual([]);
});

it('reconnect catches up from its continuous checkpoint even when latest history is newer', async () => {
  const f = fixture();
  await f.sync.reconcile();
  f.port.subscribe.mockResolvedValueOnce({
    requestId: crypto.randomUUID(),
    data: { ...scope, subscriptionId: '00000000-0000-4000-8000-000000000001', through: 3 },
  });
  f.port.history.mockImplementation(async (query) =>
    query.mode === 'history'
      ? { mode: 'history', messages: [message(3)], nextBefore: null, through: 3, nextAfter: null }
      : {
          mode: 'catch-up',
          messages: [message(2), message(3)],
          nextBefore: null,
          through: 3,
          nextAfter: null,
        },
  );
  await f.sync.reconcile();
  expect(f.port.history).toHaveBeenCalledWith(
    expect.objectContaining({ mode: 'catch-up', after: 1, through: 3 }),
    expect.any(AbortSignal),
  );
  expect(f.sync.getSnapshot().messages.map((m) => m.commitSeq)).toEqual([1, 2, 3]);
  f.sync.stop();
});
it('revocation received before subscribe ACK prevents any history read', async () => {
  const f = fixture();
  const original = f.port.subscribe.getMockImplementation()!;
  f.port.subscribe.mockImplementationOnce(async () => {
    f.revoke();
    return original();
  });
  await f.sync.reconcile();
  expect(f.sync.getSnapshot().phase).toBe('revoked');
  expect(f.port.history).not.toHaveBeenCalled();
  expect(f.unsubscribe).toHaveBeenCalledOnce();
});
it('clears foreign scope events rather than rendering or acknowledging them', async () => {
  const f = fixture();
  await f.sync.reconcile();
  f.emit({ ...message(2), workspaceId: 'f'.repeat(24) });
  expect(f.sync.getSnapshot()).toMatchObject({ phase: 'revoked', messages: [] });
});

it('confirms a send without resetting the subscription and ignores receipts after revoke', async () => {
  const f = fixture();
  await f.sync.reconcile();
  f.sync.confirm(message(2));
  expect(f.sync.getSnapshot().messages.map((m) => m.commitSeq)).toEqual([1, 2]);
  expect(f.port.subscribe).toHaveBeenCalledOnce();
  expect(f.unsubscribe).not.toHaveBeenCalled();
  f.revoke();
  f.sync.confirm(message(3));
  expect(f.sync.getSnapshot()).toMatchObject({ phase: 'revoked', messages: [] });
});

it('releases a valid subscription receipt with a mismatched scope without reading history', async () => {
  const f = fixture();
  f.port.subscribe.mockResolvedValueOnce({
    requestId: crypto.randomUUID(),
    data: {
      ...scope,
      workspaceId: 'f'.repeat(24),
      subscriptionId: '00000000-0000-4000-8000-000000000001',
      through: 1,
    },
  });
  await f.sync.reconcile();
  expect(f.sync.getSnapshot().phase).toBe('revoked');
  expect(f.unsubscribe).toHaveBeenCalledOnce();
  expect(f.port.history).not.toHaveBeenCalled();
});

it('revokes and discards old pages when membership is denied during pagination', async () => {
  const f = fixture();
  f.port.history.mockResolvedValueOnce({
    mode: 'history',
    messages: [message(2)],
    nextBefore: message(2).id,
    through: 2,
    nextAfter: null,
  });
  await f.sync.reconcile();
  f.port.history.mockRejectedValueOnce({ code: 'NOT_FOUND' });
  await f.sync.loadOlder();
  expect(f.sync.getSnapshot()).toMatchObject({ phase: 'revoked', messages: [] });
});

it('aborts a busy-subscribe backoff without reopening a lease', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.port.subscribe.mockResolvedValueOnce({
    requestId: crypto.randomUUID(),
    error: { code: 'SERVER_BUSY', message: 'busy' },
  });
  try {
    const pending = f.sync.reconcile();
    await Promise.resolve();
    await Promise.resolve();
    f.sync.stop();
    await vi.runAllTimersAsync();
    await pending;
    expect(f.port.subscribe).toHaveBeenCalledOnce();
    expect(f.port.history).not.toHaveBeenCalled();
    expect(f.sync.getSnapshot().messages).toEqual([]);
  } finally {
    f.sync.stop();
    vi.useRealTimers();
  }
});

it('does not let a delayed receipt populate a stopped conversation or its replacement', async () => {
  const old = fixture();
  await old.sync.reconcile();
  old.sync.stop();
  const next = fixture();
  await next.sync.reconcile();
  old.sync.confirm(message(2));
  expect(old.sync.getSnapshot().messages).toEqual([]);
  expect(next.sync.getSnapshot().messages.map((m) => m.commitSeq)).toEqual([1]);
  next.sync.stop();
});
