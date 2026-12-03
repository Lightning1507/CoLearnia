import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
} from '../../apps/server/test/main-auth-media-harness.js';
import { SessionProjectionRuntime } from '../../apps/web/src/features/live/runtime/sessionProjectionRuntime.js';
import { bindSessionProjectionSocket } from '../../apps/web/src/features/live/runtime/sessionProjectionSocket.js';
import { createMediaBootstrapRuntime } from '../../apps/web/src/features/live/runtime/mediaBootstrap.js';
import { MediaBootstrapApiError } from '../../apps/web/src/features/live/api/mediaBootstrapApi.js';
import { DiscussionRuntime } from '../../apps/web/src/features/live/runtime/discussionRuntime.js';
import type { MediaSourcesSnapshot } from '../../packages/contracts/src/index.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('consumes group MIC only inside DISCUSSION, inherits host MIC, denies screen, and revokes on promotion', async () => {
  const f = await setup({ productionRuntime: true });
  const hostSocket = await f.connect(f.host);
  const hostJoin = await f.join(f.host, hostSocket);
  const host = { socket: hostSocket, joined: hostJoin };
  const makePeer = async () => {
    const user = await f.signUp();
    await f.member(user);
    const socket = await f.connect(user);
    return { socket, joined: await f.join(user, socket) };
  };
  const a = await makePeer(),
    b = await makePeer(),
    outside = await makePeer();
  const read = (person: typeof host, event: string, payload: object) =>
    person.socket.timeout(5000).emitWithAck(event, {
      requestId: crypto.randomUUID(),
      sessionId: hostJoin.ticket.sessionId,
      epoch: hostJoin.ticket.epoch,
      callGeneration: person.joined.result.callGeneration,
      payload,
    });
  const revision = async () => {
    const reply = await read(host, 'session.eligibility', {});
    if (reply.error) throw new Error(reply.error.code);
    return reply.data.result.policyRevision as number;
  };
  const write = async (person: typeof host, event: string, payload: object) =>
    person.socket.timeout(5000).emitWithAck(event, {
      requestId: crypto.randomUUID(),
      sessionId: hostJoin.ticket.sessionId,
      epoch: hostJoin.ticket.epoch,
      callGeneration: person.joined.result.callGeneration,
      expectedPolicyRevision: await revision(),
      payload,
    });
  const result = (ack: { error?: { code: string }; data?: { result: unknown } }) => {
    if (ack.error || !ack.data) throw new Error(ack.error?.code ?? 'Missing ACK');
    return ack.data.result;
  };
  const created = await write(a, 'discussion.create', {
    name: 'Private media',
    purpose: 'Isolation',
    rosterParticipantIds: [a.joined.result.participantId, b.joined.result.participantId],
  });
  const { groupId } = result(created) as { groupId: string };
  result(await write(a, 'discussion.join', { groupId }));
  result(await write(b, 'discussion.join', { groupId }));
  const transports = new Map<string, string>();
  const transport = async (person: typeof host, direction: 'SEND' | 'RECV') => {
    const key = `${person.socket.id}:${direction}`;
    const existing = transports.get(key);
    if (existing) return existing;
    const reply = await write(person, 'media.transport.create', { direction });
    const id = (result(reply) as { transportId: string }).transportId;
    transports.set(key, id);
    return id;
  };
  const publish = async (person: typeof host, ssrc: number) => {
    const transportId = await transport(person, 'SEND');
    return result(
      await write(person, 'media.producer.create', {
        transportId,
        sourceKind: 'MIC',
        rtpParameters: {
          codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
          encodings: [{ ssrc }],
        },
      }),
    ) as { producerId: string; source: MediaSourcesSnapshot['payload']['sources'][number] };
  };
  const lecture = await publish(host, 110001);
  const privateMic = await publish(a, 110002);
  const snapshots = async (person: typeof host) => {
    const parts: MediaSourcesSnapshot[] = [];
    const receive = (part: MediaSourcesSnapshot) => {
      parts.push(part);
    };
    person.socket.on('media.sources.snapshot', receive);
    try {
      result(await read(person, 'media.sources.resync', {}));
      await vi.waitFor(() => expect(parts.length).toBeGreaterThan(0));
      return parts.flatMap((part) => part.payload.sources);
    } finally {
      person.socket.off('media.sources.snapshot', receive);
    }
  };
  expect((await snapshots(b)).map((source) => source.producerId)).toEqual(
    expect.arrayContaining([lecture.producerId, privateMic.producerId]),
  );
  expect((await snapshots(outside)).map((source) => source.producerId)).not.toContain(
    privateMic.producerId,
  );
  const consume = async (person: typeof host, published: typeof privateMic) =>
    write(person, 'media.consumer.create', {
      transportId: await transport(person, 'RECV'),
      producerId: published.producerId,
      sourceId: published.source.sourceId,
      sourceGeneration: published.source.sourceGeneration,
      expectedSourceRevision: published.source.sourceRevision,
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
    });
  expect(await consume(outside, privateMic)).toHaveProperty('error');
  result(await consume(b, privateMic));
  result(await consume(b, lecture));
  expect(await write(a, 'screen.acquire', { scope: { type: 'GROUP', groupId } })).toMatchObject({
    error: { code: 'FORBIDDEN' },
  });
  const oldTransports = [...f.native];
  result(
    await write(host, 'host.transfer', { targetParticipantId: a.joined.result.participantId }),
  );
  const metadata = result(await read(a, 'session.eligibility', {})) as {
    participants: { participantId: string; scope: { type: string }; role: string }[];
  };
  expect(
    metadata.participants.find((p) => p.participantId === a.joined.result.participantId),
  ).toMatchObject({ scope: { type: 'MAIN' }, role: 'HOST' });
  // A's scope resources are closed. MAIN host's own Producer transport survives.
  expect(oldTransports[1]!.closed).toBe(true);
  expect(oldTransports[0]!.closed).toBe(false);
  expect((await snapshots(b)).map((source) => source.producerId)).not.toContain(
    privateMic.producerId,
  );
  expect(f.errors).toEqual([]);
});

