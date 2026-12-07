import { expect, it, vi } from 'vitest';
import type { SessionProjection } from '@colearnia/contracts';
import { DiscussionRuntime } from './discussionRuntime';
import {
  roomProjection,
  roomCursor,
  memberId,
} from '../../../../test/browser/room-management/fixtures';

function fixture() {
  let view: SessionProjection | null = roomProjection;
  let status: 'ready' | 'syncing' | 'closed' = 'ready';
  let deadline: number | null = null;
  const listeners = new Set<() => void>();
  const projection = {
    getSnapshot: () => ({ status, projection: view, cursor: view ? roomCursor(view) : null }),
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    resync: vi.fn(),
    getActivityDeadline: () => deadline,
  };
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>();
  const lifetime = new AbortController();
  const runtime = new DiscussionRuntime(projection, command, lifetime.signal);
  const draft = {
    draftId: crypto.randomUUID(),
    draftRevision: 1,
    preparedPolicyRevision: 1,
    durationMinutes: 5,
    groups: [{ name: 'Một', participantIds: [memberId] }],
    stale: false,
  };
  const ack = (requestId: string) => ({
    requestId,
    data: { status: 'completed', result: { policyRevision: 1, draft } },
  });
  return {
    runtime,
    command,
    lifetime,
    draft,
    ack,
    projection,
    deadline(value: number) {
      deadline = value;
    },
    move(next: SessionProjection | null, nextStatus: typeof status = 'ready') {
      view = next;
      status = nextStatus;
      for (const listener of listeners) listener();
    },
  };
}

it('dedupes draft reads and drops late host-only metadata after role change or terminal revoke', async () => {
  const f = fixture();
  let release!: (value: unknown) => void;
  f.command.mockImplementation(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const first = f.runtime.ensureActivityDraft();
  await f.runtime.ensureActivityDraft();
  expect(f.command).toHaveBeenCalledOnce();
  const id = f.command.mock.calls[0]![1].requestId;
  f.move({
    ...roomProjection,
    hostParticipantId: memberId,
    viewer: { ...roomProjection.viewer, role: 'MEMBER' },
  });
  release(f.ack(id));
  await first;
  expect(f.runtime.getActivityDraft()).toEqual({ phase: 'idle' });
  await f.runtime.refreshActivityDraft();
  expect(f.command).toHaveBeenCalledOnce();
  f.move(null, 'closed');
  expect(f.runtime.getActivityDraft().draft).toBeUndefined();
  f.lifetime.abort();
});

it('reads again after syncing returns the same revision and refuses stale or malformed read ACKs', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => f.ack(input.requestId));
  await f.runtime.ensureActivityDraft();
  expect(f.runtime.getActivityDraft().draft).toEqual(f.draft);
  f.move(null, 'syncing');
  f.move(roomProjection);
  await f.runtime.ensureActivityDraft();
  expect(f.command).toHaveBeenCalledTimes(2);
  f.command.mockImplementation(async (_, input) => ({
    ...f.ack(input.requestId),
    requestId: crypto.randomUUID(),
  }));
  await f.runtime.refreshActivityDraft();
  expect(f.runtime.getActivityDraft().phase).toBe('error');
  expect(f.runtime.getActivityDraft().draft).toBeUndefined();
  f.lifetime.abort();
});

it('retires a saving editor after host loss so its late ACK cannot block the new member controls', async () => {
  const f = fixture();
  let release!: (value: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((done) => {
        release = done;
      }),
  );
  const saving = f.runtime.saveActivityDraft(
    {
      draftId: null,
      expectedDraftRevision: null,
      durationMinutes: 5,
      assignment: { mode: 'RANDOM', participantIds: [memberId], groupCount: 1 },
    },
    1,
  );
  const id = f.command.mock.calls[0]![1].requestId;
  f.move({
    ...roomProjection,
    policyRevision: 2,
    hostParticipantId: memberId,
    viewer: { ...roomProjection.viewer, role: 'MEMBER' },
  });
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  release(f.ack(id));
  await saving;
  expect(f.runtime.getActivityDraft().draft).toBeUndefined();
  expect(f.projection.resync).not.toHaveBeenCalled();
  f.lifetime.abort();
});

it('uses the shared intent gate for save, preserves exact random request after lost ACK and reads back canonical draft', async () => {
  const f = fixture();
  f.command
    .mockRejectedValueOnce(new Error('lost ACK'))
    .mockImplementation(async (_, input) => f.ack(input.requestId));
  await f.runtime.saveActivityDraft(
    {
      draftId: null,
      expectedDraftRevision: null,
      durationMinutes: 5,
      assignment: { mode: 'RANDOM', participantIds: [memberId], groupCount: 1 },
    },
    1,
  );
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('activity.start', { draftId: f.draft.draftId, draftRevision: 1 });
  await f.runtime.refreshActivityDraft();
  expect(f.command).toHaveBeenCalledOnce();
  await f.runtime.retry();
  expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[1]);
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  await f.runtime.ensureActivityDraft();
  expect(f.command.mock.calls[2]?.[0]).toBe('activity.draft.get');
  expect(f.runtime.getActivityDraft().draft).toEqual(f.draft);
  expect(f.command.mock.calls.some(([event]) => event === 'activity.start')).toBe(false);
  f.lifetime.abort();
});

it('rejects stale saves/start locally without dispatch and never retries a refused start automatically', async () => {
  const f = fixture();
  await f.runtime.saveActivityDraft(
    {
      draftId: null,
      expectedDraftRevision: null,
      durationMinutes: 5,
      assignment: { mode: 'RANDOM', participantIds: [memberId], groupCount: 1 },
    },
    0,
  );
  expect(f.command).not.toHaveBeenCalled();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    error: { code: 'CONFLICT', message: 'stale' },
  }));
  await f.runtime.run('activity.start', { draftId: f.draft.draftId, draftRevision: 1 }, 1);
  await f.runtime.retry();
  expect(f.command).toHaveBeenCalledOnce();
  expect(f.runtime.getSnapshot().phase).toBe('error');
  f.lifetime.abort();
});

it('keeps pending cancellation distinct from completed cleanup bytes and blocks expired help admission', async () => {
  const f = fixture(),
    round = { roundId: crypto.randomUUID(), deadline: '2099-01-01T00:00:00Z' };
  let calls = 0;
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: {
      status: ++calls === 1 ? 'pending' : 'completed',
      result: {
        round,
        serverTime: '2026-12-07T00:00:00Z',
        outcome: calls === 1 ? 'CANCELLING' : 'CANCELLED',
        policyRevision: 2,
        cleanupPending: true,
      },
    },
  }));
  await f.runtime.run('activity.start', { draftId: f.draft.draftId, draftRevision: 1 });
  expect(f.runtime.getSnapshot()).toMatchObject({ phase: 'pending', outcome: 'CANCELLING' });
  await f.runtime.retry();
  expect(f.runtime.getSnapshot()).toMatchObject({ phase: 'idle', outcome: 'CANCELLED' });
  expect(f.runtime.getSnapshot().message).toContain('dọn dẹp');
  f.deadline(performance.now() - 1);
  await f.runtime.run('host.help.enter', { groupId: crypto.randomUUID() });
  expect(f.command).toHaveBeenCalledTimes(2);
  expect(f.runtime.getSnapshot().message).toContain('hết hạn');
  f.lifetime.abort();
});
