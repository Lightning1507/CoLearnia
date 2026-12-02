import { randomUUID } from 'node:crypto';
import { Types, mongo } from 'mongoose';
import { createWorker } from 'mediasoup';
import type { types as MediaTypes } from 'mediasoup';
import type {
  AuthenticatedContext,
  ChannelAccessStamp,
  SessionCleanupRequest,
  SessionCleanupResult,
} from '@colearnia/contracts';
import { mediaTransportCreateAckSchema } from '@colearnia/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { authModels } from '../src/auth/models.js';
import { hashAuthToken } from '../src/auth/session-credentials.js';
import { createSessionRevocation } from '../src/auth/session-revocation.js';
import { createDatabase } from '../src/lib/database.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { mediaCodecs } from '../src/live/media/runtime.js';
import { createMainJoinRegistry } from '../src/live/session-manager/main-join-registry.js';
import { createAccessRevocationCoordinator } from '../src/workspaces/access-revocation.js';
import { canReceiveMedia } from '../src/live/policy/session-policy.js';
import { createSessionRepository } from '../src/live/session-manager/session-repository.js';
import {
  sessionModels,
  sessionCollectionValidators,
} from '../src/live/session-manager/session-models.js';
import { testReplicaUri } from './replica-uri.js';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { createTransportSignaling } from '../src/live/media/transport-signaling.js';
import { startLiveRuntime } from '../src/live/media/live-runtime.js';
import { loadConfig } from '../src/config/env.js';

const databaseName = `colearnia_test_scrum82_${randomUUID().replaceAll('-', '')}`;
const database = createDatabase(testReplicaUri(databaseName));
const repository = createSessionRepository(database);
const models = sessionModels(database.connection);
const { AuthSession } = authModels(database.connection);
const registries: ReturnType<typeof createMainJoinRegistry>[] = [];
let worker: MediaTypes.Worker;
let ownsDatabase = false;
const id = () => new Types.ObjectId().toHexString();

