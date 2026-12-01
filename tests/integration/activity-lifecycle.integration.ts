import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  database,
  activityLifecycleAckSchema,
  activityDraftAckSchema,
  sessionEligibilityAckSchema,
  mediaTransportCreateAckSchema,
  mediaProducerCreateAckSchema,
  sessionProjectionSchema,
  sessionSnapshotPartSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import { sessionModels } from '../../apps/server/src/live/session-manager/session-models.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
it('delivers compatible event and resync projections to an existing legacy tab', async () => {
  const f = await setup({ productionRuntime: true });
  const socket = await f.connect(f.host);
  const events: { projection: unknown }[] = [];
  socket.on('session.changed', (packet) => events.push(packet));
  const joined = await f.join(f.host, socket);
  const account = await f.signUp();
  await f.member(account);
  const modern = await f.connect(account, { sessionProjectionVersion: 2 });
  const modernJoin = await f.join(account, modern);
  await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
  const legacy = sessionProjectionSchema.omit({ round: true, serverTime: true });
  for (const event of events) expect(legacy.safeParse(event.projection).success).toBe(true);
  async function resync(client: typeof socket, identity: typeof joined) {
    const requestId = randomUUID();
    const parts: ReturnType<typeof sessionSnapshotPartSchema.parse>[] = [];
    const receive = (packet: unknown) => {
      const p = sessionSnapshotPartSchema.parse(packet);
      if (p.requestId === requestId) parts.push(p);
    };
    client.on('session.snapshot', receive);
    try {
      const ack = await client.timeout(5000).emitWithAck('session.resync', {
        requestId,
        sessionId: identity.ticket.sessionId,
        epoch: identity.ticket.epoch,
        callGeneration: identity.result.callGeneration,
        payload: {},
      });
      expect(ack).toHaveProperty('data');
      await vi.waitFor(() => expect(parts).toHaveLength(ack.data.result.partCount));
      return JSON.parse(
        parts
          .sort((a, b) => a.partIndex - b.partIndex)
          .map((p) => p.fragment)
          .join(''),
      );
    } finally {
      client.off('session.snapshot', receive);
    }
  }
  expect(legacy.safeParse(await resync(socket, joined)).success).toBe(true);
  expect(await resync(modern, modernJoin)).toMatchObject({
    round: null,
    serverTime: expect.any(String),
  });
});
it('starts a draft through production sockets, closes old native transports and permits only assigned rejoin', async () => {
  const f = await setup({ productionRuntime: true });
  const host = await f.connect(f.host, { sessionProjectionVersion: 2 }),
    hj = await f.join(f.host, host);
  const accounts = await Promise.all([f.signUp(), f.signUp(), f.signUp()]);
  const peers = [];
  for (const account of accounts) {
    await f.member(account);
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    const joined = await f.join(account, socket);
    peers.push({ socket, joined });
  }
  const a = peers[0]!,
    b = peers[1]!,
    u = peers[2]!;
  const identity = { sessionId: hj.ticket.sessionId, epoch: hj.ticket.epoch };
  const revision = async () => {
    const value = sessionEligibilityAckSchema.parse(
      await host.timeout(5000).emitWithAck('session.eligibility', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: hj.result.callGeneration,
        payload: {},
      }),
    );
    if ('error' in value) throw new Error(value.error.code);
    return value.data.result.policyRevision;
  };
  const command = async (generation = hj.result.callGeneration) => ({
    ...identity,
    requestId: randomUUID(),
    callGeneration: generation,
    expectedPolicyRevision: await revision(),
  });
  const transport = mediaTransportCreateAckSchema.parse(
    await a.socket.timeout(5000).emitWithAck('media.transport.create', {
      ...(await command(a.joined.result.callGeneration)),
      payload: { direction: 'SEND' },
    }),
  );
  expect(transport).toHaveProperty('data');
  const created = await a.socket.timeout(5000).emitWithAck('discussion.create', {
    ...(await command(a.joined.result.callGeneration)),
    payload: {
      name: 'Old discussion',
      purpose: 'Study',
      rosterParticipantIds: [a.joined.result.participantId],
    },
  });
  expect(created).toHaveProperty('data');
  expect(
    await a.socket.timeout(5000).emitWithAck('discussion.join', {
      ...(await command(a.joined.result.callGeneration)),
      payload: { groupId: created.data.result.groupId },
    }),
  ).toHaveProperty('data');
  const discussionTransport = mediaTransportCreateAckSchema.parse(
    await a.socket.timeout(5000).emitWithAck('media.transport.create', {
      ...(await command(a.joined.result.callGeneration)),
      payload: { direction: 'SEND' },
    }),
  );
  expect(discussionTransport).toHaveProperty('data');
  const native = f.native.at(-1)!;
  expect(native.closed).toBe(false);
  const saved = activityDraftAckSchema.parse(
    await host.timeout(5000).emitWithAck('activity.draft.save', {
      ...(await command()),
      payload: {
        draftId: null,
        expectedDraftRevision: null,
        durationMinutes: 1,
        assignment: {
          mode: 'MANUAL',
          groups: [
            { name: 'A', participantIds: [a.joined.result.participantId] },
            { name: 'B', participantIds: [b.joined.result.participantId] },
          ],
        },
      },
    }),
  );
  if ('error' in saved || !saved.data.result.draft) throw new Error('Draft missing');
  const draft = saved.data.result.draft;
  const input = {
    ...(await command()),
    payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
  };
  const started = activityLifecycleAckSchema.parse(
    await host.timeout(5000).emitWithAck('activity.start', input),
  );
  expect(started).toMatchObject({ data: { status: 'completed', result: { outcome: 'STARTED' } } });
  if ('error' in started) throw new Error(started.error.code);
  expect(native.closed).toBe(true);
  expect(await host.timeout(5000).emitWithAck('activity.start', input)).toMatchObject({
    data: { result: { round: started.data.result.round } },
  });
  const snapshots = new Map<string, unknown>();
  const snapshot = async (p: typeof a) => {
    const parts: string[] = [];
    const collect = (v: { fragment: string }) => parts.push(v.fragment);
    p.socket.on('session.snapshot', collect);
    await p.socket.timeout(5000).emitWithAck('session.resync', {
      ...identity,
      requestId: randomUUID(),
      callGeneration: p.joined.result.callGeneration,
      payload: {},
    });
    await vi.waitFor(() => expect(parts.length).toBeGreaterThan(0));
    p.socket.off('session.snapshot', collect);
    const value = JSON.parse(parts.join(''));
    snapshots.set(p.joined.result.participantId, value);
    return value;
  };
  const sa = await snapshot(a),
    sb = await snapshot(b),
    su = await snapshot(u);
  expect(sa.round).toEqual(started.data.result.round);
  expect(sb.round).toEqual(sa.round);
  expect(su.round).toEqual(sa.round);
  expect(su.serverTime).toEqual(expect.any(String));
  expect(sa.viewer.scope.groupId).not.toBe(sb.viewer.scope.groupId);
  expect(su.viewer.scope).toEqual({ type: 'MAIN' });
  expect(sa.participants.map((p: { participantId: string }) => p.participantId)).not.toContain(
    b.joined.result.participantId,
  );
  const publish = async (peer: typeof a) => {
    const created = mediaTransportCreateAckSchema.parse(
      await peer.socket.timeout(5000).emitWithAck('media.transport.create', {
        ...(await command(peer.joined.result.callGeneration)),
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in created) throw new Error(created.error.code);
    const native = f.native.at(-1)!;
    const produce = vi.spyOn(native, 'produce');
    const result = mediaProducerCreateAckSchema.parse(
      await peer.socket.timeout(5000).emitWithAck('media.producer.create', {
        ...(await command(peer.joined.result.callGeneration)),
        payload: {
          transportId: created.data.result.transportId,
          sourceKind: 'MIC',
          rtpParameters: {
            codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
            encodings: [{ ssrc: 12345678 + peer.joined.result.callGeneration }],
          },
        },
      }),
    );
    if ('error' in result) throw new Error(result.error.code);
    return {
      source: result.data.result.source,
      producer: await produce.mock.results[0]!.value,
      native,
    };
  };
  const publishedA = await publish(a),
    publishedB = await publish(b);
  expect(publishedA.source.scope).not.toEqual(publishedB.source.scope);
  const payload = { roundId: sa.round.roundId, groupId: sa.viewer.scope.groupId };
  expect(
    await a.socket.timeout(5000).emitWithAck('activity.leave', {
      ...(await command(a.joined.result.callGeneration)),
      payload,
    }),
  ).toMatchObject({ data: { result: { outcome: 'LEFT' } } });
  expect(publishedA.producer!.closed).toBe(true);
  expect(publishedA.native.closed).toBe(true);
  expect(publishedB.producer!.closed).toBe(false);
  expect(
    await a.socket.timeout(5000).emitWithAck('activity.join', {
      ...(await command(a.joined.result.callGeneration)),
      payload: { ...payload, groupId: sb.viewer.scope.groupId },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    await a.socket.timeout(5000).emitWithAck('activity.join', {
      ...(await command(a.joined.result.callGeneration)),
      payload,
    }),
  ).toMatchObject({ data: { result: { outcome: 'JOINED' } } });
  expect(
    await host.timeout(5000).emitWithAck('activity.cancel', {
      ...(await command()),
      payload: { roundId: sa.round.roundId },
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  const { LiveSession, SessionParticipant } = sessionModels(database.connection);
  expect((await LiveSession.findById(identity.sessionId).lean())!.status).toBe('ACTIVE');
  expect(await SessionParticipant.countDocuments({ sessionId: identity.sessionId })).toBe(4);
  expect(f.errors).toEqual([]);
});
