import { expect, it, vi } from 'vitest';
import { DiscussionRuntime } from './discussionRuntime';
import type { SessionProjectionState } from './sessionProjectionRuntime';
import { context } from '../../../../test/browser/camera-tiles/fixtures';

function fixture() {
  let snapshot = { status: 'ready', cursor: context, projection: null } as SessionProjectionState;
  const listeners = new Set<() => void>();
  const projection = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resync: vi.fn(),
  };
  const abort = new AbortController();
  const command = vi.fn<ConstructorParameters<typeof DiscussionRuntime>[1]>();
  const runtime = new DiscussionRuntime(projection, command, abort.signal);
  const completed = (requestId: string, pending = false, cleanupPending = false) => ({
    requestId,
    data: {
      status: pending ? 'pending' : 'completed',
      result: {
        groupId: crypto.randomUUID(),
        policyRevision: 2,
        cleanupPending,
      },
    },
  });
  return {
    runtime,
    projection,
    abort,
    command,
    completed,
    change(next: SessionProjectionState) {
      snapshot = next;
      for (const listener of listeners) listener();
    },
  };
}

it('keeps the original command identity across uncertain delivery and pending cleanup', async () => {
  const f = fixture();
  f.command
    .mockRejectedValueOnce(new Error('ACK lost'))
    .mockImplementationOnce(async (_, input) => f.completed(input.requestId, true))
    .mockImplementationOnce(async (_, input) => f.completed(input.requestId, false, true));
  await f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.run('discussion.leave', { groupId: crypto.randomUUID() });
  expect(f.command).toHaveBeenCalledTimes(1);
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('pending');
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  expect(f.runtime.getSnapshot().message).toContain('dọn dẹp');
  expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[1]);
  expect(f.command.mock.calls[1]).toEqual(f.command.mock.calls[2]);
  expect(f.projection.resync).toHaveBeenCalledTimes(3);
});

it('retries an announcement with the same identity and releases completed cleanupPending', async () => {
  const f = fixture();
  let calls = 0;
  f.command.mockImplementation(async (_, input) => {
    if (++calls === 1) throw new Error('ACK lost');
    return {
      requestId: input.requestId,
      data: {
        status: calls === 2 ? 'pending' : 'completed',
        result: {
          policyRevision: 2,
          callGeneration: context.callGeneration,
          audienceEpoch: context.audienceEpoch,
          scope: calls === 2 ? null : { type: 'MAIN' },
          cleanupPending: true,
          microphone: 'preserve',
          announcement: null,
        },
      },
    };
  });
  const announcementId = crypto.randomUUID();
  await f.runtime.run('announcement.stop', { announcementId });
  expect(f.runtime.getSnapshot()).toMatchObject({ phase: 'unknown', event: 'announcement.stop' });
  await f.runtime.run('announcement.start', {});
  expect(f.command).toHaveBeenCalledTimes(1);
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('pending');
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[2]);
  expect(f.command.mock.calls[2]?.[1].payload).toEqual({ announcementId });
  f.abort.abort();
});

it('resyncs after completed announcement without applying ACK as a media grant', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: {
        policyRevision: context.policyRevision,
        callGeneration: context.callGeneration,
        audienceEpoch: context.audienceEpoch,
        scope: { type: 'MAIN' },
        cleanupPending: false,
        microphone: 'preserve',
        announcement: null,
      },
    },
  }));
  await f.runtime.run('announcement.stop', { announcementId: crypto.randomUUID() });
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  expect(f.projection.resync).toHaveBeenCalledOnce();
  f.abort.abort();
});

it('does not publish a late command outcome or resync a replaced call', async () => {
  const f = fixture();
  let resolve!: (value: unknown) => void;
  f.command.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const job = f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  f.abort.abort();
  resolve(f.completed(f.command.mock.calls[0]![1].requestId));
  await job;
  expect(f.projection.resync).not.toHaveBeenCalled();
});

