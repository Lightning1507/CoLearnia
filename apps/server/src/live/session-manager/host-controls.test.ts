import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { SessionCleanupRequest, SessionCleanupResult } from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { createHostControls } from './host-controls.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
const cleaned = (r: SessionCleanupRequest): SessionCleanupResult => {
  const { reason: _, ...identity } = r;
  void _;
  return {
    ...identity,
    outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
  };
};
function fixture() {
  let now = Date.UTC(2026, 11, 3);
  const access = {
    workspaceId: id(20),
    channelId: id(21),
    channelType: 'LIVE' as const,
    membershipId: id(22),
    membershipIncarnation: 1,
    membershipRevision: 0,
    channelRevision: 0,
    canReadContent: true,
    canManageChannel: false,
  };
  const host: PolicyParticipant = {
    participantId: id(1),
    displayName: 'Host',
    auth: { userId: id(2), authSessionId: id(3), expiresAt: '2099-01-01T00:00:00Z' },
    access,
    currentAccess: access,
    callGeneration: 1,
    audienceEpoch: 0,
    connected: true,
    blocked: false,
    scope: { type: 'MAIN' },
  };
  const a = randomUUID(),
    b = randomUUID(),
    roundId = randomUUID();
  const room = {
    state: {
      sessionId: id(10),
      workspaceId: id(20),
      channelId: id(21),
      epoch: randomUUID(),
      state: 'ACTIVE',
      phase: 'ACTIVITY',
      policyRevision: 0,
      hostParticipantId: host.participantId,
      helpingGroupId: null,
      round: { roundId, deadline: new Date(now + 60_000).toISOString() },
      participants: new Map([[host.participantId, host]]),
      groups: new Map(
        [a, b].map((groupId) => [
          groupId,
          {
            groupId,
            name: groupId,
            mode: 'ACTIVITY',
            roundId,
            state: 'OPEN',
            rosterParticipantIds: [],
          },
        ]),
      ),
    } as SessionPolicyState,
  };
  const gate = { assertHeld() {}, current: (p: PolicyParticipant) => p.connected && !p.blocked };
  const media = vi.fn(cleaned),
    board = vi.fn(async (r: SessionCleanupRequest) => cleaned(r));
  const changes: unknown[] = [];
  const notices: { action: string; pending: boolean | undefined; help: string | null }[] = [];
  const notify = vi.fn();
  const beforeMove = vi.fn();
  const engine = createHostControls({
    now: () => now,
    fail(code) {
      throw Object.assign(new Error(code), { code });
    },
    cleanup: { media: { revoke: media }, messaging: async (r) => cleaned(r), board },
    async run(_room, work) {
      return work(gate);
    },
    beforeMove,
    notice(_room, notice) {
      notify();
      notices.push({
        action: notice.action,
        pending: host.scopeTransitionPending,
        help: room.state.helpingGroupId,
      });
    },
    changed() {
      changes.push({
        scope: { ...host.scope },
        pending: host.scopeTransitionPending,
        help: room.state.helpingGroupId,
      });
    },
  });
  const input = (payload: object = {}) => ({
    requestId: randomUUID(),
    sessionId: room.state.sessionId,
    epoch: room.state.epoch,
    callGeneration: host.callGeneration,
    expectedPolicyRevision: room.state.policyRevision,
    payload,
  });
  return {
    room,
    host,
    a,
    b,
    gate,
    engine,
    media,
    board,
    input,
    changes,
    notices,
    notify,
    beforeMove,
    advance(ms: number) {
      now += ms;
    },
  };
}

it('denies the old audience before granting ACTIVITY help and orders its notice first', async () => {
  const f = fixture(),
    input = f.input({ groupId: f.a });
  const op = f.engine.accept(f.room, f.host, 'help.enter', input, f.gate);
  expect(f.host.scopeTransitionPending).toBe(true);
  expect(f.media).toHaveBeenCalledWith(
    expect.objectContaining({
      target: expect.objectContaining({ scope: { type: 'MAIN' }, audienceEpoch: 0 }),
    }),
  );
  expect(f.room.state.helpingGroupId).toBeNull();
  const results = await Promise.all([f.engine.finish(op), f.engine.finish(op)]);
  expect(results[0]).toMatchObject({
    data: { status: 'completed', result: { microphone: 'preserve' } },
  });
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.a });
  expect(f.room.state.helpingGroupId).toBe(f.a);
  expect(f.changes[0]).toMatchObject({ pending: true });
  expect(f.notices).toEqual([{ action: 'enter', pending: true, help: null }]);
  expect(f.engine.accept(f.room, f.host, 'help.enter', input, f.gate)).toBe(op);
});

