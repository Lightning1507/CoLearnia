import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  database,
  sessionEligibilityAckSchema,
  mediaTransportCreateAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import { sessionModels } from '../../apps/server/src/live/session-manager/session-models.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

describe('automatic host succession through production composition', () => {
  it('elects on a real Engine.IO heartbeat timeout without a client leave or disconnect command', async () => {
    const f = await setup({ productionRuntime: true, heartbeatMs: 200 });
    const a = await f.connect(f.host),
      aj = await f.join(f.host, a);
    const peer = await f.signUp();
    await f.member(peer);
    const b = await f.connect(peer),
      bj = await f.join(peer, b);
    const reason = f.whenDisconnected(a);
    const transport = a.io.engine.transport;
    const send = transport.send.bind(transport);
    const suppress = vi.spyOn(transport, 'send').mockImplementation((packets) => {
      const allowed = packets.filter((packet: { type: string }) => packet.type !== 'pong');
      if (allowed.length) send(allowed);
    });
    expect(await reason).toBe('ping timeout');
    suppress.mockRestore();
    const { LiveSession } = sessionModels(database.connection);
    await vi.waitFor(async () =>
      expect(
        (await LiveSession.findById(aj.ticket.sessionId).lean())!.hostUserId!.toHexString(),
      ).toBe(peer.auth.userId),
    );
    const result = sessionEligibilityAckSchema.parse(
      await b.timeout(5000).emitWithAck('session.eligibility', {
        sessionId: bj.ticket.sessionId,
        epoch: bj.ticket.epoch,
        callGeneration: bj.result.callGeneration,
        requestId: randomUUID(),
        payload: {},
      }),
    );
    expect(result).toMatchObject({
      data: {
        result: {
          participants: expect.arrayContaining([
            expect.objectContaining({ participantId: bj.result.participantId, role: 'HOST' }),
          ]),
        },
      },
    });
  });
  it('elects through real disconnects, closes native transport, persists B/C and restores A through a new socket', async () => {
    const f = await setup({ productionRuntime: true });
    const disconnect = async (socket: Awaited<ReturnType<typeof f.connect>>) => {
      const socketId = socket.id!;
      const observed = vi.spyOn(f.registry, 'disconnect');
      socket.disconnect();
      await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(socketId));
      const index = observed.mock.calls.findIndex(([id]) => id === socketId);
      await observed.mock.results[index]!.value;
      observed.mockRestore();
    };
    const a = await f.connect(f.host),
      aj = await f.join(f.host, a);
    const accountB = await f.signUp();
    await f.member(accountB);
    const b = await f.connect(accountB),
      bj = await f.join(accountB, b);
    const identity = { sessionId: aj.ticket.sessionId, epoch: aj.ticket.epoch };
    const roster = async (socket: typeof a, generation: number) => {
      const ack = sessionEligibilityAckSchema.parse(
        await socket
          .timeout(5000)
          .emitWithAck('session.eligibility', {
            ...identity,
            requestId: randomUUID(),
            callGeneration: generation,
            payload: {},
          })
          .catch((e: unknown) => {
            throw new Error(`eligibility generation ${generation}`, { cause: e });
          }),
      );
      if ('error' in ack) throw new Error(ack.error.code);
      return ack.data.result;
    };
    const revision = (await roster(a, aj.result.callGeneration)).policyRevision;
    const transport = mediaTransportCreateAckSchema.parse(
      await a.timeout(5000).emitWithAck('media.transport.create', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: aj.result.callGeneration,
        expectedPolicyRevision: revision,
        payload: { direction: 'SEND' },
      }),
    );
    expect(transport).toHaveProperty('data');
    const events: unknown[] = [];
    b.on('host.changed', (value) => events.push(value));
    await disconnect(a);
    expect(f.native[0]!.closed).toBe(true);
    expect(
      (await roster(b, bj.result.callGeneration)).participants.find((p) => p.role === 'HOST')
        ?.participantId,
    ).toBe(bj.result.participantId);
    const { LiveSession } = sessionModels(database.connection);
    expect((await LiveSession.findById(identity.sessionId).lean())!.hostUserId!.toHexString()).toBe(
      accountB.auth.userId,
    );
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    const accountC = await f.signUp();
    await f.member(accountC);
    const c = await f.connect(accountC),
      cj = await f.join(accountC, c);
    await disconnect(b);
    expect(
      (await roster(c, cj.result.callGeneration)).participants.find((p) => p.role === 'HOST')
        ?.participantId,
    ).toBe(cj.result.participantId);
    const b2 = await f.connect(accountB);
    const br = await b2
      .timeout(5000)
      .emitWithAck('session.resume', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: bj.result.callGeneration,
        resumeTicket: bj.result.resumeTicket,
      })
      .catch((e: unknown) => {
        throw new Error('resume B', { cause: e });
      });
    expect(br).toHaveProperty('data');
    expect(
      (await roster(b2, br.data.result.callGeneration)).participants.find((p) => p.role === 'HOST')
        ?.participantId,
    ).toBe(cj.result.participantId);
    const a2 = await f.connect(f.host);
    const ar = await a2
      .timeout(5000)
      .emitWithAck('session.resume', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: aj.result.callGeneration,
        resumeTicket: aj.result.resumeTicket,
      })
      .catch((e: unknown) => {
        throw new Error('resume A', { cause: e });
      });
    expect(ar).toHaveProperty('data');
    expect(
      (await roster(a2, ar.data.result.callGeneration)).participants.find((p) => p.role === 'HOST')
        ?.participantId,
    ).toBe(aj.result.participantId);
    expect((await LiveSession.findById(identity.sessionId).lean())!.hostUserId!.toHexString()).toBe(
      f.host.auth.userId,
    );
    expect(f.errors).toEqual([]);
  });
});
