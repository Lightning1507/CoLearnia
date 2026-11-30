import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Types,
  hostTransferAckSchema,
  sessionEligibilityAckSchema,
  mediaTransportCreateAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  database,
} from '../../apps/server/test/main-auth-media-harness.js';
import { sessionModels } from '../../apps/server/src/live/session-manager/session-models.js';
import { createSessionRepository } from '../../apps/server/src/live/session-manager/session-repository.js';
import {
  mediaProducerCreateAckSchema,
  mediaConsumerCreateAckSchema,
  mediaConsumerReadyAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

describe('host transfer through production composition', () => {
  it('closes a native DISCUSSION Consumer of the old host MIC while preserving the MAIN Producer', async () => {
    const f = await setup({ productionRuntime: true });
    const a = await f.connect(f.host),
      host = await f.join(f.host, a);
    const userB = await f.signUp();
    await f.member(userB);
    const b = await f.connect(userB),
      nextHost = await f.join(userB, b);
    const userC = await f.signUp();
    await f.member(userC);
    const c = await f.connect(userC),
      learner = await f.join(userC, c);
    const identity = { sessionId: host.ticket.sessionId, epoch: host.ticket.epoch };
    const revision = async () => {
      const ack = sessionEligibilityAckSchema.parse(
        await a.timeout(5000).emitWithAck('session.eligibility', {
          ...identity,
          requestId: randomUUID(),
          callGeneration: host.result.callGeneration,
          payload: {},
        }),
      );
      if ('error' in ack) throw new Error(ack.error.code);
      return ack.data.result.policyRevision;
    };
    const created = await c.timeout(5000).emitWithAck('discussion.create', {
      ...identity,
      requestId: randomUUID(),
      callGeneration: learner.result.callGeneration,
      expectedPolicyRevision: await revision(),
      payload: {
        name: 'Nhóm C',
        purpose: 'Giải bài',
        rosterParticipantIds: [learner.result.participantId],
      },
    });
    expect(created).toHaveProperty('data');
    expect(
      await c.timeout(5000).emitWithAck('discussion.join', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: learner.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: { groupId: created.data.result.groupId },
      }),
    ).toMatchObject({ data: { status: 'completed' } });
    const send = mediaTransportCreateAckSchema.parse(
      await a.timeout(5000).emitWithAck('media.transport.create', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: host.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in send) throw new Error(send.error.code);
    const produce = vi.spyOn(f.native[0]!, 'produce');
    const published = mediaProducerCreateAckSchema.parse(
      await a.timeout(5000).emitWithAck('media.producer.create', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: host.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: {
          transportId: send.data.result.transportId,
          sourceKind: 'MIC',
          rtpParameters: {
            codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
            encodings: [{ ssrc: 12345678 }],
          },
        },
      }),
    );
    if ('error' in published) throw new Error(published.error.code);
    const recv = mediaTransportCreateAckSchema.parse(
      await c.timeout(5000).emitWithAck('media.transport.create', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: learner.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: { direction: 'RECV' },
      }),
    );
    if ('error' in recv) throw new Error(recv.error.code);
    const consume = vi.spyOn(f.native[1]!, 'consume');
    const source = published.data.result.source;
    const consumed = mediaConsumerCreateAckSchema.parse(
      await c.timeout(5000).emitWithAck('media.consumer.create', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: learner.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: {
          transportId: recv.data.result.transportId,
          producerId: published.data.result.producerId,
          sourceId: source.sourceId,
          sourceGeneration: source.sourceGeneration,
          expectedSourceRevision: source.sourceRevision,
          rtpCapabilities: {
            codecs: [
              {
                kind: 'audio',
                mimeType: 'audio/opus',
                preferredPayloadType: 111,
                clockRate: 48000,
                channels: 2,
              },
            ],
            headerExtensions: [],
          },
        },
      }),
    );
    if ('error' in consumed) throw new Error(consumed.error.code);
    const ready = mediaConsumerReadyAckSchema.parse(
      await c.timeout(5000).emitWithAck('media.consumer.ready', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: learner.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: {
          consumerId: consumed.data.result.consumerId,
          sourceId: source.sourceId,
          sourceGeneration: source.sourceGeneration,
          expectedSourceRevision: source.sourceRevision,
        },
      }),
    );
    if ('error' in ready) throw new Error(`Consumer ready: ${ready.error.code}`);
    const nativeConsumer = await consume.mock.results[0]!.value;
    const nativeProducer = await produce.mock.results[0]!.value;
    expect(nativeConsumer!.paused).toBe(false);
    expect(
      await a.timeout(5000).emitWithAck('host.transfer', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: host.result.callGeneration,
        expectedPolicyRevision: await revision(),
        payload: { targetParticipantId: nextHost.result.participantId },
      }),
    ).toMatchObject({ data: { status: 'completed' } });
    expect(nativeConsumer!.closed).toBe(true);
    expect(nativeProducer!.closed).toBe(false);
    expect(f.native.every((t) => !t.closed)).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('changes host in MongoDB/socket projection, preserves MAIN transport, and makes the old host leave as a member', async () => {
    const f = await setup({ productionRuntime: true });
    const old = await f.connect(f.host),
      oldJoin = await f.join(f.host, old);
    const peer = await f.signUp();
    await f.member(peer);
    const socket = await f.connect(peer),
      joined = await f.join(peer, socket);
    const identity = { sessionId: joined.ticket.sessionId, epoch: joined.ticket.epoch };
    const roster = async (s = old, generation = oldJoin.result.callGeneration) => {
      const result = sessionEligibilityAckSchema.parse(
        await s.timeout(5000).emitWithAck('session.eligibility', {
          ...identity,
          requestId: randomUUID(),
          callGeneration: generation,
          payload: {},
        }),
      );
      if ('error' in result) throw new Error(result.error.code);
      return result.data.result;
    };
    const revision = (await roster()).policyRevision;
    const transport = mediaTransportCreateAckSchema.parse(
      await old.timeout(5000).emitWithAck('media.transport.create', {
        ...identity,
        callGeneration: oldJoin.result.callGeneration,
        expectedPolicyRevision: revision,
        requestId: randomUUID(),
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in transport) throw new Error(transport.error.code);
    const input = {
      ...identity,
      callGeneration: oldJoin.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: (await roster()).policyRevision,
      payload: { targetParticipantId: joined.result.participantId },
    };
    const changes: unknown[] = [];
    old.on('host.changed', (packet) => changes.push(packet));
    const result = hostTransferAckSchema.parse(
      await old.timeout(5000).emitWithAck('host.transfer', input),
    );
    expect(result).toMatchObject({
      data: { status: 'completed', result: { hostParticipantId: joined.result.participantId } },
    });
    expect(await old.timeout(5000).emitWithAck('host.transfer', input)).toEqual(result);
    expect(f.native[0]!.closed).toBe(false);
    expect(
      (await roster()).participants.filter((p) => p.role === 'HOST').map((p) => p.participantId),
    ).toEqual([joined.result.participantId]);
    const { LiveSession, SessionParticipant } = sessionModels(database.connection);
    const stored = await LiveSession.findById(identity.sessionId).lean();
    expect(stored!.hostUserId!.toHexString()).toBe(peer.auth.userId);
    await vi.waitFor(() =>
      expect(
        changes.some(
          (p) =>
            p &&
            typeof p === 'object' &&
            'projection' in p &&
            (p.projection as { hostParticipantId: string }).hostParticipantId ===
              joined.result.participantId,
        ),
      ).toBe(true),
    );
    const attemptEnd = {
      ...identity,
      requestId: randomUUID(),
      callGeneration: oldJoin.result.callGeneration,
      expectedPolicyRevision: (await roster()).policyRevision,
      action: 'END',
    };
    expect((await old.timeout(5000).emitWithAck('session.end', attemptEnd)).error.code).toBe(
      'FORBIDDEN',
    );
    const { action: _action, ...leave } = attemptEnd;
    void _action;
    expect(
      await old.timeout(5000).emitWithAck('session.leave', { ...leave, requestId: randomUUID() }),
    ).toMatchObject({ data: { status: 'completed' } });
    expect((await LiveSession.findById(identity.sessionId).lean())!.status).toBe('ACTIVE');
    expect(
      (await SessionParticipant.findOne({
        sessionId: new Types.ObjectId(identity.sessionId),
        userId: new Types.ObjectId(f.host.auth.userId),
      }).lean())!.leftAt,
    ).not.toBeNull();
    const end = await socket.timeout(5000).emitWithAck('session.end', {
      ...identity,
      requestId: randomUUID(),
      callGeneration: joined.result.callGeneration,
      expectedPolicyRevision: (await roster(socket, joined.result.callGeneration)).policyRevision,
      action: 'HOST_LEAVE',
    });
    expect(end).toMatchObject({ data: { status: 'completed' } });
    expect((await LiveSession.findById(identity.sessionId).lean())!.status).toBe('ENDED');
    expect(f.native[0]!.closed).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('rolls back a changeHost transaction whose authority is revoked after its CAS', async () => {
    const f = await setup({ productionRuntime: true });
    const old = await f.connect(f.host),
      initial = await f.join(f.host, old);
    const peer = await f.signUp();
    await f.member(peer);
    const socket = await f.connect(peer);
    await f.join(peer, socket);
    const { LiveSession } = sessionModels(database.connection);
    const before = (await LiveSession.findById(initial.ticket.sessionId).lean())!;
    const repository = createSessionRepository(database);
    let checks = 0;
    await expect(
      repository.changeHost(
        {
          sessionId: before._id,
          epoch: before.epoch,
          expectedRevision: before.revision,
          hostUserId: new Types.ObjectId(peer.auth.userId),
          at: new Date(),
        },
        () => {
          if (++checks >= 4) throw new Error('Authority revoked');
        },
      ),
    ).rejects.toThrow('Authority revoked');
    const after = (await LiveSession.findById(before._id).lean())!;
    expect(after.revision).toBe(before.revision);
    expect(after.hostUserId).toEqual(before.hostUserId);
  });
});