it('switches A to B only after old-scope cleanup and leaves voluntarily with preserve intent', async () => {
  const f = fixture();
  await f.engine.finish(
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
  );
  const next = f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.b }), f.gate);
  expect(f.room.state.helpingGroupId).toBeNull();
  await f.engine.finish(next);
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.b });
  await f.engine.finish(f.engine.accept(f.room, f.host, 'help.leave', f.input(), f.gate));
  expect(f.host.scope).toEqual({ type: 'MAIN' });
});

it('rejects DISCUSSION, non-host and expired ACTIVITY help', () => {
  const f = fixture();
  (f.room.state.groups.get(f.a)! as { mode: string }).mode = 'DISCUSSION';
  expect(() =>
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
  ).toThrow();
  f.room.state.hostParticipantId = null;
  expect(() => f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate)).toThrow(
    'FORBIDDEN',
  );
  f.room.state.hostParticipantId = f.host.participantId;
  f.advance(60_000);
  expect(() =>
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.b }), f.gate),
  ).toThrow();
});

it('keeps pending denial on cleanup failure; retry never grants a replaced host generation', async () => {
  const f = fixture();
  f.media.mockImplementation((r) => ({
    ...cleaned(r),
    outcome: {
      permissionRevoked: false,
      pendingInvalidated: false,
      cleanupPending: true,
      errorCode: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    },
  }));
  const op = f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate);
  expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'pending' } });
  f.host.callGeneration++;
  f.engine.detach(f.room, f.host);
  f.media.mockImplementation(cleaned);
  await f.engine.finish(op);
  expect(f.room.state.helpingGroupId).toBeNull();
  expect(f.host.scope).toEqual({ type: 'MAIN' });
});

it('announcement requires MAIN, ends at 30 seconds and cannot stop a newer lifecycle', async () => {
  const f = fixture();
  await f.engine.finish(
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
  );
  expect(() => f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate)).toThrow(
    'CONFLICT',
  );
  await f.engine.finish(f.engine.accept(f.room, f.host, 'help.leave', f.input(), f.gate));
  const started = await f.engine.finish(
    f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate),
  );
  if ('error' in started) throw new Error(started.error.code);
  const announcementId = started.data.result.announcement!.announcementId;
  f.advance(30_000);
  f.engine.reconcileHeld(f.room, f.gate);
  expect(f.room.state.announcement).toBeNull();
  await f.engine.finish(f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate));
  expect(() =>
    f.engine.accept(f.room, f.host, 'announcement.stop', f.input({ announcementId }), f.gate),
  ).toThrow('CONFLICT');
  f.room.state.hostParticipantId = null;
  f.engine.reconcileHeld(f.room, f.gate);
  expect(f.room.state.announcement).toBeNull();
});

it('retries notification failure after cleanup without opening the group early', async () => {
  const f = fixture();
  f.notify.mockImplementationOnce(() => {
    throw new Error('queue unavailable');
  });
  const op = f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate);
  await expect(f.engine.finish(op)).rejects.toThrow('queue unavailable');
  expect(f.host.scopeTransitionPending).toBe(true);
  expect(f.room.state.helpingGroupId).toBeNull();
  expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'completed' } });
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.a });
});

it.each([
  ['help.leave', 'retry'],
  ['help.enter', 'retry'],
  ['help.leave', 'maintenance'],
  ['help.enter', 'maintenance'],
] as const)('recovers %s after leave notice failure through %s', async (action, recovery) => {
  const f = fixture();
  await f.engine.finish(
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
  );
  const input = f.input(action === 'help.enter' ? { groupId: f.b } : {});
  f.notify.mockImplementationOnce(() => {
    throw new Error('leave queue unavailable');
  });
  await expect(
    (async () => {
      const op = f.engine.accept(f.room, f.host, action, input, f.gate);
      return f.engine.finish(op);
    })(),
  ).rejects.toThrow('leave queue unavailable');
  expect(f.host.scopeTransitionPending).toBe(true);
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.a });
  expect(f.room.state.helpingGroupId).toBeNull();
  if (recovery === 'maintenance') await f.engine.sweep();
  const op = f.engine.accept(f.room, f.host, action, input, f.gate);
  const [a, b] = await Promise.all([f.engine.finish(op), f.engine.finish(op)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ data: { status: 'completed' } });
  expect(f.host.scopeTransitionPending).toBeUndefined();
  expect(f.host.scope).toEqual(
    action === 'help.enter' ? { type: 'GROUP', groupId: f.b } : { type: 'MAIN' },
  );
  expect(f.notices.map((n) => n.action)).toEqual(
    action === 'help.enter' ? ['enter', 'leave', 'enter'] : ['enter', 'leave'],
  );
});

