import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { SessionCleanupRequest, SessionCleanupResult } from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { createActivityDrafts } from './activity-draft.js';
import { createActivityLifecycle } from './activity-lifecycle.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
const ack = (r: SessionCleanupRequest): SessionCleanupResult => {
  const { reason: _reason, ...identity } = r;
  void _reason;
  return {
    ...identity,
    outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
  };
};
function fixture() {
  let now = Date.UTC(2026, 10, 30);
  const peers = [1, 2, 3, 4].map((n): PolicyParticipant => {
    const access = {
      workspaceId: id(20),
      channelId: id(21),
      channelType: 'LIVE' as const,
      membershipId: id(n + 30),
      membershipIncarnation: 1,
      membershipRevision: 0,
      channelRevision: 0,
      canReadContent: true,
      canManageChannel: false,
    };
    return {
      participantId: id(n),
      displayName: `User ${n}`,
      auth: { userId: id(n + 10), authSessionId: id(n + 40), expiresAt: '2099-01-01T00:00:00Z' },
      access,
      currentAccess: access,
      connected: true,
      blocked: false,
      callGeneration: n,
      audienceEpoch: 0,
      scope: { type: 'MAIN' },
    };
  });
  const host = peers[0]!,
    a = peers[1]!,
    b = peers[2]!,
    unassigned = peers[3]!;
  const discussionId = randomUUID();
  a.scope = { type: 'GROUP', groupId: discussionId };
  const room = {
    state: {
      sessionId: id(50),
      workspaceId: id(20),
      channelId: id(21),
      epoch: randomUUID(),
      state: 'ACTIVE',
      phase: 'GUIDANCE',
      policyRevision: 0,
      hostParticipantId: host.participantId,
      helpingGroupId: null,
      round: null,
      participants: new Map(peers.map((p) => [p.participantId, p])),
      groups: new Map([
        [
          discussionId,
          {
            groupId: discussionId,
            name: 'Discussion',
            mode: 'DISCUSSION',
            state: 'OPEN',
            rosterParticipantIds: [a.participantId],
            hasHadMember: true,
          },
        ],
      ]),
    } as SessionPolicyState,
  };
  const gate = { assertHeld() {}, current: (p: PolicyParticipant) => p.connected && !p.blocked };
  const fail = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  const drafts = createActivityDrafts({ now: () => now, fail });
  const envelope = (actor = host) => ({
    requestId: randomUUID(),
    sessionId: room.state.sessionId,
    epoch: room.state.epoch,
    callGeneration: actor.callGeneration,
    expectedPolicyRevision: room.state.policyRevision,
  });
  const saved = drafts.save(
    room,
    host,
    {
      ...envelope(),
      payload: {
        draftId: null,
        expectedDraftRevision: null,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [
            { name: 'A', participantIds: [a.participantId] },
            { name: 'B', participantIds: [b.participantId] },
          ],
        },
      },
    },
    gate,
  ).data.result.draft!;
  const media = vi.fn(ack),
    board = vi.fn(async (r: SessionCleanupRequest) => ack(r));
  const beforeMove = vi.fn();
  const run = vi.fn(
    async (_room: { state: SessionPolicyState }, work: (g: typeof gate) => unknown) => work(gate),
  );
  const report = vi.fn();
  const engine = createActivityLifecycle({
    now: () => now,
    fail,
    drafts,
    cleanup: { media: { revoke: media }, messaging: async (r) => ack(r), board },
    run: run as Parameters<typeof createActivityLifecycle>[0]['run'],
    report,
    changed() {},
    beforeMove,
  });
  const start = () => ({
    ...envelope(),
    payload: { draftId: saved.draftId, draftRevision: saved.draftRevision },
  });
  return {
    engine,
    room,
    host,
    a,
    b,
    unassigned,
    gate,
    media,
    board,
    envelope,
    start,
    discussionId,
    beforeMove,
    advance: (ms: number) => {
      now += ms;
    },
    run,
    report,
  };
}
it('starts once, closes DISCUSSION, moves assigned peers and keeps a shared deadline with MAIN', async () => {
  const f = fixture(),
    input = f.start();
  const op = f.engine.accept(f.room, f.host, 'start', input, f.gate);
  expect(f.room.state.phase).toBe('ACTIVITY_STARTING');
  const results = await Promise.all([f.engine.finish(op), f.engine.finish(op)]);
  expect(results[0]).toMatchObject({
    data: { status: 'completed', result: { outcome: 'STARTED' } },
  });
  expect(f.room.state.phase).toBe('ACTIVITY');
  expect(f.room.state.groups.get(f.discussionId)?.state).toBe('CLOSED');
  expect(f.a.scope.type).toBe('GROUP');
  expect(f.b.scope.type).toBe('GROUP');
  expect(f.unassigned.scope).toEqual({ type: 'MAIN' });
  expect(f.engine.accept(f.room, f.host, 'start', input, f.gate)).toBe(op);
});
it('cancels the entire pending start on stale participant without reviving DISCUSSION', async () => {
  const f = fixture(),
    op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  f.b.blocked = true;
  await f.engine.finish(op);
  await f.engine.finish(op);
  expect(await f.engine.finish(op)).toMatchObject({
    data: { status: 'completed', result: { outcome: 'CANCELLED' } },
  });
  expect(f.room.state.phase).toBe('GUIDANCE');
  expect(f.room.state.round).toBeNull();
  expect(f.a.scope).toEqual({ type: 'MAIN' });
  expect(f.room.state.groups.get(f.discussionId)?.state).toBe('CLOSED');
});
it('allows leave and rejoin only the assigned group, and denies admission at the exact deadline', async () => {
  const f = fixture(),
    op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  await f.engine.finish(op);
  if (f.a.scope.type !== 'GROUP') throw new Error('Missing group');
  const groupId = f.a.scope.groupId,
    round = f.room.state.round!;
  await f.engine.finish(
    f.engine.accept(
      f.room,
      f.a,
      'leave',
      { ...f.envelope(f.a), payload: { roundId: round.roundId, groupId } },
      f.gate,
    ),
  );
  expect(f.a.scope).toEqual({ type: 'MAIN' });
  expect(f.room.state.round).toBe(round);
  expect(() =>
    f.engine.accept(
      f.room,
      f.unassigned,
      'join',
      { ...f.envelope(f.unassigned), payload: { roundId: round.roundId, groupId } },
      f.gate,
    ),
  ).toThrow();
  await f.engine.finish(
    f.engine.accept(
      f.room,
      f.a,
      'join',
      { ...f.envelope(f.a), payload: { roundId: round.roundId, groupId } },
      f.gate,
    ),
  );
  f.advance(60_000);
  expect(() =>
    f.engine.accept(
      f.room,
      f.a,
      'join',
      { ...f.envelope(f.a), payload: { roundId: round.roundId, groupId } },
      f.gate,
    ),
  ).toThrow();
});
it('rejects an exhausted member audience counter before recording a move', async () => {
  const f = fixture(),
    op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  await f.engine.finish(op);
  if (f.a.scope.type !== 'GROUP') throw new Error('Missing activity');
  const input = {
      ...f.envelope(f.a),
      payload: { roundId: f.room.state.round!.roundId, groupId: f.a.scope.groupId },
    },
    scope = { ...f.a.scope };
  f.a.audienceEpoch = Number.MAX_SAFE_INTEGER;
  expect(() => f.engine.accept(f.room, f.a, 'leave', input, f.gate)).toThrow(
    expect.objectContaining({ code: 'SERVER_BUSY' }),
  );
  expect(f.a.scope).toEqual(scope);
  expect(f.a.scopeTransitionPending).toBeUndefined();
});
it('cancels after a synchronous failure partway through preparation and cleans every old DISCUSSION scope', async () => {
  const f = fixture();
  f.beforeMove
    .mockImplementationOnce(() => {})
    .mockImplementationOnce(() => {
      throw new Error('native close failed');
    });
  const op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  expect(await f.engine.finish(op)).toMatchObject({ data: { result: { outcome: 'CANCELLED' } } });
  expect(f.a.scope).toEqual({ type: 'MAIN' });
  expect(f.b.scope).toEqual({ type: 'MAIN' });
  expect(f.room.state.phase).toBe('GUIDANCE');
  expect(f.room.state.groups.get(f.discussionId)?.state).toBe('CLOSED');
  expect([...f.room.state.groups.values()].every((g) => g.state === 'CLOSED')).toBe(true);
});
it('does not retry a failed start into success after a cleanup dependency recovers', async () => {
  const f = fixture();
  f.board.mockImplementation(async (r) => ({
    ...ack(r),
    outcome: {
      permissionRevoked: false,
      pendingInvalidated: false,
      cleanupPending: true,
      errorCode: 'DEPENDENCY_UNAVAILABLE',
      retryable: false,
    },
  }));
  const op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  expect(await f.engine.finish(op)).toMatchObject({
    data: { status: 'pending', result: { outcome: 'CANCELLING' } },
  });
  f.board.mockImplementation(async (r) => ack(r));
  expect(await f.engine.finish(op)).toMatchObject({
    data: { status: 'completed', result: { outcome: 'CANCELLED' } },
  });
  expect(f.room.state.phase).toBe('GUIDANCE');
});
it('latches initial synchronous media refusal before a successful retry', async () => {
  const f = fixture();
  f.media.mockImplementationOnce((r) => ({
    ...ack(r),
    outcome: {
      permissionRevoked: false,
      pendingInvalidated: false,
      cleanupPending: true,
      errorCode: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    },
  }));
  const op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  await f.engine.finish(op);
  expect(await f.engine.finish(op)).toMatchObject({ data: { result: { outcome: 'CANCELLED' } } });
  expect(f.room.state.phase).toBe('GUIDANCE');
});
it('never grants a start after the last adapter exceeded its attempt timeout', async () => {
  vi.useFakeTimers();
  let release!: (r: SessionCleanupResult) => void;
  let captured!: SessionCleanupRequest;
  try {
    const f = fixture();
    f.board
      .mockImplementationOnce(async (r) => ack(r))
      .mockImplementationOnce(async (r) => ack(r))
      .mockImplementationOnce((r) => {
        captured = r;
        return new Promise<SessionCleanupResult>((resolve) => {
          release = resolve;
        });
      });
    const op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
    const finishing = f.engine.finish(op);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await finishing).toMatchObject({ data: { result: { outcome: 'CANCELLING' } } });
    release(ack(captured));
    await Promise.resolve();
    await f.engine.finish(op);
    expect(await f.engine.finish(op)).toMatchObject({ data: { result: { outcome: 'CANCELLED' } } });
  } finally {
    if (release) {
      release(ack(captured));
      await vi.advanceTimersByTimeAsync(0);
    }
    vi.useRealTimers();
  }
});
it('rotates and reports thrown authority failures while another Workspace progresses', async () => {
  const f = fixture(),
    healthy = fixture();
  healthy.room.state.workspaceId = id(99);
  const bad = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  healthy.room.state.phase = 'ACTIVITY';
  healthy.room.state.round = { roundId: randomUUID(), deadline: '2099-01-01T00:00:00Z' };
  healthy.room.state.groups = new Map([
    [
      healthy.discussionId,
      {
        groupId: healthy.discussionId,
        name: 'Activity',
        state: 'OPEN',
        mode: 'ACTIVITY',
        roundId: healthy.room.state.round.roundId,
        rosterParticipantIds: [healthy.a.participantId],
      },
    ],
  ]);
  const good = f.engine.accept(
    healthy.room,
    healthy.a,
    'leave',
    {
      ...healthy.envelope(healthy.a),
      payload: { roundId: healthy.room.state.round.roundId, groupId: healthy.discussionId },
    },
    healthy.gate,
  );
  f.run.mockImplementation(async (room, work) => {
    if (room === f.room) throw new Error('authority unavailable');
    return work(healthy.gate);
  });
  await f.engine.sweep();
  await f.engine.sweep();
  expect(f.report).toHaveBeenCalledWith('DEPENDENCY_UNAVAILABLE');
  expect(f.a.scopeTransitionPending).toBe(true);
  expect(healthy.a.scopeTransitionPending).toBeUndefined();
  expect(await f.engine.finish(good)).toMatchObject({ data: { result: { outcome: 'LEFT' } } });
  f.run.mockImplementation(async (_room, work) => work(f.gate));
  await f.engine.finish(bad);
});
it('completes after deny is confirmed while tracking remaining byte cleanup separately', async () => {
  const f = fixture();
  f.board.mockImplementation(async (r) => ({
    ...ack(r),
    outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: true },
  }));
  const op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  expect(await f.engine.finish(op)).toMatchObject({
    data: { status: 'completed', result: { outcome: 'STARTED', cleanupPending: true } },
  });
  const round = f.room.state.round;
  f.board.mockImplementation(async (r) => ack(r));
  expect(await f.engine.finish(op)).toMatchObject({
    data: { result: { outcome: 'STARTED', cleanupPending: false } },
  });
  expect(f.room.state.round).toBe(round);
});
it('does not mutate a replacement generation when old start finishes cancelling', async () => {
  const f = fixture(),
    op = f.engine.accept(f.room, f.host, 'start', f.start(), f.gate);
  f.engine.detach(f.a);
  f.a.callGeneration++;
  f.a.audienceEpoch++;
  f.a.scope = { type: 'MAIN' };
  const generation = f.a.callGeneration,
    audience = f.a.audienceEpoch;
  await f.engine.finish(op);
  await f.engine.finish(op);
  expect(f.a).toMatchObject({
    callGeneration: generation,
    audienceEpoch: audience,
    scope: { type: 'MAIN' },
  });
  expect(f.a.scopeTransitionPending).toBeUndefined();
  expect(f.room.state.phase).toBe('GUIDANCE');
});
it('rotates unfinished maintenance operations so eight blocked records cannot starve a later one', async () => {
  const f = fixture(),
    fixtures = Array.from({ length: 9 }, () => fixture());
  // Each operation has a different epoch/group. Keep eight group scopes denied.
  const denied = new Set<string>(fixtures.slice(0, 8).map((x) => x.discussionId));
  f.board.mockImplementation(async (r) =>
    r.target.type === 'PARTICIPANT_SCOPE' &&
    r.target.scope.type === 'GROUP' &&
    denied.has(r.target.scope.groupId)
      ? {
          ...ack(r),
          outcome: {
            permissionRevoked: false,
            pendingInvalidated: false,
            cleanupPending: true,
            errorCode: 'DEPENDENCY_UNAVAILABLE',
            retryable: false,
          },
        }
      : ack(r),
  );
  for (const x of fixtures) {
    x.room.state.phase = 'ACTIVITY';
    x.room.state.round = { roundId: randomUUID(), deadline: '2099-01-01T00:00:00Z' };
    x.room.state.groups = new Map([
      [
        x.discussionId,
        {
          groupId: x.discussionId,
          name: 'Activity',
          state: 'OPEN',
          mode: 'ACTIVITY',
          roundId: x.room.state.round.roundId,
          rosterParticipantIds: [x.a.participantId],
        },
      ],
    ]);
    f.engine.accept(
      x.room,
      x.a,
      'leave',
      {
        ...x.envelope(x.a),
        payload: { roundId: x.room.state.round.roundId, groupId: x.discussionId },
      },
      x.gate,
    );
  }
  await f.engine.sweep();
  await f.engine.sweep();
  expect(fixtures[8]!.a.scopeTransitionPending).toBeUndefined();
  expect(fixtures[0]!.a.scopeTransitionPending).toBe(true);
});
