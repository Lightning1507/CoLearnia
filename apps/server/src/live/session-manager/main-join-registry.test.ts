import { randomUUID } from 'node:crypto';
import { Types, mongo } from 'mongoose';
import type { types as MediaTypes } from 'mediasoup';
import type {
  AuthenticatedContext,
  ChannelAccessStamp,
  SessionProjection,
  SessionCleanupRequest,
  SessionCleanupResult,
} from '@colearnia/contracts';
import { screenAcquireAckSchema, sessionJoinAckSchema } from '@colearnia/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoordinationError, createOperationCoordinator } from '../../lib/operation-coordinator.js';
import { createMainJoinRegistry, MainJoinError } from './main-join-registry.js';
import { createAccessRevocationCoordinator } from '../../workspaces/access-revocation.js';
import { attachScreenShareSocket } from './screen-share-signaling.js';
import { canReceiveMedia } from '../policy/session-policy.js';
import type { PolicyParticipant, SessionPolicyState } from '../policy/session-policy.js';

const registries: ReturnType<typeof createMainJoinRegistry>[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.close();
});
const id = () => new Types.ObjectId().toHexString();
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function setup(
  limits: Parameters<typeof createMainJoinRegistry>[0]['limits'] = {},
  revocationCleanup?: Parameters<typeof createMainJoinRegistry>[0]['revocationCleanup'],
  revokedAuthSessions?: Parameters<
    typeof createMainJoinRegistry
  >[0]['accessRevocations']['revokedAuthSessions'],
  endCleanup?: Parameters<typeof createMainJoinRegistry>[0]['endCleanup'] | null,
  reconnectCleanup?: Parameters<typeof createMainJoinRegistry>[0]['reconnectCleanup'],
  leaveParticipant?: Parameters<typeof createMainJoinRegistry>[0]['leaveParticipant'],
  projectionPorts: Pick<
    Parameters<typeof createMainJoinRegistry>[0],
    'publishProjection' | 'projectionFailed'
  > = {},
) {
  let time = Date.UTC(2026, 10, 10);
  const target = { workspaceId: id(), channelId: id() };
  const principal = (): AuthenticatedContext => ({
    userId: id(),
    authSessionId: id(),
    expiresAt: new Date(time + 3600_000).toISOString(),
  });
  const auth = principal();
  const access = (identity: AuthenticatedContext, destination = target): ChannelAccessStamp => ({
    ...destination,
    channelType: 'LIVE',
    membershipId: identity.userId,
    membershipIncarnation: 1,
    membershipRevision: 0,
    channelRevision: 0,
    canReadContent: true,
    canManageChannel: false,
  });
  const resolveAuthority = vi.fn(
    async (identity: AuthenticatedContext, destination: typeof target) => ({
      auth: { ...identity },
      access: access(identity, destination),
      displayName: 'Sinh viên',
    }),
  );
  const isAuthorityCurrent = vi.fn<
    Parameters<typeof createMainJoinRegistry>[0]['isAuthorityCurrent']
  >(() => true);
  const routers: MediaTypes.Router[] = [];
  const createRouter = vi.fn(async () => {
    const router = {
      id: randomUUID(),
      closed: false,
      close: vi.fn(function (this: { closed: boolean }) {
        this.closed = true;
      }),
    } as unknown as MediaTypes.Router;
    routers.push(router);
    return router;
  });
  const repository = {
    changeHost: vi.fn<
      NonNullable<Parameters<typeof createMainJoinRegistry>[0]['repository']['changeHost']>
    >(async (input) => ({ revision: input.expectedRevision + 1 })),
    readMutation: vi.fn<Parameters<typeof createMainJoinRegistry>[0]['repository']['readMutation']>(
      async () => ({ version: null, participant: null, activeParticipants: 0 }),
    ),
    beginEnding: vi.fn(async (input: { expectedRevision: number }) => ({
      revision: input.expectedRevision + 1,
    })),
    completeEnding: vi.fn(async (input: { expectedRevision: number }) => ({
      revision: input.expectedRevision + 1,
    })),
    create: vi.fn(async (input: { sessionId: Types.ObjectId; participantId: Types.ObjectId }) => ({
      sessionId: input.sessionId,
      participantId: input.participantId,
      revision: 0,
    })),
    join: vi.fn(async (input: { participantId: Types.ObjectId; expectedRevision: number }) => ({
      participantId: input.participantId,
      revision: input.expectedRevision + 1,
    })),
  };
  const coordinator = createOperationCoordinator();
  const revocations = createAccessRevocationCoordinator({ coordinator });
  const revocationCohort = vi.fn(revokedAuthSessions ?? (() => [auth.authSessionId]));
  const publishTransferred = vi.fn();
  const elapsedNow = vi.fn(() => time);
  const registry = createMainJoinRegistry({
    ...projectionPorts,
    projectionVersion: () => 2,
    publishTransferred,
    coordinator,
    accessRevocations: {
      ...revocations,
      // Isolated legacy notification fixtures supply an already-captured M1 cohort.
      revokedAuthSessions: revocationCohort,
    },
    repository,
    resolveAuthority,
    isAuthorityCurrent,
    createRouter,
    now: () => time,
    elapsedNow,
    limits,
    ...(leaveParticipant ? { leaveParticipant } : {}),
    ...(revocationCleanup ? { revocationCleanup } : {}),
    ...(endCleanup === null
      ? {}
      : {
          endCleanup: endCleanup ?? {
            media: { revoke: cleanupAck },
            messaging: async (request) => cleanupAck(request),
            board: async (request) => cleanupAck(request),
          },
        }),
    ...(reconnectCleanup ? { reconnectCleanup } : {}),
  });
  registries.push(registry);
  const binding = (identity = auth) => ({
    auth: identity,
    socketId: randomUUID(),
    isConnected: () => true,
  });
  const issue = (identity = auth, destination = target, requestId = randomUUID()) =>
    registry.issue(identity, destination, { requestId });
  return {
    registry,
    elapsedNow,
    publishTransferred,
    coordinator,
    revocations,
    revocationCohort,
    auth,
    target,
    principal,
    binding,
    issue,
    resolveAuthority,
    isAuthorityCurrent,
    repository,
    routers,
    createRouter,
    access,
    advance: (milliseconds: number) => {
      time += milliseconds;
    },
  };
}

it.each(['SERVER_BUSY', 'DEPENDENCY_UNAVAILABLE'] as const)(
  'retries a transient %s projection read without disconnecting an authorized peer',
  async (code) => {
    const publishProjection = vi.fn(),
      projectionFailed = vi.fn();
    const f = setup({}, undefined, undefined, undefined, undefined, undefined, {
      publishProjection,
      projectionFailed,
    });
    const host = f.binding();
    await f.registry.join(host, { requestId: randomUUID(), ticket: (await f.issue()).ticket });
    await new Promise<void>((resolve) => setImmediate(resolve));
    publishProjection.mockClear();
    const read = vi.spyOn(f.registry, 'withContext').mockRejectedValueOnce(new MainJoinError(code));
    const peer = f.binding(f.principal());
    await f.registry.join(peer, {
      requestId: randomUUID(),
      ticket: (await f.issue(peer.auth)).ticket,
    });
    await vi.waitFor(() => expect(publishProjection).toHaveBeenCalled(), { timeout: 3000 });
    expect(read.mock.calls.length).toBeGreaterThan(1);
    expect(projectionFailed).not.toHaveBeenCalled();
  },
);

it('cancels a delayed projection retry on shutdown', async () => {
  const publishProjection = vi.fn(),
    projectionFailed = vi.fn();
  const f = setup({}, undefined, undefined, undefined, undefined, undefined, {
    publishProjection,
    projectionFailed,
  });
  const host = f.binding();
  await f.registry.join(host, { requestId: randomUUID(), ticket: (await f.issue()).ticket });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const read = vi
    .spyOn(f.registry, 'withContext')
    .mockRejectedValue(new MainJoinError('SERVER_BUSY'));
  const peer = f.binding(f.principal());
  await f.registry.join(peer, {
    requestId: randomUUID(),
    ticket: (await f.issue(peer.auth)).ticket,
  });
  await vi.waitFor(() => expect(read).toHaveBeenCalled());
  f.registry.close();
  const count = read.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(read).toHaveBeenCalledTimes(count);
  expect(projectionFailed).not.toHaveBeenCalled();
});