it('resyncs after a denied command without treating an ACK as a membership grant', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    error: { code: 'FORBIDDEN', message: 'Denied' },
  }));
  await f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  expect(f.runtime.getSnapshot().phase).toBe('error');
  expect(f.projection.resync).toHaveBeenCalledOnce();
});

it('does not send an invalid roster or create another intent while sending', async () => {
  const f = fixture();
  await f.runtime.run('discussion.create', { name: 'A', purpose: '', rosterParticipantIds: [] });
  expect(f.command).not.toHaveBeenCalled();
  expect(f.runtime.getSnapshot().phase).toBe('error');
  f.command.mockImplementation(() => new Promise(() => {}));
  void f.runtime.run('discussion.join', { groupId: crypto.randomUUID() });
  await f.runtime.retry();
  expect(f.command).toHaveBeenCalledOnce();
  f.abort.abort();
});

it('reads LIVE eligibility across scopes without projecting it into group membership', async () => {
  const f = fixture();
  const participants = [
    {
      participantId: '3'.repeat(24),
      displayName: 'Ở nhóm riêng',
      role: 'MEMBER',
      connected: true,
      scope: { type: 'GROUP', groupId: crypto.randomUUID() },
    },
  ];
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: { status: 'completed', result: { policyRevision: context.policyRevision, participants } },
  }));
  await f.runtime.refreshEligibility();
  expect(f.command.mock.calls[0]?.[0]).toBe('session.eligibility');
  expect(f.command.mock.calls[0]?.[1]).not.toHaveProperty('expectedPolicyRevision');
  expect(f.runtime.getEligibility().result?.participants).toEqual(participants);
  expect(f.projection.getSnapshot().projection).toBeNull();
  f.change({ status: 'syncing', projection: null, cursor: null });
  expect(f.runtime.getEligibility()).toEqual({ phase: 'idle' });
  f.abort.abort();
});

it.each(['context', 'abort'] as const)(
  'drops late eligibility after %s and never restores its metadata',
  async (cause) => {
    const f = fixture();
    let resolve!: (packet: unknown) => void;
    f.command.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const task = f.runtime.refreshEligibility();
    await f.runtime.refreshEligibility();
    expect(f.command).toHaveBeenCalledOnce();
    if (cause === 'abort') f.abort.abort();
    else
      f.change({
        status: 'ready',
        projection: null,
        cursor: {
          ...context,
          audienceEpoch: 1,
          policyRevision: 2,
          scope: { type: 'GROUP', groupId: crypto.randomUUID() },
        },
      });
    resolve({
      requestId: f.command.mock.calls[0]![1].requestId,
      data: { status: 'completed', result: { policyRevision: 0, participants: [] } },
    });
    await task;
    expect(f.runtime.getEligibility().result).toBeUndefined();
    f.abort.abort();
  },
);

it('rejects stale eligibility revision and refuses a picker command built against old policy', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: { status: 'completed', result: { policyRevision: 4, participants: [] } },
  }));
  await f.runtime.refreshEligibility();
  expect(f.runtime.getEligibility().phase).toBe('error');
  expect(f.projection.resync).not.toHaveBeenCalled();
  await f.runtime.run('host.transfer', { targetParticipantId: '3'.repeat(24) }, 4);
  expect(f.command).toHaveBeenCalledOnce();
  expect(f.runtime.getSnapshot().message).toContain('cũ');
  f.abort.abort();
});

it('keeps a host transfer intent through lost ACK and pending, without applying role from completed cleanupPending', async () => {
  const f = fixture();
  f.command
    .mockRejectedValueOnce(new Error('lost'))
    .mockImplementationOnce(async (_, input) => ({
      requestId: input.requestId,
      data: {
        status: 'pending',
        result: { hostParticipantId: null, policyRevision: 1, cleanupPending: true },
      },
    }))
    .mockImplementationOnce(async (_, input) => ({
      requestId: input.requestId,
      data: {
        status: 'completed',
        result: { hostParticipantId: '3'.repeat(24), policyRevision: 2, cleanupPending: true },
      },
    }));
  await f.runtime.run('host.transfer', { targetParticipantId: '3'.repeat(24) }, 0);
  expect(f.runtime.getSnapshot().phase).toBe('unknown');
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('pending');
  await f.runtime.retry();
  expect(f.runtime.getSnapshot().phase).toBe('idle');
  expect(f.command.mock.calls[0]).toEqual(f.command.mock.calls[2]);
  expect(f.projection.getSnapshot().projection).toBeNull();
  f.abort.abort();
});

