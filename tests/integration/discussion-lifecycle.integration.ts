import { randomUUID } from 'node:crypto';
import { meetingHistoryScopeIndex } from '../../apps/server/src/messaging/meeting-history.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  Types,
  meetingChatSendAckSchema,
  discussionCommandAckSchema,
  sessionEligibilityAckSchema,
  sessionJoinAckSchema,
  mediaTransportCreateAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  database,
} from '../../apps/server/test/main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

describe('DISCUSSION through production MAIN composition', () => {
  it('creates, joins, closes native old-scope transports, and disconnects back to MAIN', async () => {
    const f = await setup({ productionRuntime: true });
    const hostSocket = await f.connect(f.host);
    const hostJoin = await f.join(f.host, hostSocket);
    const peer = await f.signUp();
    await f.member(peer);
    const socket = await f.connect(peer);
    const joined = await f.join(peer, socket);
    const identity = {
      sessionId: joined.ticket.sessionId,
      epoch: joined.ticket.epoch,
      callGeneration: joined.result.callGeneration,
    };
    const roster = async () => {
      const reply = sessionEligibilityAckSchema.parse(
        await socket.timeout(5000).emitWithAck('session.eligibility', {
          ...identity,
          requestId: randomUUID(),
          payload: {},
        }),
      );
      if ('error' in reply) throw new Error(reply.error.code);
      return reply.data.result;
    };
    const revision = (await roster()).policyRevision;
    const oversized = await socket.timeout(5000).emitWithAck('discussion.create', {
      ...identity,
      requestId: randomUUID(),
      expectedPolicyRevision: revision,
      payload: { name: 'x'.repeat(20_000) },
    });
    expect(oversized.error.code).toBe('PAYLOAD_TOO_LARGE');
    const input = {
      ...identity,
      requestId: randomUUID(),
      expectedPolicyRevision: revision,
      payload: {
        name: 'Nhóm giải bài',
        purpose: 'Ôn bài',
        rosterParticipantIds: [joined.result.participantId],
      },
    };
    const created = discussionCommandAckSchema.parse(
      await socket.timeout(5000).emitWithAck('discussion.create', input),
    );
    if ('error' in created) throw new Error(created.error.code);
    const groupId = created.data.result.groupId!;
    expect(await socket.timeout(5000).emitWithAck('discussion.create', input)).toEqual(created);
    expect((await roster()).participants.every((p) => p.scope.type === 'MAIN')).toBe(true);
    const transport = mediaTransportCreateAckSchema.parse(
      await socket.timeout(5000).emitWithAck('media.transport.create', {
        ...identity,
        requestId: randomUUID(),
        expectedPolicyRevision: created.data.result.policyRevision,
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in transport) throw new Error(transport.error.code);
    expect(f.native[0]!.closed).toBe(false);
    const join = {
      ...identity,
      requestId: randomUUID(),
      expectedPolicyRevision: (await roster()).policyRevision,
      payload: { groupId },
    };
    const response = discussionCommandAckSchema.parse(
      await socket.timeout(5000).emitWithAck('discussion.join', join),
    );
    if ('error' in response) throw new Error(response.error.code);
    expect(response.data.status).toBe('completed');
    expect(f.native[0]!.closed).toBe(true);
    const metadata = await roster();
    expect(
      metadata.participants.find((p) => p.participantId === joined.result.participantId)!.scope,
    ).toEqual({ type: 'GROUP', groupId });
    expect(metadata.participants).toHaveLength(2);
    expect(JSON.stringify(metadata)).not.toMatch(/authSessionId|membershipId|producerId|expiresAt/);
    const hostAttempt = await hostSocket.timeout(5000).emitWithAck('discussion.join', {
      ...join,
      callGeneration: hostJoin.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: metadata.policyRevision,
    });
    expect(hostAttempt.error.code).toBe('FORBIDDEN');
    const db = database.connection.db!;
    await db.collection('conversations').createIndex(meetingHistoryScopeIndex.key, {
      name: meetingHistoryScopeIndex.name,
    });
    const audienceEpoch = await f.registry.withContext(socket.id!, identity, (current) => {
      if (!current.ok) throw new Error(current.errorCode);
      return current.context.audienceEpoch;
    });
    const groupMessage = {
      ...identity,
      scope: { type: 'GROUP', groupId },
      expectedPolicyRevision: metadata.policyRevision,
      audienceEpoch,
      clientMessageId: randomUUID(),
      text: 'Tin chỉ trong DISCUSSION',
      destination: { type: 'EVERYONE' },
    };
    const hostEvents = vi.fn();
    hostSocket.on('meeting.chat.message', hostEvents);
    const send = (input: object) =>
      socket.timeout(5000).emitWithAck('meeting.chat.send', {
        ...input,
        requestId: randomUUID(),
      });
    expect(meetingChatSendAckSchema.parse(await send(groupMessage))).toMatchObject({
      data: { message: { text: groupMessage.text } },
    });
    expect(await send({ ...groupMessage, scope: { type: 'MAIN' } })).toMatchObject({
      error: { code: 'CONFLICT' },
    });
    expect(hostEvents).not.toHaveBeenCalled();
    const frame = await db.collection('files').insertOne({
      purpose: 'FRAME',
      workspaceId: new Types.ObjectId(f.target.workspaceId),
      scope: { sessionId: new Types.ObjectId(identity.sessionId), epoch: identity.epoch, groupId },
      state: 'READY',
    });
    const disconnect = vi.spyOn(f.registry, 'disconnect');
    const socketId = socket.id!;
    socket.disconnect();
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledWith(socketId));
    await disconnect.mock.results[0]!.value;
    await f.registry.sweepExpired();
    const replacement = await f.connect(peer);
    const resume = sessionJoinAckSchema.parse(
      await replacement.timeout(5000).emitWithAck('session.resume', {
        ...identity,
        requestId: randomUUID(),
        resumeTicket: joined.result.resumeTicket,
      }),
    );
    if ('error' in resume) throw new Error(resume.error.code);
    const after = sessionEligibilityAckSchema.parse(
      await replacement.timeout(5000).emitWithAck('session.eligibility', {
        ...identity,
        callGeneration: resume.data.result.callGeneration,
        requestId: randomUUID(),
        payload: {},
      }),
    );
    if ('error' in after) throw new Error(after.error.code);
    expect(
      after.data.result.participants.find((p) => p.participantId === joined.result.participantId)!
        .scope,
    ).toEqual({ type: 'MAIN' });
    const closed = await replacement.timeout(5000).emitWithAck('discussion.join', {
      ...identity,
      callGeneration: resume.data.result.callGeneration,
      requestId: randomUUID(),
      expectedPolicyRevision: after.data.result.policyRevision,
      payload: { groupId },
    });
    expect(closed.error.code).toBe('CONFLICT');
    await vi.waitFor(async () => {
      expect(
        await db.collection('conversations').findOne({
          kind: 'GROUP',
          'scope.groupId': groupId,
        }),
      ).toMatchObject({ closedAt: expect.any(Date), purgeAt: expect.any(Date) });
      expect(await db.collection('files').findOne({ _id: frame.insertedId })).toMatchObject({
        state: 'DELETE_PENDING',
        groupClosedAt: expect.any(Date),
      });
    });
    expect(
      await db.collection('liveSessions').findOne({
        _id: new Types.ObjectId(identity.sessionId),
      }),
    ).toMatchObject({ status: 'ACTIVE' });
    await db.collection('files').deleteOne({ _id: frame.insertedId });
    expect(f.errors).toEqual([]);
  });
});