function cleanupResult(value: SessionCleanupRequest): SessionCleanupResult {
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

async function endCleanup(value: SessionCleanupRequest): Promise<SessionCleanupResult> {
  return cleanupResult(value);
}

beforeAll(async () => {
  await database.connect();
  expect(database.connection.name).toBe(databaseName);
  const db = database.connection.db!;
  expect((await db.admin().command({ hello: 1 })).setName).toBe('rs0');
  ownsDatabase = true;
  await models.LiveSession.init();
  await models.SessionParticipant.init();
  expect(await db.listCollections().toArray()).toHaveLength(0);
  await models.LiveSession.createCollection({
    validator: sessionCollectionValidators.liveSessions,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  await models.SessionParticipant.createCollection({
    validator: sessionCollectionValidators.sessionParticipants,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  await models.LiveSession.createIndexes();
  await models.SessionParticipant.createIndexes();
  await AuthSession.createCollection();
  await AuthSession.createIndexes();
  worker = await createWorker({ logLevel: 'error' });
});
afterAll(async () => {
  for (const registry of registries) registry.close();
  worker?.close();
  try {
    if (
      ownsDatabase &&
      database.connection.name === databaseName &&
      databaseName.startsWith('colearnia_test_scrum82_')
    )
      await database.connection.dropDatabase();
  } finally {
    await database.close();
  }
});

function setup(
  customRepository = repository,
  revocationCleanup?: Parameters<typeof createMainJoinRegistry>[0]['revocationCleanup'],
  endCleanup?: Parameters<typeof createMainJoinRegistry>[0]['endCleanup'],
  reconnectCleanup?: Parameters<typeof createMainJoinRegistry>[0]['reconnectCleanup'],
  routerFactory?: () => Promise<MediaTypes.Router>,
  limits?: Parameters<typeof createMainJoinRegistry>[0]['limits'],
  coordinator = createOperationCoordinator(),
) {
  let time = Date.now();
  const accessRevocations = createAccessRevocationCoordinator({ coordinator });
  const target = { workspaceId: id(), channelId: id() };
  const auth = (): AuthenticatedContext => ({
    userId: id(),
    authSessionId: id(),
    expiresAt: new Date(time + 3600_000).toISOString(),
  });
  const routers: MediaTypes.Router[] = [];
  const revoked = new Set<string>();
  const fenced = new Set<string>();
  const registry = createMainJoinRegistry({
    coordinator,
    accessRevocations,
    ...(revocationCleanup ? { revocationCleanup } : {}),
    endCleanup: endCleanup ?? {
      media: { revoke: cleanupResult },
      messaging: async (value) => cleanupResult(value),
      board: async (value) => cleanupResult(value),
    },
    ...(reconnectCleanup ? { reconnectCleanup } : {}),
    repository: customRepository,
    now: () => time,
    // This fixture advances both clocks to simulate elapsed operation time.
    elapsedNow: () => time,
    ...(limits ? { limits } : {}),
    // M1 authority is a fixture; DB session writes and native Routers are real.
    resolveAuthority: async (identity, destination, held) => {
      held.assertHeld({ workspaceId: destination.workspaceId });
      const access: ChannelAccessStamp = {
        ...destination,
        channelType: 'LIVE',
        membershipId: identity.userId,
        membershipIncarnation: 1,
        membershipRevision: 0,
        channelRevision: 0,
        canReadContent: !revoked.has(identity.userId),
        canManageChannel: false,
      };
      return { auth: identity, access, displayName: 'Sinh viên' };
    },
    isAuthorityCurrent: (current, held) => {
      held.assertHeld({ workspaceId: current.access.workspaceId });
      return !revoked.has(current.auth.userId) && !fenced.has(current.auth.userId);
    },
    createRouter: async () => {
      const router = await (routerFactory?.() ?? worker.createRouter({ mediaCodecs }));
      routers.push(router);
      return router;
    },
  });
  registries.push(registry);
  const binding = (identity: AuthenticatedContext) => ({
    auth: identity,
    socketId: randomUUID(),
    isConnected: () => true,
  });
  return {
    registry,
    accessRevocations,
    coordinator,
    revoked,
    fenced,
    target,
    auth,
    routers,
    binding,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

describe('MAIN registry with real MongoDB and mediasoup Router', () => {
  it.each(['BUSY', 'TIMEOUT'] as const)(
    'reconciles Workspace B while Workspace A gate remains %s',
    async (failure) => {
      const coordinator = createOperationCoordinator({
        maxPendingPerKey: 1,
        maxOperations: 1024,
        waitTimeoutMs: failure === 'TIMEOUT' ? 2000 : 5000,
      });
      let readable = false;
      const begin = vi.fn(repository.beginEnding),
        complete = vi.fn(repository.completeEnding);
      const f = setup(
        {
          ...repository,
          beginEnding: begin,
          completeEnding: complete,
          readMutation: async (input) => {
            if (!readable) throw new Error('Injected read outage');
            return repository.readMutation(input);
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        coordinator,
      );
      const a = f.auth();
      const aTicket = await f.registry.issue(a, f.target, { requestId: randomUUID() });
      const secondA = await f.registry.issue(
        a,
        { workspaceId: f.target.workspaceId, channelId: id() },
        { requestId: randomUUID() },
      );
      const b = f.auth(),
        bSocket = f.binding(b);
      const bTarget = { workspaceId: id(), channelId: id() };
      const bTicket = await f.registry.issue(b, bTarget, { requestId: randomUUID() });
      const joined = await f.registry.join(bSocket, {
        ticket: bTicket.ticket,
        requestId: randomUUID(),
      });
      begin.mockImplementationOnce(async (input, guard) => {
        await repository.beginEnding(input, guard);
        throw new Error('Injected lost end ack');
      });
      const command = {
        requestId: randomUUID(),
        sessionId: bTicket.sessionId,
        epoch: bTicket.epoch,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: 1,
        action: 'END',
      };
      expect(await f.registry.end(bSocket, command)).toMatchObject({ data: { status: 'pending' } });
      f.advance(60_000);
      readable = true;
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let holding = false;
      const busy = coordinator.run({ workspaceId: f.target.workspaceId }, async () => {
        holding = true;
        enter();
        await held;
        holding = false;
      });
      await entered;
      let queued: Promise<void> | undefined;
      try {
        if (failure === 'BUSY') {
          queued = coordinator.run({ workspaceId: f.target.workspaceId }, async () => {});
          void queued.catch(() => {});
          await vi.waitFor(() => expect(coordinator.stats().pending).toBe(1));
        }
        const rejected = coordinator.stats().rejected;
        await f.registry.sweepExpired();
        expect(holding).toBe(true);
        expect(coordinator.stats().rejected).toBe(rejected + 1);
        if (failure === 'BUSY') expect(coordinator.stats().pending).toBe(1);
        expect(await models.LiveSession.findById(bTicket.sessionId).lean()).toMatchObject({
          status: 'ENDED',
          revision: 3,
        });
        expect(await models.LiveSession.findById(aTicket.sessionId).lean()).toMatchObject({
          status: 'ACTIVE',
          revision: 0,
        });
        expect(begin).toHaveBeenCalledOnce();
        expect(complete).toHaveBeenCalledOnce();
        expect(await models.LiveSession.findById(secondA.sessionId).lean()).toMatchObject({
          status: 'ACTIVE',
          revision: 0,
        });
        expect(f.registry.stats().rooms).toBe(2);
      } finally {
        release();
        await Promise.allSettled([busy, ...(queued ? [queued] : [])]);
      }
      await f.registry.sweepExpired();
      expect(await models.LiveSession.findById(aTicket.sessionId).lean()).toMatchObject({
        status: 'ENDED',
      });
      expect(await models.LiveSession.findById(secondA.sessionId).lean()).toMatchObject({
        status: 'ENDED',
      });
      expect(begin).toHaveBeenCalledTimes(3);
      expect(complete).toHaveBeenCalledTimes(3);
    },
    15_000,
  );
  it.each(['fence', 'access'] as const)(
    'rejects issue replay when %s is revoked during metadata read-back',
    async (denial) => {
      let readable = false,
        userToDeny = '';
      const join = vi.fn(repository.join);
      const f = setup({
        ...repository,
        join,
        readMutation: async (input) => {
          if (!readable) throw new Error('Injected read outage');
          const proof = await repository.readMutation(input);
          (denial === 'fence' ? f.fenced : f.revoked).add(userToDeny);
          return proof;
        },
      });
      const host = f.auth(),
        hostSocket = f.binding(host);
      const first = await f.registry.issue(host, f.target, { requestId: randomUUID() });
      await f.registry.join(hostSocket, { ticket: first.ticket, requestId: randomUUID() });
      const requestId = randomUUID();
      await f.registry.issue(host, f.target, { requestId });
      const other = f.auth();
      const otherTicket = await f.registry.issue(other, f.target, { requestId: randomUUID() });
      join.mockImplementationOnce(async (input) => {
        await repository.join(input);
        throw new Error('Injected lost join ack');
      });
      await expect(
        f.registry.join(f.binding(other), { ticket: otherTicket.ticket, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      userToDeny = host.userId;
      readable = true;
      await expect(f.registry.issue(host, f.target, { requestId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(join).toHaveBeenCalledTimes(2);
      expect(f.registry.stats().ownerships).toBe(1);
      expect(await models.LiveSession.findById(first.sessionId).lean()).toMatchObject({
        status: 'ACTIVE',
        revision: 2,
      });
    },
  );
  it('reconciles an accepted end even when an earlier orphan cannot obtain the only end slot', async () => {
    let readable = false;
    const begin = vi.fn(repository.beginEnding);
    const complete = vi.fn(repository.completeEnding);
    const f = setup(
      {
        ...repository,
        beginEnding: begin,
        completeEnding: complete,
        readMutation: async (input) => {
          if (!readable) throw new Error('Injected read outage');
          return repository.readMutation(input);
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      { maxEndRecords: 1 },
    );
    const a = f.auth();
    const aTicket = await f.registry.issue(a, f.target, { requestId: randomUUID() });
    const b = f.auth(),
      bSocket = f.binding(b);
    const bTarget = { workspaceId: f.target.workspaceId, channelId: id() };
    const bTicket = await f.registry.issue(b, bTarget, { requestId: randomUUID() });
    const joined = await f.registry.join(bSocket, {
      ticket: bTicket.ticket,
      requestId: randomUUID(),
    });
    begin.mockImplementationOnce(async (input, guard) => {
      await repository.beginEnding(input, guard);
      throw new Error('Injected acknowledgement loss');
    });
    const command = {
      requestId: randomUUID(),
      sessionId: bTicket.sessionId,
      epoch: bTicket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
      expectedPolicyRevision: 1,
      action: 'END',
    };
    expect(await f.registry.end(bSocket, command)).toMatchObject({ data: { status: 'pending' } });
    f.advance(60_000);
    readable = true;
    await f.registry.sweepExpired();
    expect(await f.registry.end(bSocket, command)).toMatchObject({ data: { status: 'completed' } });
    expect(await models.LiveSession.findById(bTicket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      revision: 3,
    });
    expect(await models.LiveSession.findById(aTicket.sessionId).lean()).toMatchObject({
      status: 'ACTIVE',
      revision: 0,
    });
    expect(f.registry.stats().endRecords).toBe(1);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    f.advance(59_999);
    await f.registry.sweepExpired();
    expect(begin).toHaveBeenCalledTimes(1);
    f.advance(1);
    await f.registry.sweepExpired();
    expect(await models.LiveSession.findById(aTicket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      revision: 2,
    });
    expect(begin).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenCalledTimes(2);
    expect(f.registry.stats().rooms).toBe(0);
    expect(f.registry.stats().endRecords).toBe(1);
  });
  it.each([10_000, 10_001])(
    'rejects issue replay after %s ms of read-back without repeating the join write',
    async (delay) => {
      let readable = false;
      const join = vi.fn(repository.join);
      const read = vi.fn(async (input: Parameters<typeof repository.readMutation>[0]) => {
        if (!readable) throw new Error('Injected read outage');
        const result = await repository.readMutation(input);
        f.advance(delay);
        return result;
      });
      const f = setup({ ...repository, join, readMutation: read });
      const host = f.auth(),
        socket = f.binding(host);
      const first = await f.registry.issue(host, f.target, { requestId: randomUUID() });
      await f.registry.join(socket, { ticket: first.ticket, requestId: randomUUID() });
      const replayId = randomUUID();
      const replay = await f.registry.issue(host, f.target, { requestId: replayId });
      const other = f.auth();
      const ticket = await f.registry.issue(other, f.target, { requestId: randomUUID() });
      join.mockImplementationOnce(async (input) => {
        await repository.join(input);
        throw new Error('Injected lost join ack');
      });
      await expect(
        f.registry.join(f.binding(other), { ticket: ticket.ticket, requestId: randomUUID() }),
      ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
      readable = true;
      await expect(f.registry.issue(host, f.target, { requestId: replayId })).rejects.toMatchObject(
        {
          code: 'DEPENDENCY_UNAVAILABLE',
        },
      );
      expect(join).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(2);
      expect(f.registry.stats().ownerships).toBe(1);
      expect(await models.LiveSession.findById(first.sessionId).lean()).toMatchObject({
        status: 'ACTIVE',
        revision: 2,
      });
      // A new request budget can replay the still-valid ticket after reconciliation.
      const retried = await f.registry.issue(host, f.target, { requestId: replayId });
      expect(retried.ticket).toBe(replay.ticket);
      expect(retried.expiresAt).toBe(replay.expiresAt);
      expect(join).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );
  it('ends durable metadata at the last grace boundary and invalidates unused tickets', async () => {
    const f = setup(repository, undefined, undefined, {
      media: { revoke: cleanupResult },
      messaging: endCleanup,
      board: endCleanup,
    });
    const user = f.auth(),
      socket = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
    await f.registry.disconnect(socket.socketId);
    const newcomer = f.auth();
    const unused = await f.registry.issue(newcomer, f.target, { requestId: randomUUID() });
    f.advance(29_999);
    await f.registry.sweepExpired();
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ACTIVE',
    });
    f.advance(1);
    await f.registry.sweepExpired();
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      hostUserId: null,
      revision: 3,
    });
    expect(
      await models.SessionParticipant.countDocuments({ sessionId: ticket.sessionId, leftAt: null }),
    ).toBe(0);
    expect(f.routers[0]!.closed).toBe(true);
    expect(f.registry.stats().ownerships).toBe(0);
    await expect(
      f.registry.join(f.binding(newcomer), { ticket: unused.ticket, requestId: randomUUID() }),
    ).rejects.toThrow();
    const next = await f.registry.issue(newcomer, f.target, { requestId: randomUUID() });
    expect(next.epoch).not.toBe(ticket.epoch);
  });
  it('does not count a revoked ownership as valid grace when deciding whether to end', async () => {
    const f = setup(repository, undefined, undefined, {
      media: { revoke: cleanupResult },
      messaging: endCleanup,
      board: endCleanup,
    });
    const user = f.auth(),
      socket = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    await f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() });
    await f.registry.disconnect(socket.socketId);
    f.revoked.add(user.userId);
    await f.registry.sweepExpired();
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
    });
    expect(f.registry.stats().ownerships).toBe(0);
  });
  it('does not grant a join when access is revoked while reading back its committed metadata', async () => {
    const join = vi.fn(repository.join);
    let revokedUser = '';
    const f = setup({
      ...repository,
      join,
      readMutation: async (input) => {
        const proof = await repository.readMutation(input);
        f.revoked.add(revokedUser);
        return proof;
      },
    });
    const host = f.auth(),
      hostSocket = f.binding(host);
    const first = await f.registry.issue(host, f.target, { requestId: randomUUID() });
    await f.registry.join(hostSocket, { ticket: first.ticket, requestId: randomUUID() });
    join.mockImplementationOnce(async (input) => {
      await repository.join(input);
      throw new Error('Injected lost join ack');
    });
    const user = f.auth(),
      socket = f.binding(user);
    revokedUser = user.userId;
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    await expect(
      f.registry.join(socket, { ticket: ticket.ticket, requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(f.registry.stats().ownerships).toBe(1);
    expect(join).toHaveBeenCalledTimes(2);
    expect(
      await f.registry.withContext(
        socket.socketId,
        { sessionId: ticket.sessionId, epoch: ticket.epoch, callGeneration: 2 },
        (result) => result.ok,
      ),
    ).toBe(false);
  });
  it.each(['beginEnding', 'completeEnding'] as const)(
    'reconciles a lost %s ack on sweep after the read service recovers',
    async (phase) => {
      let readable = false;
      const begin = vi.fn(repository.beginEnding),
        complete = vi.fn(repository.completeEnding);
      const selected = phase === 'beginEnding' ? begin : complete;
      selected.mockImplementationOnce(async (input, guard) => {
        await repository[phase](input, guard);
        throw new Error('Injected acknowledgement loss after commit');
      });
      const f = setup({
        ...repository,
        beginEnding: begin,
        completeEnding: complete,
        readMutation: async (input) => {
          if (!readable) throw new Error('Injected read outage');
          return repository.readMutation(input);
        },
      });
      const user = f.auth(),
        socket = f.binding(user);
      const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
      const joined = await f.registry.join(socket, {
        ticket: ticket.ticket,
        requestId: randomUUID(),
      });
      const command = {
        requestId: randomUUID(),
        sessionId: ticket.sessionId,
        epoch: ticket.epoch,
        callGeneration: joined.ack.data.result.callGeneration,
        expectedPolicyRevision: 1,
        action: 'END',
      };
      expect(await f.registry.end(socket, command)).toMatchObject({ data: { status: 'pending' } });
      expect(f.registry.stats().ownerships).toBe(1);
      await expect(f.registry.issue(user, f.target, { requestId: randomUUID() })).rejects.toThrow();
      readable = true;
      await f.registry.sweepExpired();
      expect(await f.registry.end(socket, command)).toMatchObject({
        data: { status: 'completed', result: { state: 'ENDED' } },
      });
      expect(begin).toHaveBeenCalledOnce();
      expect(complete).toHaveBeenCalledOnce();
      expect(f.registry.stats().ownerships).toBe(0);
      expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
        status: 'ENDED',
        revision: 3,
      });
    },
  );
  it('reconciles a lost join ack without replaying its write or granting a spent ticket', async () => {
    let readable = false;
    const join = vi.fn(repository.join);
    const f = setup({
      ...repository,
      join,
      readMutation: async (input) => {
        if (!readable) throw new Error('Injected read outage');
        return repository.readMutation(input);
      },
    });
    const host = f.auth(),
      hostSocket = f.binding(host);
    const first = await f.registry.issue(host, f.target, { requestId: randomUUID() });
    await f.registry.join(hostSocket, { ticket: first.ticket, requestId: randomUUID() });
    join.mockImplementationOnce(async (input) => {
      await repository.join(input);
      throw new Error('Injected lost join ack');
    });
    const user = f.auth(),
      socket = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const command = { ticket: ticket.ticket, requestId: randomUUID() };
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
    expect(f.registry.stats().uncertainRooms).toBe(1);
    readable = true;
    await f.registry.sweepExpired();
    expect(f.registry.stats().uncertainRooms).toBe(0);
    expect(f.registry.stats().ownerships).toBe(1);
    await expect(f.registry.join(socket, command)).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(join).toHaveBeenCalledTimes(2);
    expect(await models.LiveSession.findById(first.sessionId).lean()).toMatchObject({
      revision: 2,
      status: 'ACTIVE',
    });
    expect(
      await models.SessionParticipant.countDocuments({
        sessionId: first.sessionId,
        userId: user.userId,
      }),
    ).toBe(1);
    const fresh = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    await f.registry.join(socket, { ticket: fresh.ticket, requestId: randomUUID() });
    expect(join).toHaveBeenCalledTimes(3);
    expect(f.registry.stats().ownerships).toBe(2);
  });
  it('retires a confirmed late create whose native Router was already abandoned', async () => {
    let readable = false;
    const create = vi.fn(async (input: Parameters<typeof repository.create>[0]) => {
      await repository.create(input);
      throw new Error('Injected lost create ack');
    });
    const f = setup({
      ...repository,
      create,
      readMutation: async (input) => {
        if (!readable) throw new Error('Injected read outage');
        return repository.readMutation(input);
      },
    });
    const user = f.auth();
    await expect(f.registry.issue(user, f.target, { requestId: randomUUID() })).rejects.toThrow();
    expect(f.routers[0]!.closed).toBe(true);
    readable = true;
    await f.registry.sweepExpired();
    expect(f.registry.stats().rooms).toBe(0);
    expect(f.registry.stats().ownerships).toBe(0);
    expect(create).toHaveBeenCalledOnce();
    const stored = await models.LiveSession.findOne({ channelId: f.target.channelId })
      .lean()
      .orFail();
    expect(stored).toMatchObject({ status: 'ENDED', hostUserId: null, revision: 2 });
    const next = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    expect(next.sessionId).not.toBe(stored._id.toHexString());
    expect(f.routers[1]!.closed).toBe(false);
  });
  it('closes the host transport before restoring host without rewriting participant metadata', async () => {
    const media = vi.fn((request: SessionCleanupRequest) => {
      transport.close();
      return cleanupResult(request);
    });
    const f = setup(repository, undefined, undefined, {
      media: { revoke: media },
      messaging: endCleanup,
      board: endCleanup,
    });
    const user = f.auth();
    const old = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const joined = await f.registry.join(old, { ticket: ticket.ticket, requestId: randomUUID() });
    const transport = await f.routers[0]!.createWebRtcTransport({
      listenInfos: [{ protocol: 'udp', ip: '127.0.0.1' }],
    });
    const before = await models.LiveSession.findById(ticket.sessionId).lean().orFail();
    const participantsBefore = await models.SessionParticipant.find({
      sessionId: ticket.sessionId,
    }).lean();
    expect(participantsBefore).toHaveLength(1);
    const next = f.binding(user);
    const input = {
      requestId: randomUUID(),
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
      resumeTicket: joined.ack.data.result.resumeTicket,
    };
    await f.registry.disconnect(old.socketId);
    expect(transport.closed).toBe(true);
    const resumed = await f.registry.resume(next, input);
    const restored = await models.LiveSession.findById(ticket.sessionId).lean().orFail();
    expect(restored.hostUserId?.toHexString()).toBe(user.userId);
    expect(restored.revision).toBe(before.revision + 1);
    const replay = await f.registry.resume(next, input);
    expect(resumed.ack.data.result.participantId).toBe(joined.ack.data.result.participantId);
    expect(replay.ack.data.result.callGeneration).toBe(resumed.ack.data.result.callGeneration);
    expect((await models.LiveSession.findById(ticket.sessionId).lean().orFail()).revision).toBe(
      restored.revision,
    );
    expect(await models.SessionParticipant.find({ sessionId: ticket.sessionId }).lean()).toEqual(
      participantsBefore,
    );
    expect(await f.registry.withContext(old.socketId, input, (result) => result.ok)).toBe(false);
    const resync = await f.registry.resync(next, {
      requestId: randomUUID(),
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: resumed.ack.data.result.callGeneration,
      payload: {},
    });
    expect(resync.parts[0]!.callGeneration).toBe(resumed.ack.data.result.callGeneration);
  });

  it('keeps a revoked user denied during reconnect with real metadata', async () => {
    const f = setup(repository, undefined, undefined, {
      media: { revoke: cleanupResult },
      messaging: endCleanup,
      board: endCleanup,
    });
    const user = f.auth();
    const socket = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await f.registry.disconnect(socket.socketId);
    f.revoked.add(user.userId);
    const command = {
      requestId: randomUUID(),
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
      resumeTicket: joined.ack.data.result.resumeTicket,
    };
    await expect(f.registry.resume(f.binding(user), command)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    f.revoked.delete(user.userId);
    await expect(f.registry.resume(f.binding(user), command)).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('ends affected durable sessions after a real mediasoup worker process dies', async () => {
    const ownedWorker = await createWorker({ logLevel: 'error' });
    const report = vi.fn();
    let accepting = true;
    let fixture: ReturnType<typeof setup> | undefined;
    const runtime = await startLiveRuntime(
      loadConfig({
        NODE_ENV: 'test',
        MEDIA_PORT: String(45000 + Math.floor(Math.random() * 15000)),
        MEDIA_LISTEN_IP: '127.0.0.1',
        MEDIA_ANNOUNCED_ADDRESS: '127.0.0.1',
      }),
      {
        createWorker: async () => ownedWorker,
        closeAdmission: () => {
          accepting = false;
        },
        report,
        mountRegistry(media) {
          fixture = setup(
            repository,
            undefined,
            { media: endCleanup, messaging: endCleanup, board: endCleanup },
            undefined,
            media.createSessionRouter,
          );
          return fixture.registry;
        },
      },
    );
    const f = fixture!;
    const app = createApp(loadConfig({ NODE_ENV: 'test' }), () => ({
      name: 'CoLearnia',
      database: 'connected',
      media: runtime.isReady() ? 'connected' : 'disconnected',
      ready: accepting && runtime.isReady(),
    }));
    const user = f.auth();
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    await f.registry.join(f.binding(user), { ticket: ticket.ticket, requestId: randomUUID() });
    try {
      expect(runtime.isReady()).toBe(true);
      expect((await request(app).get('/health/ready')).status).toBe(200);
      // This PID belongs only to the worker created in this test.
      process.kill(ownedWorker.pid, 'SIGKILL');
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith('SETTLED'), { timeout: 15000 });
      expect(runtime.isReady()).toBe(false);
      expect(accepting).toBe(false);
      expect((await request(app).get('/health/ready')).status).toBe(503);
      expect((await request(app).get('/health/live')).status).toBe(200);
      expect(f.routers[0]!.closed).toBe(true);
      expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
        status: 'ENDED',
        hostUserId: null,
        revision: 3,
      });
      expect(
        (
          await models.SessionParticipant.findOne({
            sessionId: new Types.ObjectId(ticket.sessionId),
          }).lean()
        )?.leftAt,
      ).toBeInstanceOf(Date);
      expect(f.registry.stats().ownerships).toBe(0);
      await expect(runtime.createSessionRouter()).rejects.toThrow();
      const lateListener = vi.fn();
      runtime.onFailure(lateListener);
      expect(lateListener).toHaveBeenCalledWith(
        expect.objectContaining({ routerIds: [f.routers[0]!.id] }),
      );
    } finally {
      runtime.close();
    }
  });
  it('confirms a committed end by read-back without repeating writes', async () => {
    let completes = 0;
    const f = setup(
      {
        ...repository,
        completeEnding: async (...args) => {
          completes++;
          await repository.completeEnding(...args);
          const error = new mongo.MongoServerError({
            message: 'Injected lost end acknowledgement',
          });
          error.addErrorLabel('UnknownTransactionCommitResult');
          throw error;
        },
      },
      undefined,
      { media: endCleanup, messaging: endCleanup, board: endCleanup },
    );
    const user = f.auth();
    const socket = f.binding(user);
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    const command = {
      requestId: randomUUID(),
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
      expectedPolicyRevision: 1,
      action: 'END',
    };
    const result = await f.registry.end(socket, command);
    expect(result).toMatchObject({ data: { status: 'completed', result: { state: 'ENDED' } } });
    expect(await f.registry.end(socket, command)).toEqual(result);
    expect(completes).toBe(1);
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      hostUserId: null,
      revision: 3,
    });
    expect(
      (
        await models.SessionParticipant.findOne({
          sessionId: new Types.ObjectId(ticket.sessionId),
        }).lean()
      )?.leftAt,
    ).toBeInstanceOf(Date);
    expect(f.routers[0]!.closed).toBe(true);
    expect(f.registry.stats().ownerships).toBe(0);
    const next = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    expect(next.sessionId).not.toBe(ticket.sessionId);
  });
  it('ends real MAIN metadata and closes the Router once for concurrent host leave retries', async () => {
    const cleanup = async (value: SessionCleanupRequest): Promise<SessionCleanupResult> => {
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
    };
    let begins = 0;
    let completes = 0;
    const f = setup(
      {
        ...repository,
        beginEnding: async (...args) => {
          begins++;
          return repository.beginEnding(...args);
        },
        completeEnding: async (...args) => {
          completes++;
          return repository.completeEnding(...args);
        },
      },
      undefined,
      { media: cleanup, messaging: cleanup, board: cleanup },
    );
    const host = f.auth();
    const member = f.auth();
    const ticket = await f.registry.issue(host, f.target, { requestId: randomUUID() });
    const memberTicket = await f.registry.issue(member, f.target, { requestId: randomUUID() });
    const socket = f.binding(host);
    const joined = await f.registry.join(socket, {
      ticket: ticket.ticket,
      requestId: randomUUID(),
    });
    await f.registry.join(f.binding(member), {
      ticket: memberTicket.ticket,
      requestId: randomUUID(),
    });
    const command = {
      requestId: randomUUID(),
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: joined.ack.data.result.callGeneration,
      expectedPolicyRevision: 2,
      action: 'HOST_LEAVE',
    };
    const [one, two] = await Promise.all([
      f.registry.end(socket, command),
      f.registry.end(socket, command),
    ]);
    expect(one).toEqual(two);
    expect(one).toMatchObject({ data: { status: 'completed', result: { state: 'ENDED' } } });
    expect(begins).toBe(1);
    expect(completes).toBe(1);
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      revision: 4,
      hostUserId: null,
    });
    const participants = await models.SessionParticipant.find({
      sessionId: new Types.ObjectId(ticket.sessionId),
    }).lean();
    expect(participants).toHaveLength(2);
    expect(participants.every((value) => value.leftAt instanceof Date)).toBe(true);
    expect(f.routers[0]!.closed).toBe(true);
    const next = await f.registry.issue(host, f.target, { requestId: randomUUID() });
    expect(next.sessionId).not.toBe(ticket.sessionId);
    expect(await f.registry.end(socket, command)).toEqual(one);
    expect(f.routers[1]!.closed).toBe(false);
  });

  it('does not grant a reserved host identity to a new login before revocation delivery', async () => {
    const f = setup();
    const host = f.auth();
    const peer = f.auth();
    const reserved = await f.registry.issue(host, f.target, { requestId: randomUUID() });
    const peerTicket = await f.registry.issue(peer, f.target, { requestId: randomUUID() });
    await f.registry.join(f.binding(peer), { ticket: peerTicket.ticket, requestId: randomUUID() });
    // M1 has rotated/revoked the previous authSession, while M4 notification is delayed.
    const login = { ...host, authSessionId: id() };
    const fresh = await f.registry.issue(login, f.target, { requestId: randomUUID() });
    const joined = await f.registry.join(f.binding(login), {
      ticket: fresh.ticket,
      requestId: randomUUID(),
    });
    const snapshot = JSON.parse(joined.parts.map((part) => part.fragment).join(''));
    expect(snapshot.viewer.role).toBe('MEMBER');
    expect(snapshot.hostParticipantId).toBeNull();
    expect(fresh.sessionId).toBe(reserved.sessionId);
    expect(
      await models.SessionParticipant.countDocuments({
        sessionId: new Types.ObjectId(fresh.sessionId),
        userId: new Types.ObjectId(host.userId),
      }),
    ).toBe(1);
    expect(f.registry.stats().ownerships).toBe(2);
  });
  it.each([false, true])(
    'confirms old-generation cleanup after overlapping revocation removes ownership, delayed native=%s',
    async (delayed) => {
      const media = vi.fn((request: SessionCleanupRequest) => transportService.cleanup(request));
      media.mockImplementationOnce(() => {
        throw new Error('Injected synchronous media failure');
      });
      const f = setup(repository, {
        media: { revoke: media },
        messaging: endCleanup,
        board: endCleanup,
      });
      const user = f.auth(),
        peer = f.auth();
      const socket = f.binding(user);
      const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
      const joined = await f.registry.join(socket, {
        ticket: ticket.ticket,
        requestId: randomUUID(),
      });
      const peerTicket = await f.registry.issue(peer, f.target, { requestId: randomUUID() });
      const peerJoin = await f.registry.join(f.binding(peer), {
        ticket: peerTicket.ticket,
        requestId: randomUUID(),
      });
      let release!: () => void;
      let entered!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      const created = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const native: MediaTypes.WebRtcTransport[] = [];
      const transportService = createTransportSignaling({
        withContext: f.registry.withContext,
        createTransport: async (router) => {
          const transport = await router.createWebRtcTransport({
            listenInfos: [{ protocol: 'udp', ip: '127.0.0.1' }],
          });
          native.push(transport);
          if (native.length === 1) {
            entered();
            if (delayed) await pending;
          }
          return transport;
        },
      });
      const createFor = (
        binding: ReturnType<typeof f.binding>,
        destination: typeof ticket,
        generation: number,
        policyRevision: number,
      ) => {
        const handlers = new Map<string, (raw: unknown, ack?: (value: unknown) => void) => void>();
        transportService.attach({
          id: binding.socketId,
          on: (name, listener) => handlers.set(name, listener),
          once: () => {},
        });
        return new Promise<unknown>((resolve) =>
          handlers.get('media.transport.create')!(
            {
              requestId: randomUUID(),
              sessionId: destination.sessionId,
              epoch: destination.epoch,
              callGeneration: generation,
              expectedPolicyRevision: policyRevision,
              payload: { direction: 'SEND' },
            },
            resolve,
          ),
        );
      };
      const oldResponse = createFor(
        socket,
        ticket,
        joined.ack.data.result.callGeneration,
        peerJoin.parts[0]!.policyRevision,
      );
      try {
        await created;
        if (!delayed)
          expect(mediaTransportCreateAckSchema.parse(await oldResponse)).toHaveProperty('data');
        const a = {
          operationId: randomUUID(),
          kind: 'AUTH_SESSION' as const,
          authSessionId: user.authSessionId,
          revision: 1,
        };
        const b = { ...a, operationId: randomUUID() };
        expect(await f.registry.revoke(a)).toMatchObject({
          permissionRevoked: false,
          cleanupPending: true,
        });
        expect(native[0]!.closed).toBe(false);
        expect(await f.registry.revoke(b)).toMatchObject({ permissionRevoked: true });
        expect(f.registry.stats().ownerships).toBe(1);

        const login = { ...user, authSessionId: id() };
        const freshSocket = f.binding(login);
        const freshTicket = await f.registry.issue(login, f.target, { requestId: randomUUID() });
        const fresh = await f.registry.join(freshSocket, {
          ticket: freshTicket.ticket,
          requestId: randomUUID(),
        });
        const newGeneration = fresh.ack.data.result.callGeneration;
        expect(newGeneration).toBeGreaterThan(joined.ack.data.result.callGeneration);
        expect(
          mediaTransportCreateAckSchema.parse(
            await createFor(
              freshSocket,
              freshTicket,
              newGeneration,
              fresh.parts[0]!.policyRevision,
            ),
          ),
        ).toHaveProperty('data');
        const revision = (await models.LiveSession.findById(ticket.sessionId).lean().orFail())
          .revision;
        const [retry, concurrent] = await Promise.all([f.registry.revoke(a), f.registry.revoke(a)]);
        expect(retry).toMatchObject({
          permissionRevoked: true,
          pendingInvalidated: true,
          cleanupPending: delayed,
        });
        expect(concurrent).toEqual(retry);
        expect(media).toHaveBeenCalledTimes(3);
        expect(media.mock.calls[2]![0]).toEqual(media.mock.calls[0]![0]);
        expect(media.mock.calls[1]![0].operationId).toBe(b.operationId);
        expect(native[1]!.closed).toBe(false);
        release();
        if (delayed)
          expect(mediaTransportCreateAckSchema.parse(await oldResponse)).toHaveProperty('error');
        await vi.waitFor(() => expect(native[0]!.closed).toBe(true));
        expect(await f.registry.revoke(a)).toMatchObject({
          permissionRevoked: true,
          cleanupPending: false,
        });
        expect(native[1]!.closed).toBe(false);
        expect(f.routers[0]!.closed).toBe(false);
        expect(f.registry.stats().ownerships).toBe(2);
        expect(
          await f.registry.withContext(
            freshSocket.socketId,
            { ...freshTicket, callGeneration: newGeneration },
            (result) => result.ok,
          ),
        ).toBe(true);
        expect((await models.LiveSession.findById(ticket.sessionId).lean().orFail()).revision).toBe(
          revision,
        );
      } finally {
        release();
      }
    },
  );

  it.each([
    { delayed: false, shared: false },
    { delayed: true, shared: false },
    { delayed: false, shared: true },
    { delayed: true, shared: true },
  ])(
    'revokes native M3 transports with shared M1=$shared and delayed create=$delayed',
    async ({ delayed, shared }) => {
      const confirmed = async (value: SessionCleanupRequest): Promise<SessionCleanupResult> => {
        const { reason, ...identity } = value;
        void reason;
        return {
          ...identity,
          outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
        };
      };
      const mediaCleanup = vi.fn((value: SessionCleanupRequest) => transportService.cleanup(value));
      const board = vi.fn(confirmed);
      if (shared)
        board.mockImplementationOnce(async (value) => ({
          ...(await confirmed(value)),
          outcome: {
            permissionRevoked: false,
            pendingInvalidated: false,
            cleanupPending: true,
            retryable: false,
            errorCode: 'DEPENDENCY_UNAVAILABLE',
          },
        }));
      const f = setup(repository, {
        media: { revoke: mediaCleanup },
        messaging: confirmed,
        board,
      });
      const host = f.auth();
      const peer = f.auth();
      const persist = (actor: AuthenticatedContext) =>
        AuthSession.create({
          _id: actor.authSessionId,
          userId: actor.userId,
          expiresAt: new Date(actor.expiresAt),
          tokenHash: hashAuthToken(randomUUID()),
        });
      if (shared) {
        await persist(host);
        await persist(peer);
      }
      const socket = f.binding(host);
      const peerSocket = f.binding(peer);
      const ticket = await f.registry.issue(host, f.target, { requestId: randomUUID() });
      const joined = await f.registry.join(socket, {
        ticket: ticket.ticket,
        requestId: randomUUID(),
      });
      const peerTicket = await f.registry.issue(peer, f.target, { requestId: randomUUID() });
      const peerJoin = await f.registry.join(peerSocket, {
        ticket: peerTicket.ticket,
        requestId: randomUUID(),
      });
      let release!: () => void;
      let entered!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      const created = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const native: MediaTypes.WebRtcTransport[] = [];
      const transportService = createTransportSignaling({
        withContext: f.registry.withContext,
        createTransport: async (router) => {
          const transport = await router.createWebRtcTransport({
            listenInfos: [{ protocol: 'udp', ip: '127.0.0.1' }],
          });
          native.push(transport);
          entered();
          if (delayed && native.length === 1) await waiting;
          return transport;
        },
      });
      const handlers = new Map<string, (raw: unknown, ack?: (value: unknown) => void) => void>();
      transportService.attach({
        id: socket.socketId,
        on: (name, listener) => handlers.set(name, listener),
        once: () => {},
      });
      const response = new Promise<unknown>((resolve) =>
        handlers.get('media.transport.create')!(
          {
            requestId: randomUUID(),
            sessionId: ticket.sessionId,
            epoch: ticket.epoch,
            callGeneration: joined.ack.data.result.callGeneration,
            expectedPolicyRevision: 2,
            payload: { direction: 'SEND' },
          },
          resolve,
        ),
      );
      try {
        await created;
        if (!delayed)
          expect(mediaTransportCreateAckSchema.parse(await response)).toHaveProperty('data');
        const event = {
          operationId: randomUUID(),
          kind: 'AUTH_SESSION' as const,
          authSessionId: host.authSessionId,
          revision: 1,
        };
        const fence = vi.fn((_input: { revocationId: string }) => ({
          throughResourceGeneration: 0,
        }));
        const closeSession = vi.fn();
        const revokeTrial = createSessionRevocation(
          database,
          () => true,
          f.accessRevocations,
          closeSession,
          true,
        );
        const oldSession = () =>
          AuthSession.findById(host.authSessionId)
            .select('+textRevokeOperationId')
            .readConcern('majority')
            .lean()
            .orFail();
        if (shared)
          f.accessRevocations.bindCleanupAdapters({
            messaging: {
              fence,
              revoke: async ({ revocationId }) => ({ revocationId, status: 'completed' }),
            },
            live: f.registry,
          });
        const revoke = async () => {
          if (!shared) return f.registry.revoke(event);
          const completed = await revokeTrial.revoke(host);
          return {
            permissionRevoked: completed,
            pendingInvalidated: completed,
            cleanupPending: !completed,
          };
        };
        if (shared) {
          expect(await revoke()).toMatchObject({ permissionRevoked: false });
          expect(f.accessRevocations.isSessionDenied(host)).toBe(true);
          expect(await oldSession()).toMatchObject({ revokedAt: null });
          expect((await oldSession()).textRevokeOperationId).toBeUndefined();
          if (!delayed) expect(native[0]!.closed).toBe(true);
        }
        const result = await revoke();
        expect(result).toMatchObject({
          permissionRevoked: !(shared && delayed),
          pendingInvalidated: !(shared && delayed),
          cleanupPending: delayed,
        });
        let replacementSessionId: string | undefined;
        if (shared) {
          const login = { ...host, authSessionId: id() };
          replacementSessionId = login.authSessionId;
          await persist(login);
          const freshTicket = await f.registry.issue(login, f.target, { requestId: randomUUID() });
          const freshSocket = f.binding(login);
          const fresh = await f.registry.join(freshSocket, {
            ticket: freshTicket.ticket,
            requestId: randomUUID(),
          });
          expect(fresh.ack.data.result.callGeneration).toBeGreaterThan(
            joined.ack.data.result.callGeneration,
          );
          const freshHandlers = new Map<
            string,
            (raw: unknown, ack?: (value: unknown) => void) => void
          >();
          transportService.attach({
            id: freshSocket.socketId,
            on: (name, listener) => freshHandlers.set(name, listener),
            once: () => {},
          });
          const reply = await new Promise<unknown>((resolve) =>
            freshHandlers.get('media.transport.create')!(
              {
                requestId: randomUUID(),
                sessionId: freshTicket.sessionId,
                epoch: freshTicket.epoch,
                callGeneration: fresh.ack.data.result.callGeneration,
                expectedPolicyRevision: fresh.parts[0]!.policyRevision,
                payload: { direction: 'SEND' },
              },
              resolve,
            ),
          );
          expect(mediaTransportCreateAckSchema.parse(reply)).toHaveProperty('data');
          expect(native[1]!.closed).toBe(false);
          expect(await revoke()).toEqual(result);
          if (delayed) {
            expect(await oldSession()).toMatchObject({ revokedAt: null });
            expect((await oldSession()).textRevokeOperationId).toBeUndefined();
          }
        }
        release();
        if (delayed)
          expect(mediaTransportCreateAckSchema.parse(await response)).toHaveProperty('error');
        await vi.waitFor(() => expect(native[0]!.closed).toBe(true));
        expect(await revoke()).toMatchObject({
          permissionRevoked: true,
          pendingInvalidated: true,
          cleanupPending: false,
        });
        expect(f.routers[0]!.closed).toBe(false);
        expect(
          await f.registry.withContext(
            peerSocket.socketId,
            { ...peerTicket, callGeneration: peerJoin.ack.data.result.callGeneration },
            (result) => result.ok,
          ),
        ).toBe(true);
        expect(f.registry.stats().ownerships).toBe(shared ? 2 : 1);
        if (shared) expect(native[1]!.closed).toBe(false);
        if (!delayed) expect(mediaCleanup).toHaveBeenCalledTimes(1);
        for (const [request] of mediaCleanup.mock.calls) {
          expect(request).toEqual(mediaCleanup.mock.calls[0]![0]);
          expect('callGeneration' in request && request.callGeneration).toBe(
            joined.ack.data.result.callGeneration,
          );
        }
        if (shared) {
          expect(board).toHaveBeenCalledTimes(2);
          expect(fence).toHaveBeenCalledTimes(1);
          const [{ revocationId }] = fence.mock.calls[0]!;
          expect(await oldSession()).toMatchObject({
            revokedAt: expect.any(Date),
            textRevokeOperationId: revocationId,
          });
          expect(closeSession).toHaveBeenCalledWith(host.authSessionId);
          expect(new Set(closeSession.mock.calls.map(([sessionId]) => sessionId))).toEqual(
            new Set([host.authSessionId]),
          );
          for (const sessionId of [replacementSessionId, peer.authSessionId]) {
            const active = await AuthSession.findById(sessionId)
              .select('+textRevokeOperationId')
              .readConcern('majority')
              .lean()
              .orFail();
            expect(active.revokedAt).toBeNull();
            expect(active.textRevokeOperationId).toBeUndefined();
          }
          expect(board.mock.calls[1]![0]).toEqual(board.mock.calls[0]![0]);
        }
      } finally {
        release();
      }
    },
  );
  it('replays each ticket/requestId pair without rewriting ownership or durable metadata', async () => {
    let joinWrites = 0;
    const f = setup({
      ...repository,
      join: async (input) => {
        joinWrites++;
        return repository.join(input);
      },
    });
    const user = f.auth();
    const socket = f.binding(user);
    const firstTicket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const firstCommand = { ticket: firstTicket.ticket, requestId: randomUUID() };
    const first = await f.registry.join(socket, firstCommand);
    const sessionId = new Types.ObjectId(firstTicket.sessionId);
    const originalSession = await models.LiveSession.findById(sessionId).lean();
    const originalParticipant = await models.SessionParticipant.findOne({ sessionId }).lean();
    const secondTicket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const secondCommand = { ticket: secondTicket.ticket, requestId: randomUUID() };
    await f.registry.join(socket, secondCommand);

    for (const command of [firstCommand, secondCommand]) {
      const replay = await f.registry.join(socket, command);
      expect(replay.ack.requestId).toBe(command.requestId);
      expect(replay.ack.data.result.participantId).toBe(first.ack.data.result.participantId);
      expect(replay.ack.data.result.callGeneration).toBe(first.ack.data.result.callGeneration);
    }
    for (const command of [
      { ...firstCommand, requestId: secondCommand.requestId },
      { ...secondCommand, requestId: firstCommand.requestId },
    ]) {
      await expect(f.registry.join(socket, command)).rejects.toMatchObject({ code: 'CONFLICT' });
    }
    expect(joinWrites).toBe(1);
    expect(f.registry.stats().ownerships).toBe(1);
    expect(f.routers).toHaveLength(1);
    expect(await models.LiveSession.findById(sessionId).lean()).toEqual(originalSession);
    expect(await models.SessionParticipant.find({ sessionId }).lean()).toEqual([
      originalParticipant,
    ]);
  });

  it('filters a revoked publisher from another recipient policy and join replay snapshot', async () => {
    const f = setup();
    const a = f.auth();
    const b = f.auth();
    const aTicket = await f.registry.issue(a, f.target, { requestId: randomUUID() });
    const bTicket = await f.registry.issue(b, f.target, { requestId: randomUUID() });
    const aJoin = await f.registry.join(f.binding(a), {
      ticket: aTicket.ticket,
      requestId: randomUUID(),
    });
    const bSocket = f.binding(b);
    const bCommand = { ticket: bTicket.ticket, requestId: randomUUID() };
    const bJoin = await f.registry.join(bSocket, bCommand);
    f.revoked.add(a.userId);
    const receives = await f.registry.withContext(
      bSocket.socketId,
      {
        sessionId: bTicket.sessionId,
        epoch: bTicket.epoch,
        callGeneration: bJoin.ack.data.result.callGeneration,
      },
      (resolved, _router, policy) => {
        expect(resolved.ok).toBe(true);
        return canReceiveMedia(policy!, aJoin.ack.data.result.participantId, 'CAMERA');
      },
    );
    expect(receives).toBe(false);
    const snapshot = await f.registry.join(bSocket, bCommand);
    const projection = JSON.parse(snapshot.parts.map((part) => part.fragment).join(''));
    expect(
      projection.participants.map(
        (participant: { participantId: string }) => participant.participantId,
      ),
    ).not.toContain(aJoin.ack.data.result.participantId);
    expect(
      await models.SessionParticipant.countDocuments({
        sessionId: new Types.ObjectId(bTicket.sessionId),
      }),
    ).toBe(2);
  });
  it('creates one durable session/host/Router under concurrent issuance and commits two MAIN participants', async () => {
    const f = setup();
    const a = f.auth();
    const b = f.auth();
    const [one, two] = await Promise.all([
      f.registry.issue(a, f.target, { requestId: randomUUID() }),
      f.registry.issue(b, f.target, { requestId: randomUUID() }),
    ]);
    expect(one.sessionId).toBe(two.sessionId);
    expect(f.routers).toHaveLength(1);
    expect(f.registry.stats().ownerships).toBe(0);
    const socket = f.binding(a);
    const command = { requestId: randomUUID(), ticket: one.ticket };
    const [joinedA, joinedB] = await Promise.all([
      f.registry.join(socket, command),
      f.registry.join(f.binding(b), { requestId: randomUUID(), ticket: two.ticket }),
    ]);
    const sessionId = new Types.ObjectId(one.sessionId);
    expect(
      await models.LiveSession.countDocuments({
        channelId: new Types.ObjectId(f.target.channelId),
      }),
    ).toBe(1);
    expect(await models.LiveSession.findById(sessionId).lean()).toMatchObject({
      hostUserId: new Types.ObjectId(a.userId),
      revision: 2,
    });
    expect(await models.SessionParticipant.countDocuments({ sessionId, leftAt: null })).toBe(2);
    expect(await models.SessionParticipant.find({ sessionId }).distinct('lastScope.kind')).toEqual([
      'MAIN',
    ]);
    const again = await f.registry.join(socket, command);
    expect(again.ack.data.result.callGeneration).toBe(joinedA.ack.data.result.callGeneration);
    expect(await models.SessionParticipant.countDocuments({ sessionId })).toBe(2);
    expect(joinedB.ack.data.result.callGeneration).not.toBe(joinedA.ack.data.result.callGeneration);
    const transport = await f.registry.withContext(
      socket.socketId,
      {
        sessionId: one.sessionId,
        epoch: one.epoch,
        callGeneration: joinedA.ack.data.result.callGeneration,
      },
      (resolved, router) => {
        expect(resolved.ok).toBe(true);
        expect(router).toBe(f.routers[0]);
        return router?.rtpCapabilities.codecs?.map((codec) => codec.mimeType);
      },
    );
    expect(transport).toContain('audio/opus');
    expect(transport).toContain('video/VP8');
  });

  it('never adopts an ACTIVE DB session into another runtime registry and closes the losing Router', async () => {
    const first = setup();
    const second = setup();
    const user = first.auth();
    await first.registry.issue(user, first.target, { requestId: randomUUID() });
    await expect(
      second.registry.issue(user, first.target, { requestId: randomUUID() }),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
    expect(second.routers).toHaveLength(1);
    expect(second.routers[0]?.closed).toBe(true);
    expect(second.registry.stats().ownerships).toBe(0);
    expect(
      await models.LiveSession.countDocuments({
        channelId: new Types.ObjectId(first.target.channelId),
      }),
    ).toBe(1);
  });

  it('confirms a truly committed create before issuing a ticket, without creating it twice', async () => {
    const error = new mongo.MongoServerError({ message: 'Injected lost acknowledgement' });
    error.addErrorLabel('UnknownTransactionCommitResult');
    let creates = 0;
    const f = setup({
      ...repository,
      create: async (input) => {
        creates++;
        await repository.create(input);
        throw error;
      },
    });
    const user = f.auth();
    const first = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    const retry = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    expect(retry.sessionId).toBe(first.sessionId);
    expect(creates).toBe(1);
    expect(f.registry.stats().ownerships).toBe(0);
    expect(
      await models.LiveSession.countDocuments({
        channelId: new Types.ObjectId(f.target.channelId),
      }),
    ).toBe(1);
    expect(f.routers).toHaveLength(1);
    expect(f.routers[0]?.closed).toBe(false);
  });

  it('ends an unconsumed expired room and its metadata before admitting a new session', async () => {
    const f = setup();
    const user = f.auth();
    const ticket = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    f.advance(60_000);
    await f.registry.sweepExpired();
    expect(await models.LiveSession.findById(ticket.sessionId).lean()).toMatchObject({
      status: 'ENDED',
      hostUserId: null,
    });
    expect(
      (
        await models.SessionParticipant.findOne({
          sessionId: new Types.ObjectId(ticket.sessionId),
        }).lean()
      )?.leftAt,
    ).toBeInstanceOf(Date);
    expect(f.routers[0]?.closed).toBe(true);
    expect(f.registry.stats().rooms).toBe(0);
    const next = await f.registry.issue(user, f.target, { requestId: randomUUID() });
    expect(next.sessionId).not.toBe(ticket.sessionId);
  });
});