it.each(['help.leave', 'help.enter'] as const)(
  'recovers %s when preparation throws after the deny boundary',
  async (action) => {
    const f = fixture();
    await f.engine.finish(
      f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
    );
    const input = f.input(action === 'help.enter' ? { groupId: f.b } : {});
    f.beforeMove.mockImplementationOnce(() => {
      throw new Error('lease cleanup unavailable');
    });
    expect(() => f.engine.accept(f.room, f.host, action, input, f.gate)).toThrow(
      'lease cleanup unavailable',
    );
    expect(f.host.scopeTransitionPending).toBe(true);
    await f.engine.sweep();
    const op = f.engine.accept(f.room, f.host, action, input, f.gate);
    expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'completed' } });
    expect(f.host.scopeTransitionPending).toBeUndefined();
    expect(f.host.scope).toEqual(
      action === 'help.enter' ? { type: 'GROUP', groupId: f.b } : { type: 'MAIN' },
    );
  },
);

it('does not replay a failed leave notice or clear a newer generation on retry', async () => {
  const f = fixture();
  await f.engine.finish(
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate),
  );
  const op = f.engine.accept(f.room, f.host, 'help.leave', f.input(), f.gate);
  f.notify.mockImplementationOnce(() => {
    throw new Error('leave queue unavailable');
  });
  await expect(f.engine.finish(op)).rejects.toThrow('leave queue unavailable');
  f.host.callGeneration++;
  f.host.audienceEpoch++;
  f.engine.detach(f.room, f.host);
  f.host.scope = { type: 'GROUP', groupId: f.b };
  f.room.state.helpingGroupId = f.b;
  const notices = f.notify.mock.calls.length;
  expect(await f.engine.finish(op)).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(f.host.scopeTransitionPending).toBe(true);
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.b });
  expect(f.room.state.helpingGroupId).toBe(f.b);
  expect(f.notify).toHaveBeenCalledTimes(notices);
});

it('separates completed revocation from bytes cleanup and never rewrites a newer help scope on retry', async () => {
  const f = fixture();
  f.board.mockImplementationOnce(async (r) => ({
    ...cleaned(r),
    outcome: {
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    },
  }));
  const op = f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate);
  expect(await f.engine.finish(op)).toMatchObject({
    data: { status: 'completed', result: { cleanupPending: true } },
  });
  await f.engine.finish(
    f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.b }), f.gate),
  );
  const epoch = f.host.audienceEpoch;
  await f.engine.finish(op);
  expect(f.host.scope).toEqual({ type: 'GROUP', groupId: f.b });
  expect(f.host.audienceEpoch).toBe(epoch);
});

it('rechecks deadline after an awaited provider before granting help', async () => {
  const f = fixture();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.board.mockImplementationOnce(async (r) => {
    await held;
    return cleaned(r);
  });
  const op = f.engine.accept(f.room, f.host, 'help.enter', f.input({ groupId: f.a }), f.gate);
  const pending = f.engine.finish(op);
  f.advance(60_000);
  release();
  expect(await pending).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(f.host.scopeTransitionPending).toBeUndefined();
  expect(f.host.scope.type).toBe('MAIN');
  expect(f.notices).toHaveLength(0);
});

it('stop is replayable without stopping a later announcement and request IDs bind the whole command', async () => {
  const f = fixture();
  const start = await f.engine.finish(
    f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate),
  );
  if ('error' in start) throw new Error(start.error.code);
  const stop = f.input({ announcementId: start.data.result.announcement!.announcementId });
  const op = f.engine.accept(f.room, f.host, 'announcement.stop', stop, f.gate);
  await f.engine.finish(op);
  await f.engine.finish(f.engine.accept(f.room, f.host, 'announcement.start', f.input(), f.gate));
  const next = f.room.state.announcement;
  await f.engine.finish(f.engine.accept(f.room, f.host, 'announcement.stop', stop, f.gate));
  expect(f.room.state.announcement).toBe(next);
  expect(() =>
    f.engine.accept(f.room, f.host, 'announcement.start', { ...stop, payload: {} }, f.gate),
  ).toThrow('CONFLICT');
  expect(f.host.scope.type).toBe('MAIN');
  expect(f.room.state.helpingGroupId).toBeNull();
});
