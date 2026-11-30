import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { SessionCleanupRequest, SessionCleanupResult } from '@colearnia/contracts';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';
import { createDiscussionLifecycle } from './discussion-lifecycle.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';

const id = (n: number) => n.toString(16).padStart(24, '0');
function fixture() {
  const run = vi.fn(async () => {});
  const participants = new Map<string, PolicyParticipant>();
  for (const n of [1, 2, 3, 4]) {
    const auth = { userId: id(n), authSessionId: id(n + 10), expiresAt: '2099-01-01T00:00:00Z' };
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
    participants.set(id(n), {
      participantId: id(n),
      displayName: `User ${n}`,
      auth,
      access,
      currentAccess: access,
      callGeneration: n,
      audienceEpoch: 0,
      connected: true,
      blocked: false,
      scope: { type: 'MAIN' },
    });
  }
  const room = {
    state: {
      sessionId: id(50),
      workspaceId: id(20),
      channelId: id(21),
      epoch: randomUUID(),
      state: 'ACTIVE',
      phase: 'GUIDANCE',
      policyRevision: 0,
      hostParticipantId: id(1),
      helpingGroupId: null,
      round: null,
      participants,
      groups: new Map(),
    } as SessionPolicyState,
  };
  const ack = (request: SessionCleanupRequest): SessionCleanupResult => {
    const { reason: _reason, ...identity } = request;
    void _reason;
    return {
      ...identity,
      outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
    };
  };
  const media = vi.fn(ack);
  const messaging = vi.fn(async (request: SessionCleanupRequest) => ack(request));
  const board = vi.fn(async (request: SessionCleanupRequest) => ack(request));
  const fail = (code: string): never => {
    throw new Error(code);
  };
  const engine = createDiscussionLifecycle({
    cleanup: { media: { revoke: media }, messaging, board },
    fail,
    changed: vi.fn(),
    async run<T>(_room: unknown, work: (gate: { assertHeld(): void }) => T | Promise<T>) {
      await run();
      return work({ assertHeld() {} });
    },
    isCurrent: (_room, participant) =>
      participants.get(participant.participantId) === participant && participant.connected,
    now: Date.now,
  });
  const command = (n: number) => ({
    requestId: randomUUID(),
    sessionId: room.state.sessionId,
    epoch: room.state.epoch,
    callGeneration: n,
    expectedPolicyRevision: room.state.policyRevision,
  });
  const create = (roster = [2, 3]) =>
    engine.accept(
      room,
      participants.get(id(2))!,
      'create',
      {
        ...command(2),
        payload: { name: 'Nhóm học', purpose: 'Giải bài', rosterParticipantIds: roster.map(id) },
      },
      { assertHeld() {} },
    );
  return { engine, room, participants, command, create, media, messaging, board, ack, run };
}

