import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
} from '../../apps/server/test/main-auth-media-harness.js';
import { SessionProjectionRuntime } from '../../apps/web/src/features/live/runtime/sessionProjectionRuntime.js';
import { bindSessionProjectionSocket } from '../../apps/web/src/features/live/runtime/sessionProjectionSocket.js';
import { DiscussionRuntime } from '../../apps/web/src/features/live/runtime/discussionRuntime.js';
import { activityMediaControls } from '../../apps/web/src/features/live/runtime/activityMedia.js';
import { createMediaBootstrapRuntime } from '../../apps/web/src/features/live/runtime/mediaBootstrap.js';
import { MediaBootstrapApiError } from '../../apps/web/src/features/live/api/mediaBootstrapApi.js';
import type {
  MediaSourcesSnapshot,
  ScreenPickerLease,
} from '../../packages/contracts/src/index.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('uses production ACTIVITY/help bindings for native source isolation, independent leases and proof refresh through expiry', async () => {
  let offset = 0;
  const f = await setup({
    productionRuntime: true,
    localDirectMedia: true,
    origin: 'http://127.0.0.1:5193',
    now: () => Date.now() + offset,
  });
  const hostSocket = await f.connect(f.host, { sessionProjectionVersion: 2 });
  const host = { socket: hostSocket, joined: await f.join(f.host, hostSocket) };
  const makePeer = async () => {
    const account = await f.signUp();
    await f.member(account);
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    return { socket, joined: await f.join(account, socket) };
  };
  const a = await makePeer(),
    b = await makePeer();
  const identity = {
    sessionId: host.joined.ticket.sessionId,
    epoch: host.joined.ticket.epoch,
    participantId: host.joined.result.participantId,
    callGeneration: host.joined.result.callGeneration,
  };
  const read = (person: typeof host, event: string, payload: object) =>
    person.socket.timeout(5000).emitWithAck(event, {
      requestId: crypto.randomUUID(),
      sessionId: identity.sessionId,
      epoch: identity.epoch,
      callGeneration: person.joined.result.callGeneration,
      payload,
    });
  const result = (ack: { error?: { code: string }; data?: { result: unknown } }) => {
    if (ack.error || !ack.data) throw new Error(ack.error?.code ?? 'Missing ACK');
    return ack.data.result;
  };
  const write = async (person: typeof host, event: string, payload: object) => {
    const revision = (
      result(await read(person, 'session.eligibility', {})) as { policyRevision: number }
    ).policyRevision;
    return person.socket.timeout(5000).emitWithAck(event, {
      requestId: crypto.randomUUID(),
      sessionId: identity.sessionId,
      epoch: identity.epoch,
      callGeneration: person.joined.result.callGeneration,
      expectedPolicyRevision: revision,
      payload,
    });
  };
  const lifetime = new AbortController();
  const projection = new SessionProjectionRuntime(
    identity,
    lifetime.signal,
    { updateContext: vi.fn() },
    vi.fn(),
  );
  const unbind = bindSessionProjectionSocket(projection, hostSocket, lifetime.signal);
  const commands = new DiscussionRuntime(
    projection,
    (event, input) => hostSocket.timeout(5000).emitWithAck(event, input),
    lifetime.signal,
  );
  const controls = activityMediaControls(commands);
  const aProjection = new SessionProjectionRuntime(
    {
      ...identity,
      participantId: a.joined.result.participantId,
      callGeneration: a.joined.result.callGeneration,
    },
    lifetime.signal,
    { updateContext: vi.fn() },
    vi.fn(),
  );
  const unbindA = bindSessionProjectionSocket(aProjection, a.socket, lifetime.signal);
  const aControls = activityMediaControls(
    new DiscussionRuntime(
      aProjection,
      (event, input) => a.socket.timeout(5000).emitWithAck(event, input),
      lifetime.signal,
    ),
  );
  const proofs: string[] = [];
  const bootstrap = createMediaBootstrapRuntime({
    getContext: () => {
      const binding = projection.getMediaBinding();
      return binding ? { ...binding.cursor, socketId: hostSocket.id! } : null;
    },
    subscribeContext: projection.subscribe,
    signal: lifetime.signal,
    getCsrfToken: () => f.host.data.csrfToken,
    issue: async (input) => {
      const ack = await hostSocket.timeout(5000).emitWithAck('media.httpContext.issue', input);
      if (ack.data?.result.token) proofs.push(ack.data.result.token);
      return ack;
    },
    api: async (sessionId, suffix, token, signal, options) => {
      signal.throwIfAborted();
      const path = `/api/v1/live-sessions/${sessionId}/media/${suffix}`;
      const request =
        options?.method === 'POST'
          ? f.http.post(path).send(JSON.parse(String(options.body)))
          : f.http.get(path);
      const reply = await request
        .set('Cookie', f.host.cookie)
        .set('Origin', 'http://127.0.0.1:5193')
        .set('X-CSRF-Token', f.host.data.csrfToken)
        .set('X-Media-Context', token);
      signal.throwIfAborted();
      if (reply.status !== 200) throw new MediaBootstrapApiError(reply.body.error.code);
      return reply.body;
    },
  });
  const snapshots = async (person: typeof host) => {
    const parts: MediaSourcesSnapshot[] = [];
    const receive = (part: MediaSourcesSnapshot) => {
      parts.push(part);
    };
    person.socket.on('media.sources.snapshot', receive);
    try {
      result(await read(person, 'media.sources.resync', {}));
      await vi.waitFor(() => expect(parts.length).toBeGreaterThan(0));
      return parts.flatMap((p) => p.payload.sources);
    } finally {
      person.socket.off('media.sources.snapshot', receive);
    }
  };
  const publish = async (person: typeof host, ssrc: number) => {
    const transport = result(
      await write(person, 'media.transport.create', { direction: 'SEND' }),
    ) as { transportId: string };
    const native = f.native.at(-1)!;
    const publication = result(
      await write(person, 'media.producer.create', {
        transportId: transport.transportId,
        sourceKind: 'MIC',
        rtpParameters: {
          codecs: [{ mimeType: 'audio/opus', payloadType: 111, clockRate: 48000, channels: 2 }],
          encodings: [{ ssrc }],
        },
      }),
    ) as { producerId: string };
    return { ...publication, native, transportId: transport.transportId };
  };
  try {
    await vi.waitFor(() => expect(projection.getSnapshot().status).toBe('ready'));
    await bootstrap.loadDevice({ load: vi.fn(async () => {}) });
    await bootstrap.getIceServers();
    const mainProof = proofs.at(-1)!;
    const lecture = await publish(host, 220001);
    const saved = result(
      await write(host, 'activity.draft.save', {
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
      }),
    ) as { draft: { draftId: string; draftRevision: number } };
    await vi.waitFor(() => expect(projection.getSnapshot().status).toBe('ready'));
    await controls.start(saved.draft.draftId, saved.draft.draftRevision);
    expect(controls.getSnapshot().phase).toBe('idle');
    const scope = async (person: typeof host) => {
      const metadata = result(await read(person, 'session.eligibility', {})) as {
        participants: { participantId: string; scope: { type: string; groupId?: string } }[];
      };
      return metadata.participants.find(
        (p) => p.participantId === person.joined.result.participantId,
      )!.scope;
    };
    const groupA = (await scope(a)).groupId!,
      groupB = (await scope(b)).groupId!;
    await vi.waitFor(() => expect(aProjection.getSnapshot().projection?.phase).toBe('ACTIVITY'));
    const roundId = aProjection.getSnapshot().projection!.round!.roundId;
    await aControls.leave(roundId, groupA);
    await vi.waitFor(() => expect(aProjection.getMediaBinding()?.cursor.scope.type).toBe('MAIN'));
    expect((await scope(b)).groupId).toBe(groupB);
    await aControls.join(roundId, groupA);
    await vi.waitFor(() =>
      expect(aProjection.getMediaBinding()?.cursor.scope).toEqual({
        type: 'GROUP',
        groupId: groupA,
      }),
    );
    const micA = await publish(a, 220002),
      micB = await publish(b, 220003);
    expect((await snapshots(a)).map((s) => s.producerId)).toContain(micA.producerId);
    expect((await snapshots(a)).map((s) => s.producerId)).not.toContain(lecture.producerId);
    expect((await snapshots(a)).map((s) => s.producerId)).not.toContain(micB.producerId);
    expect((await snapshots(b)).map((s) => s.producerId)).not.toContain(micA.producerId);
    const leaseA = result(
      await write(a, 'screen.acquire', { scope: { type: 'GROUP', groupId: groupA } }),
    ) as ScreenPickerLease;
    const leaseB = result(
      await write(b, 'screen.acquire', { scope: { type: 'GROUP', groupId: groupB } }),
    ) as ScreenPickerLease;
    const screen = async (
      person: typeof host,
      transportId: string,
      lease: ScreenPickerLease,
      ssrc: number,
    ) =>
      result(
        await write(person, 'media.producer.create', {
          transportId,
          sourceKind: 'SCREEN',
          lease: { leaseId: lease.leaseId, leaseGeneration: lease.leaseGeneration },
          rtpParameters: {
            codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
            encodings: [{ ssrc }],
          },
        }),
      ) as { producerId: string };
    const shareA = await screen(a, micA.transportId, leaseA, 220101);
    const shareB = await screen(b, micB.transportId, leaseB, 220102);
    expect((await snapshots(a)).map((s) => s.producerId)).toContain(shareA.producerId);
    expect((await snapshots(a)).map((s) => s.producerId)).not.toContain(shareB.producerId);
    expect((await snapshots(b)).map((s) => s.producerId)).toContain(shareB.producerId);
    expect((await snapshots(b)).map((s) => s.producerId)).not.toContain(shareA.producerId);
    await vi.waitFor(() => expect(projection.getSnapshot().projection?.phase).toBe('ACTIVITY'));
    for (const groupId of [groupA, groupB]) {
      await controls.enterHelp(groupId);
      await vi.waitFor(() =>
        expect(projection.getMediaBinding()?.cursor.scope).toEqual({ type: 'GROUP', groupId }),
      );
      await bootstrap.getIceServers();
      expect(proofs.at(-1)).not.toBe(mainProof);
      const sources = (await snapshots(host)).map((s) => s.producerId);
      expect(sources).toContain(groupId === groupA ? micA.producerId : micB.producerId);
      expect(sources).not.toContain(groupId === groupA ? micB.producerId : micA.producerId);
    }
    expect(micA.native.closed).toBe(false);
    expect(micB.native.closed).toBe(false);
    await controls.leaveHelp();
    await vi.waitFor(() => expect(projection.getMediaBinding()?.cursor.scope.type).toBe('MAIN'));
    // Refresh MAIN below after expiry: this accelerated run stays within the
    // production four-proofs/user/minute budget. Fake-clock tests cover every hop.
    await controls.enterHelp(groupA);
    await vi.waitFor(() => expect(projection.getMediaBinding()?.cursor.scope.type).toBe('GROUP'));
    const help = await publish(host, 220004);
    // These native WebRTC handles have no browser DTLS and expire under the
    // real pending-connect budget. Use a fresh unrelated handle at this boundary.
    result(await write(a, 'media.transport.create', { direction: 'RECV' }));
    const independent = f.native.at(-1)!;
    expect(independent.closed).toBe(false);
    const revision = (
      result(await read(host, 'session.eligibility', {})) as { policyRevision: number }
    ).policyRevision;
    await vi.waitFor(() => expect(projection.getSnapshot().cursor?.policyRevision).toBe(revision));
    await commands.run('host.transfer', { targetParticipantId: b.joined.result.participantId });
    await vi.waitFor(() => expect(projection.getSnapshot().projection?.viewer.role).toBe('MEMBER'));
    expect(projection.getMediaBinding()?.cursor.scope.type).toBe('MAIN');
    expect((await scope(b)).type).toBe('MAIN');
    expect(help.native.closed).toBe(true); // former host loses help
    expect(micB.native.closed).toBe(true); // only the promoted target leaves its group
    expect(independent.closed).toBe(false);
    expect(a.socket.connected).toBe(true);
    expect((await scope(a)).groupId).toBe(groupA); // unrelated membership stays in ACTIVITY
    expect(await write(host, 'host.help.enter', { groupId: groupA })).toHaveProperty('error');
    result(await write(b, 'host.help.enter', { groupId: groupA }));
    const expiringHelp = await publish(b, 220005);
    expect(expiringHelp.native.closed).toBe(false);
    offset += 60_001;
    await f.registry.sweepExpired();
    await vi.waitFor(() => expect(projection.getSnapshot().projection?.phase).toBe('GUIDANCE'), {
      timeout: 6000,
    });
    expect(projection.getMediaBinding()?.cursor.scope.type).toBe('MAIN');
    expect(help.native.closed).toBe(true);
    expect(expiringHelp.native.closed).toBe(true);
    expect(micA.native.closed).toBe(true);
    expect(micB.native.closed).toBe(true);
    await bootstrap.getIceServers();
    expect(f.errors).toEqual([]);
  } finally {
    unbindA();
    unbind();
    lifetime.abort();
  }
});