it('does not retry an authorization failure as a transient projection error', async () => {
  const publishProjection = vi.fn(),
    projectionFailed = vi.fn();
  const f = setup({}, undefined, undefined, undefined, undefined, undefined, {
    publishProjection,
    projectionFailed,
  });
  const host = f.binding();
  await f.registry.join(host, { requestId: randomUUID(), ticket: (await f.issue()).ticket });
  await new Promise<void>((resolve) => setImmediate(resolve));
  vi.spyOn(f.registry, 'withContext').mockRejectedValueOnce(new MainJoinError('FORBIDDEN'));
  const peer = f.binding(f.principal());
  await f.registry.join(peer, {
    requestId: randomUUID(),
    ticket: (await f.issue(peer.auth)).ticket,
  });
  await vi.waitFor(() => expect(projectionFailed).toHaveBeenCalledOnce());
});
it('settles every bounded peer authority read before releasing the Workspace gate after a failure', async () => {
  const f = setup();
  const host = f.binding();
  const joined = await f.registry.join(host, {
    requestId: randomUUID(),
    ticket: (await f.issue()).ticket,
  });
  for (let index = 0; index < 5; index++) {
    const peer = f.binding(f.principal());
    await f.registry.join(peer, {
      requestId: randomUUID(),
      ticket: (await f.issue(peer.auth)).ticket,
    });
  }
  type Authority = Awaited<ReturnType<typeof f.resolveAuthority>>;
  const reads: { auth: AuthenticatedContext; result: ReturnType<typeof deferred<Authority>> }[] =
    [];
  f.resolveAuthority.mockImplementation(async (auth) => {
    const result = deferred<Authority>();
    reads.push({ auth, result });
    return result.promise;
  });
  const use = vi.fn();
  const operation = f.registry.withContext(
    host.socketId,
    {
      sessionId: projection(joined).sessionId,
      epoch: projection(joined).epoch,
      callGeneration: joined.ack.data.result.callGeneration,
    },
    use,
  );
  void operation.catch(() => {});
  await vi.waitFor(() => expect(reads).toHaveLength(4));
  let entered = false;
  const next = f.coordinator.run({ workspaceId: f.target.workspaceId }, async () => {
    entered = true;
  });
  reads[0]!.result.reject(new MainJoinError('DEPENDENCY_UNAVAILABLE'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(entered).toBe(false);
  expect(use).not.toHaveBeenCalled();
  for (const { auth, result } of reads.slice(1))
    result.resolve({ auth, access: f.access(auth), displayName: 'Peer' });
  await expect(operation).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  await next;
  expect(entered).toBe(true);
  expect(reads).toHaveLength(4);
  expect(use).not.toHaveBeenCalled();
});

it('rechecks only the recipient persisted ACL for delivery, without exposing a peer selector', async () => {
  const f = setup();
  const host = f.binding();
  const ticket = await f.issue();
  const joined = await f.registry.join(host, { requestId: randomUUID(), ticket: ticket.ticket });
  const peer = f.binding(f.principal());
  await f.registry.join(peer, {
    requestId: randomUUID(),
    ticket: (await f.issue(peer.auth)).ticket,
  });
  const input = {
    sessionId: ticket.sessionId,
    epoch: ticket.epoch,
    callGeneration: joined.ack.data.result.callGeneration,
  };
  f.resolveAuthority.mockClear();
  await f.registry.withContext(
    host.socketId,
    input,
    (resolved, _router, _policy, _share, peers) => {
      expect(resolved.ok).toBe(true);
      expect(peers).toBeUndefined();
    },
    'RECIPIENT_DELIVERY',
  );
  expect(f.resolveAuthority).toHaveBeenCalledTimes(1);
  expect(f.resolveAuthority.mock.calls[0]![0].userId).toBe(host.auth.userId);
  f.resolveAuthority.mockRejectedValueOnce(new MainJoinError('FORBIDDEN'));
  const send = vi.fn();
  await expect(
    f.registry.withContext(host.socketId, input, send, 'RECIPIENT_DELIVERY'),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(send).not.toHaveBeenCalled();
});

function projection(
  result: Awaited<ReturnType<ReturnType<typeof createMainJoinRegistry>['join']>>,
) {
  return JSON.parse(result.parts.map((part) => part.fragment).join('')) as SessionProjection;
}

function cleanupAck(value: SessionCleanupRequest): SessionCleanupResult {
  const base = {
    operationId: value.operationId,
    sessionId: value.sessionId,
    epoch: value.epoch,
    transitionToken: value.transitionToken,
    outcome: {
      permissionRevoked: true as const,
      pendingInvalidated: true as const,
      cleanupPending: false,
    },
  };
  return 'callGeneration' in value
    ? { ...base, callGeneration: value.callGeneration, target: value.target }
    : { ...base, target: value.target };
}

async function discussionFixture(
  leaveParticipant?: Parameters<typeof createMainJoinRegistry>[0]['leaveParticipant'],
) {
  const board = vi.fn(async (request: SessionCleanupRequest) => cleanupAck(request));
  const media = vi.fn(cleanupAck);
  const adapters = {
    media: { revoke: media },
    messaging: async (r: SessionCleanupRequest) => cleanupAck(r),
    board,
  };
  const f = setup({}, adapters, undefined, adapters, adapters, leaveParticipant);
  f.resolveAuthority.mockImplementation(async (auth, destination) => ({
    auth,
    displayName: 'Sinh viên',
    access: f.access(auth, {
      workspaceId: destination.workspaceId,
      channelId: destination.channelId,
    }),
  }));
  const host = f.binding();
  const hostTicket = await f.issue();
  await f.registry.join(host, { requestId: randomUUID(), ticket: hostTicket.ticket });
  const member = f.binding(f.principal());
  const ticket = await f.issue(member.auth);
  const joined = await f.registry.join(member, { requestId: randomUUID(), ticket: ticket.ticket });
  const context = {
    sessionId: ticket.sessionId,
    epoch: ticket.epoch,
    callGeneration: joined.ack.data.result.callGeneration,
  };
  const command = async (binding = member) => {
    const result = await f.registry.eligibility(binding, {
      ...context,
      callGeneration: binding === host ? 1 : context.callGeneration,
      requestId: randomUUID(),
      payload: {},
    });
    if ('error' in result) throw new Error('Eligibility failed');
    return {
      ...context,
      callGeneration: binding === host ? 1 : context.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: result.data.result.policyRevision,
    };
  };
  const created = await f.registry.discussion(member, 'create', {
    ...(await command()),
    payload: {
      name: 'Nhóm học',
      purpose: 'Giải bài',
      rosterParticipantIds: [joined.ack.data.result.participantId],
    },
  });
  const groupId = created.data!.result.groupId!;
  return { ...f, host, member, context, joined, groupId, command, board, media };
}

describe('ACTIVITY runtime registry', () => {
  async function prepared() {
    const f = await discussionFixture();
    await f.registry.discussion(f.member, 'join', {
      ...(await f.command()),
      payload: { groupId: f.groupId },
    });
    const saved = await f.registry.saveActivityDraft(f.host, {
      ...(await f.command(f.host)),
      payload: {
        draftId: null,
        expectedDraftRevision: null,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [{ name: 'Activity', participantIds: [f.joined.ack.data.result.participantId] }],
        },
      },
    });
    const draft = saved.data.result.draft!;
    const start = {
      ...(await f.command(f.host)),
      payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
    };
    const state = async () => {
      const result = await f.registry.resync(f.host, {
        ...f.context,
        callGeneration: 1,
        requestId: randomUUID(),
        payload: {},
      });
      return JSON.parse(result.parts.map((p) => p.fragment).join('')) as SessionProjection;
    };
    return { ...f, start, state };
  }
  it('mounts help with private group policy, voluntary MAIN return and announcement timeout', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const activity = (await f.state()).groups.find((g) => g.mode === 'ACTIVITY')!;
    await expect(
      f.registry.hostControl(f.member, 'help.enter', {
        ...(await f.command()),
        payload: { groupId: activity.groupId },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await f.registry.hostControl(f.host, 'help.enter', {
      ...(await f.command(f.host)),
      payload: { groupId: activity.groupId },
    });
    expect((await f.state()).viewer.scope).toMatchObject({
      type: 'GROUP',
      groupId: activity.groupId,
    });
    const denied = f.registry.hostControl(f.host, 'announcement.start', {
      ...(await f.command(f.host)),
      payload: {},
    });
    await expect(denied).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(
      await f.registry.hostControl(f.host, 'help.leave', {
        ...(await f.command(f.host)),
        payload: {},
      }),
    ).toMatchObject({ data: { status: 'completed', result: { microphone: 'preserve' } } });
    expect((await f.state()).viewer.scope.type).toBe('MAIN');
    const started = await f.registry.hostControl(f.host, 'announcement.start', {
      ...(await f.command(f.host)),
      payload: {},
    });
    expect(started).toMatchObject({
      data: {
        status: 'completed',
        result: { announcement: { participantId: expect.any(String) } },
      },
    });
    f.advance(30_001);
    await f.registry.sweepExpired();
    // Access the server-held view; this fixture deliberately negotiates v1 projection.
    await f.registry.withContext(
      f.host.socketId,
      { ...f.context, callGeneration: 1 },
      (resolved, _router, policy) => {
        expect(resolved.ok).toBe(true);
        expect(policy!.session.announcement).toBeNull();
      },
    );
  });

  it('finishes ACTIVITY expiry while a voluntary help leave is pending', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const originalHost = (await f.state()).hostParticipantId;
    const groupId = (await f.state()).groups.find((g) => g.mode === 'ACTIVITY')!.groupId;
    await f.registry.hostControl(f.host, 'help.enter', {
      ...(await f.command(f.host)),
      payload: { groupId },
    });
    f.board.mockImplementation(async (r) => ({
      ...cleanupAck(r),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        retryable: true,
      },
    }));
    const leave = { ...(await f.command(f.host)), payload: {} };
    expect(await f.registry.hostControl(f.host, 'help.leave', leave)).toMatchObject({
      data: { status: 'pending' },
    });
    await f.registry.sweepExpired();
    await f.registry.withContext(f.member.socketId, f.context, (resolved, _router, policy) => {
      expect(resolved.ok).toBe(true);
      expect(policy!.session.hostParticipantId).toBe(originalHost);
    });
    f.advance(60_000);
    await expect(
      f.registry.resync(f.host, {
        ...f.context,
        callGeneration: 1,
        requestId: randomUUID(),
        payload: {},
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    f.board.mockImplementation(async (r) => cleanupAck(r));
    await f.registry.sweepExpired();
    expect((await f.state()).phase).toBe('GUIDANCE');
    expect((await f.state()).viewer.scope.type).toBe('MAIN');
    expect(await f.registry.hostControl(f.host, 'help.leave', leave)).toMatchObject({
      error: { code: 'CONFLICT' },
    });
  });

  it('elects a host from a started ACTIVITY without replacing the active round or assignment', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const before = await f.state();
    await f.registry.disconnect(f.host.socketId);
    const result = await f.registry.resync(f.member, {
      ...f.context,
      requestId: randomUUID(),
      payload: {},
    });
    const after = JSON.parse(result.parts.map((p) => p.fragment).join('')) as SessionProjection;
    expect(after.viewer).toMatchObject({ role: 'HOST', scope: { type: 'MAIN' } });
    expect(after.phase).toBe('ACTIVITY');
    expect(after.round).toEqual(before.round);
    expect(after.groups).toMatchObject([
      { groupId: before.groups[0]!.groupId, mode: 'ACTIVITY', memberCount: 0 },
    ]);
    expect(
      f.media.mock.calls.some(
        ([r]) => r.target.type === 'PARTICIPANT_SCOPE' && r.target.scope.type === 'GROUP',
      ),
    ).toBe(true);
  });
  it('fences another Workspace before waiting for expired-room authority reads', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const otherTarget = { workspaceId: id(), channelId: id() };
    const otherHost = f.binding(f.principal());
    const hostTicket = await f.registry.issue(otherHost.auth, otherTarget, {
      requestId: randomUUID(),
    });
    const joinedHost = await f.registry.join(otherHost, {
      ticket: hostTicket.ticket,
      requestId: randomUUID(),
    });
    const otherMember = f.binding(f.principal());
    const memberTicket = await f.registry.issue(otherMember.auth, otherTarget, {
      requestId: randomUUID(),
    });
    const joinedMember = await f.registry.join(otherMember, {
      ticket: memberTicket.ticket,
      requestId: randomUUID(),
    });
    const envelope = {
      ...otherTarget,
      sessionId: hostTicket.sessionId,
      epoch: hostTicket.epoch,
      callGeneration: joinedHost.ack.data.result.callGeneration,
      expectedPolicyRevision: 2,
    };
    const { workspaceId: _w, channelId: _c, ...command } = envelope;
    void _w;
    void _c;
    const draft = (
      await f.registry.saveActivityDraft(otherHost, {
        ...command,
        requestId: randomUUID(),
        payload: {
          draftId: null,
          expectedDraftRevision: null,
          durationMinutes: 1,
          assignment: {
            mode: 'MANUAL',
            groups: [{ name: 'B', participantIds: [joinedMember.ack.data.result.participantId] }],
          },
        },
      })
    ).data.result.draft!;
    await f.registry.activity(otherHost, 'start', {
      ...command,
      requestId: randomUUID(),
      payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
    });
    await vi.waitFor(() => expect(f.coordinator.stats().operations).toBe(0));
    const initial = f.media.mock.calls.length;
    const original = f.resolveAuthority.getMockImplementation()!;
    const held = deferred<void>();
    let entered = false;
    f.resolveAuthority.mockImplementation(async (auth, target) => {
      if (target.workspaceId === f.target.workspaceId) {
        entered = true;
        await held.promise;
      }
      return original(auth, target);
    });
    f.advance(60_000);
    const sweeping = f.registry.sweepExpired();
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      expect(
        f.media.mock.calls
          .slice(initial)
          .some(([r]) => r.sessionId === hostTicket.sessionId && r.target.type === 'SCOPE'),
      ).toBe(true);
    } finally {
      held.resolve();
      await sweeping;
    }
  });
  it('keeps MAIN requests available while expired GROUP cleanup is awaiting an ACK', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const held = deferred<void>();
    f.board.mockImplementation(async (r) => {
      await held.promise;
      return cleanupAck(r);
    });
    f.advance(60_000);
    let mainReady = false;
    const main = f.registry.withContext(
      f.host.socketId,
      { ...f.context, callGeneration: 1 },
      (v) => {
        mainReady = true;
        return v;
      },
    );
    try {
      await vi.waitFor(() => expect(mainReady).toBe(true));
      expect(await main).toMatchObject({ ok: true, context: { scope: { type: 'MAIN' } } });
      expect(await f.state()).toMatchObject({ phase: 'ACTIVITY_ENDING' });
      expect(await f.registry.withContext(f.member.socketId, f.context, (v) => v)).toMatchObject({
        ok: false,
      });
      await expect(
        f.registry.resync(f.member, { ...f.context, requestId: randomUUID(), payload: {} }),
      ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      expect(
        await f.registry.eligibility(f.host, {
          ...f.context,
          callGeneration: 1,
          requestId: randomUUID(),
          payload: {},
        }),
      ).toHaveProperty('data');
    } finally {
      f.board.mockImplementation(async (r) => cleanupAck(r));
      held.resolve();
      await main;
      await f.registry.sweepExpired();
    }
  });
  it('revokes group media at deadline before a failing authority dependency can block cleanup', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const initialCalls = f.media.mock.calls.length;
    const resolve = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockRejectedValue(new Error('authority unavailable'));
    f.advance(60_000);
    await f.registry.sweepExpired();
    expect(f.media.mock.calls.slice(initialCalls).some(([r]) => r.target.type === 'SCOPE')).toBe(
      true,
    );
    f.resolveAuthority.mockImplementation(resolve);
    await f.registry.sweepExpired();
    expect(await f.state()).toMatchObject({ phase: 'GUIDANCE', round: null });
  });
  it('mounts start/leave/rejoin with shared round, rejects wrong group/host and expired admission', async () => {
    const f = await prepared();
    const ack = await f.registry.activity(f.host, 'start', f.start);
    expect(ack).toMatchObject({ data: { status: 'completed', result: { outcome: 'STARTED' } } });
    const snapshot = await f.state();
    const group = snapshot.groups.find((g) => g.mode === 'ACTIVITY')!;
    expect(snapshot.round).toMatchObject({
      roundId: expect.any(String),
      deadline: expect.any(String),
    });
    const memberContext = await f.registry.withContext(f.member.socketId, f.context, (v) => v);
    expect(memberContext).toMatchObject({
      ok: true,
      context: { scope: { type: 'GROUP', mode: 'ACTIVITY', groupId: group.groupId } },
    });
    const command = async () => ({
      ...f.context,
      requestId: randomUUID(),
      expectedPolicyRevision: (await f.state()).policyRevision,
      payload: { roundId: snapshot.round!.roundId, groupId: group.groupId },
    });
    await expect(
      f.registry.activity(f.host, 'join', { ...(await command()), callGeneration: 1 }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await f.registry.activity(f.member, 'leave', await command());
    expect(await f.registry.withContext(f.member.socketId, f.context, (v) => v)).toMatchObject({
      ok: true,
      context: { scope: { type: 'MAIN' } },
    });
    await expect(
      f.registry.activity(f.member, 'join', {
        ...(await command()),
        payload: { roundId: snapshot.round!.roundId, groupId: randomUUID() },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await f.registry.activity(f.member, 'join', await command());
    f.advance(60_000);
    expect(await f.registry.withContext(f.member.socketId, f.context, (v) => v)).toMatchObject({
      ok: false,
    });
    await f.registry.sweepExpired();
    expect(await f.registry.withContext(f.member.socketId, f.context, (v) => v)).toMatchObject({
      ok: true,
      context: { scope: { type: 'MAIN' } },
    });
    await expect(f.registry.activity(f.member, 'join', await command())).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await f.state()).toMatchObject({ phase: 'GUIDANCE', round: null });
  });
  it('cancels a pending start on host request, coalesces retry and never revives DISCUSSION', async () => {
    const f = await prepared();
    const held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const starting = f.registry.activity(f.host, 'start', f.start);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
    const during = await f.state();
    expect(during.phase).toBe('ACTIVITY_STARTING');
    const input = {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      expectedPolicyRevision: during.policyRevision,
      payload: { roundId: during.round!.roundId },
    };
    const cancelling = f.registry.activity(f.host, 'cancel', input);
    held.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    await Promise.all([starting, cancelling]);
    await f.registry.sweepExpired();
    const replay = await f.registry.activity(f.host, 'cancel', input);
    expect(replay).toMatchObject({
      requestId: input.requestId,
      data: { status: 'completed', result: { outcome: 'CANCELLED' } },
    });
    expect(await f.state()).toMatchObject({ phase: 'GUIDANCE', round: null, groups: [] });
    expect(await f.registry.withContext(f.member.socketId, f.context, (v) => v)).toMatchObject({
      ok: true,
      context: { scope: { type: 'MAIN' } },
    });
    expect(await f.registry.activity(f.host, 'start', f.start)).toMatchObject({
      data: { result: { outcome: 'CANCELLED' } },
    });
  });
  it('retains the assignment after grace but requires a fresh participant and explicit rejoin', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const snapshot = await f.state(),
      group = snapshot.groups.find((g) => g.mode === 'ACTIVITY')!;
    await f.registry.disconnect(f.member.socketId);
    f.advance(30_001);
    await f.registry.sweepExpired();
    const ticket = await f.issue(f.member.auth),
      binding = f.binding(f.member.auth);
    const joined = await f.registry.join(binding, {
      requestId: randomUUID(),
      ticket: ticket.ticket,
    });
    expect(projection(joined).viewer.scope).toEqual({ type: 'MAIN' });
    expect(projection(joined).groups.find((g) => g.groupId === group.groupId)?.canJoin).toBe(true);
    expect(joined.ack.data.result.participantId).not.toBe(f.joined.ack.data.result.participantId);
    const result = await f.registry.activity(binding, 'join', {
      ...f.context,
      callGeneration: joined.ack.data.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: (await f.state()).policyRevision,
      payload: { roundId: snapshot.round!.roundId, groupId: group.groupId },
    });
    expect(result).toMatchObject({ data: { result: { outcome: 'JOINED' } } });
  });
  it('serializes start against a racing DISCUSSION create instead of accepting both', async () => {
    const f = await prepared(),
      context = await f.command();
    const results = await Promise.allSettled([
      f.registry.activity(f.host, 'start', f.start),
      f.registry.discussion(f.member, 'create', {
        ...context,
        payload: {
          name: 'Racing group',
          purpose: 'Study',
          rosterParticipantIds: [f.joined.ack.data.result.participantId],
        },
      }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const snapshot = await f.state();
    if (snapshot.phase === 'ACTIVITY')
      expect(snapshot.groups.every((g) => g.mode === 'ACTIVITY')).toBe(true);
    else expect(snapshot.phase).toBe('GUIDANCE');
  });
  it('keeps a completed cancellation replay from modifying a later round', async () => {
    const f = await prepared(),
      held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const first = f.registry.activity(f.host, 'start', f.start);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
    const starting = await f.state();
    const cancel = {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      expectedPolicyRevision: starting.policyRevision,
      payload: { roundId: starting.round!.roundId },
    };
    const cancelling = f.registry.activity(f.host, 'cancel', cancel);
    held.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    await Promise.all([first, cancelling]);
    await f.registry.sweepExpired();
    const previous = await f.registry.getActivityDraft(f.host, {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      payload: {},
    });
    const old = previous.data.result.draft!;
    const draft = await f.registry.saveActivityDraft(f.host, {
      ...(await f.command(f.host)),
      payload: {
        draftId: old.draftId,
        expectedDraftRevision: old.draftRevision,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [{ name: 'Again', participantIds: [f.joined.ack.data.result.participantId] }],
        },
      },
    });
    const next = draft.data.result.draft!;
    await f.registry.activity(f.host, 'start', {
      ...(await f.command(f.host)),
      payload: { draftId: next.draftId, draftRevision: next.draftRevision },
    });
    const current = await f.state();
    expect(current.phase).toBe('ACTIVITY');
    expect(current.round!.roundId).not.toBe(cancel.payload.roundId);
    expect(await f.registry.activity(f.host, 'cancel', cancel)).toMatchObject({
      data: { result: { outcome: 'CANCELLED' } },
    });
    expect((await f.state()).round).toEqual(current.round);
    expect((await f.state()).phase).toBe('ACTIVITY');
  });
  it('does not restore an assignment after a membership revoke/regrant gap once old ownership expired', async () => {
    const f = await prepared();
    await f.registry.activity(f.host, 'start', f.start);
    const snapshot = await f.state(),
      group = snapshot.groups.find((g) => g.mode === 'ACTIVITY')!;
    await f.registry.disconnect(f.member.socketId);
    f.advance(30_001);
    await f.registry.sweepExpired();
    await f.registry.revoke({
      operationId: randomUUID(),
      kind: 'AUTH_SESSION',
      authSessionId: f.member.auth.authSessionId,
      revision: 1,
    });
    const auth = { ...f.member.auth, authSessionId: id() },
      ticket = await f.issue(auth),
      binding = f.binding(auth);
    const joined = await f.registry.join(binding, {
      requestId: randomUUID(),
      ticket: ticket.ticket,
    });
    expect(projection(joined).groups.find((g) => g.groupId === group.groupId)?.canJoin).toBe(false);
    await expect(
      f.registry.activity(binding, 'join', {
        ...f.context,
        callGeneration: joined.ack.data.result.callGeneration,
        requestId: randomUUID(),
        expectedPolicyRevision: (await f.state()).policyRevision,
        payload: { roundId: snapshot.round!.roundId, groupId: group.groupId },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('automatic host succession through MAIN registry', () => {
  async function fixture(
    count = 3,
    leaveParticipant?: Parameters<typeof createMainJoinRegistry>[0]['leaveParticipant'],
  ) {
    const media = vi.fn(cleanupAck);
    const board = vi.fn(async (r: SessionCleanupRequest) => cleanupAck(r));
    const adapters = {
      media: { revoke: media },
      messaging: async (r: SessionCleanupRequest) => cleanupAck(r),
      board,
    };
    const f = setup({}, adapters, undefined, adapters, adapters, leaveParticipant);
    f.resolveAuthority.mockImplementation(async (auth, destination) => ({
      auth,
      displayName: 'Sinh viên',
      access: f.access(auth, {
        workspaceId: destination.workspaceId,
        channelId: destination.channelId,
      }),
    }));
    const peers: {
      binding: ReturnType<typeof f.binding>;
      joined: Awaited<ReturnType<typeof f.registry.join>>;
    }[] = [];
    for (let n = 0; n < count; n++) {
      const binding = f.binding(n ? f.principal() : f.auth);
      binding.isConnected = vi.fn(() => true);
      const ticket = await f.issue(binding.auth);
      const joined = await f.registry.join(binding, {
        ticket: ticket.ticket,
        requestId: randomUUID(),
      });
      peers.push({ binding, joined });
    }
    const state = async (peer = peers[0]!) => {
      const result = await f.registry.resync(peer.binding, {
        sessionId: peer.joined.parts[0]!.sessionId,
        epoch: peer.joined.parts[0]!.epoch,
        callGeneration: peer.joined.ack.data.result.callGeneration,
        requestId: randomUUID(),
        payload: {},
      });
      return JSON.parse(result.parts.map((p) => p.fragment).join('')) as SessionProjection;
    };
    const drop = async (peer: (typeof peers)[number]) => {
      vi.mocked(peer.binding.isConnected).mockReturnValue(false);
      await f.registry.disconnect(peer.binding.socketId);
    };
    const resume = async (peer: (typeof peers)[number]) => {
      const next = f.binding(peer.binding.auth);
      peer.joined = await f.registry.resume(next, {
        sessionId: peer.joined.parts[0]!.sessionId,
        epoch: peer.joined.parts[0]!.epoch,
        callGeneration: peer.joined.ack.data.result.callGeneration,
        requestId: randomUUID(),
        resumeTicket: peer.joined.ack.data.result.resumeTicket,
      });
      next.isConnected = vi.fn(() => true);
      peer.binding = next;
      return state(peer);
    };
    return { ...f, peers, state, drop, resume, board, media };
  }
  it('clears host restoration on voluntary leave while assignment preservation remains independent', async () => {
    const f = await fixture(2, async (input) => ({ revision: input.expectedRevision + 1 }));
    const a = f.peers[0]!,
      b = f.peers[1]!;
    f.board.mockImplementation(async (r) =>
      r.target.type === 'HOST_ROLE'
        ? {
            ...cleanupAck(r),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: false,
            },
          }
        : cleanupAck(r),
    );
    await f.drop(a);
    expect((await f.resume(a)).viewer.role).toBe('MEMBER');
    const snapshot = await f.state(a);
    expect(
      await f.registry.leave(a.binding, {
        sessionId: snapshot.sessionId,
        epoch: snapshot.epoch,
        callGeneration: a.joined.ack.data.result.callGeneration,
        requestId: randomUUID(),
        expectedPolicyRevision: snapshot.policyRevision,
      }),
    ).toMatchObject({ data: { status: 'completed' } });
    f.board.mockImplementation(async (r) => cleanupAck(r));
    await f.registry.sweepExpired();
    const next = f.binding(a.binding.auth),
      ticket = await f.issue(a.binding.auth);
    const joined = await f.registry.join(next, { requestId: randomUUID(), ticket: ticket.ticket });
    expect(projection(joined).viewer.role).toBe('MEMBER');
    expect((await f.state(b)).viewer.role).toBe('HOST');
  });
  it('keeps A as the return destination across A to B to C; B returns as a member', async () => {
    const f = await fixture();
    const a = f.peers[0]!;
    await f.drop(a);
    const current = (await f.state(f.peers[1]!)).hostParticipantId;
    const b = f.peers.find((p) => p.joined.ack.data.result.participantId === current)!;
    const c = f.peers.find((p) => p !== a && p !== b)!;
    await f.drop(b);
    expect((await f.state(c)).hostParticipantId).toBe(c.joined.ack.data.result.participantId);
    expect((await f.resume(b)).viewer.role).toBe('MEMBER');
    expect((await f.state(c)).viewer.role).toBe('HOST');
    expect((await f.resume(a)).viewer.role).toBe('HOST');
    await f.registry.disconnect(b.binding.socketId + '-old');
    expect((await f.state(a)).viewer.role).toBe('HOST');
  });
  it('restores after grace via a fresh join, without reusing the old participant generation', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    const previous = a.joined.ack.data.result;
    await f.drop(a);
    f.advance(30_001);
    await f.registry.sweepExpired();
    const ticket = await f.issue(a.binding.auth);
    const next = f.binding(a.binding.auth);
    const joined = await f.registry.join(next, { ticket: ticket.ticket, requestId: randomUUID() });
    expect(projection(joined).viewer.role).toBe('HOST');
    expect(joined.ack.data.result.participantId).not.toBe(previous.participantId);
    expect(joined.ack.data.result.callGeneration).toBeGreaterThan(previous.callGeneration);
    expect((await f.state(b)).viewer.role).toBe('MEMBER');
  });
  it('clears a revoked return destination even after its ownership expired', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    await f.drop(a);
    f.advance(30_001);
    await f.registry.sweepExpired();
    await f.registry.revoke({
      operationId: randomUUID(),
      kind: 'AUTH_SESSION',
      authSessionId: a.binding.auth.authSessionId,
      revision: 1,
    });
    const auth = { ...a.binding.auth, authSessionId: id() };
    const ticket = await f.issue(auth);
    const joined = await f.registry.join(f.binding(auth), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    expect(projection(joined).viewer.role).toBe('MEMBER');
    expect((await f.state(b)).viewer.role).toBe('HOST');
  });
  it('changes the return destination only after official transfer succeeds', async () => {
    const f = await fixture(),
      a = f.peers[0]!;
    await f.drop(a);
    const others = f.peers.slice(1),
      snapshot = await f.state(others[0]!);
    const host = others.find(
      (p) => p.joined.ack.data.result.participantId === snapshot.hostParticipantId,
    )!;
    const target = others.find((p) => p !== host)!;
    await f.registry.transferHost(host.binding, {
      sessionId: snapshot.sessionId,
      epoch: snapshot.epoch,
      callGeneration: host.joined.ack.data.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: snapshot.policyRevision,
      payload: { targetParticipantId: target.joined.ack.data.result.participantId },
    });
    expect((await f.resume(a)).viewer.role).toBe('MEMBER');
    expect((await f.state(target)).viewer.role).toBe('HOST');
  });
  it('keeps original A as return destination when a temporary host official transfer rolls back', async () => {
    const f = await fixture(),
      a = f.peers[0]!;
    await f.drop(a);
    const snapshot = await f.state(f.peers[1]!);
    const b = f.peers.find(
      (p) => p.joined.ack.data.result.participantId === snapshot.hostParticipantId,
    )!;
    const c = f.peers.find((p) => p !== a && p !== b)!;
    const held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const transfer = f.registry.transferHost(b.binding, {
      sessionId: snapshot.sessionId,
      epoch: snapshot.epoch,
      callGeneration: b.joined.ack.data.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: snapshot.policyRevision,
      payload: { targetParticipantId: c.joined.ack.data.result.participantId },
    });
    await vi.waitFor(() =>
      expect(
        f.board.mock.calls.some(
          ([r]) =>
            r.target.type === 'HOST_ROLE' &&
            r.target.participantId === b.joined.ack.data.result.participantId,
        ),
      ).toBe(true),
    );
    await f.drop(c);
    const request = f.board.mock.calls.find(
      ([r]) =>
        r.target.type === 'HOST_ROLE' &&
        r.target.participantId === b.joined.ack.data.result.participantId,
    )![0];
    held.resolve(cleanupAck(request));
    expect(await transfer).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect((await f.state(b)).viewer.role).toBe('HOST');
    expect((await f.resume(a)).viewer.role).toBe('HOST');
  });
  it.each(['disconnect', 'revoke'] as const)(
    'keeps full old-host cleanup attached during official transfer after %s',
    async (loss) => {
      const f = await fixture(2),
        a = f.peers[0]!,
        b = f.peers[1]!;
      const snapshot = await f.state(a);
      const held = deferred<SessionCleanupResult>();
      f.board.mockImplementationOnce(() => held.promise);
      const transfer = f.registry.transferHost(a.binding, {
        sessionId: snapshot.sessionId,
        epoch: snapshot.epoch,
        callGeneration: a.joined.ack.data.result.callGeneration,
        requestId: randomUUID(),
        expectedPolicyRevision: snapshot.policyRevision,
        payload: { targetParticipantId: b.joined.ack.data.result.participantId },
      });
      await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
      const roleRequest = f.board.mock.calls[0]![0];
      expect(roleRequest.target.type).toBe('HOST_ROLE');
      f.media.mockImplementation((r) =>
        r.target.type === 'PARTICIPANT'
          ? {
              ...cleanupAck(r),
              outcome: {
                permissionRevoked: false,
                pendingInvalidated: false,
                cleanupPending: true,
                errorCode: 'DEPENDENCY_UNAVAILABLE',
                retryable: false,
              },
            }
          : cleanupAck(r),
      );
      if (loss === 'disconnect') await f.drop(a);
      else
        await f.registry.revoke({
          operationId: randomUUID(),
          kind: 'AUTH_SESSION',
          authSessionId: a.binding.auth.authSessionId,
          revision: 1,
        });
      held.resolve(cleanupAck(roleRequest));
      await transfer;
      await f.registry.sweepExpired();
      await f.registry.sweepExpired();
      expect((await f.state(b)).hostParticipantId).toBeNull();
      const writes = f.repository.changeHost.mock.calls.length;
      f.media.mockImplementation(cleanupAck);
      await f.registry.sweepExpired();
      expect((await f.state(b)).viewer.role).toBe('HOST');
      expect(f.repository.changeHost.mock.calls.length).toBeGreaterThan(writes);
      expect(
        f.media.mock.calls
          .filter(([r]) => r.target.type === 'PARTICIPANT')
          .every(
            ([r]) =>
              'callGeneration' in r && r.callGeneration === a.joined.ack.data.result.callGeneration,
          ),
      ).toBe(true);
    },
    15000,
  );
  it('keeps the grant pending while HOST_ROLE cleanup has not revoked permission', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    f.board.mockImplementation(async (r) =>
      r.target.type === 'HOST_ROLE'
        ? {
            ...cleanupAck(r),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: false,
            },
          }
        : cleanupAck(r),
    );
    await f.drop(a);
    expect((await f.state(b)).hostParticipantId).toBeNull();
    expect(f.repository.changeHost).not.toHaveBeenCalled();
    f.board.mockImplementation(async (r) => cleanupAck(r));
    await Promise.all([f.registry.sweepExpired(), f.registry.sweepExpired()]);
    expect((await f.state(b)).viewer.role).toBe('HOST');
    expect(f.repository.changeHost).toHaveBeenCalledOnce();
  });
  it('does not grant while full old-generation media revocation is unconfirmed even if role cleanup succeeds', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    f.media.mockImplementation((r) =>
      r.target.type === 'PARTICIPANT'
        ? {
            ...cleanupAck(r),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: false,
            },
          }
        : cleanupAck(r),
    );
    await f.drop(a);
    expect((await f.state(b)).hostParticipantId).toBeNull();
    expect(f.repository.changeHost).not.toHaveBeenCalled();
    f.media.mockImplementation(cleanupAck);
    await f.registry.sweepExpired();
    expect((await f.state(b)).viewer.role).toBe('HOST');
    expect(
      f.media.mock.calls
        .filter(([r]) => r.target.type === 'PARTICIPANT')
        .every(
          ([r]) =>
            'callGeneration' in r && r.callGeneration === a.joined.ack.data.result.callGeneration,
        ),
    ).toBe(true);
  }, 15_000);
  it('keeps accepted disconnect cleanup resumable when candidate authority lookup fails', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    const resolve = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === b.binding.auth.userId) throw new Error('provider unavailable');
      return resolve(auth, destination);
    });
    await expect(f.drop(a)).resolves.toBeUndefined();
    expect(f.board.mock.calls.some(([r]) => r.target.type === 'PARTICIPANT')).toBe(true);
    f.resolveAuthority.mockImplementation(resolve);
    expect((await f.resume(a)).viewer.role).toBe('HOST');
    await f.registry.sweepExpired();
    expect((await f.state(a)).viewer.role).toBe('HOST');
  });
  it('restores A after a resume changes generation while election cleanup is pending', async () => {
    const f = await fixture(2),
      a = f.peers[0]!,
      b = f.peers[1]!;
    f.board.mockImplementation(async (r) =>
      r.target.type === 'HOST_ROLE'
        ? {
            ...cleanupAck(r),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: false,
            },
          }
        : cleanupAck(r),
    );
    await f.drop(a);
    expect((await f.resume(a)).viewer.role).toBe('MEMBER');
    f.board.mockImplementation(async (r) => cleanupAck(r));
    await f.registry.sweepExpired();
    await f.registry.sweepExpired();
    expect((await f.state(a)).viewer.role).toBe('HOST');
    expect((await f.state(b)).viewer.role).toBe('MEMBER');
  });
  it('promotes a DISCUSSION member through scope cleanup before granting MAIN host', async () => {
    const f = await discussionFixture();
    await f.registry.discussion(f.member, 'join', {
      ...(await f.command()),
      payload: { groupId: f.groupId },
    });
    await f.registry.disconnect(f.host.socketId);
    const next = await f.registry.resync(f.member, {
      ...f.context,
      requestId: randomUUID(),
      payload: {},
    });
    expect(JSON.parse(next.parts.map((p) => p.fragment).join(''))).toMatchObject({
      viewer: { role: 'HOST', scope: { type: 'MAIN' } },
    });
    expect(
      f.media.mock.calls.some(
        ([r]) =>
          r.target.type === 'PARTICIPANT_SCOPE' &&
          r.target.participantId === f.joined.ack.data.result.participantId,
      ),
    ).toBe(true);
  });
  it.each([false, true])(
    'does not let an unrelated member handoff block election; abandoned=%s',
    async (abandoned) => {
      const f = await fixture(),
        a = f.peers[0]!,
        b = f.peers[1]!,
        c = f.peers[2]!;
      const pending = deferred<SessionCleanupResult>();
      f.board.mockImplementation(async (r) =>
        r.target.type === 'PARTICIPANT' &&
        r.target.participantId === b.joined.ack.data.result.participantId
          ? pending.promise
          : cleanupAck(r),
      );
      const next = f.binding(b.binding.auth);
      next.isConnected = vi.fn(() => true);
      const ticket = await f.issue(b.binding.auth);
      const transfer = f.registry.join(next, {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: {
          confirmed: true,
          expectedCallGeneration: b.joined.ack.data.result.callGeneration,
        },
      });
      const result = abandoned
        ? expect(transfer).rejects.toMatchObject({ code: 'CONFLICT' })
        : expect(transfer).resolves.toBeDefined();
      await vi.waitFor(() =>
        expect(
          f.board.mock.calls.some(
            ([r]) =>
              r.target.type === 'PARTICIPANT' &&
              r.target.participantId === b.joined.ack.data.result.participantId,
          ),
        ).toBe(true),
      );
      if (abandoned) {
        vi.mocked(next.isConnected).mockReturnValue(false);
        await f.registry.disconnect(next.socketId);
      }
      await f.drop(a);
      expect((await f.state(c)).viewer.role).toBe('HOST');
      pending.resolve(
        cleanupAck(
          f.board.mock.calls.find(
            ([r]) =>
              r.target.type === 'PARTICIPANT' &&
              r.target.participantId === b.joined.ack.data.result.participantId,
          )![0],
        ),
      );
      await result;
    },
  );
  it('elects immediately on disconnect and restores the original host on resume', async () => {
    const f = await discussionFixture();
    const initial = await f.registry.resync(f.host, {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      payload: {},
    });
    const snap = JSON.parse(initial.parts.map((p) => p.fragment).join('')) as SessionProjection;
    const original = snap.hostParticipantId;
    // Recover the host resume credential from a same-socket join replay.
    const ticket = await f.issue();
    const hostJoin = await f.registry.join(f.host, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await f.registry.disconnect(f.host.socketId);
    const state = await f.registry.resync(f.member, {
      ...f.context,
      requestId: randomUUID(),
      payload: {},
    });
    const after = JSON.parse(state.parts.map((p) => p.fragment).join('')) as SessionProjection;
    expect(after.hostParticipantId).toBe(f.joined.ack.data.result.participantId);
    const next = f.binding();
    const resumed = await f.registry.resume(next, {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      resumeTicket: hostJoin.ack.data.result.resumeTicket,
    });
    expect(projection(resumed).hostParticipantId).toBe(original);
    expect(projection(resumed).viewer.role).toBe('HOST');
    expect(f.repository.changeHost).toHaveBeenCalledTimes(2);
  });
});

describe('official host transfer through MAIN registry', () => {
  it('expires completed host transfer replay at lookup without waiting for sweep', async () => {
    const f = await discussionFixture();
    const input = {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    const result = await f.registry.transferHost(f.host, input);
    expect(result).toMatchObject({ data: { status: 'completed' } });
    f.advance(60_001);
    await expect(f.registry.transferHost(f.host, input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(f.repository.changeHost).toHaveBeenCalledTimes(1);
  });
  it('reserves the old host scope while cleanup is pending instead of losing the transfer to a join race', async () => {
    const f = await discussionFixture();
    const initial = await f.registry.eligibility(f.host, {
      ...f.context,
      callGeneration: 1,
      requestId: randomUUID(),
      payload: {},
    });
    if ('error' in initial) throw new Error(initial.error.code);
    const actorId = initial.data.result.participants.find((p) => p.role === 'HOST')!.participantId;
    await f.registry.transferHost(f.host, {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    });
    const created = await f.registry.discussion(f.host, 'create', {
      ...(await f.command(f.host)),
      payload: { name: 'Nhóm A', purpose: 'Giải bài', rosterParticipantIds: [actorId] },
    });
    const groupId = created.data!.result.groupId!;
    await f.registry.transferHost(f.member, {
      ...(await f.command()),
      payload: { targetParticipantId: actorId },
    });
    const held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const input = {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    const transfer = f.registry.transferHost(f.host, input);
    await vi.waitFor(() =>
      expect(f.board.mock.calls.some(([r]) => r.operationId === input.requestId)).toBe(true),
    );
    try {
      await expect(
        f.registry.discussion(f.host, 'join', {
          ...(await f.command(f.host)),
          payload: { groupId },
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    } finally {
      const request = f.board.mock.calls.at(-1)![0];
      held.resolve(cleanupAck(request));
    }
    expect(await transfer).toMatchObject({
      data: {
        status: 'completed',
        result: {
          hostParticipantId: f.joined.ack.data.result.participantId,
        },
      },
    });
    expect(f.repository.changeHost.mock.calls.at(-1)![0].hostUserId).toEqual(
      new Types.ObjectId(f.member.auth.userId),
    );
  });

  it('transfers host from MAIN to a discussion member without affecting other participants', async () => {
    const f = await discussionFixture();
    await f.registry.discussion(f.member, 'join', {
      ...(await f.command()),
      payload: { groupId: f.groupId },
    });
    const input = {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    const result = await f.registry.transferHost(f.host, input);
    expect(result).toMatchObject({
      data: {
        status: 'completed',
        result: { hostParticipantId: input.payload.targetParticipantId },
      },
    });
    expect(f.repository.changeHost).toHaveBeenCalledTimes(1);
    expect(await f.registry.transferHost(f.host, input)).toEqual(result);
    const after = await f.registry.eligibility(f.member, {
      ...f.context,
      requestId: randomUUID(),
      payload: {},
    });
    expect(after).toMatchObject({
      data: {
        result: {
          participants: expect.arrayContaining([
            expect.objectContaining({
              participantId: input.payload.targetParticipantId,
              role: 'HOST',
              scope: { type: 'MAIN' },
            }),
          ]),
        },
      },
    });
    expect(f.media.mock.calls.some(([r]) => r.target.type === 'HOST_ROLE')).toBe(true);
    expect(f.media.mock.calls.some(([r]) => r.target.type === 'PARTICIPANT_SCOPE')).toBe(true);
    const endInput = await f.command(f.host);
    await expect(f.registry.end(f.host, { ...endInput, action: 'END' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('reconciles a lost database ACK without writing the host change twice', async () => {
    const f = await discussionFixture();
    const input = {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    f.repository.changeHost.mockRejectedValueOnce(new Error('Lost ACK'));
    expect(await f.registry.transferHost(f.host, input)).toMatchObject({
      data: { status: 'pending' },
    });
    expect(f.repository.changeHost).toHaveBeenCalledTimes(1);
    const write = f.repository.changeHost.mock.calls[0]![0];
    f.repository.readMutation.mockResolvedValue({
      version: {
        __v: 0,
        _id: write.sessionId,
        epoch: write.epoch,
        workspaceId: new Types.ObjectId(f.target.workspaceId),
        channelId: new Types.ObjectId(f.target.channelId),
        hostUserId: write.hostUserId,
        revision: write.expectedRevision + 1,
        status: 'ACTIVE',
        startedAt: write.at,
        endedAt: null,
        createdAt: write.at,
        updatedAt: write.at,
      },
      participant: null,
      activeParticipants: 2,
    });
    expect(await f.registry.transferHost(f.host, input)).toMatchObject({
      data: { status: 'completed' },
    });
    expect(f.repository.changeHost).toHaveBeenCalledTimes(1);
  });

  it('restores the original host after the target loses access while cleanup awaits', async () => {
    const f = await discussionFixture(),
      held = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => held.promise);
    const input = {
      ...(await f.command(f.host)),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    const task = f.registry.transferHost(f.host, input);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalled());
    f.isAuthorityCurrent.mockImplementation((value) => value.auth.userId !== f.member.auth.userId);
    held.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    expect(await task).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(f.repository.changeHost.mock.calls[0]![0].hostUserId).toEqual(
      new Types.ObjectId(f.host.auth.userId),
    );
    expect(
      await f.registry.eligibility(f.host, {
        ...f.context,
        callGeneration: 1,
        requestId: randomUUID(),
        payload: {},
      }),
    ).toMatchObject({
      data: {
        result: {
          participants: expect.arrayContaining([
            expect.objectContaining({ role: 'HOST', participantId: expect.any(String) }),
          ]),
        },
      },
    });
  });

  it('rejects a member command and a stale revision without starting cleanup', async () => {
    const f = await discussionFixture();
    const input = {
      ...(await f.command()),
      payload: { targetParticipantId: f.joined.ack.data.result.participantId },
    };
    await expect(f.registry.transferHost(f.member, input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      f.registry.transferHost(f.host, {
        ...input,
        callGeneration: 1,
        expectedPolicyRevision: input.expectedPolicyRevision + 1,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.media).not.toHaveBeenCalled();
    expect(f.repository.changeHost).not.toHaveBeenCalled();
  });
});

describe('DISCUSSION review regressions', () => {
  it('prepares a host-only ACTIVITY draft from participants across scopes without changing policy', async () => {
    const f = await discussionFixture();
    await f.registry.discussion(f.member, 'join', {
      ...(await f.command()),
      payload: { groupId: f.groupId },
    });
    const command = await f.command(f.host);
    const input = {
      ...command,
      payload: {
        draftId: null,
        expectedDraftRevision: null,
        durationMinutes: 120,
        assignment: {
          mode: 'RANDOM',
          participantIds: [f.joined.ack.data.result.participantId],
          groupCount: 1,
        },
      },
    };
    const created = await f.registry.saveActivityDraft(f.host, input);
    expect(created.data.result.draft).toMatchObject({
      stale: false,
      groups: [{ participantIds: [f.joined.ack.data.result.participantId] }],
    });
    expect(created.data.result.policyRevision).toBe(command.expectedPolicyRevision);
    const { expectedPolicyRevision: _revision, ...context } = command;
    void _revision;
    expect(await f.registry.getActivityDraft(f.host, { ...context, payload: {} })).toMatchObject({
      data: { result: { draft: { stale: false } } },
    });
    await expect(
      f.registry.getActivityDraft(f.member, {
        ...context,
        callGeneration: f.context.callGeneration,
        payload: {},
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      f.registry.saveActivityDraft(f.member, {
        ...input,
        callGeneration: f.context.callGeneration,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await f.registry.eligibility(f.host, { ...context, payload: {} })).toMatchObject({
      data: {
        result: {
          participants: expect.arrayContaining([
            expect.objectContaining({
              participantId: f.joined.ack.data.result.participantId,
              scope: { type: 'GROUP', groupId: f.groupId },
            }),
          ]),
        },
      },
    });
    const send = vi.fn();
    expect(await f.registry.deliverActivityDraft(f.host, context, created, send)).toBe(true);
    expect(send).toHaveBeenCalledOnce();
    await f.registry.disconnect(f.member.socketId);
    const stale = await f.registry.getActivityDraft(f.host, { ...context, payload: {} });
    expect(stale.data.result.draft!.stale).toBe(true);
    expect(await f.registry.deliverActivityDraft(f.host, context, created, vi.fn())).toBe(false);
  });

  it('retries B leave behind eight deferred A leaves without changing cleanup identity', async () => {
    const leaveParticipant = vi.fn(async (input: { expectedRevision: number }) => ({
      revision: input.expectedRevision + 1,
    }));
    const f = await discussionFixture(leaveParticipant);
    let healthy = false;
    f.board.mockImplementation(async (request) =>
      healthy
        ? cleanupAck(request)
        : {
            ...cleanupAck(request),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'DEPENDENCY_UNAVAILABLE',
              retryable: false,
            },
          },
    );
    await f.registry.discussion(f.member, 'join', {
      ...(await f.command()),
      payload: { groupId: f.groupId },
    });
    const pendingLeave = async (destination = f.target) => {
      const binding = f.binding(f.principal());
      const ticket = await f.issue(binding.auth, destination);
      const joined = await f.registry.join(binding, {
        requestId: randomUUID(),
        ticket: ticket.ticket,
      });
      const view = projection(joined);
      const input = {
        requestId: randomUUID(),
        sessionId: ticket.sessionId,
        epoch: ticket.epoch,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: view.policyRevision,
      };
      expect(await f.registry.leave(binding, input)).toMatchObject({ data: { status: 'pending' } });
      return { binding, input };
    };
    for (let n = 0; n < 8; n++) await pendingLeave();
    const targetB = { workspaceId: id(), channelId: id() };
    const hostB = f.binding(f.principal());
    const ticketB = await f.issue(hostB.auth, targetB);
    await f.registry.join(hostB, { requestId: randomUUID(), ticket: ticketB.ticket });
    const b = await pendingLeave(targetB);
    const original = f.board.mock.calls.find(([r]) => r.operationId === b.input.requestId)![0];
    healthy = true;
    const held = deferred<void>();
    const release = deferred<void>();
    const occupying = f.coordinator.run({ workspaceId: f.target.workspaceId }, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    try {
      for (let tick = 0; tick < 3; tick++) await f.registry.sweepExpired();
      expect(leaveParticipant).toHaveBeenCalledTimes(1);
      expect(leaveParticipant.mock.calls[0]![0]).toMatchObject({
        userId: new Types.ObjectId(b.binding.auth.userId),
      });
      const retries = f.board.mock.calls.filter(([r]) => r.operationId === b.input.requestId);
      expect(retries.length).toBeGreaterThan(1);
      for (const [request] of retries) expect(request).toEqual(original);
      expect(await f.registry.leave(b.binding, b.input)).toMatchObject({
        data: { status: 'completed' },
      });
    } finally {
      release.resolve();
      await occupying;
    }
    await f.registry.sweepExpired();
    expect(leaveParticipant).toHaveBeenCalledTimes(9);
  });

  it.each(['join', 'leave', 'close'] as const)(
    'resumes MAIN after disconnect during discussion.%s cleanup',
    async (action) => {
      const f = await discussionFixture();
      if (action !== 'join')
        await f.registry.discussion(f.member, 'join', {
          ...(await f.command()),
          payload: { groupId: f.groupId },
        });
      const command = {
        ...(await f.command(action === 'close' ? f.host : f.member)),
        payload: { groupId: f.groupId },
      };
      const waiting = deferred<SessionCleanupResult>();
      f.board.mockImplementationOnce(() => waiting.promise);
      const moving = f.registry.discussion(action === 'close' ? f.host : f.member, action, command);
      await vi.waitFor(() =>
        expect(f.board.mock.calls.some(([r]) => r.operationId === command.requestId)).toBe(true),
      );
      await f.registry.disconnect(f.member.socketId);
      const next = f.binding(f.member.auth);
      try {
        const resumed = await f.registry.resume(next, {
          ...f.context,
          requestId: randomUUID(),
          resumeTicket: f.joined.ack.data.result.resumeTicket,
        });
        expect(projection(resumed).viewer.scope).toEqual({ type: 'MAIN' });
        expect(resumed.ack.data.result.callGeneration).toBeGreaterThan(f.context.callGeneration);
        const before = f.media.mock.calls.length;
        const held = f.board.mock.calls.find(([r]) => r.operationId === command.requestId)![0];
        waiting.resolve(cleanupAck(held));
        await moving;
        await f.registry.sweepExpired();
        expect(
          await f.registry.withContext(
            next.socketId,
            { ...f.context, callGeneration: resumed.ack.data.result.callGeneration },
            (r) => r.ok && r.context.scope,
          ),
        ).toEqual({ type: 'MAIN' });
        expect(
          f.media.mock.calls
            .slice(before)
            .every(
              ([r]) => !('callGeneration' in r) || r.callGeneration === f.context.callGeneration,
            ),
        ).toBe(true);
      } finally {
        const held = f.board.mock.calls.find(([r]) => r.operationId === command.requestId)![0];
        waiting.resolve(cleanupAck(held));
        await moving;
      }
    },
  );

  it('continues expired-room cleanup in B while discussion maintenance cannot enter gate A', async () => {
    const f = await discussionFixture();
    const input = { ...(await f.command()), payload: { groupId: f.groupId } };
    f.board.mockImplementationOnce(async (r) => ({
      ...cleanupAck(r),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        retryable: false,
      },
    }));
    expect((await f.registry.discussion(f.member, 'join', input)).data!.status).toBe('pending');
    const otherTarget = { workspaceId: id(), channelId: id() };
    const other = f.binding(f.principal());
    const ticket = await f.issue(other.auth, otherTarget);
    await f.registry.join(other, { requestId: randomUUID(), ticket: ticket.ticket });
    const routerB = f.routers.at(-1)!;
    await f.registry.disconnect(other.socketId);
    f.advance(30_000);
    const held = deferred<void>();
    const release = deferred<void>();
    const occupying = f.coordinator.run({ workspaceId: f.target.workspaceId }, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const queued = Array.from({ length: 64 }, () =>
      f.coordinator.run({ workspaceId: f.target.workspaceId }, async () => {}),
    );
    const drained = Promise.allSettled(queued);
    try {
      await expect(f.registry.sweepExpired()).resolves.toBeUndefined();
      expect(routerB.closed).toBe(true);
    } finally {
      release.resolve();
      await occupying;
      await drained;
    }
    await f.registry.sweepExpired();
    expect((await f.registry.discussion(f.member, 'join', input)).data!.status).toBe('completed');
  });

  it.each(['join', 'leave', 'close'] as const)(
    'keeps auth denial after interrupted discussion.%s instead of clearing blocked',
    async (action) => {
      const f = await discussionFixture();
      if (action !== 'join')
        await f.registry.discussion(f.member, 'join', {
          ...(await f.command()),
          payload: { groupId: f.groupId },
        });
      const input = {
        ...(await f.command(action === 'close' ? f.host : f.member)),
        payload: { groupId: f.groupId },
      };
      const waiting = deferred<SessionCleanupResult>();
      f.board.mockImplementationOnce(() => waiting.promise);
      const moving = f.registry.discussion(action === 'close' ? f.host : f.member, action, input);
      await vi.waitFor(() =>
        expect(f.board.mock.calls.some(([r]) => r.operationId === input.requestId)).toBe(true),
      );
      await f.registry.disconnect(f.member.socketId);
      // Same generation, still in reconnect grace, but authority is now revoked.
      f.isAuthorityCurrent.mockImplementation(
        (value) => value.auth.userId !== f.member.auth.userId,
      );
      const held = f.board.mock.calls.find(([r]) => r.operationId === input.requestId)![0];
      waiting.resolve(cleanupAck(held));
      await moving;
      await expect(
        f.registry.resume(f.binding(f.member.auth), {
          ...f.context,
          requestId: randomUUID(),
          resumeTicket: f.joined.ack.data.result.resumeTicket,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        f.registry.withContext(f.member.socketId, f.context, (r) => r.ok),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      f.isAuthorityCurrent.mockReturnValue(true);
      await expect(
        f.registry.resume(f.binding(f.member.auth), {
          ...f.context,
          requestId: randomUUID(),
          resumeTicket: f.joined.ack.data.result.resumeTicket,
        }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
    },
  );
});
async function revokeFixture(limits: Parameters<typeof setup>[0] = {}) {
  const media = vi.fn((value: SessionCleanupRequest) => cleanupAck(value));
  const messaging = vi.fn(async (value: SessionCleanupRequest) => cleanupAck(value));
  const board = vi.fn(async (value: SessionCleanupRequest) => cleanupAck(value));
  const adapters = { media: { revoke: media }, messaging, board };
  const f = setup(limits, adapters, undefined, adapters);
  const socket = f.binding();
  const ticket = await f.issue();
  const joined = await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
  const event = {
    operationId: randomUUID(),
    revision: 1,
    kind: 'AUTH_SESSION' as const,
    authSessionId: f.auth.authSessionId,
  };
  return { ...f, socket, ticket, joined, event, media, messaging, board };
}

async function endFixture(
  action: 'END' | 'HOST_LEAVE' = 'END',
  limits: Parameters<typeof setup>[0] = {},
) {
  const media = vi.fn((value: SessionCleanupRequest) => cleanupAck(value));
  const messaging = vi.fn(async (value: SessionCleanupRequest) => cleanupAck(value));
  const board = vi.fn(async (value: SessionCleanupRequest) => cleanupAck(value));
  const f = setup(limits, undefined, undefined, { media: { revoke: media }, messaging, board });
  const socket = f.binding();
  const ticket = await f.issue();
  const joined = await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
  const command = {
    requestId: randomUUID(),
    sessionId: ticket.sessionId,
    epoch: ticket.epoch,
    callGeneration: joined.ack.data.result.callGeneration,
    expectedPolicyRevision: joined.parts[0]!.policyRevision,
    action,
  };
  return { ...f, socket, command, media, messaging, board };
}

describe('SCRUM-86 session end', () => {
  it('retires delivery of the ending generation before cleanup completes', async () => {
    const f = await endFixture();
    const wait = deferred<SessionCleanupResult>();
    f.messaging.mockImplementationOnce(() => wait.promise);
    expect(f.registry.isContextRetired(f.socket.socketId, f.command)).toBe(false);
    const ending = f.registry.end(f.socket, f.command);
    await vi.waitFor(() => expect(f.messaging).toHaveBeenCalled());
    expect(f.registry.isContextRetired(f.socket.socketId, f.command)).toBe(true);
    wait.resolve(cleanupAck(f.messaging.mock.calls[0]![0]));
    await ending;
    expect(f.registry.isContextRetired(f.socket.socketId, f.command)).toBe(true);
  });
  it('reclaims expired end replay records before admitting worker-failure cleanup', async () => {
    const f = await endFixture('END', { maxEndRecords: 1, endReplayTtlMs: 100 });
    await f.registry.end(f.socket, f.command);
    const ticket = await f.issue();
    const socket = f.binding();
    await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
    f.advance(101);
    const failed = await f.registry.handleRouterFailure([f.routers[1]!.id]);
    expect(failed).toEqual([{ sessionId: ticket.sessionId, epoch: ticket.epoch, state: 'ENDED' }]);
    expect(f.repository.beginEnding).toHaveBeenCalledTimes(2);
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(2);
    expect(f.media).toHaveBeenCalledTimes(4);
    expect(f.messaging).toHaveBeenCalledTimes(4);
    expect(f.board).toHaveBeenCalledTimes(4);
    expect(f.registry.stats().ownerships).toBe(0);
    expect(await f.registry.handleRouterFailure([f.routers[1]!.id])).toEqual([]);
  });
  it('ends a reservation whose create acknowledgement arrives after its worker fails', async () => {
    const f = await endFixture();
    const waiting = deferred<void>();
    const original = f.repository.create.getMockImplementation()!;
    f.repository.create.mockImplementationOnce(async (input) => {
      await waiting.promise;
      return original(input);
    });
    const creating = f.issue(f.principal(), { workspaceId: id(), channelId: id() });
    const rejected = expect(creating).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    await vi.waitFor(() => expect(f.repository.create).toHaveBeenCalledTimes(2));
    await f.registry.handleRouterFailure([f.routers[1]!.id]);
    waiting.resolve();
    await rejected;
    await vi.waitFor(() => expect(f.repository.completeEnding).toHaveBeenCalledTimes(1));
    expect(f.routers[1]!.closed).toBe(true);
    expect(f.registry.stats().ownerships).toBe(1);
  });
  it('keeps unknown metadata denied without blindly retrying a failed create on worker death', async () => {
    const f = await endFixture();
    f.repository.create.mockRejectedValueOnce(new Error('Unknown commit result'));
    await expect(f.issue(f.principal(), { workspaceId: id(), channelId: id() })).rejects.toThrow();
    const failed = await f.registry.handleRouterFailure([f.routers[1]!.id]);
    expect(failed[0]!.state).toBe('PENDING');
    expect(f.messaging).toHaveBeenCalled();
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
    expect(f.repository.completeEnding).not.toHaveBeenCalled();
  });
  it('ends only rooms bound to the failed Router and coalesces repeated worker notices', async () => {
    const f = await endFixture();
    const peer = f.principal();
    const target = { workspaceId: id(), channelId: id() };
    const ticket = await f.issue(peer, target);
    const socket = f.binding(peer);
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const routerId = f.routers[0]!.id;
    const [one, two] = await Promise.all([
      f.registry.handleRouterFailure([routerId]),
      f.registry.handleRouterFailure([routerId]),
    ]);
    expect(one[0]).toMatchObject({ sessionId: f.command.sessionId, state: 'ENDED' });
    expect(two).toEqual(one);
    expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
    expect(f.routers[1]!.closed).toBe(false);
    expect(
      await f.registry.withContext(
        socket.socketId,
        { ...ticket, callGeneration: joined.ack.data.result.callGeneration },
        (result) => result.ok,
      ),
    ).toBe(true);
    expect(await f.registry.handleRouterFailure([routerId])).toEqual([]);
  });
  it('uses the existing end operation if worker failure races host end', async () => {
    const f = await endFixture();
    const waiting = deferred<void>();
    f.messaging.mockImplementation(async (value) => {
      await waiting.promise;
      return cleanupAck(value);
    });
    const end = f.registry.end(f.socket, f.command);
    await vi.waitFor(() => expect(f.messaging).toHaveBeenCalled());
    const failure = f.registry.handleRouterFailure([f.routers[0]!.id]);
    waiting.resolve();
    expect(await end).toMatchObject({ data: { status: 'completed' } });
    expect((await failure)[0]!.state).toBe('ENDED');
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
  });
  it('keeps failed rooms denied if cleanup or a DB outcome is unresolved', async () => {
    const f = await endFixture();
    f.repository.beginEnding.mockRejectedValueOnce(new Error('Injected unknown outcome'));
    const result = await f.registry.handleRouterFailure([f.routers[0]!.id]);
    expect(result[0]!.state).toBe('PENDING');
    expect(await f.registry.handleRouterFailure([f.routers[0]!.id])).toEqual(result);
    expect(f.messaging).toHaveBeenCalled();
    expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
    expect(f.repository.completeEnding).not.toHaveBeenCalled();
    await expect(f.issue()).rejects.toThrow();
  });
  it('invalidates a pending join before a queued worker-failure handler gets its gate', async () => {
    const f = await endFixture();
    const user = f.principal();
    const ticket = await f.issue(user);
    const pending = deferred<void>();
    const original = f.repository.join.getMockImplementation()!;
    f.repository.join.mockImplementationOnce(async (input) => {
      await pending.promise;
      return original(input);
    });
    const joining = f.registry.join(f.binding(user), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const rejected = expect(joining).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledTimes(2));
    const failure = f.registry.handleRouterFailure([f.routers[0]!.id]);
    pending.resolve();
    await rejected;
    expect((await failure)[0]!.state).toBe('ENDED');
    expect(f.registry.stats().ownerships).toBe(0);
  });
  it('ends reservation-only rooms after worker failure without inventing a logged-in actor', async () => {
    const f = await endFixture();
    const target = { workspaceId: id(), channelId: id() };
    const reserved = await f.issue(f.principal(), target);
    expect((await f.registry.handleRouterFailure([f.routers[1]!.id]))[0]).toMatchObject({
      sessionId: reserved.sessionId,
      state: 'ENDED',
    });
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.board).toHaveBeenCalledWith(
      expect.objectContaining({ target: { type: 'SCOPE', scope: { type: 'MAIN' } } }),
    );
  });
  it('keeps end idempotent when host revocation arrives while shared cleanup is pending', async () => {
    const f = await revokeFixture();
    const waiting = deferred<void>();
    f.messaging.mockImplementation(async (request) => {
      await waiting.promise;
      return cleanupAck(request);
    });
    const command = {
      requestId: randomUUID(),
      sessionId: f.ticket.sessionId,
      epoch: f.ticket.epoch,
      callGeneration: f.joined.ack.data.result.callGeneration,
      expectedPolicyRevision: f.joined.parts[0]!.policyRevision,
      action: 'END',
    };
    const ending = f.registry.end(f.socket, command);
    await vi.waitFor(() => expect(f.messaging).toHaveBeenCalled());
    const revoke = f.registry.revoke(f.event);
    await vi.waitFor(() =>
      expect(f.media.mock.calls.some(([request]) => request.reason === 'ACCESS_REVOKED')).toBe(
        true,
      ),
    );
    waiting.resolve();
    expect(await ending).toMatchObject({ data: { status: 'completed' } });
    expect((await revoke).permissionRevoked).toBe(true);
    expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
    expect(f.registry.stats().ownerships).toBe(0);
    await expect(f.registry.end(f.socket, command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it.each([false, true])(
    'rejects replay that expires during authority lookup with a newer room=%s',
    async (newerRoom) => {
      const f = await endFixture();
      await f.registry.end(f.socket, f.command);
      let proof: { sessionId: string; epoch: string; callGeneration: number } | undefined;
      if (newerRoom) {
        const ticket = await f.issue();
        const joined = await f.registry.join(f.socket, {
          ticket: ticket.ticket,
          requestId: randomUUID(),
        });
        proof = { ...ticket, callGeneration: joined.ack.data.result.callGeneration };
      }
      f.advance(59_999);
      const original = f.resolveAuthority.getMockImplementation()!;
      f.resolveAuthority.mockImplementationOnce(async (auth, target) => {
        f.advance(2);
        return original(auth, target);
      });
      await expect(f.registry.end(f.socket, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.registry.stats().endRecords).toBe(0);
      expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
      expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
      expect(f.media).toHaveBeenCalledTimes(2);
      if (proof) {
        expect(f.routers[1]!.closed).toBe(false);
        expect(await f.registry.withContext(f.socket.socketId, proof, (result) => result.ok)).toBe(
          true,
        );
      }
    },
  );
  it('does not accept an end after authority checks exhaust the monotonic deadline', async () => {
    const f = await endFixture();
    let time = 0;
    const monotonic = vi.spyOn(performance, 'now').mockImplementation(() => time);
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, target) => {
      const value = await original(auth, target);
      time = 10_001;
      return value;
    });
    try {
      await expect(f.registry.end(f.socket, f.command)).rejects.toMatchObject({
        code: 'DEPENDENCY_UNAVAILABLE',
      });
      expect(f.routers[0]!.closed).toBe(false);
      expect(f.registry.stats().endRecords).toBe(0);
      expect(f.repository.beginEnding).not.toHaveBeenCalled();
      expect(f.media).not.toHaveBeenCalled();
      expect(
        await f.registry.withContext(f.socket.socketId, f.command, (result) => result.ok),
      ).toBe(true);
    } finally {
      monotonic.mockRestore();
    }
  });
  it('keeps pending when participants are clean but the shared MAIN scope is not confirmed', async () => {
    const f = await endFixture();
    f.board.mockImplementation(async (value) =>
      value.target.type === 'SCOPE'
        ? {
            ...cleanupAck(value),
            outcome: {
              permissionRevoked: false,
              pendingInvalidated: false,
              cleanupPending: true,
              errorCode: 'CONFLICT',
              retryable: false,
            },
          }
        : cleanupAck(value),
    );
    const result = await f.registry.end(f.socket, f.command);
    expect(result).toMatchObject({ data: { status: 'pending', result: { state: 'ENDING' } } });
    expect(f.board).toHaveBeenCalledWith(
      expect.objectContaining({ target: { type: 'SCOPE', scope: { type: 'MAIN' } } }),
    );
    expect(f.repository.completeEnding).not.toHaveBeenCalled();
    expect(f.routers[0]!.closed).toBe(true);
  });
  it('enforces bounded end retention before changing another active room', async () => {
    const f = await endFixture('END', { maxEndRecords: 1 });
    await f.registry.end(f.socket, f.command);
    const ticket = await f.issue();
    const joined = await f.registry.join(f.socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await expect(
      f.registry.end(f.socket, {
        ...f.command,
        requestId: randomUUID(),
        sessionId: ticket.sessionId,
        epoch: ticket.epoch,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: joined.parts[0]!.policyRevision,
      }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    expect(f.routers[1]!.closed).toBe(false);
    expect(f.registry.stats().endRecords).toBe(1);
  });
  it('rechecks access before returning a completed replay', async () => {
    const f = await endFixture();
    await f.registry.end(f.socket, f.command);
    f.resolveAuthority.mockImplementation(async (auth, target) => ({
      auth,
      access: { ...f.access(auth, target), canReadContent: false },
      displayName: 'Sinh viên',
    }));
    await expect(f.registry.end(f.socket, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
  });
  it('uses the host committed under the same gate when transfer precedes voluntary leave', async () => {
    const f = await endFixture('HOST_LEAVE');
    const member = f.principal();
    const ticket = await f.issue(member);
    const joined = await f.registry.join(f.binding(member), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    // Simulate the synchronous host-transfer commit port under the real coordinator.
    // The host-transfer feature itself is outside this task.
    await f.registry.withContext(f.socket.socketId, f.command, (_resolved, _router, policy) => {
      const state = policy!.session as SessionPolicyState;
      state.hostParticipantId = joined.ack.data.result.participantId;
      state.policyRevision++;
    });
    await expect(f.registry.end(f.socket, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
    expect(f.routers[0]!.closed).toBe(false);
  });
  it('does not enable end when a cleanup domain has not been configured', async () => {
    const f = setup({}, undefined, undefined, null);
    const socket = f.binding();
    const ticket = await f.issue();
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await expect(
      f.registry.end(socket, {
        requestId: randomUUID(),
        sessionId: ticket.sessionId,
        epoch: ticket.epoch,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: joined.parts[0]!.policyRevision,
        action: 'END',
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.routers[0]!.closed).toBe(false);
  });
  it('expires completed replay records without touching the next room', async () => {
    const f = await endFixture();
    await f.registry.end(f.socket, f.command);
    const next = await f.issue();
    const nextJoin = await f.registry.join(f.socket, {
      ticket: next.ticket,
      requestId: randomUUID(),
    });
    expect(next.sessionId).not.toBe(f.command.sessionId);
    await f.registry.end(f.socket, f.command);
    expect(f.registry.stats().ownerships).toBe(1);
    f.advance(60_000);
    await f.registry.sweepExpired();
    await expect(f.registry.end(f.socket, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(nextJoin.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
    expect(f.routers[1]!.closed).toBe(false);
  });
  it.each(['END', 'HOST_LEAVE'] as const)(
    'ends the session for %s once and replays only the exact command',
    async (action) => {
      const f = await endFixture(action);
      const [one, two] = await Promise.all([
        f.registry.end(f.socket, f.command),
        f.registry.end(f.socket, f.command),
      ]);
      expect(one).toEqual(two);
      expect(one).toMatchObject({ data: { status: 'completed', result: { state: 'ENDED' } } });
      expect(await f.registry.end(f.socket, f.command)).toEqual(one);
      expect(f.registry.stats().ownerships).toBe(0);
      expect(f.routers[0]!.close).toHaveBeenCalledTimes(1);
      expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
      expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
      expect(f.media).toHaveBeenCalledTimes(2);
      expect(f.messaging).toHaveBeenCalledTimes(2);
      expect(f.board).toHaveBeenCalledTimes(2);
      await expect(
        f.registry.end(f.socket, { ...f.command, action: action === 'END' ? 'HOST_LEAVE' : 'END' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await expect(f.registry.end(f.binding(), f.command)).rejects.toMatchObject({
        code: 'CONFLICT',
      });
    },
  );
  it('denies members, stale revisions, wrong generations and forged identity before side effects', async () => {
    const f = await endFixture();
    for (const command of [
      { ...f.command, expectedPolicyRevision: 0 },
      { ...f.command, callGeneration: 999 },
      { ...f.command, epoch: randomUUID() },
    ])
      await expect(f.registry.end(f.socket, command)).rejects.toMatchObject({ code: 'CONFLICT' });
    const member = f.principal();
    const socket = f.binding(member);
    const ticket = await f.issue(member);
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await expect(
      f.registry.end(socket, {
        ...f.command,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: joined.parts[0]!.policyRevision,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      f.registry.end(f.socket, { ...f.command, userId: member.userId }),
    ).rejects.toThrow();
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
    expect(f.routers[0]!.closed).toBe(false);
  });
  it('releases the gate while cleanup waits, blocks joins and coalesces retries', async () => {
    const f = await endFixture();
    const pending = deferred<SessionCleanupResult>();
    f.messaging.mockImplementation((value) => pending.promise.then(() => cleanupAck(value)));
    const first = f.registry.end(f.socket, f.command);
    await vi.waitFor(() => expect(f.messaging).toHaveBeenCalled());
    expect(f.routers[0]!.closed).toBe(true);
    await expect(f.issue(f.principal())).rejects.toMatchObject({ code: 'SESSION_END_PENDING' });
    await expect(
      f.registry.withContext(f.socket.socketId, f.command, () => true),
    ).rejects.toThrow();
    const again = f.registry.end(f.socket, f.command);
    pending.resolve(cleanupAck(f.messaging.mock.calls[0]![0]));
    expect(await first).toEqual(await again);
    expect(f.repository.beginEnding).toHaveBeenCalledTimes(1);
    expect(f.repository.completeEnding).toHaveBeenCalledTimes(1);
  });
  it('keeps ENDING and deny after a permanent cleanup refusal, without blind retries', async () => {
    const f = await endFixture();
    f.board.mockImplementation(async (value) => ({
      ...cleanupAck(value),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'CONFLICT',
        retryable: false,
      },
    }));
    const result = await f.registry.end(f.socket, f.command);
    expect(result).toMatchObject({ data: { status: 'pending', result: { state: 'ENDING' } } });
    expect(await f.registry.end(f.socket, f.command)).toEqual(result);
    expect(f.repository.completeEnding).not.toHaveBeenCalled();
    expect(f.board).toHaveBeenCalledTimes(2);
    expect(f.registry.stats().ownerships).toBe(1);
    await expect(f.issue()).rejects.toThrow();
  });
  it.each(['beginEnding', 'completeEnding'] as const)(
    'does not repeat an uncertain %s write or expose raw DB errors',
    async (method) => {
      const f = await endFixture();
      f.repository[method].mockRejectedValueOnce(new Error('private-database-token'));
      const result = await f.registry.end(f.socket, f.command);
      expect(result).toMatchObject({ data: { status: 'pending' } });
      expect(await f.registry.end(f.socket, f.command)).toEqual(result);
      expect(f.repository[method]).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(result)).not.toContain('private');
      await expect(f.issue()).rejects.toThrow();
    },
  );
});

describe('SCRUM-83 MAIN revocation', () => {
  it.each(['confirmed', 'wrong generation', 'provider unavailable'] as const)(
    'retries overlapping revocation after another operation removes its ownership: %s',
    async (proof) => {
      const f = await revokeFixture();
      const peer = f.principal();
      const peerTicket = await f.issue(peer);
      await f.registry.join(f.binding(peer), {
        ticket: peerTicket.ticket,
        requestId: randomUUID(),
      });
      const a = f.event;
      const b = { ...a, operationId: randomUUID() };
      f.media.mockImplementationOnce(() => {
        throw new Error('Synchronous media cleanup failed');
      });
      expect(await f.registry.revoke(a)).toMatchObject({
        permissionRevoked: false,
        cleanupPending: true,
      });
      const originalRequest = f.media.mock.calls[0]![0];
      expect(await f.registry.revoke(b)).toMatchObject({
        permissionRevoked: true,
        cleanupPending: false,
      });
      expect(f.registry.stats().ownerships).toBe(1);

      const login = { ...f.auth, authSessionId: id() };
      const freshTicket = await f.issue(login);
      const freshSocket = f.binding(login);
      const fresh = await f.registry.join(freshSocket, {
        ticket: freshTicket.ticket,
        requestId: randomUUID(),
      });
      const newGeneration = fresh.ack.data.result.callGeneration;
      expect(newGeneration).toBeGreaterThan(f.joined.ack.data.result.callGeneration);
      if (proof !== 'confirmed') {
        f.media.mockImplementationOnce((request) => {
          if (proof === 'provider unavailable') throw new Error('Media cleanup still unavailable');
          return { ...cleanupAck(request), callGeneration: newGeneration };
        });
        expect(await f.registry.revoke(a)).toMatchObject({
          permissionRevoked: false,
          cleanupPending: true,
        });
      }
      const [retry, concurrent] = await Promise.all([f.registry.revoke(a), f.registry.revoke(a)]);
      expect(retry).toMatchObject({
        permissionRevoked: true,
        pendingInvalidated: true,
        cleanupPending: false,
      });
      expect(concurrent).toEqual(retry);
      const aRequests = f.media.mock.calls
        .map(([request]) => request)
        .filter((request) => request.operationId === a.operationId);
      expect(aRequests).toHaveLength(proof === 'confirmed' ? 2 : 3);
      for (const request of aRequests) expect(request).toEqual(originalRequest);
      expect(f.messaging).toHaveBeenCalledTimes(2);
      expect(f.board).toHaveBeenCalledTimes(2);
      expect(f.registry.stats().ownerships).toBe(2);
      expect(
        await f.registry.withContext(
          freshSocket.socketId,
          {
            ...freshTicket,
            callGeneration: newGeneration,
          },
          (result) => result.ok,
        ),
      ).toBe(true);
      expect(await f.registry.revoke(a)).toEqual(retry);
      expect(f.media).toHaveBeenCalledTimes(proof === 'confirmed' ? 3 : 4);
    },
  );

  it('polls byte cleanup after permission revocation without expiring or retargeting the operation', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const peerTicket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    f.board.mockImplementationOnce(async (request) => ({
      ...cleanupAck(request),
      outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: true },
    }));
    expect(await f.registry.revoke(f.event)).toMatchObject({
      permissionRevoked: true,
      cleanupPending: true,
    });
    expect(f.registry.stats().ownerships).toBe(1);
    const login = { ...f.auth, authSessionId: id() };
    const ticket = await f.issue(login);
    await f.registry.join(f.binding(login), { ticket: ticket.ticket, requestId: randomUUID() });
    f.advance(61_000);
    expect(await f.registry.revoke(f.event)).toMatchObject({
      permissionRevoked: true,
      cleanupPending: false,
    });
    expect(f.board).toHaveBeenCalledTimes(2);
    expect(f.board.mock.calls[1]![0]).toEqual(f.board.mock.calls[0]![0]);
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(f.registry.stats().ownerships).toBe(2);
  });

  it('rejects composition with a separate M1 coordinator', () => {
    const f = setup();
    expect(() =>
      createMainJoinRegistry({
        coordinator: f.coordinator,
        accessRevocations: createAccessRevocationCoordinator({
          coordinator: createOperationCoordinator(),
        }),
        repository: f.repository,
        resolveAuthority: f.resolveAuthority,
        isAuthorityCurrent: f.isAuthorityCurrent,
        createRouter: f.createRouter,
      }),
    ).toThrow('same coordinator');
  });

  it('continues preparation after a Workspace gate failure without changing operation identity', async () => {
    const f = await revokeFixture();
    const run = vi.spyOn(f.coordinator, 'run');
    run.mockRejectedValueOnce(new CoordinationError('BUSY'));
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: false });
    expect(f.media).not.toHaveBeenCalled();
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: true });
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(f.media.mock.calls[0]![0].operationId).toBe(f.event.operationId);
    expect(f.registry.stats().ownerships).toBe(0);
    run.mockRestore();
  });

  it('retries synchronous media failure under the gate while preserving successful domains', async () => {
    const f = await revokeFixture();
    f.media.mockImplementationOnce(() => {
      throw new Error('native cleanup unavailable');
    });
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: false });
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: true });
    expect(f.media).toHaveBeenCalledTimes(2);
    expect(f.media.mock.calls[1]![0]).toEqual(f.media.mock.calls[0]![0]);
    expect(f.messaging).toHaveBeenCalledTimes(1);
    expect(f.board).toHaveBeenCalledTimes(1);
  });

  it('resumes failed cleanup, coalesces concurrent retries and replays completion', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const peerTicket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    f.board.mockImplementationOnce(async (request) => ({
      ...cleanupAck(request),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'DEPENDENCY_UNAVAILABLE',
        retryable: false,
      },
    }));
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: false });
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => pending.promise);
    const retry = f.registry.revoke(f.event);
    const concurrent = f.registry.revoke(f.event);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledTimes(2));
    await expect(f.registry.revoke({ ...f.event, revision: 2 })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(f.messaging).toHaveBeenCalledTimes(1);
    expect(f.board.mock.calls[1]![0]).toEqual(f.board.mock.calls[0]![0]);
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    const result = await retry;
    expect(result).toMatchObject({ permissionRevoked: true, pendingInvalidated: true });
    expect(await concurrent).toEqual(result);
    expect(f.registry.stats().ownerships).toBe(1);
    const login = { ...f.auth, authSessionId: id() };
    const ticket = await f.issue(login);
    const socket = f.binding(login);
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    expect(joined.ack.data.result.callGeneration).toBeGreaterThan(
      f.joined.ack.data.result.callGeneration,
    );
    expect(await f.registry.revoke(f.event)).toEqual(result);
    expect(f.registry.stats().ownerships).toBe(2);
    expect(f.media).toHaveBeenCalledTimes(1);
  });

  it('reuses pending cleanup I/O across retry after timeout', async () => {
    const f = await revokeFixture();
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementation(() => pending.promise);
    expect(await f.registry.revoke(f.event)).toMatchObject({ permissionRevoked: false });
    const retry = f.registry.revoke(f.event);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.board).toHaveBeenCalledTimes(1);
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    expect(await retry).toMatchObject({ permissionRevoked: true });
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(f.registry.stats().ownerships).toBe(0);
  }, 15_000);

  it('denies an issued ticket after M1 installs its shared barrier without LIVE notification', async () => {
    const f = setup();
    const ticket = await f.issue();
    await f.revocations.revoke({
      event: {
        operationId: randomUUID(),
        kind: 'AUTH_SESSION',
        authSessionId: f.auth.authSessionId,
        revision: 1,
      },
      userId: f.auth.userId,
      persistence: {
        prepareHeld: async () => ({ authSessionIds: [] }),
        commitHeld: async () => 'committed',
        reconcileHeld: async () => 'not_committed',
      },
    });
    expect(f.registry.stats().revocations).toBe(0);
    await expect(
      f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.join).not.toHaveBeenCalled();
    expect(f.registry.stats().ownerships).toBe(0);
  });

  it('uses the cohort captured by M1 and preserves a login created before delayed LIVE delivery', async () => {
    const cleanup = async (request: SessionCleanupRequest) => cleanupAck(request);
    const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup });
    f.revocationCohort.mockImplementation(f.revocations.revokedAuthSessions);
    const event = {
      operationId: randomUUID(),
      kind: 'USER_AUTH_SESSIONS' as const,
      userId: f.auth.userId,
      revision: 1,
    };
    const prepareHeld = vi.fn(async () => ({ authSessionIds: [f.auth.authSessionId] }));
    await f.revocations.revoke({
      event,
      userId: f.auth.userId,
      persistence: {
        prepareHeld,
        commitHeld: async () => 'committed',
        reconcileHeld: async () => 'not_committed',
      },
    });
    const login = { ...f.auth, authSessionId: id() };
    const ticket = await f.issue(login);
    const socket = f.binding(login);
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    await f.registry.join(socket, command);
    expect(await f.registry.revoke(event)).toMatchObject({ permissionRevoked: true });
    expect(f.registry.stats().ownerships).toBe(1);
    expect((await f.registry.join(socket, command)).ack.data.status).toBe('completed');
    expect(prepareHeld).toHaveBeenCalledTimes(1);
    expect(f.revocationCohort).toHaveBeenCalledTimes(1);
    await expect(f.issue()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it.each(['new login', 'fence before write', 'fence after write'] as const)(
    'does not grant a stale host reservation on delayed revoke: %s',
    async (kind) => {
      const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
      const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup });
      const reserved = await f.issue();
      const peer = f.principal();
      const peerTicket = await f.issue(peer);
      const peerSocket = f.binding(peer);
      const peerCommand = { ticket: peerTicket.ticket, requestId: randomUUID() };
      await f.registry.join(peerSocket, peerCommand);
      const login = kind === 'new login' ? { ...f.auth, authSessionId: id() } : f.auth;
      let revoked = kind === 'fence before write';
      f.isAuthorityCurrent.mockImplementation(
        (authority, _held, committed) =>
          !(revoked && authority.auth.userId === f.auth.userId && committed !== undefined),
      );
      const fresh = await f.issue(login);
      const originalJoin = f.repository.join.getMockImplementation()!;
      if (kind === 'fence after write')
        f.repository.join.mockImplementationOnce(async (input) => {
          const result = await originalJoin(input);
          revoked = true;
          return result;
        });
      const joining = f.registry.join(f.binding(login), {
        ticket: fresh.ticket,
        requestId: randomUUID(),
      });
      if (kind.startsWith('fence')) {
        await expect(joining).rejects.toMatchObject({ code: 'CONFLICT' });
        const peerSnapshot = await f.registry.join(peerSocket, peerCommand);
        expect(projection(peerSnapshot).hostParticipantId).toBeNull();
        return;
      }
      const joined = await joining;
      expect(fresh.sessionId).toBe(reserved.sessionId);
      expect(projection(joined).viewer.role).toBe('MEMBER');
      expect(projection(joined).hostParticipantId).toBeNull();
      await f.registry.revoke({
        operationId: randomUUID(),
        kind: 'AUTH_SESSION',
        authSessionId: f.auth.authSessionId,
        revision: 1,
      });
    },
  );
  it.each(['membershipRevision', 'channelRevision'] as const)(
    'keeps host reservation across a continuous %s increase, but not a revoke/regrant gap',
    async (field) => {
      for (const continuous of [true, false]) {
        const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
        const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup });
        const reserved = await f.issue();
        f.resolveAuthority.mockImplementation(async (auth, target) => ({
          auth,
          access: { ...f.access(auth, target), [field]: 1 },
          displayName: 'Sinh viên',
        }));
        f.isAuthorityCurrent.mockImplementation(
          (_authority, _held, committed) =>
            committed === undefined || continuous || committed[field] === 1,
        );
        const ticket = await f.issue();
        const socket = f.binding();
        const command = { ticket: ticket.ticket, requestId: randomUUID() };
        const joined = await f.registry.join(socket, command);
        expect(projection(joined).viewer.role).toBe(continuous ? 'HOST' : 'MEMBER');
        expect(projection(joined).hostParticipantId).toBe(
          continuous ? joined.ack.data.result.participantId : null,
        );
        expect(ticket.sessionId).toBe(reserved.sessionId);
        expect(projection(await f.registry.join(socket, command)).viewer.role).toBe(
          continuous ? 'HOST' : 'MEMBER',
        );
        expect(f.repository.join).toHaveBeenCalledTimes(1);
      }
    },
  );
  it('does not block a current ownership from the stale stamp of a consumed ticket', async () => {
    const f = await revokeFixture();
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, target) => ({
      ...(await original(auth, target)),
      access: { ...f.access(auth, target), channelRevision: 2 },
    }));
    const proof = { ...f.ticket, callGeneration: f.joined.ack.data.result.callGeneration };
    expect(await f.registry.withContext(f.socket.socketId, proof, (result) => result.ok)).toBe(
      true,
    );
    await f.registry.revoke({
      operationId: randomUUID(),
      revision: 1,
      kind: 'PRIVATE_CHANNEL_ACCESS',
      workspaceId: f.target.workspaceId,
      channelId: f.target.channelId,
      userId: f.auth.userId,
      membershipId: f.auth.userId,
      membershipIncarnation: 1,
    });
    expect(await f.registry.withContext(f.socket.socketId, proof, (result) => result.ok)).toBe(
      true,
    );
    expect(f.media).not.toHaveBeenCalled();
    expect(f.registry.stats().ownerships).toBe(1);
  });
  it.each([false, true])(
    'revokes an unconsumed host reservation with ticket expired=%s without promoting a later login',
    async (expired) => {
      const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
      const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup });
      const reserved = await f.issue();
      const peer = f.principal();
      const peerTicket = await f.issue(peer);
      await f.registry.join(f.binding(peer), {
        ticket: peerTicket.ticket,
        requestId: randomUUID(),
      });
      if (expired) {
        f.advance(60_000);
        await f.registry.sweepExpired();
      }
      await f.registry.revoke({
        operationId: randomUUID(),
        revision: 1,
        kind: 'AUTH_SESSION',
        authSessionId: f.auth.authSessionId,
      });
      const login = { ...f.auth, authSessionId: id() };
      const fresh = await f.issue(login);
      expect(fresh.sessionId).toBe(reserved.sessionId);
      const joined = await f.registry.join(f.binding(login), {
        ticket: fresh.ticket,
        requestId: randomUUID(),
      });
      expect(projection(joined).viewer.role).toBe('MEMBER');
    },
  );
  it('uses the M1 committed logout-all cohort when a newer login predates event delivery', async () => {
    const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
    const cohort = vi.fn<NonNullable<Parameters<typeof setup>[2]>>();
    const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup }, cohort);
    const old = await f.issue();
    const login = { ...f.auth, authSessionId: id() };
    const fresh = await f.issue(login);
    cohort.mockReturnValue([f.auth.authSessionId]);
    const event = {
      operationId: randomUUID(),
      revision: 7,
      kind: 'USER_AUTH_SESSIONS',
      userId: f.auth.userId,
    };
    await f.registry.revoke(event);
    expect(cohort).toHaveBeenCalledWith(event);
    await expect(
      f.registry.join(f.binding(), { ticket: old.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    await expect(
      f.registry.join(f.binding(login), { ticket: fresh.ticket, requestId: randomUUID() }),
    ).resolves.toHaveProperty('ack.data');
  });
  it('does not fall back to current sessions when the committed M1 cohort is unavailable', async () => {
    const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
    const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup }, () => {
      throw new Error('M1 cohort unavailable');
    });
    await f.issue();
    await expect(
      f.registry.revoke({
        operationId: randomUUID(),
        revision: 1,
        kind: 'USER_AUTH_SESSIONS',
        userId: f.auth.userId,
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().intents).toBe(1);
    expect(f.registry.stats().revocations).toBe(0);
  });
  it('does not wait on an unrelated Workspace gate', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const target = { workspaceId: id(), channelId: id() };
    const ticket = await f.issue(peer, target);
    const socket = f.binding(peer);
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const waiting = deferred<void>();
    const entered = deferred<void>();
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === peer.userId) {
        entered.resolve();
        await waiting.promise;
      }
      return original(auth, destination);
    });
    const context = f.registry.withContext(
      socket.socketId,
      { ...ticket, callGeneration: joined.ack.data.result.callGeneration },
      (result) => result.ok,
    );
    try {
      await entered.promise;
      expect((await f.registry.revoke(f.event)).permissionRevoked).toBe(true);
    } finally {
      waiting.resolve();
    }
    expect(await context).toBe(true);
  });
  it('rejects incomplete runtime wiring before invalidating a ticket', async () => {
    const f = setup({}, {} as NonNullable<Parameters<typeof setup>[1]>);
    await f.issue();
    await expect(
      f.registry.revoke({
        operationId: randomUUID(),
        kind: 'AUTH_SESSION',
        authSessionId: f.auth.authSessionId,
        revision: 1,
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().intents).toBe(1);
    expect(f.registry.stats().revocations).toBe(0);
  });
  it('invalidates an outstanding Router allocation before any ticket or ownership is exposed', async () => {
    const cleanup = async (value: SessionCleanupRequest) => cleanupAck(value);
    const f = setup({}, { media: cleanup, messaging: cleanup, board: cleanup });
    const pending = deferred<void>();
    const original = f.createRouter.getMockImplementation()!;
    f.createRouter.mockImplementationOnce(async () => {
      const router = await original();
      await pending.promise;
      return router;
    });
    const ticket = f.issue();
    const rejected = expect(ticket).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await vi.waitFor(() => expect(f.routers).toHaveLength(1));
    const result = await f.registry.revoke({
      operationId: randomUUID(),
      kind: 'AUTH_SESSION',
      authSessionId: f.auth.authSessionId,
      revision: 1,
    });
    expect(result).toMatchObject({
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    });
    pending.resolve();
    await rejected;
    expect(f.routers[0]!.closed).toBe(true);
    expect(f.registry.stats().ownerships).toBe(0);
    expect(f.repository.create).not.toHaveBeenCalled();
  });
  it('bounds replay records and keeps the M1 fence authoritative after local replay expiry', async () => {
    const f = await revokeFixture({ maxRevocations: 1, revocationReplayTtlMs: 1000 });
    await f.registry.revoke(f.event);
    await expect(
      f.registry.revoke({ ...f.event, operationId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    f.isAuthorityCurrent.mockImplementation(
      (current) => current.auth.authSessionId !== f.auth.authSessionId,
    );
    f.advance(1000);
    await f.registry.sweepExpired();
    expect(f.registry.stats().revocations).toBe(0);
    await expect(f.issue()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('does not release a newer generation if a lifecycle commit replaced the captured generation', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const peerSocket = f.binding(peer);
    const ticket = await f.issue(peer);
    const joined = await f.registry.join(peerSocket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const waiting = deferred<void>();
    f.messaging.mockImplementation(async (value) => {
      await waiting.promise;
      return cleanupAck(value);
    });
    const revoke = f.registry.revoke(f.event);
    await vi.waitFor(() => expect(f.media).toHaveBeenCalledTimes(1));
    // Exercise an ABA guard using a future lifecycle commit under the actual gate.
    // This does not implement reconnect or claim a restored grant.
    await f.registry.withContext(
      peerSocket.socketId,
      { ...ticket, callGeneration: joined.ack.data.result.callGeneration },
      (_resolved, _router, policy) => {
        const participant = policy!.session.participants.get(
          f.joined.ack.data.result.participantId,
        ) as PolicyParticipant;
        participant.callGeneration++;
      },
    );
    waiting.resolve();
    await revoke;
    expect(f.registry.stats().ownerships).toBe(2);
    expect(f.media.mock.calls[0]![0]).toHaveProperty(
      'callGeneration',
      f.joined.ack.data.result.callGeneration,
    );
  });
  it('allows a new membership incarnation only through a fresh join and generation', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const ticket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: ticket.ticket, requestId: randomUUID() });
    await f.registry.revoke({
      operationId: randomUUID(),
      revision: 1,
      kind: 'WORKSPACE_MEMBERSHIP',
      workspaceId: f.target.workspaceId,
      userId: f.auth.userId,
      membershipId: f.auth.userId,
      membershipIncarnation: 1,
    });
    f.resolveAuthority.mockImplementation(async (auth, target) => ({
      auth,
      access: {
        ...f.access(auth, target),
        membershipIncarnation: auth.userId === f.auth.userId ? 2 : 1,
      },
      displayName: 'Sinh viên',
    }));
    const fresh = await f.issue();
    const joined = await f.registry.join(f.socket, {
      ticket: fresh.ticket,
      requestId: randomUUID(),
    });
    expect(joined.ack.data.result.callGeneration).toBeGreaterThan(
      f.joined.ack.data.result.callGeneration,
    );
    expect(projection(joined).viewer.role).toBe('MEMBER');
  });
  it('rejects revocation when required cleanup adapters are missing', async () => {
    const f = setup();
    const ticket = await f.issue();
    await expect(
      f.registry.revoke({
        operationId: randomUUID(),
        kind: 'AUTH_SESSION',
        authSessionId: f.auth.authSessionId,
        revision: 1,
      }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().intents).toBe(1);
    expect(ticket.ticket).not.toBe('');
  });
  it('invalidates tickets, cleans the exact generation once and replays the same operation', async () => {
    const f = await revokeFixture();
    const extraTicket = await f.issue();
    const [one, two] = await Promise.all([f.registry.revoke(f.event), f.registry.revoke(f.event)]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ permissionRevoked: true, pendingInvalidated: true });
    expect(f.registry.stats().ownerships).toBe(0);
    expect(f.media).toHaveBeenCalledTimes(1);
    expect(f.media.mock.calls[0]![0]).toMatchObject({
      callGeneration: f.joined.ack.data.result.callGeneration,
      target: { type: 'PARTICIPANT', participantId: f.joined.ack.data.result.participantId },
    });
    await expect(
      f.registry.join(f.socket, { ticket: extraTicket.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    await expect(f.issue()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(f.registry.revoke({ ...f.event, revision: 2 })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(f.repository.join).toHaveBeenCalledTimes(1);
  });
  it('denies immediately while cleanup waits, without revoking unrelated peers', async () => {
    const f = await revokeFixture();
    const other = f.principal();
    const otherSocket = f.binding(other);
    const otherTicket = await f.issue(other);
    const joined = await f.registry.join(otherSocket, {
      ticket: otherTicket.ticket,
      requestId: randomUUID(),
    });
    const pending = deferred<SessionCleanupResult>();
    f.messaging.mockImplementation((value) => pending.promise.then(() => cleanupAck(value)));
    const task = f.registry.revoke(f.event);
    await vi.waitFor(() => expect(f.media).toHaveBeenCalledTimes(1));
    await expect(
      f.registry.withContext(
        f.socket.socketId,
        { ...f.ticket, callGeneration: f.joined.ack.data.result.callGeneration },
        (result) => result.ok,
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      await f.registry.withContext(
        otherSocket.socketId,
        { ...otherTicket, callGeneration: joined.ack.data.result.callGeneration },
        (result) => result.ok,
      ),
    ).toBe(true);
    pending.resolve(cleanupAck(f.messaging.mock.calls[0]![0]));
    await task;
    expect(f.registry.stats().ownerships).toBe(1);
  });
  it('keeps deny and ownership on permanent cleanup failure instead of restoring a grant', async () => {
    const f = await revokeFixture();
    f.board.mockImplementation(async (value) => ({
      ...cleanupAck(value),
      outcome: {
        permissionRevoked: false,
        pendingInvalidated: false,
        cleanupPending: true,
        errorCode: 'CONFLICT',
        retryable: false,
      },
    }));
    const result = await f.registry.revoke(f.event);
    expect(result).toMatchObject({ permissionRevoked: false, cleanupPending: true });
    expect(await f.registry.revoke(f.event)).toEqual(result);
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.board).toHaveBeenCalledTimes(2);
    await expect(f.issue()).rejects.toThrow();
  });
  it('does not grant a join whose metadata acknowledgement arrives after auth revocation', async () => {
    const f = await revokeFixture();
    const user = f.principal();
    const ticket = await f.issue(user);
    const waiting = deferred<{ participantId: Types.ObjectId; expectedRevision: number }>();
    f.repository.join.mockImplementationOnce(async (input) => {
      await waiting.promise;
      return { participantId: input.participantId, revision: input.expectedRevision + 1 };
    });
    const join = f.registry.join(f.binding(user), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const rejected = expect(join).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledTimes(2));
    const revoke = f.registry.revoke({
      ...f.event,
      operationId: randomUUID(),
      authSessionId: user.authSessionId,
    });
    waiting.resolve(f.repository.join.mock.calls[1]![0]);
    await rejected;
    expect((await revoke).permissionRevoked).toBe(true);
    expect(f.registry.stats().ownerships).toBe(1);
  });
  it('does not restore old host control when a new login joins the continuing room', async () => {
    const f = await revokeFixture();
    const peer = f.principal();
    const peerTicket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    await f.registry.revoke(f.event);
    const login = { ...f.auth, authSessionId: id() };
    const ticket = await f.issue(login);
    const joined = await f.registry.join(f.binding(login), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    expect(projection(joined).viewer.role).toBe('MEMBER');
    expect(joined.ack.data.result.callGeneration).toBeGreaterThan(
      f.joined.ack.data.result.callGeneration,
    );
    expect(f.registry.stats().ownerships).toBe(2);
  });
  it('captures USER_AUTH_SESSIONS without denying a later authSession', async () => {
    const f = await revokeFixture();
    await f.registry.revoke({
      operationId: randomUUID(),
      kind: 'USER_AUTH_SESSIONS',
      userId: f.auth.userId,
      revision: 1,
    });
    await expect(f.issue()).rejects.toThrow();
    await expect(f.issue({ ...f.auth, authSessionId: id() })).resolves.toHaveProperty('ticket');
  });
});

describe('SCRUM-82 MAIN join registry', () => {
  it('keeps each consumed ticket bound to its own requestId during same-socket recovery', async () => {
    const f = setup();
    const socket = f.binding();
    const firstTicket = await f.issue();
    const firstCommand = { ticket: firstTicket.ticket, requestId: randomUUID() };
    const first = await f.registry.join(socket, firstCommand);
    const secondTicket = await f.issue();
    const secondCommand = { ticket: secondTicket.ticket, requestId: randomUUID() };
    const second = await f.registry.join(socket, secondCommand);

    for (const command of [firstCommand, secondCommand, firstCommand]) {
      const replay = await f.registry.join(socket, command);
      expect(replay.ack.requestId).toBe(command.requestId);
      expect(replay.ack.data.result.participantId).toBe(first.ack.data.result.participantId);
      expect(replay.ack.data.result.callGeneration).toBe(first.ack.data.result.callGeneration);
      expect(projection(replay).participants).toHaveLength(1);
    }
    for (const command of [
      { ...firstCommand, requestId: secondCommand.requestId },
      { ...secondCommand, requestId: firstCommand.requestId },
    ]) {
      await expect(f.registry.join(socket, command)).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    expect(second.ack.data.result.participantId).toBe(first.ack.data.result.participantId);
    expect(second.ack.data.result.callGeneration).toBe(first.ack.data.result.callGeneration);
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.repository.create).toHaveBeenCalledTimes(1);
    expect(f.repository.join).toHaveBeenCalledTimes(1);
  });

  it('recovers the same socket with a new ticket after provider outage outlives replay expiry', async () => {
    const f = setup();
    const b = f.principal();
    const aTicket = await f.issue();
    await f.registry.join(f.binding(), { ticket: aTicket.ticket, requestId: randomUUID() });
    const ticket = await f.issue(b);
    const socket = f.binding(b);
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === f.auth.userId) throw new Error('Temporary');
      return original(auth, destination);
    });
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    const participantId = f.repository.join.mock.calls[1]![0].participantId.toHexString();
    expect(f.registry.stats().ownerships).toBe(2);
    f.advance(60_000);
    await f.registry.sweepExpired();
    f.resolveAuthority.mockImplementation(original);
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    const fresh = await f.issue(b);
    const recovery = { ticket: fresh.ticket, requestId: randomUUID() };
    await expect(f.registry.join(f.binding(b), recovery)).rejects.toMatchObject({
      code: 'CALL_ALREADY_ACTIVE',
    });
    const joined = await f.registry.join(socket, recovery);
    expect(joined.ack.data.result.participantId).toBe(participantId);
    expect(joined.ack.data.result.callGeneration).toBe(2);
    expect(projection(joined).participants).toHaveLength(2);
    expect(f.repository.join).toHaveBeenCalledTimes(2);
    const again = await f.registry.join(socket, recovery);
    expect(again.ack.data.result.callGeneration).toBe(joined.ack.data.result.callGeneration);
  });

  it('does not restore a revoked/regranted ownership through a fresh recovery ticket', async () => {
    const f = setup();
    const ticket = await f.issue();
    const socket = f.binding();
    await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
    f.advance(60_000);
    await f.registry.sweepExpired();
    const fresh = await f.issue();
    f.isAuthorityCurrent.mockImplementation(
      (_authority, _held, committed) => committed === undefined,
    );
    await expect(
      f.registry.join(socket, { ticket: fresh.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.repository.join).toHaveBeenCalledOnce();
  });
  it.each(['membershipRevision', 'channelRevision'] as const)(
    'keeps uninterrupted access after %s increases, preserving ownership and retry',
    async (field) => {
      const f = setup();
      const b = f.principal();
      const aTicket = await f.issue();
      const bTicket = await f.issue(b);
      const aSocket = f.binding();
      const bSocket = f.binding(b);
      const aCommand = { ticket: aTicket.ticket, requestId: randomUUID() };
      const a = await f.registry.join(aSocket, aCommand);
      const joinedB = await f.registry.join(bSocket, {
        ticket: bTicket.ticket,
        requestId: randomUUID(),
      });
      f.resolveAuthority.mockImplementation(async (auth, destination) => ({
        auth,
        access: {
          ...f.access(auth, destination),
          ...(auth.userId === f.auth.userId ? { [field]: 2 } : {}),
        },
        displayName: 'Sinh viên',
      }));
      const context = {
        sessionId: aTicket.sessionId,
        epoch: aTicket.epoch,
        callGeneration: a.ack.data.result.callGeneration,
      };
      expect(
        await f.registry.withContext(
          bSocket.socketId,
          { ...context, callGeneration: joinedB.ack.data.result.callGeneration },
          (resolved, _r, policy) => {
            expect(resolved.ok).toBe(true);
            return canReceiveMedia(policy!, a.ack.data.result.participantId, 'CAMERA');
          },
        ),
      ).toBe(true);
      expect(
        await f.registry.withContext(aSocket.socketId, context, (result) => result),
      ).toMatchObject({ ok: true });
      const retry = await f.registry.join(aSocket, aCommand);
      expect(retry.ack.data.result.participantId).toBe(a.ack.data.result.participantId);
      expect(retry.ack.data.result.callGeneration).toBe(a.ack.data.result.callGeneration);
      expect(f.repository.join).toHaveBeenCalledTimes(2);
    },
  );

  it('rejects revoke/regrant gaps even when current membership and read permission look valid', async () => {
    const f = setup();
    const ticket = await f.issue();
    const socket = f.binding();
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    const joined = await f.registry.join(socket, command);
    f.isAuthorityCurrent.mockImplementation(
      (_authority, _held, committed) => committed === undefined,
    );
    const context = {
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
    };
    expect(
      await f.registry.withContext(socket.socketId, context, (result) => result),
    ).toMatchObject({ ok: false });
    f.isAuthorityCurrent.mockReturnValue(true);
    expect(
      await f.registry.withContext(socket.socketId, context, (result) => result),
    ).toMatchObject({ ok: false });
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('retries a committed join after a temporary peer-provider failure without writing metadata twice', async () => {
    const f = setup();
    const b = f.principal();
    const aTicket = await f.issue();
    await f.registry.join(f.binding(), { ticket: aTicket.ticket, requestId: randomUUID() });
    const ticket = await f.issue(b);
    const socket = f.binding(b);
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === f.auth.userId) throw new Error('Temporary DB failure');
      return original(auth, destination);
    });
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    expect(f.registry.stats().ownerships).toBe(2);
    f.resolveAuthority.mockImplementation(original);
    const retry = await f.registry.join(socket, command);
    expect(projection(retry).participants).toHaveLength(2);
    expect(f.repository.join).toHaveBeenCalledTimes(2);
    const again = await f.registry.join(socket, command);
    expect(again.ack.data.result.callGeneration).toBe(retry.ack.data.result.callGeneration);
  });

  it('still refuses a committed join retry after real revocation during the provider outage', async () => {
    const f = setup();
    const b = f.principal();
    const aTicket = await f.issue();
    await f.registry.join(f.binding(), { ticket: aTicket.ticket, requestId: randomUUID() });
    const ticket = await f.issue(b);
    const socket = f.binding(b);
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === f.auth.userId) throw new Error('Temporary');
      return original(auth, destination);
    });
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    f.resolveAuthority.mockImplementation(original);
    f.isAuthorityCurrent.mockImplementation((current) => current.auth.userId !== b.userId);
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.join).toHaveBeenCalledTimes(2);
  });
  it('denies a connected revoked publisher and removes it from another member snapshot', async () => {
    const f = setup();
    const b = f.principal();
    const bSocket = f.binding(b);
    const aTicket = await f.issue();
    const bTicket = await f.issue(b);
    const a = await f.registry.join(f.binding(), {
      ticket: aTicket.ticket,
      requestId: randomUUID(),
    });
    const bCommand = { ticket: bTicket.ticket, requestId: randomUUID() };
    const joinedB = await f.registry.join(bSocket, bCommand);
    f.resolveAuthority.mockImplementation(async (auth, destination) => ({
      auth,
      access: {
        ...f.access(auth, destination),
        canReadContent: auth.userId !== f.auth.userId,
      },
      displayName: 'Sinh viên',
    }));
    const canReceive = await f.registry.withContext(
      bSocket.socketId,
      {
        sessionId: bTicket.sessionId,
        epoch: bTicket.epoch,
        callGeneration: joinedB.ack.data.result.callGeneration,
      },
      (resolved, _router, policy) => {
        expect(resolved.ok).toBe(true);
        expect(canReceiveMedia(policy!, joinedB.ack.data.result.participantId, 'CAMERA')).toBe(
          true,
        );
        return canReceiveMedia(policy!, a.ack.data.result.participantId, 'CAMERA');
      },
    );
    expect(canReceive).toBe(false);
    const retry = await f.registry.join(bSocket, bCommand);
    expect(projection(retry).policyRevision).toBeGreaterThan(projection(joinedB).policyRevision);
    expect(projection(retry).participants.map((p) => p.participantId)).not.toContain(
      a.ack.data.result.participantId,
    );
    expect(f.registry.stats().ownerships).toBe(2);
    expect(f.repository.join).toHaveBeenCalledTimes(2);
  });

  it('rechecks synchronous peer deny fences after later participant awaits', async () => {
    const f = setup();
    const b = f.principal();
    const bSocket = f.binding(b);
    const aTicket = await f.issue();
    const bTicket = await f.issue(b);
    const a = await f.registry.join(f.binding(), {
      ticket: aTicket.ticket,
      requestId: randomUUID(),
    });
    const joinedB = await f.registry.join(bSocket, {
      ticket: bTicket.ticket,
      requestId: randomUUID(),
    });
    const revoked = new Set<string>();
    f.isAuthorityCurrent.mockImplementation((current, held) => {
      held.assertHeld({ workspaceId: f.target.workspaceId });
      return !revoked.has(current.auth.userId);
    });
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      if (auth.userId === b.userId) revoked.add(f.auth.userId);
      return { auth, access: f.access(auth, destination), displayName: 'Sinh viên' };
    });
    expect(
      await f.registry.withContext(
        bSocket.socketId,
        {
          sessionId: bTicket.sessionId,
          epoch: bTicket.epoch,
          callGeneration: joinedB.ack.data.result.callGeneration,
        },
        (resolved, _router, policy) => {
          expect(resolved.ok).toBe(true);
          return canReceiveMedia(policy!, a.ack.data.result.participantId, 'CAMERA');
        },
      ),
    ).toBe(false);
  });

  it('rejects ticket replay that expires during authority lookup instead of returning an expired token', async () => {
    const f = setup();
    const requestId = randomUUID();
    const ticket = await f.issue(f.auth, f.target, requestId);
    f.advance(59_999);
    f.resolveAuthority.mockImplementation(async (auth, destination) => {
      f.advance(2);
      return { auth, access: f.access(auth, destination), displayName: 'Sinh viên' };
    });
    await expect(f.issue(f.auth, f.target, requestId)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(f.registry.stats().intents).toBe(0);
    await expect(
      f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    const fresh = await f.issue();
    await expect(
      f.registry.join(f.binding(), { ticket: fresh.ticket, requestId: randomUUID() }),
    ).resolves.toHaveProperty('ack.data.result');
  });
  it('rejects admission over four operations for one user before creating side effects', async () => {
    const f = setup();
    const pending = deferred<MediaTypes.Router>();
    f.createRouter.mockReturnValueOnce(pending.promise);
    const first = f.issue();
    await vi.waitFor(() => expect(f.createRouter).toHaveBeenCalledOnce());
    const waiting = [f.issue(), f.issue(), f.issue()];
    await expect(f.issue()).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    pending.resolve({ closed: false, close: vi.fn() } as unknown as MediaTypes.Router);
    await Promise.all([first, ...waiting]);
    expect(f.repository.create).toHaveBeenCalledOnce();
    expect(f.registry.stats().queued).toBe(0);
  });

  it('reserves a process room slot across the Router await', async () => {
    const f = setup({ maxRooms: 1 });
    const pending = deferred<MediaTypes.Router>();
    f.createRouter.mockReturnValueOnce(pending.promise);
    const first = f.issue();
    await vi.waitFor(() => expect(f.createRouter).toHaveBeenCalledOnce());
    await expect(
      f.issue(f.principal(), { workspaceId: id(), channelId: id() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    pending.resolve({ closed: false, close: vi.fn() } as unknown as MediaTypes.Router);
    await first;
    expect(f.createRouter).toHaveBeenCalledOnce();
  });

  it('reserves a global ownership slot across a DB await in another Workspace', async () => {
    const f = setup({ maxOwnerships: 1 });
    const second = f.principal();
    const a = await f.issue();
    const b = await f.issue(second, { workspaceId: id(), channelId: id() });
    const pending = deferred<{ participantId: Types.ObjectId; revision: number }>();
    f.repository.join.mockReturnValueOnce(pending.promise);
    const first = f.registry.join(f.binding(), { ticket: a.ticket, requestId: randomUUID() });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledOnce());
    await expect(
      f.registry.join(f.binding(second), { ticket: b.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    pending.resolve({
      participantId: f.repository.join.mock.calls[0]![0].participantId,
      revision: 1,
    });
    await first;
    expect(f.registry.stats().ownerships).toBe(1);
  });

  it('does not grant after access is revoked while metadata is being committed', async () => {
    const f = setup();
    const ticket = await f.issue();
    const pending = deferred<{ participantId: Types.ObjectId; revision: number }>();
    f.repository.join.mockReturnValueOnce(pending.promise);
    const task = f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledOnce());
    f.resolveAuthority.mockRejectedValue(new MainJoinError('FORBIDDEN'));
    pending.resolve({
      participantId: f.repository.join.mock.calls[0]![0].participantId,
      revision: 1,
    });
    await expect(task).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.registry.stats().ownerships).toBe(0);
  });

  it('does not spend the operation budget when wall time jumps during an authority read', async () => {
    const f = setup();
    f.elapsedNow.mockReturnValue(0);
    const ticket = await f.issue();
    const socket = f.binding();
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const original = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementationOnce(async (auth, target) => {
      f.advance(60_000);
      return original(auth, target);
    });
    expect(
      await f.registry.withContext(
        socket.socketId,
        {
          sessionId: ticket.sessionId,
          epoch: ticket.epoch,
          callGeneration: joined.ack.data.result.callGeneration,
        },
        (result) => result.ok,
      ),
    ).toBe(true);
  });

  it('keeps the grant denied when a DB await crosses the operation deadline', async () => {
    const f = setup();
    const ticket = await f.issue();
    const pending = deferred<{ participantId: Types.ObjectId; revision: number }>();
    f.repository.join.mockReturnValueOnce(pending.promise);
    const task = f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledOnce());
    f.advance(10_000);
    pending.resolve({
      participantId: f.repository.join.mock.calls[0]![0].participantId,
      revision: 1,
    });
    await expect(task).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().ownerships).toBe(0);
  });

  it('does not treat expiry of a consumed ticket as leaving an active room', async () => {
    const f = setup();
    const ticket = await f.issue();
    await f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() });
    f.advance(60_000);
    await f.registry.sweepExpired();
    expect(f.registry.stats()).toMatchObject({ ownerships: 1, rooms: 1, intents: 0 });
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
  });
  it('serializes concurrent issue into one Router/session/host and joins both users', async () => {
    const f = setup();
    const second = f.principal();
    const [one, two] = await Promise.all([f.issue(), f.issue(second)]);
    expect(two.sessionId).toBe(one.sessionId);
    expect(two.epoch).toBe(one.epoch);
    expect(f.createRouter).toHaveBeenCalledTimes(1);
    expect(f.repository.create).toHaveBeenCalledTimes(1);
    const [a, b] = await Promise.all([
      f.registry.join(f.binding(), { ticket: one.ticket, requestId: randomUUID() }),
      f.registry.join(f.binding(second), { ticket: two.ticket, requestId: randomUUID() }),
    ]);
    expect(sessionJoinAckSchema.safeParse(a.ack).success).toBe(true);
    expect(projection(a).viewer.role).toBe('HOST');
    expect(projection(b).viewer.role).toBe('MEMBER');
    expect(projection(b).participants).toHaveLength(2);
    expect(f.registry.stats().ownerships).toBe(2);
    expect(f.repository.join.mock.calls.map(([input]) => input.expectedRevision)).toEqual([0, 1]);
  });

  it('replays issue with one token without granting any ownership', async () => {
    const f = setup();
    const requestId = randomUUID();
    const [a, b] = await Promise.all([
      f.issue(f.auth, f.target, requestId),
      f.issue(f.auth, f.target, requestId),
    ]);
    expect(b).toEqual(a);
    expect(f.registry.stats().ownerships).toBe(0);
    expect(f.repository.join).not.toHaveBeenCalled();
    await expect(
      f.registry.issue(f.auth, { ...f.target, channelId: id() }, { requestId }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('retries a consumed ticket only for the same socket/command while returning a fresh projection', async () => {
    const f = setup();
    const ticket = await f.issue();
    const binding = f.binding();
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    const first = await f.registry.join(binding, command);
    const again = await f.registry.join(binding, command);
    expect(again.ack.data?.result.callGeneration).toBe(first.ack.data?.result.callGeneration);
    expect(again.ack.data?.result.participantId).toBe(first.ack.data?.result.participantId);
    expect(f.repository.join).toHaveBeenCalledTimes(1);
    await expect(
      f.registry.join(binding, { ...command, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(f.registry.join(f.binding(), command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('accepts only one simultaneous ticket per user as ownership, even across channels', async () => {
    const f = setup();
    const other = { workspaceId: id(), channelId: id() };
    const a = await f.issue();
    const b = await f.issue(f.auth, other);
    const results = await Promise.allSettled([
      f.registry.join(f.binding(), { ticket: a.ticket, requestId: randomUUID() }),
      f.registry.join(f.binding(), { ticket: b.ticket, requestId: randomUUID() }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'CALL_ALREADY_ACTIVE' },
    });
    expect(f.repository.join).toHaveBeenCalledTimes(1);
  });

  it('does not consume a conflicting ticket or bypass cleanup on takeover confirmation', async () => {
    const f = setup();
    const a = await f.issue();
    const first = await f.registry.join(f.binding(), { ticket: a.ticket, requestId: randomUUID() });
    const b = await f.issue(f.auth, { ...f.target, channelId: id() });
    const command = { ticket: b.ticket, requestId: randomUUID() };
    await expect(f.registry.join(f.binding(), command)).rejects.toMatchObject({
      code: 'CALL_ALREADY_ACTIVE',
    });
    await expect(
      f.registry.join(f.binding(), {
        ...command,
        takeover: {
          confirmed: true,
          expectedCallGeneration: first.ack.data!.result.callGeneration,
        },
      }),
    ).rejects.toMatchObject({ code: 'CALL_ALREADY_ACTIVE' });
    expect(f.repository.join).toHaveBeenCalledTimes(1);
  });

  it('rejects a ticket exactly at expiry and sweeps it before admitting another intent', async () => {
    const f = setup({ maxIntents: 1 });
    const ticket = await f.issue();
    f.advance(60_000);
    await expect(
      f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    await expect(f.issue()).resolves.toHaveProperty('ticket');
    expect(f.repository.create).toHaveBeenCalledTimes(2);
    expect(f.repository.completeEnding).toHaveBeenCalledOnce();
    expect(f.routers[0]?.close).toHaveBeenCalledOnce();
  });

  it.each(['user', 'authSession'])('binds the ticket to the original %s', async (field) => {
    const f = setup();
    const ticket = await f.issue();
    const other = field === 'user' ? f.principal() : { ...f.auth, authSessionId: id() };
    await expect(
      f.registry.join(f.binding(other), { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.repository.join).not.toHaveBeenCalled();
  });

  it.each([
    { channelType: 'TEXT' },
    { canReadContent: false },
    { workspaceId: id() },
    { channelId: id() },
  ])('refuses invalid channel authority %j before creating resources', async (fields) => {
    const f = setup();
    f.resolveAuthority.mockImplementation(async (auth) => ({
      auth,
      access: { ...f.access(auth), ...fields } as ChannelAccessStamp,
      displayName: 'Tên',
    }));
    await expect(f.issue()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.createRouter).not.toHaveBeenCalled();
  });

  it('rejects expired auth and revocation after the Router await, closing the uncommitted Router', async () => {
    const f = setup();
    const pending = deferred<MediaTypes.Router>();
    f.createRouter.mockReturnValueOnce(pending.promise);
    const task = f.issue();
    await vi.waitFor(() => expect(f.createRouter).toHaveBeenCalledTimes(1));
    f.resolveAuthority.mockRejectedValue(new MainJoinError('FORBIDDEN'));
    const router = { closed: false, close: vi.fn() } as unknown as MediaTypes.Router;
    pending.resolve(router);
    await expect(task).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(router.close).toHaveBeenCalledOnce();
    expect(f.repository.create).not.toHaveBeenCalled();
    f.advance(3600_000);
    await expect(f.issue()).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it.each(['membershipIncarnation', 'membershipRevision', 'channelRevision'])(
    'rejects changed %s before ticket consume',
    async (field) => {
      const f = setup();
      const ticket = await f.issue();
      f.resolveAuthority.mockImplementation(async (auth) => ({
        auth,
        access: { ...f.access(auth), [field]: 2 },
        displayName: 'Tên',
      }));
      await expect(
        f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(f.repository.join).not.toHaveBeenCalled();
    },
  );

  it('does not grant when a socket disconnects or permission is revoked during DB commit', async () => {
    const f = setup();
    const ticket = await f.issue();
    const pending = deferred<{ participantId: Types.ObjectId; revision: number }>();
    f.repository.join.mockReturnValueOnce(pending.promise);
    let connected = true;
    const binding = { ...f.binding(), isConnected: () => connected };
    const task = f.registry.join(binding, { ticket: ticket.ticket, requestId: randomUUID() });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledOnce());
    connected = false;
    pending.resolve({ participantId: new Types.ObjectId(), revision: 1 });
    await expect(task).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.registry.stats().ownerships).toBe(0);
  });

  it('never serializes auth stamps, tickets or Router handles into the public snapshot', async () => {
    const f = setup();
    const ticket = await f.issue();
    const joined = await f.registry.join(f.binding(), {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const serialized = JSON.stringify(joined);
    for (const secret of [
      ticket.ticket,
      f.auth.authSessionId,
      f.auth.userId,
      f.access(f.auth).membershipId,
    ])
      expect(serialized).not.toContain(secret);
    expect(projection(joined).permissions).toMatchObject({
      publishMic: true,
      publishCamera: true,
      publishScreen: true,
      freezeBoard: false,
    });
  });

  it('serves M3 context only to the current socket/generation with a fresh access check', async () => {
    const f = setup();
    const ticket = await f.issue();
    const binding = f.binding();
    const joined = await f.registry.join(binding, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const input = {
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data!.result.callGeneration,
    };
    const result = await f.registry.withContext(binding.socketId, input, (context, router) => ({
      context,
      router,
    }));
    expect(result.context.ok).toBe(true);
    expect(result.router).toBe(f.routers[0]);
    expect(await f.registry.withContext('old-socket', input, (context) => context)).toMatchObject({
      ok: false,
      errorCode: 'CONFLICT',
    });
    expect(
      await f.registry.withContext(
        binding.socketId,
        { ...input, callGeneration: input.callGeneration + 1 },
        (context) => context,
      ),
    ).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
    f.resolveAuthority.mockImplementation(async (auth) => ({
      auth,
      access: { ...f.access(auth), membershipRevision: 2 },
      displayName: 'Tên',
    }));
    expect(
      await f.registry.withContext(binding.socketId, input, (context) => context),
    ).toMatchObject({ ok: true });
  });

  it('keeps uncertain create results denied instead of retrying an insert or restoring DB metadata', async () => {
    const f = setup();
    const error = new mongo.MongoServerError({ message: 'Lost commit ack' });
    error.addErrorLabel('UnknownTransactionCommitResult');
    f.repository.create.mockRejectedValueOnce(error);
    await expect(f.issue()).rejects.toThrow();
    await expect(f.issue()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.repository.create).toHaveBeenCalledOnce();
    expect(f.routers[0]?.close).toHaveBeenCalledOnce();
    expect(f.registry.stats().ownerships).toBe(0);
  });

  it('keeps a failed join room denied and does not infer success from a revision increment', async () => {
    const f = setup();
    const ticket = await f.issue();
    f.repository.join.mockRejectedValueOnce(new Error('Lost acknowledgement'));
    await expect(
      f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    await expect(f.issue()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().ownerships).toBe(0);
    expect(f.repository.join).toHaveBeenCalledOnce();
  });

  it('closes late Routers after timeout and keeps their admission until completion', async () => {
    const f = setup({ routerTimeoutMs: 5 });
    const pending = deferred<MediaTypes.Router>();
    f.createRouter.mockReturnValueOnce(pending.promise);
    await expect(f.issue()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.registry.stats().pendingRouters).toBe(1);
    await expect(f.issue()).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    const router = { close: vi.fn() } as unknown as MediaTypes.Router;
    pending.resolve(router);
    await vi.waitFor(() => expect(router.close).toHaveBeenCalledOnce());
    expect(f.registry.stats().pendingRouters).toBe(0);
  });

  it('closes a Router if shutdown occurs during metadata create', async () => {
    const f = setup();
    const pending = deferred<{
      sessionId: Types.ObjectId;
      participantId: Types.ObjectId;
      revision: number;
    }>();
    f.repository.create.mockReturnValueOnce(pending.promise);
    const task = f.issue();
    await vi.waitFor(() => expect(f.repository.create).toHaveBeenCalledOnce());
    f.registry.close();
    pending.resolve({
      sessionId: new Types.ObjectId(),
      participantId: new Types.ObjectId(),
      revision: 0,
    });
    await expect(task).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.routers[0]?.close).toHaveBeenCalled();
    expect(f.registry.stats().rooms).toBe(0);
  });

  it('enforces intent/session/ownership limits before adding more durable effects', async () => {
    const f = setup({ maxRooms: 1, perUserIntents: 1, maxOwnerships: 1 });
    const ticket = await f.issue();
    await expect(f.issue()).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    await expect(
      f.issue(f.principal(), { workspaceId: id(), channelId: id() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    await f.registry.join(f.binding(), { ticket: ticket.ticket, requestId: randomUUID() });
    const other = f.principal();
    const otherTicket = await f.issue(other);
    await expect(
      f.registry.join(f.binding(other), { ticket: otherTicket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'SERVER_BUSY' });
    expect(f.repository.join).toHaveBeenCalledOnce();
  });
});

async function reconnectFixture(
  endCleanup?: Parameters<typeof createMainJoinRegistry>[0]['endCleanup'],
) {
  const media = vi.fn((request: SessionCleanupRequest) => cleanupAck(request));
  const messaging = vi.fn(async (request: SessionCleanupRequest) => cleanupAck(request));
  const board = vi.fn(async (request: SessionCleanupRequest) => cleanupAck(request));
  const f = setup({}, undefined, undefined, endCleanup, {
    media: { revoke: media },
    messaging,
    board,
  });
  const socket = f.binding();
  const ticket = await f.issue();
  const joined = await f.registry.join(socket, { requestId: randomUUID(), ticket: ticket.ticket });
  const next = f.binding();
  const command = {
    requestId: randomUUID(),
    sessionId: ticket.sessionId,
    epoch: ticket.epoch,
    callGeneration: joined.ack.data.result.callGeneration,
    resumeTicket: joined.ack.data.result.resumeTicket,
  };
  const context = {
    sessionId: ticket.sessionId,
    epoch: ticket.epoch,
    callGeneration: command.callGeneration,
  };
  return { ...f, socket, next, command, joined, context, media, messaging, board };
}

describe('explicit same-meeting device transfer', () => {
  it.each([true, false])(
    'recovers an expired transfer ticket with its destination still connected (old commit first: %s)',
    async (oldCommitFirst) => {
      const f = await reconnectFixture();
      const pending = deferred<SessionCleanupResult>();
      f.board.mockImplementation(() => pending.promise);
      const ticket = await f.issue();
      // Expire the ticket during cleanup without exhausting source reconnect grace.
      f.advance(59_999);
      const first = f.registry.join(f.next, {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      });
      const refused = expect(first).rejects.toMatchObject({ code: 'CONFLICT' });
      await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
      f.advance(1);
      expect(f.next.isConnected()).toBe(true);
      if (oldCommitFirst) {
        pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
        await refused;
      }
      expect(
        await f.registry.withContext(f.socket.socketId, f.context, (value) => value),
      ).toMatchObject({ ok: false });
      expect(
        await f.registry.withContext(f.next.socketId, f.context, (value) => value),
      ).toMatchObject({ ok: false });
      await expect(
        f.registry.resume(f.socket, { ...f.command, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const nextTicket = await f.issue();
      const next = f.binding();
      const command = {
        requestId: randomUUID(),
        ticket: nextTicket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      };
      const recovered = expect(f.registry.join(next, command)).resolves.toBeDefined();
      pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
      await Promise.all([refused, recovered]);
      const replay = await f.registry.join(next, command);
      expect(replay.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
      expect(projection(replay).viewer.role).toBe('HOST');
      expect(
        await f.registry.withContext(
          next.socketId,
          {
            ...f.context,
            callGeneration: replay.ack.data.result.callGeneration,
          },
          (value) => value,
        ),
      ).toMatchObject({ ok: true });
      expect(f.next.isConnected()).toBe(true);
      expect(f.registry.isContextRetired(f.socket.socketId, f.context)).toBe(true);
      expect(f.media).toHaveBeenCalledOnce();
      expect(f.publishTransferred).toHaveBeenCalledOnce();
      expect(f.registry.stats().ownerships).toBe(1);
      expect(f.repository.beginEnding).not.toHaveBeenCalled();
    },
  );
  it('converges a dead destination after cleanup and before commit without a disconnect callback', async () => {
    const f = await reconnectFixture();
    let connected = true;
    const destination = { ...f.next, isConnected: () => connected };
    const ticket = await f.issue();
    const entered = deferred<void>();
    const release = deferred<void>();
    const resolve = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementationOnce(resolve);
    f.resolveAuthority.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return resolve(...args);
    });
    const command = {
      requestId: randomUUID(),
      ticket: ticket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    };
    const firstRefused = expect(f.registry.join(destination, command)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await entered.promise;
    expect(f.board).toHaveBeenCalledOnce();
    connected = false;
    release.resolve();
    await firstRefused;
    expect(
      await f.registry.withContext(f.socket.socketId, f.context, (value) => value),
    ).toMatchObject({ ok: false });
    await expect(
      f.registry.resume(f.socket, { ...f.command, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const nextTicket = await f.issue();
    const recovered = await f.registry.join(f.binding(), {
      requestId: randomUUID(),
      ticket: nextTicket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    });
    expect(recovered.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
  });

  it('does not let a queued abandoned-destination callback remove the replacement reservation', async () => {
    const f = await reconnectFixture();
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementation(() => pending.promise);
    let connected = true;
    const destination = { ...f.next, isConnected: () => connected };
    const firstTicket = await f.issue();
    const firstCommand = {
      requestId: randomUUID(),
      ticket: firstTicket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    };
    const refused = expect(f.registry.join(destination, firstCommand)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
    const nextTicket = await f.issue();
    connected = false;
    const entered = deferred<void>();
    const release = deferred<void>();
    const resolve = f.resolveAuthority.getMockImplementation()!;
    f.resolveAuthority.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return resolve(...args);
    });
    const next = f.binding();
    const recovered = f.registry.join(next, {
      requestId: randomUUID(),
      ticket: nextTicket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    });
    await entered.promise;
    const staleDisconnect = f.registry.disconnect(destination.socketId);
    release.resolve();
    await staleDisconnect;
    expect(f.publishTransferred).not.toHaveBeenCalled();
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    const [, joined] = await Promise.all([refused, recovered]);
    await f.registry.disconnect(destination.socketId);
    await expect(f.registry.join(destination, firstCommand)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(
      await f.registry.withContext(
        next.socketId,
        {
          ...f.context,
          callGeneration: joined.ack.data.result.callGeneration,
        },
        (value) => value,
      ),
    ).toMatchObject({ ok: true });
    expect(f.publishTransferred).toHaveBeenCalledOnce();
    expect(f.media).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    'recovers an abandoned destination during cleanup (disconnect callback: %s)',
    async (notifyDisconnect) => {
      const f = await reconnectFixture();
      const pending = deferred<SessionCleanupResult>();
      f.board.mockImplementation(() => pending.promise);
      let connected = true;
      const destination = { ...f.next, isConnected: () => connected };
      const ticket = await f.issue();
      const first = f.registry.join(destination, {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      });
      const firstRefused = expect(first).rejects.toMatchObject({ code: 'CONFLICT' });
      await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
      connected = false;
      if (notifyDisconnect) await f.registry.disconnect(destination.socketId);
      expect(
        await f.registry.withContext(f.socket.socketId, f.context, (value) => value),
      ).toMatchObject({ ok: false });
      await expect(
        f.registry.resume(f.socket, { ...f.command, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      const nextTicket = await f.issue();
      const next = f.binding();
      const second = f.registry.join(next, {
        requestId: randomUUID(),
        ticket: nextTicket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      });
      // Attach rejection handling immediately; the unfixed implementation refuses C.
      const recovered = expect(second).resolves.toBeDefined();
      pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
      await Promise.all([firstRefused, recovered]);
      expect(f.media).toHaveBeenCalledOnce();
      expect(f.publishTransferred).toHaveBeenCalledOnce();
      expect(f.registry.stats().ownerships).toBe(1);
      await f.registry.disconnect(destination.socketId);
      expect(f.media).toHaveBeenCalledOnce();
      expect(
        await f.registry.withContext(f.socket.socketId, f.context, (value) => value),
      ).toMatchObject({ ok: false });
    },
  );
  it('revokes the old generation, preserves host/participant, replays ACK and permits switching back', async () => {
    const f = await reconnectFixture();
    const ticket = await f.issue();
    expect(ticket.activeCallGeneration).toBe(f.command.callGeneration);
    const command = {
      requestId: randomUUID(),
      ticket: ticket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    };
    const joined = await f.registry.join(f.next, command);
    expect(joined.ack.data.result.participantId).toBe(f.joined.ack.data.result.participantId);
    expect(joined.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
    expect(projection(joined).viewer.role).toBe('HOST');
    expect(f.repository.join).toHaveBeenCalledOnce();
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.publishTransferred).toHaveBeenCalledWith(f.socket.socketId, f.context);
    expect(f.registry.isContextRetired(f.socket.socketId, f.context)).toBe(true);
    const replay = await f.registry.join(f.next, command);
    expect(replay.ack.data.result).toMatchObject({
      participantId: joined.ack.data.result.participantId,
      callGeneration: joined.ack.data.result.callGeneration,
      resumeTicket: joined.ack.data.result.resumeTicket,
    });
    expect(f.media).toHaveBeenCalledOnce();
    await f.registry.disconnect(f.socket.socketId);
    expect(f.media).toHaveBeenCalledOnce();
    const backTicket = await f.issue();
    const back = await f.registry.join(f.socket, {
      requestId: randomUUID(),
      ticket: backTicket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: joined.ack.data.result.callGeneration },
    });
    expect(projection(back).viewer.role).toBe('HOST');
    expect(f.media).toHaveBeenCalledTimes(2);
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
  });

  it('rejects stale generation and cross-user confirmation before revoking the old call', async () => {
    const f = await reconnectFixture();
    const ticket = await f.issue();
    await expect(
      f.registry.join(f.next, {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration + 1 },
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      f.registry.join(f.binding(f.principal()), {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.media).not.toHaveBeenCalled();
    expect(f.publishTransferred).not.toHaveBeenCalled();
  });

  it('allows only one simultaneous destination to acquire ownership', async () => {
    const f = await reconnectFixture();
    const tickets = await Promise.all([f.issue(), f.issue()]);
    const results = await Promise.allSettled(
      tickets.map((ticket) =>
        f.registry.join(f.binding(), {
          requestId: randomUUID(),
          ticket: ticket.ticket,
          takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
        }),
      ),
    );
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.publishTransferred).toHaveBeenCalledOnce();
  });

  it('waits for cleanup outside the gate and rejects old commands while waiting', async () => {
    const f = await reconnectFixture();
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementation(() => pending.promise);
    const ticket = await f.issue();
    const transfer = f.registry.join(f.next, {
      requestId: randomUUID(),
      ticket: ticket.ticket,
      takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
    });
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
    expect(f.registry.isContextRetired(f.socket.socketId, f.context)).toBe(true);
    const result = await f.registry.withContext(f.socket.socketId, f.context, (value) => value);
    expect(result.ok).toBe(false);
    expect(f.publishTransferred).not.toHaveBeenCalled();
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    await expect(transfer).resolves.toBeDefined();
    expect(f.publishTransferred).toHaveBeenCalledOnce();
  });

  it('reads only the authenticated user ownership in this channel without creating a call', async () => {
    const f = setup();
    await expect(f.registry.inspectOwnership(f.auth, f.target)).resolves.toEqual({});
    expect(f.createRouter).not.toHaveBeenCalled();
    const ticket = await f.issue();
    const joined = await f.registry.join(f.binding(), {
      requestId: randomUUID(),
      ticket: ticket.ticket,
    });
    await expect(f.registry.inspectOwnership(f.auth, f.target)).resolves.toEqual({
      activeCallGeneration: joined.ack.data.result.callGeneration,
    });
    await expect(f.registry.inspectOwnership(f.principal(), f.target)).resolves.toEqual({});
    await expect(
      f.registry.inspectOwnership(f.auth, { ...f.target, channelId: id() }),
    ).resolves.toEqual({});
  });
  it('does not grant transfer on incomplete cleanup, and retries the same confirmed intent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const f = await reconnectFixture();
      f.board.mockImplementation(async (request) => ({
        ...cleanupAck(request),
        outcome: {
          permissionRevoked: false,
          pendingInvalidated: false,
          cleanupPending: true,
          errorCode: 'DEPENDENCY_UNAVAILABLE',
          retryable: false,
        },
      }));
      const ticket = await f.issue();
      const command = {
        requestId: randomUUID(),
        ticket: ticket.ticket,
        takeover: { confirmed: true, expectedCallGeneration: f.command.callGeneration },
      };
      const refused = expect(f.registry.join(f.next, command)).rejects.toMatchObject({
        code: 'DEPENDENCY_UNAVAILABLE',
      });
      await vi.advanceTimersByTimeAsync(60000);
      await refused;
      expect(f.publishTransferred).not.toHaveBeenCalled();
      f.board.mockImplementation(async (request) => cleanupAck(request));
      await expect(f.registry.join(f.next, command)).resolves.toBeDefined();
      expect(f.media).toHaveBeenCalledOnce();
      expect(f.publishTransferred).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('screen picker commands through the MAIN registry', () => {
  it('checks revision and only releases the exact pending lease', async () => {
    const f = await reconnectFixture();
    const handlers = new Map<string, (raw: unknown, ack?: (value: unknown) => void) => void>();
    attachScreenShareSocket(
      f.registry,
      {
        id: f.socket.socketId,
        connected: true,
        on(event, handler) {
          handlers.set(event, handler);
        },
      },
      () => f.auth,
    );
    const send = (event: string, payload: unknown, revision = f.joined.parts[0]!.policyRevision) =>
      new Promise<unknown>((ack) =>
        handlers.get(event)!(
          {
            requestId: randomUUID(),
            ...f.context,
            expectedPolicyRevision: revision,
            payload,
          },
          ack,
        ),
      );
    const acquire = () => send('screen.acquire', { scope: { type: 'MAIN' } });
    await expect(send('screen.acquire', { scope: { type: 'MAIN' } }, 999)).resolves.toMatchObject({
      error: { code: 'CONFLICT' },
    });
    const oldAck = screenAcquireAckSchema.parse(await acquire());
    if ('error' in oldAck) throw new Error(oldAck.error.code);
    await expect(acquire()).resolves.toMatchObject({ error: { code: 'SHARE_BUSY' } });
    f.advance(30_000);
    const freshAck = screenAcquireAckSchema.parse(await acquire());
    if ('error' in freshAck) throw new Error(freshAck.error.code);
    const { leaseId, leaseGeneration } = oldAck.data.result;
    await expect(send('screen.release', { leaseId, leaseGeneration })).resolves.toMatchObject({
      data: { result: { released: false } },
    });
    await expect(acquire()).resolves.toMatchObject({ error: { code: 'SHARE_BUSY' } });
    await expect(
      send(
        'screen.release',
        {
          leaseId: freshAck.data.result.leaseId,
          leaseGeneration: freshAck.data.result.leaseGeneration,
        },
        999,
      ),
    ).resolves.toMatchObject({ data: { result: { released: true } } });
  });
});

describe('MAIN reconnect and resync', () => {
  it('does not renew the issue budget when retiring an orphan before creating a replacement', async () => {
    const f = setup({}, undefined, undefined, {
      media: { revoke: cleanupAck },
      messaging: async (request) => cleanupAck(request),
      board: async (request) => {
        f.advance(10_000);
        return cleanupAck(request);
      },
    });
    await f.issue();
    f.advance(60_000);
    await expect(f.issue()).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(f.repository.create).toHaveBeenCalledOnce();
    expect(f.registry.stats().rooms).toBe(0);
    const fresh = await f.issue();
    expect(fresh.sessionId).toBeDefined();
    expect(f.repository.create).toHaveBeenCalledTimes(2);
  });
  it('keeps the final grace until its boundary, then ends despite an unused live ticket', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    f.advance(29_999);
    const other = f.principal();
    const waiting = await f.issue(other);
    await f.registry.sweepExpired();
    expect(f.registry.stats().rooms).toBe(1);
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
    f.advance(1);
    await f.registry.sweepExpired();
    expect(f.registry.stats().rooms).toBe(0);
    expect(f.repository.beginEnding).toHaveBeenCalledOnce();
    expect(f.repository.completeEnding).toHaveBeenCalledOnce();
    await expect(
      f.registry.join(f.binding(other), { ticket: waiting.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    const next = await f.issue(other);
    expect(next.epoch).not.toBe(f.command.epoch);
  });
  it('keeps the session if a serialized join commits before the empty decision', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    const other = f.principal();
    const waiting = await f.issue(other);
    f.advance(30_000);
    const hold = deferred<void>();
    const original = f.repository.join.getMockImplementation()!;
    f.repository.join.mockImplementationOnce(async (input) => {
      await hold.promise;
      return original(input);
    });
    const joining = f.registry.join(f.binding(other), {
      ticket: waiting.ticket,
      requestId: randomUUID(),
    });
    await vi.waitFor(() => expect(f.repository.join).toHaveBeenCalledTimes(2));
    const sweeping = f.registry.sweepExpired();
    hold.resolve();
    await joining;
    await sweeping;
    expect(f.registry.stats().rooms).toBe(1);
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.repository.beginEnding).not.toHaveBeenCalled();
  });
  it('rejects join after empty end wins and never lets its stale callbacks affect a new epoch', async () => {
    const pending = deferred<SessionCleanupResult>();
    const board = vi.fn<(request: SessionCleanupRequest) => Promise<SessionCleanupResult>>(
      () => pending.promise,
    );
    const f = await reconnectFixture({
      media: { revoke: cleanupAck },
      messaging: async (request) => cleanupAck(request),
      board,
    });
    await f.registry.disconnect(f.socket.socketId);
    const other = f.principal();
    const waiting = await f.issue(other);
    f.advance(30_000);
    const ending = f.registry.sweepExpired();
    await vi.waitFor(() => expect(board).toHaveBeenCalledOnce());
    await expect(
      f.registry.join(f.binding(other), { ticket: waiting.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    await expect(f.issue(other)).rejects.toMatchObject({ code: 'SESSION_END_PENDING' });
    pending.resolve(cleanupAck(board.mock.calls[0]![0]));
    await ending;
    const next = await f.issue(other);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
    await f.registry.disconnect(f.socket.socketId);
    expect(next.epoch).not.toBe(f.command.epoch);
    expect(f.routers.at(-1)!.closed).toBe(false);
  });
  it('retries a timed out Workspace gate and releases the expired ownership after cleanup', async () => {
    const f = await reconnectFixture();
    const entered = deferred<void>();
    const release = deferred<void>();
    const busy = f.coordinator.run({ workspaceId: f.target.workspaceId }, async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const disconnected = f.registry.disconnect(f.socket.socketId);
    const duplicate = f.registry.disconnect(f.socket.socketId);
    expect(f.media).toHaveBeenCalledOnce();
    try {
      await vi.waitFor(() => expect(f.coordinator.stats().rejected).toBe(1), { timeout: 3000 });
      expect(f.messaging).not.toHaveBeenCalled();
      expect(f.board).not.toHaveBeenCalled();
      f.advance(30_000);
    } finally {
      release.resolve();
      await busy;
    }
    await Promise.all([disconnected, duplicate]);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.messaging).toHaveBeenCalledOnce();
    expect(f.board).toHaveBeenCalledOnce();
    expect(f.board.mock.calls[0]![0]).toEqual(f.media.mock.calls[0]![0]);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
    await f.registry.sweepExpired();
    expect(f.registry.stats().ownerships).toBe(0);
    const ticket = await f.issue();
    const joined = await f.registry.join(f.next, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    expect(joined.ack.data.result.participantId).not.toBe(f.joined.ack.data.result.participantId);
  });
  it('bounds gate retries and allows another lifecycle callback without extending grace', async () => {
    const f = await reconnectFixture();
    const run = vi.spyOn(f.coordinator, 'run');
    for (let attempt = 0; attempt < 3; attempt++)
      run.mockRejectedValueOnce(new CoordinationError('BUSY'));
    await expect(f.registry.disconnect(f.socket.socketId)).rejects.toMatchObject({ code: 'BUSY' });
    expect(run).toHaveBeenCalledTimes(3);
    expect(f.messaging).not.toHaveBeenCalled();
    f.advance(29_000);
    await f.registry.disconnect(f.socket.socketId);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.board).toHaveBeenCalledOnce();
    expect(await f.registry.withContext(f.socket.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    f.advance(1000);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
    await f.registry.sweepExpired();
    expect(f.registry.stats().ownerships).toBe(0);
  });
  it('sweep recovers exhausted gate retries after one disconnect without client recovery', async () => {
    const f = await reconnectFixture();
    const run = vi.spyOn(f.coordinator, 'run');
    for (let attempt = 0; attempt < 3; attempt++)
      run.mockRejectedValueOnce(new CoordinationError('BUSY'));
    await expect(f.registry.disconnect(f.socket.socketId)).rejects.toMatchObject({ code: 'BUSY' });
    expect(run).toHaveBeenCalledTimes(3);
    expect(f.messaging).not.toHaveBeenCalled();
    expect(f.board).not.toHaveBeenCalled();
    f.advance(30_000);
    await f.registry.sweepExpired();
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.messaging).toHaveBeenCalledOnce();
    expect(f.board).toHaveBeenCalledOnce();
    expect(f.board.mock.calls[0]![0]).toEqual(f.media.mock.calls[0]![0]);
    expect(f.registry.stats().ownerships).toBe(0);
    const ticket = await f.issue();
    const joined = await f.registry.join(f.next, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    expect(joined.ack.data.result.participantId).not.toBe(f.joined.ack.data.result.participantId);
  });
  it('concurrent sweeps keep the gate available and do not duplicate pending cleanup', async () => {
    const f = await reconnectFixture();
    const peer = f.principal();
    const peerTicket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    const run = vi.spyOn(f.coordinator, 'run');
    for (let attempt = 0; attempt < 3; attempt++)
      run.mockRejectedValueOnce(new CoordinationError('BUSY'));
    await expect(f.registry.disconnect(f.socket.socketId)).rejects.toMatchObject({ code: 'BUSY' });
    f.advance(30_000);
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => pending.promise);
    const first = f.registry.sweepExpired();
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
    await f.registry.sweepExpired();
    expect(f.registry.stats().ownerships).toBe(2);
    expect(await f.registry.withContext(f.socket.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    expect(f.media.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
    expect(f.messaging.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
    expect(f.media.mock.calls.filter(([r]) => r.target.type === 'HOST_ROLE')).toHaveLength(1);
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    await first;
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.board.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
  });
  it('keeps cleanup bounded per sweep and retries on a later sweep when admission recovers', async () => {
    const f = await reconnectFixture();
    const peer = f.principal();
    const peerTicket = await f.issue(peer);
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    const run = vi.spyOn(f.coordinator, 'run');
    for (let attempt = 0; attempt < 6; attempt++)
      run.mockRejectedValueOnce(new CoordinationError('BUSY'));
    await expect(f.registry.disconnect(f.socket.socketId)).rejects.toMatchObject({ code: 'BUSY' });
    f.advance(30_000);
    await f.registry.sweepExpired();
    // Three attempts for disconnect, three for sweep; a busy Workspace is then
    // deferred instead of trying its gate again for the empty-room decision.
    expect(run).toHaveBeenCalledTimes(6);
    expect(f.registry.stats().ownerships).toBe(2);
    expect(f.messaging).not.toHaveBeenCalled();
    await f.registry.sweepExpired();
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.media.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
    expect(f.messaging.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
    expect(f.board.mock.calls.filter(([r]) => r.target.type === 'PARTICIPANT')).toHaveLength(1);
    expect(f.media.mock.calls.filter(([r]) => r.target.type === 'HOST_ROLE')).toHaveLength(1);
  });
  it('fences the old socket immediately and cleans every domain before resume', async () => {
    const f = await reconnectFixture();
    const disconnected = f.registry.disconnect(f.socket.socketId);
    expect(f.media).toHaveBeenCalledOnce();
    expect(f.media.mock.calls[0]![0].reason).toBe('DISCONNECTED');
    expect(await f.registry.withContext(f.socket.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    await disconnected;
    const resumed = await f.registry.resume(f.next, f.command);
    expect(resumed.ack.data.result.participantId).toBe(f.joined.ack.data.result.participantId);
    expect(resumed.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
    expect(resumed.ack.data.result.resumeTicket).not.toBe(f.command.resumeTicket);
    expect(f.messaging).toHaveBeenCalledOnce();
    expect(f.board).toHaveBeenCalledOnce();
    expect(f.repository.join).toHaveBeenCalledOnce();
    expect(await f.registry.withContext(f.socket.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    expect(await f.registry.withContext(f.next.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    expect(
      await f.registry.withContext(
        f.next.socketId,
        { ...f.context, callGeneration: resumed.ack.data.result.callGeneration },
        (value) => value.ok,
      ),
    ).toBe(true);
  });
  it('replays a lost resume ack only for the same intent and new socket', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    const first = await f.registry.resume(f.next, f.command);
    const second = await f.registry.resume(f.next, f.command);
    expect(second.ack.data.result.callGeneration).toBe(first.ack.data.result.callGeneration);
    expect(second.ack.data.result.resumeTicket).toBe(first.ack.data.result.resumeTicket);
    expect(second.parts[0]!.snapshotId).not.toBe(first.parts[0]!.snapshotId);
    await expect(f.registry.resume(f.binding(), f.command)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      f.registry.resume(f.next, { ...f.command, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.repository.join).toHaveBeenCalledOnce();
  });
  it('does not allow a different tab to take an ownership which is still connected', async () => {
    const f = await reconnectFixture();
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('concurrent retries converge on a single replacement generation', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    const [first, second] = await Promise.all([
      f.registry.resume(f.next, f.command),
      f.registry.resume(f.next, f.command),
    ]);
    expect(second.ack.data.result.callGeneration).toBe(first.ack.data.result.callGeneration);
    expect(f.repository.join).toHaveBeenCalledOnce();
  });
  it('recovers a lost resume ack after its replacement socket also disconnects', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    const first = await f.registry.resume(f.next, f.command);
    await f.registry.disconnect(f.next.socketId);
    const third = f.binding();
    await expect(
      f.registry.resume(third, { ...f.command, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    const recovered = await f.registry.resume(third, f.command);
    expect(recovered.ack.data.result.callGeneration).toBeGreaterThan(
      first.ack.data.result.callGeneration,
    );
    expect(recovered.ack.data.result.participantId).toBe(first.ack.data.result.participantId);
    expect(f.repository.join).toHaveBeenCalledOnce();
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('waits for private cleanup without keeping the mutation gate held', async () => {
    const f = await reconnectFixture();
    const pending = deferred<SessionCleanupResult>();
    f.board.mockImplementationOnce(() => pending.promise);
    const disconnected = f.registry.disconnect(f.socket.socketId);
    await vi.waitFor(() => expect(f.board).toHaveBeenCalledOnce());
    let resumed = false;
    const result = f.registry.resume(f.next, f.command).then((value) => {
      resumed = true;
      return value;
    });
    expect(await f.registry.withContext(f.socket.socketId, f.context, (value) => value.ok)).toBe(
      false,
    );
    expect(resumed).toBe(false);
    pending.resolve(cleanupAck(f.board.mock.calls[0]![0]));
    await disconnected;
    expect((await result).ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
  });
  it('duplicate disconnect never extends the original 30 second grace', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    f.advance(20000);
    await f.registry.disconnect(f.socket.socketId);
    f.advance(10000);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(f.media).toHaveBeenCalledOnce();
    await f.registry.sweepExpired();
    expect(f.registry.stats().ownerships).toBe(0);
  });
  it('ignores an old disconnect callback after the replacement connection is committed', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    const resumed = await f.registry.resume(f.next, f.command);
    await f.registry.disconnect(f.socket.socketId);
    expect(
      await f.registry.withContext(
        f.next.socketId,
        { ...f.context, callGeneration: resumed.ack.data.result.callGeneration },
        (value) => value.ok,
      ),
    ).toBe(true);
  });
  it('rejects a resume from a different authenticated session', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    await expect(
      f.registry.resume({ ...f.next, auth: { ...f.auth, authSessionId: id() } }, f.command),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('a revoke/regrant continuity gap cannot restore the old resume grant', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    f.isAuthorityCurrent.mockImplementation((_current, _held, previous) => !previous);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    f.isAuthorityCurrent.mockReturnValue(true);
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('allows a transient authority read to recover without extending the deadline', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    f.resolveAuthority.mockRejectedValueOnce(new Error('temporary read failure'));
    await expect(f.registry.resume(f.next, f.command)).rejects.toBeInstanceOf(Error);
    const resumed = await f.registry.resume(f.next, f.command);
    expect(resumed.ack.data.result.callGeneration).toBeGreaterThan(f.command.callGeneration);
  });
  it('rejects a resume when authority I/O crosses the grace deadline', async () => {
    const f = await reconnectFixture();
    await f.registry.disconnect(f.socket.socketId);
    f.advance(29000);
    f.resolveAuthority.mockImplementationOnce(async (auth, destination) => {
      f.advance(1000);
      return { auth, access: f.access(auth, destination), displayName: 'Sinh viên' };
    });
    await expect(f.registry.resume(f.next, f.command)).rejects.toMatchObject({ code: 'CONFLICT' });
  });
  it('resync revalidates current rights and never replays a saved snapshot body', async () => {
    const f = await reconnectFixture();
    const command = { ...f.context, requestId: randomUUID(), payload: { lastPolicyRevision: 0 } };
    const first = await f.registry.resync(f.socket, command);
    const second = await f.registry.resync(f.socket, command);
    expect(second.parts[0]!.snapshotId).not.toBe(first.parts[0]!.snapshotId);
    expect(f.repository.join).toHaveBeenCalledOnce();
    await expect(f.registry.resync(f.next, command)).rejects.toMatchObject({ code: 'CONFLICT' });
    f.isAuthorityCurrent.mockReturnValue(false);
    await expect(f.registry.resync(f.socket, command)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
