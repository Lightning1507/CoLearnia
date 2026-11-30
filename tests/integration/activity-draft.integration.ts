import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  activityDraftAckSchema,
  sessionEligibilityAckSchema,
  SessionParticipant,
  AuthSession,
} from '../../apps/server/test/main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

async function fixture() {
  const f = await setup({ productionRuntime: true });
  const host = await f.connect(f.host),
    joined = await f.join(f.host, host);
  const identity = {
    sessionId: joined.ticket.sessionId,
    epoch: joined.ticket.epoch,
    callGeneration: joined.result.callGeneration,
  };
  const peers: {
    user: Awaited<ReturnType<typeof f.signUp>>;
    socket: Awaited<ReturnType<typeof f.connect>>;
    join: Awaited<ReturnType<typeof f.join>>;
  }[] = [];
  for (let i = 0; i < 3; i++) {
    const user = await f.signUp();
    await f.member(user);
    const socket = await f.connect(user),
      join = await f.join(user, socket);
    peers.push({ user, socket, join });
  }
  const eligible = async () => {
    const result = sessionEligibilityAckSchema.parse(
      await host.timeout(5000).emitWithAck('session.eligibility', {
        ...identity,
        requestId: randomUUID(),
        payload: {},
      }),
    );
    if ('error' in result) throw new Error(result.error.code);
    return result.data.result;
  };
  const saveInput = async () => ({
    ...identity,
    requestId: randomUUID(),
    expectedPolicyRevision: (await eligible()).policyRevision,
    payload: {
      draftId: null,
      expectedDraftRevision: null,
      durationMinutes: 30,
      assignment: {
        mode: 'RANDOM',
        participantIds: peers.map((p) => p.join.result.participantId),
        groupCount: 2,
      },
    },
  });
  const get = async () => {
    const reply = activityDraftAckSchema.parse(
      await host.timeout(5000).emitWithAck('activity.draft.get', {
        ...identity,
        requestId: randomUUID(),
        payload: {},
      }),
    );
    if ('error' in reply) throw new Error(reply.error.code);
    return reply.data.result;
  };
  const disconnect = async (socket: (typeof peers)[number]['socket']) => {
    const spy = vi.spyOn(f.registry, 'disconnect');
    const socketId = socket.id!;
    socket.disconnect();
    await vi.waitFor(() => expect(spy).toHaveBeenCalledWith(socketId));
    const index = spy.mock.calls.findIndex(([id]) => id === socketId);
    await spy.mock.results[index]!.value;
    spy.mockRestore();
  };
  return { ...f, disconnect, hostSocket: host, identity, peers, eligible, saveInput, get };
}