it.each(['ready', 'syncing', 'error'] as const)(
  'retires an uncertain command when %s becomes closed and ignores its late ACK',
  async (previous) => {
    const f = fixture();
    let resolve!: (packet: unknown) => void;
    f.command.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const task = f.runtime.run('host.transfer', { targetParticipantId: '3'.repeat(24) });
    if (previous !== 'ready') f.change({ status: previous, projection: null, cursor: null });
    f.change({ status: 'closed', projection: null, cursor: null });
    resolve({
      requestId: f.command.mock.calls[0]![1].requestId,
      data: {
        status: 'completed',
        result: { hostParticipantId: '3'.repeat(24), policyRevision: 2, cleanupPending: false },
      },
    });
    await task;
    await f.runtime.retry();
    expect(f.command).toHaveBeenCalledOnce();
    expect(f.projection.resync).not.toHaveBeenCalled();
    expect(f.runtime.getSnapshot().phase).toBe('error');
    f.abort.abort();
  },
);

it('reloads eligibility once after an explicit resync that keeps the same policy revision', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: { policyRevision: context.policyRevision, participants: [] },
    },
  }));
  f.projection.resync.mockImplementation(() =>
    f.change({ status: 'syncing', projection: null, cursor: null }),
  );
  await f.runtime.ensureEligibility();
  expect(f.runtime.getEligibility().phase).toBe('ready');
  f.runtime.resync();
  expect(f.runtime.getEligibility().phase).toBe('idle');
  f.change({ status: 'ready', projection: null, cursor: context });
  await f.runtime.ensureEligibility();
  await f.runtime.ensureEligibility();
  expect(f.command).toHaveBeenCalledTimes(2);
  expect(f.runtime.getEligibility().phase).toBe('ready');
  f.abort.abort();
});

it('reloads eligibility after automatic projection resync at the same binding and revision', async () => {
  const f = fixture();
  f.command.mockImplementation(async (_, input) => ({
    requestId: input.requestId,
    data: {
      status: 'completed',
      result: { policyRevision: context.policyRevision, participants: [] },
    },
  }));
  await f.runtime.ensureEligibility();
  f.change({ status: 'syncing', projection: null, cursor: null });
  expect(f.runtime.getEligibility().phase).toBe('idle');
  f.change({ status: 'ready', projection: null, cursor: { ...context } });
  await f.runtime.ensureEligibility();
  await f.runtime.ensureEligibility();
  expect(f.runtime.getEligibility().phase).toBe('ready');
  expect(f.command).toHaveBeenCalledTimes(2);
  expect(f.projection.resync).not.toHaveBeenCalled();
  f.abort.abort();
});

it('deduplicates the replacement eligibility read and ignores the old ACK and finally after automatic resync', async () => {
  const f = fixture();
  const reads: { input: { requestId: string }; resolve: (value: unknown) => void }[] = [];
  f.command.mockImplementation(
    (_, input) =>
      new Promise((resolve) => {
        reads.push({ input, resolve });
      }),
  );
  const first = f.runtime.ensureEligibility();
  f.change({ status: 'syncing', projection: null, cursor: null });
  f.change({ status: 'ready', projection: null, cursor: { ...context } });
  const second = f.runtime.ensureEligibility();
  expect(reads).toHaveLength(2);
  const ack = (index: number, displayName: string) => ({
    requestId: reads[index]!.input.requestId,
    data: {
      status: 'completed',
      result: {
        policyRevision: context.policyRevision,
        participants: [
          {
            participantId: '3'.repeat(24),
            displayName,
            role: 'MEMBER',
            connected: true,
            scope: { type: 'MAIN' },
          },
        ],
      },
    },
  });
  reads[0]!.resolve(ack(0, 'Danh sách cũ'));
  await first;
  expect(f.runtime.getEligibility().phase).toBe('loading');
  expect(f.runtime.getEligibility().result).toBeUndefined();
  await f.runtime.ensureEligibility();
  await f.runtime.refreshEligibility();
  expect(reads).toHaveLength(2);
  reads[1]!.resolve(ack(1, 'Danh sách mới'));
  await second;
  expect(f.runtime.getEligibility().result?.participants[0]?.displayName).toBe('Danh sách mới');
  f.abort.abort();
});

