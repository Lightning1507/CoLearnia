import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SessionCleanupRequest, SessionCleanupResult } from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { createHostTransfer } from './host-transfer.js';
import { resolveSessionPolicyContext } from '../policy/session-policy.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
const ack = (r: SessionCleanupRequest): SessionCleanupResult => {
  const { reason: _reason, ...identity } = r;
  void _reason;
  return {
    ...identity,
    outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
  };
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
function fixture() {
  const peers = [1, 2, 3].map((n) => ({
    participantId: id(n),
    displayName: `User ${n}`,
    auth: { userId: id(n + 10), authSessionId: id(n + 20), expiresAt: '2099-01-01T00:00:00Z' },
    access: {
      workspaceId: id(40),
      channelId: id(41),
      channelType: 'LIVE' as const,
      membershipId: id(n + 30),
      membershipIncarnation: 1,
      membershipRevision: 0,
      channelRevision: 0,
      canReadContent: true,
      canManageChannel: false,
    },
    callGeneration: n,
    audienceEpoch: 0,
    connected: true,
    blocked: false,
    scope: { type: 'MAIN' as const },
  }));
  const participants = peers.map(
    (p) => ({ ...p, currentAccess: { ...p.access } }) as PolicyParticipant,
  );
  const [host, target, other] = participants as [
    PolicyParticipant,
    PolicyParticipant,
    PolicyParticipant,
  ];
  const room = {
    state: {
      sessionId: id(50),
      epoch: randomUUID(),
      workspaceId: id(40),
      channelId: id(41),
      state: 'ACTIVE',
      phase: 'GUIDANCE',
      policyRevision: 0,
      hostParticipantId: host.participantId,
      helpingGroupId: null,
      round: null,
      participants: new Map(participants.map((p) => [p.participantId, p])),
      groups: new Map(),
    } as SessionPolicyState,
  };
  const gate = { assertHeld() {}, current: (p: PolicyParticipant) => p.connected && !p.blocked };
  const media = vi.fn(ack);
  const board = vi.fn(async (r: SessionCleanupRequest) => ack(r));
  const save = vi.fn(async (_p: PolicyParticipant | null) => {
    void _p;
  });
  const engine = createHostTransfer({
    cleanup: { media: { revoke: media }, board, messaging: async (r) => ack(r) },
    run: async (_room, work) => work(gate),
    fail(code): never {
      throw Object.assign(new Error(code), { code });
    },
    now: Date.now,
    changed() {},
    detach() {},
    committed() {},
    write: (_room, p) => {
      let started = false,
        confirmed = false;
      return {
        inspect: () => ({ started, confirmed }),
        async run(guard) {
          guard();
          if (!confirmed) {
            started = true;
            await save(p);
            guard();
            confirmed = true;
          }
        },
      };
    },
  });
  const command = () => ({
    requestId: randomUUID(),
    sessionId: room.state.sessionId,
    epoch: room.state.epoch,
    callGeneration: host.callGeneration,
    expectedPolicyRevision: room.state.policyRevision,
    payload: { targetParticipantId: target.participantId },
  });
  const group = (mode: 'DISCUSSION' | 'ACTIVITY', p = target, roster = [p.participantId]) => {
    const groupId = randomUUID(),
      roundId = randomUUID();
    room.state.groups = new Map([
      [
        groupId,
        mode === 'DISCUSSION'
          ? {
              groupId,
              mode,
              name: 'Nhóm',
              state: 'OPEN',
              rosterParticipantIds: roster,
              hasHadMember: true,
            }
          : { groupId, mode, name: 'Nhóm', state: 'OPEN', rosterParticipantIds: roster, roundId },
      ],
    ]);
    if (mode === 'ACTIVITY') {
      room.state.phase = 'ACTIVITY';
      room.state.round = { roundId, deadline: '2099-01-01T00:00:00Z' };
    }
    p.scope = { type: 'GROUP', groupId };
    return groupId;
  };
  return { engine, room, host, target, other, gate, command, media, board, save, group };
}

describe('official host transfer', () => {
  it('elects an ACTIVITY member into MAIN after old role and scope cleanup without changing the round or others', async () => {
    const f = fixture();
    const groupId = f.group('ACTIVITY', f.target, [f.target.participantId, f.other.participantId]);
    f.other.scope = { type: 'GROUP', groupId };
    f.host.scope = { type: 'GROUP', groupId };
    f.host.connected = false;
    f.room.state.helpingGroupId = groupId;
    const round = f.room.state.round;
    const op = f.engine.elect(f.room, f.target, f.gate, f.host);
    await f.engine.finish(op);
    expect(f.room.state.hostParticipantId).toBe(f.target.participantId);
    expect(f.target.scope).toEqual({ type: 'MAIN' });
    expect(f.other.scope).toEqual({ type: 'GROUP', groupId });
    expect(f.room.state.round).toBe(round);
    expect(f.room.state.helpingGroupId).toBeNull();
    expect(
      f.media.mock.calls.some(
        ([r]) =>
          r.target.type === 'PARTICIPANT_SCOPE' &&
          r.target.participantId === f.target.participantId,
      ),
    ).toBe(true);
    expect(
      f.media.mock.calls.some(
        ([r]) => r.target.type === 'PARTICIPANT' && r.target.participantId === f.host.participantId,
      ),
    ).toBe(true);
  });
  it.each([false, true])(
    'restores an independently assigned helping host only after GROUP cleanup; delayed=%s',
    async (delayed) => {
      const f = fixture(),
        held = deferred<SessionCleanupResult>();
      const groupId = f.group('ACTIVITY', f.host, [f.host.participantId, f.other.participantId]);
      f.other.scope = { type: 'GROUP', groupId };
      f.room.state.helpingGroupId = groupId;
      const context = () =>
        resolveSessionPolicyContext({
          session: f.room.state,
          request: {
            auth: f.host.auth,
            sessionId: f.room.state.sessionId,
            epoch: f.room.state.epoch,
            callGeneration: f.host.callGeneration,
          },
          access: f.host.currentAccess,
          nowMs: Date.now(),
        });
      expect(context().ok).toBe(true);
      const round = f.room.state.round;
      f.board.mockImplementationOnce(() => held.promise);
      const op = f.engine.accept(f.room, f.host, f.command(), f.gate);
      const task = f.engine.finish(op);
      await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
      f.target.connected = false;
      if (delayed)
        f.board.mockImplementationOnce(async (r) => ({
          ...ack(r),
          outcome: {
            permissionRevoked: false,
            pendingInvalidated: false,
            cleanupPending: true,
            errorCode: 'DEPENDENCY_UNAVAILABLE',
            retryable: false,
          },
        }));
      held.resolve(ack(f.board.mock.calls[0]![0]));
      expect(await task).toMatchObject({ data: { status: 'pending' } });
      expect(f.room.state.hostParticipantId).toBeNull();
      expect(f.save).not.toHaveBeenCalled();
      if (delayed) {
        expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'pending' } });
        expect(f.room.state.hostParticipantId).toBeNull();
        expect(f.save).not.toHaveBeenCalled();
      }
      await f.engine.finish(op);
      expect(f.room.state.hostParticipantId).toBe(f.host.participantId);
      expect(context()).toMatchObject({
        ok: true,
        context: { role: 'HOST', scope: { type: 'MAIN' } },
      });
      expect(f.room.state.helpingGroupId).toBeNull();
      expect(
        f.media.mock.calls.some(
          ([r]) =>
            r.target.type === 'PARTICIPANT_SCOPE' &&
            r.target.participantId === f.host.participantId &&
            r.target.scope.type === 'GROUP' &&
            r.target.scope.groupId === groupId,
        ),
      ).toBe(true);
      expect(f.other.scope).toEqual({ type: 'GROUP', groupId });
      expect(f.room.state.round).toBe(round);
    },
  );
  it.each(['member', 'self', 'stale', 'pending target'] as const)(
    'rejects %s before revoking any role',
    (reason) => {
      const f = fixture(),
        input = f.command();
      if (reason === 'self') input.payload.targetParticipantId = f.host.participantId;
      if (reason === 'stale') input.expectedPolicyRevision++;
      if (reason === 'pending target') f.target.scopeTransitionPending = true;
      expect(() =>
        f.engine.accept(f.room, reason === 'member' ? f.other : f.host, input, f.gate),
      ).toThrow();
      expect(f.room.state.hostParticipantId).toBe(f.host.participantId);
      expect(f.media).not.toHaveBeenCalled();
    },
  );

  it('settles cleanup without regranting host after the session ends', async () => {
    const f = fixture(),
      held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const op = f.engine.accept(f.room, f.host, f.command(), f.gate),
      task = f.engine.finish(op);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
    f.room.state.state = 'ENDED';
    held.resolve(ack(f.board.mock.calls[0]![0]));
    expect(await task).toMatchObject({ error: { code: 'SESSION_ENDED' } });
    expect(f.room.state.hostParticipantId).toBeNull();
    expect(f.save).not.toHaveBeenCalled();
    await expect(f.engine.sweep()).resolves.toEqual(new Set());
  });
  it.each(['DISCUSSION', 'ACTIVITY'] as const)(
    'moves target from %s without changing another member or round',
    async (mode) => {
      const f = fixture();
      const groupId = f.group(mode);
      f.other.scope = { type: 'GROUP', groupId };
      const before = { ...f.other },
        round = f.room.state.round;
      const op = f.engine.accept(f.room, f.host, f.command(), f.gate);
      expect(f.room.state.hostParticipantId).toBeNull();
      expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'completed' } });
      expect(f.target.scope).toEqual({ type: 'MAIN' });
      expect(f.target.scopeTransitionPending).toBeUndefined();
      expect(f.room.state.hostParticipantId).toBe(f.target.participantId);
      expect(f.other).toEqual(before);
      expect(f.room.state.round).toBe(round);
      expect(f.media.mock.calls.map(([r]) => r.target.type)).toEqual([
        'PARTICIPANT_SCOPE',
        'HOST_ROLE',
      ]);
    },
  );

  it('deduplicates concurrent retries while role cleanup is slow', async () => {
    const f = fixture(),
      held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const input = f.command(),
      op = f.engine.accept(f.room, f.host, input, f.gate);
    const first = f.engine.finish(op),
      second = f.engine.finish(f.engine.accept(f.room, f.host, input, f.gate));
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledTimes(1));
    expect(f.save).not.toHaveBeenCalled();
    expect(f.room.state.hostParticipantId).toBeNull();
    held.resolve(ack(f.board.mock.calls[0]![0]));
    expect(await second).toEqual(await first);
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(await f.engine.finish(op)).toEqual(await first);
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(() =>
      f.engine.accept(
        f.room,
        f.host,
        { ...input, payload: { targetParticipantId: f.other.participantId } },
        f.gate,
      ),
    ).toThrow('CONFLICT');
  });

  it.each(['revoked', 'disconnected', 'new generation'] as const)(
    'does not grant a %s target after delayed cleanup',
    async (cause) => {
      const f = fixture(),
        held = deferred<SessionCleanupResult>();
      f.group('DISCUSSION');
      f.board.mockImplementationOnce(() => held.promise);
      const op = f.engine.accept(f.room, f.host, f.command(), f.gate),
        running = f.engine.finish(op);
      await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
      if (cause === 'revoked') f.target.blocked = true;
      else if (cause === 'disconnected') {
        f.target.connected = false;
        f.engine.detach(f.target);
      } else {
        f.engine.detach(f.target);
        f.target.callGeneration++;
        f.target.scopeTransitionPending = true;
      }
      held.resolve(ack(f.board.mock.calls[0]![0]));
      expect(await running).toMatchObject({ error: { code: 'FORBIDDEN' } });
      expect(f.room.state.hostParticipantId).toBe(f.host.participantId);
      expect(f.save).toHaveBeenCalledWith(f.host);
      expect(f.target.blocked).toBe(cause === 'revoked');
      if (cause === 'new generation') expect(f.target.scopeTransitionPending).toBe(true);
    },
  );

  it('retains pending cleanup for retry with the same identity and no DB write', async () => {
    const f = fixture();
    f.board.mockImplementationOnce(async (r) => ({
      ...ack(r),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        retryable: false,
      },
    }));
    const op = f.engine.accept(f.room, f.host, f.command(), f.gate);
    expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'pending' } });
    expect(f.save).not.toHaveBeenCalled();
    expect(await f.engine.finish(op)).toMatchObject({ data: { status: 'completed' } });
    expect(f.board.mock.calls[1]![0]).toEqual(f.board.mock.calls[0]![0]);
    expect(f.save).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    'revokes help-only access but preserves independent membership: %s',
    async (independent) => {
      const f = fixture();
      const groupId = f.group(
        'ACTIVITY',
        f.host,
        independent ? [f.host.participantId] : [f.other.participantId],
      );
      f.room.state.helpingGroupId = groupId;
      await f.engine.finish(f.engine.accept(f.room, f.host, f.command(), f.gate));
      expect(f.room.state.helpingGroupId).toBeNull();
      expect(f.host.scope).toEqual(independent ? { type: 'GROUP', groupId } : { type: 'MAIN' });
      expect(f.media.mock.calls.some(([r]) => r.target.type === 'PARTICIPANT_SCOPE')).toBe(
        !independent,
      );
    },
  );

  it('does not restore a revoked actor when the target also becomes unavailable', async () => {
    const f = fixture(),
      held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const running = f.engine.finish(f.engine.accept(f.room, f.host, f.command(), f.gate));
    await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
    f.host.blocked = true;
    held.resolve(ack(f.board.mock.calls[0]![0]));
    expect(await running).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(f.room.state.hostParticipantId).toBeNull();
    expect(f.host.blocked).toBe(true);
    expect(f.save).toHaveBeenCalledWith(null);
  });
});
