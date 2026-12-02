import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  activityLifecycleAckSchema,
  activityDraftAckSchema,
  sessionEligibilityAckSchema,
  mediaTransportCreateAckSchema,
  mediaProducerCreateAckSchema,
  sessionProjectionSchema,
} from '../../apps/server/test/main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

type ClientSocket = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['connect']>>;
async function request(socket: ClientSocket, event: string, input: unknown, timeout = 5000) {
  try {
    return await socket.timeout(timeout).emitWithAck(event, input);
  } catch (cause) {
    throw new Error(`Socket ACK failed: ${event}; connected=${socket.connected}`, { cause });
  }
}

async function prepared() {
  let offset = 0;
  const f = await setup({ productionRuntime: true, now: () => Date.now() + offset });
  const host = await f.connect(f.host, { sessionProjectionVersion: 2 });
  const hostJoin = await f.join(f.host, host);
  const peers = [];
  for (let n = 0; n < 3; n++) {
    const account = await f.signUp();
    await f.member(account);
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    const joined = await f.join(account, socket);
    peers.push({ socket, joined });
  }
  const a = peers[0]!,
    b = peers[1]!,
    main = peers[2]!;
  const identity = { sessionId: hostJoin.ticket.sessionId, epoch: hostJoin.ticket.epoch };
  const read = async (peer: typeof a) => {
    const requestId = randomUUID(),
      parts: { partIndex: number; fragment: string }[] = [];
    const receive = (p: { requestId: string; partIndex: number; fragment: string }) => {
      if (p.requestId === requestId) parts.push(p);
    };
    peer.socket.on('session.snapshot', receive);
    try {
      const ack = await request(peer.socket, 'session.resync', {
        ...identity,
        requestId,
        callGeneration: peer.joined.result.callGeneration,
        payload: {},
      });
      if ('error' in ack) throw new Error(ack.error.code);
      await vi.waitFor(() => expect(parts).toHaveLength(ack.data.result.partCount));
      return sessionProjectionSchema.parse(
        JSON.parse(
          parts
            .sort((x, y) => x.partIndex - y.partIndex)
            .map((p) => p.fragment)
            .join(''),
        ),
      );
    } finally {
      peer.socket.off('session.snapshot', receive);
    }
  };
  const hostPeer = { socket: host, joined: hostJoin };
  const command = async (peer = hostPeer) => {
    const eligibility = sessionEligibilityAckSchema.parse(
      await request(peer.socket, 'session.eligibility', {
        ...identity,
        requestId: randomUUID(),
        callGeneration: peer.joined.result.callGeneration,
        payload: {},
      }),
    );
    if ('error' in eligibility) throw new Error(eligibility.error.code);
    return {
      ...identity,
      requestId: randomUUID(),
      callGeneration: peer.joined.result.callGeneration,
      expectedPolicyRevision: eligibility.data.result.policyRevision,
    };
  };
  const saved = activityDraftAckSchema.parse(
    await request(host, 'activity.draft.save', {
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
  if ('error' in saved || !saved.data.result.draft) throw new Error('Missing draft');
  const draft = saved.data.result.draft;
  const started = activityLifecycleAckSchema.parse(
    await request(host, 'activity.start', {
      ...(await command()),
      payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
    }),
  );
  expect(started).toMatchObject({ data: { status: 'completed', result: { outcome: 'STARTED' } } });
  const transport = async (peer: typeof a) => {
    const ack = mediaTransportCreateAckSchema.parse(
      await request(peer.socket, 'media.transport.create', {
        ...(await command(peer)),
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in ack) throw new Error(ack.error.code);
    return { ack, native: f.native.at(-1)! };
  };
  const publish = async (peer: typeof a) => {
    const t = await transport(peer),
      produce = vi.spyOn(t.native, 'produce');
    const ack = mediaProducerCreateAckSchema.parse(
      await request(peer.socket, 'media.producer.create', {
        ...(await command(peer)),
        payload: {
          transportId: t.ack.data.result.transportId,
          sourceKind: 'MIC',
          rtpParameters: {
            codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
            encodings: [{ ssrc: 98765000 + peer.joined.result.callGeneration }],
          },
        },
      }),
    );
    if ('error' in ack) throw new Error(ack.error.code);
    return { ...t, producer: await produce.mock.results[0]!.value };
  };
  return {
    f,
    a,
    b,
    main,
    host,
    hostPeer,
    identity,
    read,
    command,
    transport,
    publish,
    advance: (ms: number) => {
      offset += ms;
    },
  };
}

it('the mounted server scheduler expires the round without host/browser action and preserves native MAIN audio', async () => {
  const p = await prepared();
  const a = await p.publish(p.a),
    b = await p.publish(p.b),
    main = await p.publish(p.main);
  const before = await p.read(p.main);
  expect((await p.read(p.a)).round).toEqual(before.round);
  expect((await p.read(p.b)).round).toEqual(before.round);
  expect(before.viewer.scope).toEqual({ type: 'MAIN' });
  const socketId = p.host.id!,
    observed = vi.spyOn(p.f.registry, 'disconnect');
  p.host.disconnect();
  await vi.waitFor(() => expect(observed).toHaveBeenCalledWith(socketId));
  const index = observed.mock.calls.findIndex(([id]) => id === socketId);
  await observed.mock.results[index]!.value;
  observed.mockRestore();
  expect([a.native, b.native].some((t) => !t.closed)).toBe(true);
  const changed: unknown[] = [];
  const disconnected: string[] = [];
  p.main.socket.on('disconnect', (reason) => disconnected.push(reason));
  p.main.socket.on('session.changed', (packet) => changed.push(packet));
  p.main.socket.on('host.changed', (packet) => changed.push(packet));
  p.advance(60_000);
  // Only observe native closure. No resync, command or explicit sweep drives expiry.
  await vi.waitFor(() => expect(a.native.closed && b.native.closed).toBe(true), { timeout: 6000 });
  await vi.waitFor(
    () =>
      expect(
        changed.some((v) => {
          const event = v as { projection?: { phase?: string } };
          return event.projection?.phase === 'GUIDANCE';
        }),
      ).toBe(true),
    { timeout: 6000 },
  );
  expect(a.producer.closed).toBe(true);
  expect(b.producer.closed).toBe(true);
  expect(main.native.closed).toBe(false);
  expect(main.producer.closed).toBe(false);
  for (const peer of [p.a, p.b, p.main]) {
    const view = await p.read(peer);
    expect(view).toMatchObject({
      phase: 'GUIDANCE',
      round: null,
      viewer: { scope: { type: 'MAIN' } },
      groups: [],
    });
  }
  expect(p.main.socket.connected).toBe(true);
  expect(disconnected).toEqual([]);
  expect(p.a.socket.connected).toBe(true);
});

it('the real gate invalidates an awaited native create across the deadline before granting MAIN', async () => {
  const p = await prepared();
  const command = await p.command(p.a),
    entered = p.f.delayNext();
  const pending = p.a.socket.timeout(10000).emitWithAck('media.transport.create', {
    ...command,
    payload: { direction: 'SEND' },
  });
  await entered;
  const native = p.f.native.at(-1)!;
  let guidanceObserved = false;
  const observeGuidance = (packet: { projection?: { phase?: string; round?: unknown } }) => {
    if (packet.projection?.phase === 'GUIDANCE' && packet.projection.round === null)
      guidanceObserved = true;
  };
  p.main.socket.on('session.changed', observeGuidance);
  p.main.socket.on('host.changed', observeGuidance);
  try {
    p.advance(60_000);
    // One resync installs the fence before the scheduler tick. Poll only local
    // event state afterwards: repeated resyncs would compete with noWait maintenance.
    expect(await p.read(p.main)).toMatchObject({ phase: 'ACTIVITY_ENDING' });
    p.f.release();
    expect(await pending).toHaveProperty('error');
    await vi.waitFor(() => expect(native.closed).toBe(true));
    await vi.waitFor(() => expect(guidanceObserved).toBe(true), { timeout: 6000 });
    expect(await p.read(p.main)).toMatchObject({ phase: 'GUIDANCE', round: null });
    expect(await p.read(p.a)).toMatchObject({ viewer: { scope: { type: 'MAIN' } } });
  } finally {
    p.f.release();
    p.main.socket.off('session.changed', observeGuidance);
    p.main.socket.off('host.changed', observeGuidance);
    // Observe a rejected socket promise even if an earlier assertion failed.
    await pending.catch(() => {});
  }
});