it('does not automatically retry failed eligibility reads without a new context or explicit refresh', async () => {
  const f = fixture();
  f.command.mockRejectedValue(new Error('Read unavailable'));
  await f.runtime.ensureEligibility();
  await f.runtime.ensureEligibility();
  await f.runtime.ensureEligibility();
  expect(f.command).toHaveBeenCalledOnce();
  expect(f.runtime.getEligibility().phase).toBe('error');
  expect(f.projection.resync).not.toHaveBeenCalled();
  f.abort.abort();
});

it('does not emit a command if the call closes during the sending notification', async () => {
  const f = fixture();
  f.runtime.subscribe(() => {
    if (f.runtime.getSnapshot().phase === 'sending')
      f.change({ status: 'closed', projection: null, cursor: null });
  });
  await f.runtime.run('host.transfer', { targetParticipantId: '3'.repeat(24) });
  expect(f.command).not.toHaveBeenCalled();
  expect(f.runtime.getSnapshot().phase).toBe('error');
  f.abort.abort();
});

it('does not emit eligibility after loading subscribers abort the call', async () => {
  const f = fixture();
  f.runtime.subscribeEligibility(() => {
    if (f.runtime.getEligibility().phase === 'loading') f.abort.abort();
  });
  await f.runtime.refreshEligibility();
  expect(f.command).not.toHaveBeenCalled();
  expect(f.runtime.getEligibility().result).toBeUndefined();
});

it('notifies only server-eligible DISCUSSION members and retains dismissal through resync', async () => {
  const { roomProjection, roomCursor, memberId } =
    await import('../../../../test/browser/room-management/fixtures');
  const f = fixture();
  const member = {
    ...roomProjection,
    viewer: { ...roomProjection.viewer, participantId: memberId, role: 'MEMBER' as const },
    groups: roomProjection.groups.map((g) => ({ ...g, canJoin: true })),
  };
  const ready = (p = member) => ({
    status: 'ready' as const,
    projection: p,
    cursor: roomCursor(p),
  });
  const changed = vi.fn();
  f.runtime.subscribeInvitations(changed);
  f.change(ready());
  expect(f.runtime.getInvitations()).toEqual([
    { groupId: member.groups[0]!.groupId, name: 'Nhóm ôn tập' },
  ]);
  f.change(ready());
  expect(changed).toHaveBeenCalledTimes(1);
  expect(f.command).not.toHaveBeenCalled();
  f.runtime.dismissInvitation(member.groups[0]!.groupId);
  f.change({ status: 'syncing', projection: null, cursor: null });
  f.change(ready());
  expect(f.runtime.getInvitations()).toHaveLength(0);
  const next = {
    ...member,
    groups: [{ ...member.groups[0]!, groupId: crypto.randomUUID(), name: 'Nhóm mới' }],
  };
  f.change(ready(next));
  expect(f.runtime.getInvitations()[0]?.name).toBe('Nhóm mới');
  f.change(ready({ ...next, groups: next.groups.map((g) => ({ ...g, canJoin: false })) }));
  expect(f.runtime.getInvitations()).toHaveLength(0);
  f.change(ready(next));
  f.change(ready({ ...next, phase: 'ACTIVITY' as const }));
  expect(f.runtime.getInvitations()).toHaveLength(0);
  f.change(ready(next));
  f.abort.abort();
  expect(f.runtime.getInvitations()).toHaveLength(0);
});