describe('ACTIVITY draft through production MAIN composition', () => {
  it('does not deliver a queued roster after the host authentication session is revoked', async () => {
    const f = await fixture();
    await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', await f.saveInput());
    const read = vi.spyOn(f.registry, 'getActivityDraft');
    const release = f.holdMainDelivery(f.hostSocket);
    const pending = f.hostSocket
      .timeout(1500)
      .emitWithAck('activity.draft.get', { ...f.identity, requestId: randomUUID(), payload: {} })
      .then(
        (value) => ({ value }),
        () => ({ discarded: true }),
      );
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await read.mock.results[0]!.value;
      await AuthSession.updateOne(
        { _id: f.host.auth.authSessionId },
        { $set: { revokedAt: new Date() } },
      );
    } finally {
      release();
    }
    expect(await pending).toEqual({ discarded: true });
  });

  it('reads people in DISCUSSION, saves balanced preview, edits it, and changes neither scope nor DB participation', async () => {
    const f = await fixture(),
      peer = f.peers[0]!;
    const context = { ...f.identity, callGeneration: peer.join.result.callGeneration };
    const created = await peer.socket.timeout(5000).emitWithAck('discussion.create', {
      ...context,
      requestId: randomUUID(),
      expectedPolicyRevision: (await f.eligible()).policyRevision,
      payload: {
        name: 'Nhóm trao đổi',
        purpose: 'Giải bài',
        rosterParticipantIds: [peer.join.result.participantId],
      },
    });
    expect(created).toHaveProperty('data');
    expect(
      await peer.socket.timeout(5000).emitWithAck('discussion.join', {
        ...context,
        requestId: randomUUID(),
        expectedPolicyRevision: (await f.eligible()).policyRevision,
        payload: { groupId: created.data.result.groupId },
      }),
    ).toMatchObject({ data: { status: 'completed' } });
    const before = await f.eligible();
    const participation = await SessionParticipant.find({ sessionId: f.identity.sessionId }).lean();
    const input = await f.saveInput();
    const reply = activityDraftAckSchema.parse(
      await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', input),
    );
    if ('error' in reply) throw new Error(reply.error.code);
    const draft = reply.data.result.draft!;
    expect(draft.groups.map((g) => g.participantIds.length)).toEqual([2, 1]);
    expect(draft.groups.flatMap((g) => g.participantIds).sort()).toEqual(
      f.peers.map((p) => p.join.result.participantId).sort(),
    );
    expect(await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', input)).toEqual(
      reply,
    );
    expect(await f.eligible()).toEqual(before);
    expect(await SessionParticipant.find({ sessionId: f.identity.sessionId }).lean()).toEqual(
      participation,
    );
    const edit = {
      ...input,
      requestId: randomUUID(),
      payload: {
        draftId: draft.draftId,
        expectedDraftRevision: draft.draftRevision,
        durationMinutes: 120,
        assignment: {
          mode: 'MANUAL',
          groups: [{ name: 'Nhóm một', participantIds: [peer.join.result.participantId] }],
        },
      },
    };
    expect(await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', edit)).toMatchObject(
      {
        data: {
          result: {
            draft: {
              draftRevision: 2,
              durationMinutes: 120,
              stale: false,
              groups: edit.payload.assignment.groups,
            },
          },
        },
      },
    );
    expect(
      await f.hostSocket
        .timeout(5000)
        .emitWithAck('activity.draft.save', { ...edit, requestId: randomUUID() }),
    ).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(JSON.stringify(await f.get())).not.toMatch(
      /authSessionId|membershipId|expiresAt|signature|deadline/,
    );
    await f.disconnect(peer.socket);
    expect((await f.get()).draft!.stale).toBe(true);
    expect(f.errors).toEqual([]);
  });

  it('denies member reads/writes and validates duration, deadline, host roster and payload size', async () => {
    const f = await fixture(),
      input = await f.saveInput(),
      peer = f.peers[0]!;
    expect(
      await peer.socket.timeout(5000).emitWithAck('activity.draft.get', {
        ...f.identity,
        callGeneration: peer.join.result.callGeneration,
        requestId: randomUUID(),
        payload: {},
      }),
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(
      await peer.socket.timeout(5000).emitWithAck('activity.draft.save', {
        ...input,
        callGeneration: peer.join.result.callGeneration,
      }),
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    for (const durationMinutes of [0, 121, 1.5, '30']) {
      expect(
        await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', {
          ...input,
          payload: { ...input.payload, durationMinutes },
        }),
      ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    }
    expect(
      await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', {
        ...input,
        payload: { ...input.payload, deadline: '2099-01-01T00:00:00Z' },
      }),
    ).toMatchObject({ error: { code: 'VALIDATION_ERROR' } });
    const hostId = (await f.eligible()).participants.find((p) => p.role === 'HOST')!.participantId;
    expect(
      await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', {
        ...input,
        payload: {
          ...input.payload,
          assignment: { mode: 'RANDOM', participantIds: [hostId], groupCount: 1 },
        },
      }),
    ).toMatchObject({ error: { code: 'FORBIDDEN' } });
    expect(
      await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', {
        ...input,
        payload: {
          ...input.payload,
          assignment: {
            mode: 'MANUAL',
            groups: [{ name: 'x'.repeat(20_000), participantIds: [hostId] }],
          },
        },
      }),
    ).toMatchObject({ error: { code: 'PAYLOAD_TOO_LARGE' } });
    expect((await f.get()).draft).toBeNull();
    expect(f.errors).toEqual([]);
  });

  it('discards a queued host-only reply after another participant disconnects', async () => {
    const f = await fixture();
    await f.hostSocket.timeout(5000).emitWithAck('activity.draft.save', await f.saveInput());
    const read = vi.spyOn(f.registry, 'getActivityDraft');
    const release = f.holdMainDelivery(f.hostSocket);
    const pending = f.hostSocket
      .timeout(1500)
      .emitWithAck('activity.draft.get', { ...f.identity, requestId: randomUUID(), payload: {} })
      .then(
        (value) => ({ value }),
        () => ({ discarded: true }),
      );
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
      await read.mock.results[0]!.value;
      await f.disconnect(f.peers[0]!.socket);
    } finally {
      release();
    }
    expect(await pending).toEqual({ discarded: true });
    expect(f.hostSocket.connected).toBe(true);
    expect((await f.get()).draft!.stale).toBe(true);
    expect(f.errors).toEqual([]);
  });
});