it('uses the current DISCUSSION binding for real socket proof / HTTP bootstrap / ICE, then returns to MAIN', async () => {
  const f = await setup({
    productionRuntime: true,
    localDirectMedia: true,
    origin: 'http://127.0.0.1:5193',
  });
  await f.join(f.host, await f.connect(f.host));
  const peer = await f.signUp();
  await f.member(peer);
  const socket = await f.connect(peer);
  const joined = await f.join(peer, socket);
  const identity = {
    sessionId: joined.ticket.sessionId,
    epoch: joined.ticket.epoch,
    participantId: joined.result.participantId,
    callGeneration: joined.result.callGeneration,
  };
  const lifetime = new AbortController();
  const projection = new SessionProjectionRuntime(
    identity,
    lifetime.signal,
    { updateContext: vi.fn() },
    vi.fn(),
  );
  const unbind = bindSessionProjectionSocket(projection, socket, lifetime.signal);
  const issued: string[] = [];
  const bootstrap = createMediaBootstrapRuntime({
    getContext: () => {
      const binding = projection.getMediaBinding();
      return binding ? { ...binding.cursor, socketId: socket.id! } : null;
    },
    subscribeContext: projection.subscribe,
    signal: lifetime.signal,
    getCsrfToken: () => peer.data.csrfToken,
    issue: async (input) => {
      const reply = await socket.timeout(5000).emitWithAck('media.httpContext.issue', input);
      if (reply.data?.result.token) issued.push(reply.data.result.token);
      return reply;
    },
    api: async (sessionId, suffix, token, signal, options) => {
      signal.throwIfAborted();
      const path = `/api/v1/live-sessions/${sessionId}/media/${suffix}`;
      const request =
        options?.method === 'POST'
          ? f.http.post(path).send(JSON.parse(String(options.body)))
          : f.http.get(path);
      const reply = await request
        .set('Cookie', peer.cookie)
        .set('Origin', 'http://127.0.0.1:5193')
        .set('X-CSRF-Token', peer.data.csrfToken)
        .set('X-Media-Context', token);
      signal.throwIfAborted();
      if (reply.status !== 200) throw new MediaBootstrapApiError(reply.body.error.code);
      return reply.body;
    },
  });
  const discussion = new DiscussionRuntime(
    projection,
    (event, input) => socket.timeout(5000).emitWithAck(event, input),
    lifetime.signal,
  );
  const transport = { closed: false, updateIceServers: vi.fn(async () => {}) };
  let stop = () => {};
  try {
    await vi.waitFor(() => expect(projection.getSnapshot().status).toBe('ready'));
    const device = { load: vi.fn(async () => {}) };
    await bootstrap.loadDevice(device);
    expect(device.load).toHaveBeenCalledOnce();
    await bootstrap.getIceServers();
    const oldProof = issued[0]!;
    stop = bootstrap.maintainIceServers(() => [transport], vi.fn());
    await discussion.run('discussion.create', {
      name: 'Media integration',
      purpose: 'Check private scope',
      rosterParticipantIds: [identity.participantId],
    });
    await vi.waitFor(() => expect(projection.getSnapshot().projection?.groups).toHaveLength(1));
    const groupId = projection.getSnapshot().projection!.groups[0]!.groupId;
    await discussion.run('discussion.join', { groupId });
    await vi.waitFor(() =>
      expect(projection.getSnapshot().cursor?.scope).toEqual({ type: 'GROUP', groupId }),
    );
    await vi.waitFor(() => expect(transport.updateIceServers.mock.calls.length).toBeGreaterThan(1));
    expect(issued.at(-1)).not.toBe(oldProof);
    await f.http
      .get(`/api/v1/live-sessions/${identity.sessionId}/media/bootstrap`)
      .query({ epoch: identity.epoch, callGeneration: identity.callGeneration })
      .set('Cookie', peer.cookie)
      .set('X-Media-Context', oldProof)
      .expect(403);
    await expect(bootstrap.getIceServers()).resolves.toEqual([]);
    const groupProof = issued.at(-1)!;
    const count = transport.updateIceServers.mock.calls.length;
    await discussion.run('discussion.leave', { groupId });
    await vi.waitFor(() =>
      expect(projection.getSnapshot().cursor?.scope).toEqual({ type: 'MAIN' }),
    );
    await vi.waitFor(() =>
      expect(transport.updateIceServers.mock.calls.length).toBeGreaterThan(count),
    );
    expect(issued.at(-1)).not.toBe(groupProof);
    expect(discussion.getSnapshot().phase).toBe('idle');
  } finally {
    stop();
    unbind();
    lifetime.abort();
  }
});