describe('DISCUSSION lifecycle', () => {
  it.each(['BUSY', 'TIMEOUT'] as const)(
    'retains automatic close for retry after %s without discarding its cleanup',
    async (code) => {
      const f = fixture();
      const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
      const p = f.participants.get(id(2))!;
      await f.engine.finish(
        f.engine.accept(
          f.room,
          p,
          'join',
          { ...f.command(2), payload: { groupId } },
          { assertHeld() {} },
        ),
      );
      p.connected = false;
      f.engine.detach(f.room, p);
      f.run.mockRejectedValueOnce(new CoordinationError(code));
      expect(await f.engine.sweep()).toContain(f.room.state.workspaceId);
      expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSING');
      await f.engine.sweep();
      expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSED');
    },
  );

  it('does not clear an independent authority deny when scope cleanup finishes', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    const p = f.participants.get(id(2))!;
    const record = f.engine.accept(
      f.room,
      p,
      'join',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    p.blocked = true;
    await f.engine.finish(record);
    expect(p.blocked).toBe(true);
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(p.scopeTransitionPending).toBeUndefined();
  });
  it('bounds close-all cleanup instead of waiting two seconds for every group', async () => {
    const f = fixture();
    for (let i = 0; i < 6; i++) await f.engine.finish(f.create());
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.board.mockImplementation(async (r) => {
      await wait;
      return f.ack(r);
    });
    const record = f.engine.accept(
      f.room,
      f.participants.get(id(1))!,
      'closeAll',
      { ...f.command(1), payload: {} },
      { assertHeld() {} },
    );
    const started = performance.now();
    expect((await f.engine.finish(record)).data!.status).toBe('pending');
    expect(performance.now() - started).toBeLessThan(5000);
    release();
    await vi.waitFor(async () =>
      expect((await f.engine.finish(record)).data!.status).toBe('completed'),
    );
  });
  it('returns healthy peers to MAIN when another peer disconnects during host close', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    for (const n of [2, 3])
      await f.engine.finish(
        f.engine.accept(
          f.room,
          f.participants.get(id(n))!,
          'join',
          { ...f.command(n), payload: { groupId } },
          { assertHeld() {} },
        ),
      );
    let release!: () => void;
    f.board.mockImplementationOnce(async (r) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return f.ack(r);
    });
    const record = f.engine.accept(
      f.room,
      f.participants.get(id(1))!,
      'close',
      { ...f.command(1), payload: { groupId } },
      { assertHeld() {} },
    );
    const closing = f.engine.finish(record);
    await vi.waitFor(() => expect(release).toBeDefined());
    const lost = f.participants.get(id(2))!;
    lost.connected = false;
    f.engine.detach(f.room, lost);
    release();
    expect((await closing).data!.status).toBe('completed');
    expect(f.participants.get(id(3))!.scope).toEqual({ type: 'MAIN' });
    expect(f.participants.get(id(3))!.blocked).toBe(false);
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSED');
  });
  it('serializes two overlapping departures and closes the formerly occupied group', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    for (const n of [2, 3])
      await f.engine.finish(
        f.engine.accept(
          f.room,
          f.participants.get(id(n))!,
          'join',
          { ...f.command(n), payload: { groupId } },
          { assertHeld() {} },
        ),
      );
    const a = f.engine.accept(
      f.room,
      f.participants.get(id(2))!,
      'leave',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    const b = f.engine.accept(
      f.room,
      f.participants.get(id(3))!,
      'leave',
      { ...f.command(3), payload: { groupId } },
      { assertHeld() {} },
    );
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSING');
    await Promise.all([f.engine.finish(a), f.engine.finish(b)]);
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSED');
    expect(f.participants.get(id(2))!.scope).toEqual({ type: 'MAIN' });
    expect(f.participants.get(id(3))!.scope).toEqual({ type: 'MAIN' });
  });

  it('does not grant a pending join into a group closed by the host', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    const p = f.participants.get(id(2))!;
    const join = f.engine.accept(
      f.room,
      p,
      'join',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    const close = f.engine.accept(
      f.room,
      f.participants.get(id(1))!,
      'close',
      { ...f.command(1), payload: { groupId } },
      { assertHeld() {} },
    );
    await f.engine.finish(close);
    expect((await f.engine.finish(join)).error?.code).toBe('CONFLICT');
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(p.blocked).toBe(false);
  });

  it('retries failed cleanup once for concurrent replays and retains exact cleanup identities', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    const p = f.participants.get(id(2))!;
    f.board.mockImplementationOnce(async (r) => ({
      ...f.ack(r),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        retryable: false,
      },
    }));
    const record = f.engine.accept(
      f.room,
      p,
      'join',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    expect((await f.engine.finish(record)).data!.status).toBe('pending');
    expect(p.scopeTransitionPending).toBe(true);
    const [a, b] = await Promise.all([f.engine.finish(record), f.engine.finish(record)]);
    expect(a).toEqual(b);
    expect(a.data!.status).toBe('completed');
    expect(f.board).toHaveBeenCalledTimes(2);
    expect(f.board.mock.calls[0]![0]).toEqual(f.board.mock.calls[1]![0]);
    expect(f.board.mock.calls[0]![0].target).toEqual({
      type: 'PARTICIPANT_SCOPE',
      participantId: p.participantId,
      scope: { type: 'MAIN' },
      audienceEpoch: 0,
    });
  });

  it('separates revoked authority from deferred bytes and never re-grants after disconnect', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    const p = f.participants.get(id(2))!;
    f.board.mockImplementationOnce(async (r) => ({
      ...f.ack(r),
      outcome: {
        permissionRevoked: true,
        pendingInvalidated: true,
        cleanupPending: true,
      },
    }));
    const record = f.engine.accept(
      f.room,
      p,
      'join',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    expect((await f.engine.finish(record)).data).toMatchObject({
      status: 'completed',
      result: { cleanupPending: true },
    });
    p.connected = false;
    f.engine.detach(f.room, p);
    p.callGeneration++;
    p.connected = true;
    p.scope = { type: 'MAIN' };
    await f.engine.sweep();
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(p.callGeneration).toBe(3);
    expect((await f.engine.finish(record)).data!.result.cleanupPending).toBe(false);
    expect(f.board.mock.calls[1]![0]).toEqual(f.board.mock.calls[0]![0]);
  });

  it('limits close-all to the host and leaves another group untouched by a single close', async () => {
    const f = fixture();
    const first = (await f.engine.finish(f.create([2]))).data!.result.groupId!;
    const second = (await f.engine.finish(f.create([3]))).data!.result.groupId!;
    expect(() =>
      f.engine.accept(
        f.room,
        f.participants.get(id(2))!,
        'closeAll',
        { ...f.command(2), payload: {} },
        { assertHeld() {} },
      ),
    ).toThrow('FORBIDDEN');
    await f.engine.finish(
      f.engine.accept(
        f.room,
        f.participants.get(id(1))!,
        'close',
        { ...f.command(1), payload: { groupId: first } },
        { assertHeld() {} },
      ),
    );
    expect(f.room.state.groups.get(second)!.state).toBe('OPEN');
    await f.engine.finish(
      f.engine.accept(
        f.room,
        f.participants.get(id(1))!,
        'closeAll',
        { ...f.command(1), payload: {} },
        { assertHeld() {} },
      ),
    );
    expect(f.room.state.groups.get(second)!.state).toBe('CLOSED');
  });
  it('creates once without moving roster, preserves an unoccupied group', async () => {
    const f = fixture();
    const input = {
      ...f.command(2),
      payload: { name: 'N', purpose: 'P', rosterParticipantIds: [id(2)] },
    };
    const first = f.engine.accept(f.room, f.participants.get(id(2))!, 'create', input, {
      assertHeld() {},
    });
    const retry = f.engine.accept(f.room, f.participants.get(id(2))!, 'create', input, {
      assertHeld() {},
    });
    expect(await f.engine.finish(first)).toEqual(await f.engine.finish(retry));
    expect(f.room.state.groups.size).toBe(1);
    expect(f.participants.get(id(2))!.scope).toEqual({ type: 'MAIN' });
    expect(f.media).not.toHaveBeenCalled();
  });

  it('cleans old participant resources before join and closes only a previously occupied empty group', async () => {
    const f = fixture();
    const created = await f.engine.finish(f.create());
    const groupId = created.data!.result.groupId!;
    const p = f.participants.get(id(2))!;
    const joined = f.engine.accept(
      f.room,
      p,
      'join',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    expect(p.scopeTransitionPending).toBe(true);
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(f.media).toHaveBeenCalledOnce();
    await f.engine.finish(joined);
    expect(p.blocked).toBe(false);
    expect(p.scope).toEqual({ type: 'GROUP', groupId });
    const leave = f.engine.accept(
      f.room,
      p,
      'leave',
      { ...f.command(2), payload: { groupId } },
      { assertHeld() {} },
    );
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSING');
    await f.engine.finish(leave);
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSED');
    expect(f.media.mock.calls.some(([r]) => r.target.type === 'SCOPE')).toBe(true);
    expect(() =>
      f.engine.accept(
        f.room,
        p,
        'join',
        { ...f.command(2), payload: { groupId } },
        { assertHeld() {} },
      ),
    ).toThrow();
  });

  it('rejects outsiders, host entry, stale revisions, duplicate roster and wrong phase', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    for (const n of [1, 4])
      expect(() =>
        f.engine.accept(
          f.room,
          f.participants.get(id(n))!,
          'join',
          { ...f.command(n), payload: { groupId } },
          { assertHeld() {} },
        ),
      ).toThrow('FORBIDDEN');
    expect(() => f.create([2, 2])).toThrow();
    for (const mismatch of [
      { epoch: randomUUID() },
      { callGeneration: 99 },
      { sessionId: id(99) },
    ]) {
      expect(() =>
        f.engine.accept(
          f.room,
          f.participants.get(id(2))!,
          'join',
          { ...f.command(2), ...mismatch, payload: { groupId } },
          { assertHeld() {} },
        ),
      ).toThrow('CONFLICT');
    }
    const stale = { ...f.command(2), expectedPolicyRevision: 0, payload: { groupId } };
    expect(() =>
      f.engine.accept(f.room, f.participants.get(id(2))!, 'join', stale, { assertHeld() {} }),
    ).toThrow('CONFLICT');
    f.room.state.phase = 'ACTIVITY';
    expect(() => f.create()).toThrow('CONFLICT');
  });

  it('keeps other members and shared board when a member leaves, closes immediately on last disconnect', async () => {
    const f = fixture();
    const groupId = (await f.engine.finish(f.create())).data!.result.groupId!;
    for (const n of [2, 3])
      await f.engine.finish(
        f.engine.accept(
          f.room,
          f.participants.get(id(n))!,
          'join',
          { ...f.command(n), payload: { groupId } },
          { assertHeld() {} },
        ),
      );
    f.board.mockClear();
    await f.engine.finish(
      f.engine.accept(
        f.room,
        f.participants.get(id(2))!,
        'leave',
        { ...f.command(2), payload: { groupId } },
        { assertHeld() {} },
      ),
    );
    expect(f.room.state.groups.get(groupId)!.state).toBe('OPEN');
    expect(f.board.mock.calls.every(([r]) => r.target.type === 'PARTICIPANT_SCOPE')).toBe(true);
    const p = f.participants.get(id(3))!;
    p.connected = false;
    f.engine.detach(f.room, p);
    expect(p.scope).toEqual({ type: 'MAIN' });
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSING');
    await f.engine.sweep();
    expect(f.room.state.groups.get(groupId)!.state).toBe('CLOSED');
  });
});
