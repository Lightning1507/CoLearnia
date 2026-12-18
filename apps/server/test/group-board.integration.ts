import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createFrameFixtureStorage } from './board-frame-fixture.js';
import { createSessionBootstrap } from '../src/live/session-manager/session-bootstrap.js';
import { createStaleSessionArtifactReconciler } from '../src/files/stale-session-artifacts.js';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import {
  boardIntentAckSchema,
  mainBoardAckSchema,
  mainBoardDeliverySchema,
  mainBoardSourceSchema,
  discussionCommandAckSchema,
  mediaTransportCreateAckSchema,
  mediaProducerCreateAckSchema,
  screenAcquireAckSchema,
  activityDraftAckSchema,
  activityLifecycleAckSchema,
  hostControlsAckSchema,
} from '@colearnia/contracts';
import type { MainBoardSource, MeetingChatSendInput } from '@colearnia/contracts';
import {
  setup,
  initializeDatabase,
  disposeFixtures,
  closeDatabase,
  registerDisposer,
  database,
  origin,
} from './main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
const brush = { color: '#ff4655', width: 0.008, points: [{ x: 0.2, y: 0.3 }] };
function data<T extends { data: unknown } | { error: { code: string } }>(ack: T) {
  if ('error' in ack) throw new Error(ack.error.code);
  return ack.data as Extract<T, { data: unknown }>['data'];
}
async function fixture(
  boardFrames?: NonNullable<Parameters<typeof setup>[0]>['boardFrames'],
  now?: () => number,
  meetingImages?: NonNullable<Parameters<typeof setup>[0]>['meetingImages'],
) {
  const f = await setup({
    productionRuntime: true,
    boardConfig: { liveStrokeTtlMs: 30_000, intentTtlMs: 5000 },
    ...(boardFrames && { boardFrames }),
    ...(now && { now }),
    ...(meetingImages && { meetingImages }),
  });
  async function enter(account: typeof f.host) {
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    const joined = await f.join(account, socket);
    const identity = {
      sessionId: joined.ticket.sessionId,
      epoch: joined.ticket.epoch,
      callGeneration: joined.result.callGeneration,
    };
    const context = () =>
      f.registry.withContext(socket.id!, identity, (current) => {
        if (!current.ok) throw new Error(current.errorCode);
        return current.context;
      });
    const stamp = async (current?: Awaited<ReturnType<typeof context>>) => {
      const c = current ?? (await context());
      return {
        ...identity,
        requestId: randomUUID(),
        audienceEpoch: c.audienceEpoch,
        expectedPolicyRevision: c.policyRevision,
      };
    };
    const control = async () => {
      const { audienceEpoch: _, ...value } = await stamp();
      void _;
      return value;
    };
    const send = (event: string, input: unknown) => socket.timeout(5000).emitWithAck(event, input);
    return {
      socket,
      account,
      participantId: joined.result.participantId,
      context,
      stamp,
      control,
      send,
    };
  }
  const host = await enter(f.host);
  const peers = [];
  for (let i = 0; i < 4; i++) {
    const account = await f.signUp();
    await f.member(account);
    peers.push(await enter(account));
  }
  async function share(actor: typeof host) {
    const context = await actor.context();
    const transport = data(
      mediaTransportCreateAckSchema.parse(
        await actor.send('media.transport.create', {
          ...(await actor.control()),
          payload: { direction: 'SEND' },
        }),
      ),
    ).result;
    const lease = data(
      screenAcquireAckSchema.parse(
        await actor.send('screen.acquire', {
          ...(await actor.control()),
          payload: {
            scope:
              context.scope.type === 'MAIN'
                ? { type: 'MAIN' }
                : { type: 'GROUP', groupId: context.scope.groupId },
          },
        }),
      ),
    ).result;
    const source = data(
      mediaProducerCreateAckSchema.parse(
        await actor.send('media.producer.create', {
          ...(await actor.control()),
          payload: {
            transportId: transport.transportId,
            sourceKind: 'SCREEN',
            lease: { leaseId: lease.leaseId, leaseGeneration: lease.leaseGeneration },
            rtpParameters: {
              codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
              encodings: [{ ssrc: 12345678 }],
            },
          },
        }),
      ),
    ).result.source;
    return mainBoardSourceSchema.parse({
      sourceId: source.sourceId,
      sourceGeneration: source.sourceGeneration,
      sourceRevision: source.sourceRevision,
      scope: source.scope,
    });
  }
  const snapshot = async (actor: typeof host, source: MainBoardSource) => {
    const context = await actor.context();
    const value = data(
      mainBoardAckSchema.parse(
        await actor.send('board.main.command', {
          ...(await actor.stamp(context)),
          kind: 'SNAPSHOT',
          payload: {
            source,
            scope:
              context.scope.type === 'MAIN'
                ? { type: 'MAIN' }
                : { type: 'GROUP', groupId: context.scope.groupId },
          },
        }),
      ),
    );
    if (value.kind !== 'SNAPSHOT') throw new Error('Snapshot required');
    return value;
  };
  return { f, host, a: peers[0]!, b: peers[1]!, c: peers[2]!, d: peers[3]!, share, snapshot };
}

async function group(
  owner: Awaited<ReturnType<typeof fixture>>['a'],
  roster: Awaited<ReturnType<typeof fixture>>['a'][],
) {
  const created = data(
    discussionCommandAckSchema.parse(
      await owner.send('discussion.create', {
        ...(await owner.control()),
        payload: {
          name: 'Board group',
          purpose: 'Isolation test',
          rosterParticipantIds: roster.map((p) => p.participantId),
        },
      }),
    ),
  );
  const groupId = created.result.groupId!;
  for (const peer of roster)
    expect(
      discussionCommandAckSchema.parse(
        await peer.send('discussion.join', {
          ...(await peer.control()),
          payload: { groupId },
        }),
      ),
    ).toMatchObject({ data: { status: 'completed' } });
  return groupId;
}

it('mounts DISCUSSION drawing, scoped delivery, concurrent intents and resolver in production', async () => {
  const { f, host, a, b, c, d, share, snapshot } = await fixture();
  const groupA = await group(a, [a, b]);
  await group(c, [c, d]);
  // Native fixture has no browser ICE/DTLS handshake. Publish only after the
  // roster transitions; production's unconnected-transport deadline stays intact.
  const source = await share(host);
  const board = (await snapshot(a, source)).context;
  expect((await snapshot(b, source)).context).toEqual(board);
  const outsider: unknown[] = [],
    main: unknown[] = [];
  c.socket.on('board.main.changed', (packet) => outsider.push(packet));
  host.socket.on('board.main.changed', (packet) => main.push(packet));
  const delivered = new Promise<unknown>((resolve) => b.socket.once('board.main.changed', resolve));
  const commit = {
    ...(await a.stamp()),
    kind: 'COMMIT',
    payload: { board, baseVersion: 0, stroke: brush },
  };
  const first = mainBoardAckSchema.parse(await a.send('board.main.command', commit));
  expect(first).toMatchObject({ data: { sequence: 1, duplicate: false } });
  expect(mainBoardDeliverySchema.parse(await delivered).board).toMatchObject({
    kind: 'COMMIT',
    stroke: { authorId: a.participantId },
  });
  expect(await a.send('board.main.command', commit)).toMatchObject({
    data: { duplicate: true, sequence: 1 },
  });
  expect((await snapshot(c, source)).strokes).toEqual([]);
  await snapshot(host, source);
  expect(outsider).toEqual([]);
  expect(main).toEqual([]);
  expect(
    await c.send('board.main.command', {
      ...(await c.stamp()),
      kind: 'SNAPSHOT',
      payload: { source, scope: { type: 'GROUP', groupId: groupA } },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    await host.send('board.main.command', {
      ...(await host.stamp()),
      kind: 'COMMIT',
      payload: { board, baseVersion: 1, stroke: brush },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    await b.send('board.main.command', {
      ...(await b.stamp()),
      kind: 'UNDO',
      payload: { board, baseVersion: 1 },
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(
    await a.send('board.main.command', {
      ...(await a.stamp()),
      kind: 'CLEAR',
      payload: { board, baseVersion: 1 },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  const commands = await Promise.all(
    [a, b].map(async (actor) => ({
      actor,
      command: { ...(await actor.stamp()), kind: 'BEGIN', payload: { board, baseVersion: 1 } },
    })),
  );
  const replies = await Promise.all(
    commands.map(async ({ actor, command }) =>
      boardIntentAckSchema.parse(await actor.send('board.freeze.command', command)),
    ),
  );
  expect(replies.filter((ack) => 'data' in ack)).toHaveLength(1);
  expect(replies.filter((ack) => 'error' in ack)).toMatchObject([{ error: { code: 'CONFLICT' } }]);
  const index = replies.findIndex((ack) => 'data' in ack);
  const winner = commands[index]!;
  const ack = data(replies[index]!);
  if (ack.kind !== 'BEGIN') throw new Error('Reservation expected');
  const intent = ack.intent;
  expect(intent).not.toHaveProperty('frameId');
  expect(intent.state).toBe('RESERVED');
  expect(await winner.actor.send('board.freeze.command', winner.command)).toEqual(replies[index]);
  const current = await winner.actor.context();
  const lookup = {
    socketId: winner.actor.socket.id!,
    auth: current.auth,
    context: intent.context,
    owner: intent.owner,
    intentId: intent.intentId,
  };
  expect(await f.resolveBoardIntent!(lookup)).toMatchObject({ ok: true, intent });
  expect(
    await f.resolveBoardIntent!({
      ...lookup,
      socketId: host.socket.id!,
      auth: (await host.context()).auth,
    }),
  ).toMatchObject({ ok: false });
  const cancel = {
    ...(await winner.actor.stamp()),
    kind: 'CANCEL',
    payload: { board, intentId: intent.intentId },
  };
  expect(await winner.actor.send('board.freeze.command', cancel)).toMatchObject({
    data: { state: 'CANCELLED' },
  });
  expect(await winner.actor.send('board.freeze.command', cancel)).toMatchObject({
    data: { state: 'CANCELLED' },
  });
}, 60_000);

it('rejects a source change while FRAME storage is pending and cleans the exact staged object', async () => {
  const {
    f: { f, host, a, b, share, snapshot },
    storage,
    objects,
  } = await frameFixture();
  await group(a, [a, b]);
  const source = await share(host);
  const board = await snapshot(a, source);
  const begin = data(
    boardIntentAckSchema.parse(
      await a.send('board.freeze.command', {
        ...(await a.stamp()),
        kind: 'BEGIN',
        payload: { board: board.context, baseVersion: board.version },
      }),
    ),
  );
  if (begin.kind !== 'BEGIN') throw new Error('Intent required');
  const current = await snapshot(a, source);
  const request = {
    ...(await a.stamp()),
    socketId: a.socket.id!,
    payload: { board: board.context },
  };
  const api = '/api/v1/live-sessions/board/frames';
  const prepared = await f.http
    .post(api + '/prepare')
    .set('Origin', origin)
    .set('Cookie', a.account.cookie)
    .set('X-CSRF-Token', a.account.data.csrfToken)
    .send({ ...request, intent: begin.intent })
    .expect(200);
  const fileId = prepared.body.data.fileId as string;
  const bytes = await sharp({
    create: { width: 32, height: 18, channels: 3, background: '#654321' },
  })
    .png()
    .toBuffer();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const put = storage.put;
  storage.put = async (...args) => {
    await put(...args);
    entered();
    await barrier;
  };
  const uploading = f.http
    .put(`${api}/${fileId}`)
    .set('Origin', origin)
    .set('Cookie', a.account.cookie)
    .set('X-CSRF-Token', a.account.data.csrfToken)
    .set('X-Board-Context', JSON.stringify(request))
    .set('X-Upload-Bytes', String(bytes.length))
    .set('X-Upload-Sha256', createHash('sha256').update(bytes).digest('hex'))
    .attach('file', bytes, { filename: 'frame.png', contentType: 'image/png' })
    .then((response) => response);
  await started;
  f.native[0]!.close();
  release();
  expect((await uploading).status).toBe(409);
  await f.http
    .post(api + '/commit')
    .set('Origin', origin)
    .set('Cookie', a.account.cookie)
    .set('X-CSRF-Token', a.account.data.csrfToken)
    .send({ ...request, fileId, intentId: begin.intent.intentId, baseVersion: current.version })
    .expect(409);
  const row = await database.connection
    .db!.collection('files')
    .findOne({ 'boardFrame.allocation.intentId': begin.intent.intentId });
  expect(row).toMatchObject({ state: 'DELETE_PENDING', boardFrame: { references: [] } });
  await f.frames!.sweep();
  expect(objects.size).toBe(0);
}, 60_000);

it('calls the mounted board closer on member leave and group close while preserving shared and unrelated state', async () => {
  const { f, host, a, b, c, d, share, snapshot } = await fixture();
  const groupA = await group(a, [a, b]);
  await group(c, [c, d]);
  const source = await share(host);
  const board = (await snapshot(a, source)).context;
  const unrelated = (await snapshot(c, source)).context;
  expect(
    await a.send('board.main.command', {
      ...(await a.stamp()),
      kind: 'COMMIT',
      payload: { board, baseVersion: 0, stroke: brush },
    }),
  ).toMatchObject({ data: { sequence: 1 } });
  const next = await snapshot(a, source);
  expect(
    await a.send('board.freeze.command', {
      ...(await a.stamp()),
      kind: 'BEGIN',
      payload: { board, baseVersion: next.version },
    }),
  ).toMatchObject({ data: { kind: 'BEGIN' } });
  expect(
    await a.send('discussion.leave', { ...(await a.control()), payload: { groupId: groupA } }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await snapshot(b, source)).intent).toBeNull();
  expect((await snapshot(b, source)).strokes).toHaveLength(1);
  expect(
    await a.send('board.main.command', {
      ...(await a.stamp()),
      kind: 'SNAPSHOT',
      payload: { source, scope: { type: 'GROUP', groupId: groupA } },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    await host.send('discussion.close', {
      ...(await host.control()),
      payload: { groupId: groupA },
    }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await snapshot(c, source)).context).toEqual(unrelated);
  expect((await snapshot(host, source)).strokes).toEqual([]);
  expect(f.native[0]!.closed).toBe(false);
}, 60_000);

it('uses only the current ACTIVITY share and authorizes host help and source-owner clear', async () => {
  const { f, host, a, b, c, d, share, snapshot } = await fixture();
  const main = await share(host);
  const saved = data(
    activityDraftAckSchema.parse(
      await host.send('activity.draft.save', {
        ...(await host.control()),
        payload: {
          draftId: null,
          expectedDraftRevision: null,
          durationMinutes: 1,
          assignment: {
            mode: 'MANUAL',
            groups: [
              { name: 'A', participantIds: [a.participantId, b.participantId] },
              { name: 'B', participantIds: [c.participantId, d.participantId] },
            ],
          },
        },
      }),
    ),
  );
  const draft = saved.result.draft!;
  expect(
    activityLifecycleAckSchema.parse(
      await host.send('activity.start', {
        ...(await host.control()),
        payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
      }),
    ),
  ).toMatchObject({ data: { status: 'completed' } });
  const context = await a.context();
  if (context.scope.type !== 'GROUP') throw new Error('Activity expected');
  expect(
    await a.send('board.main.command', {
      ...(await a.stamp()),
      kind: 'SNAPSHOT',
      payload: { scope: { type: 'GROUP', groupId: context.scope.groupId }, source: main },
    }),
  ).toMatchObject({ error: { code: 'SOURCE_CHANGED' } });
  const source = await share(a),
    other = await share(c);
  const board = (await snapshot(a, source)).context;
  expect(
    await b.send('board.main.command', {
      ...(await b.stamp()),
      kind: 'COMMIT',
      payload: { board, baseVersion: 0, stroke: brush },
    }),
  ).toMatchObject({ data: { sequence: 1 } });
  expect((await snapshot(c, other)).strokes).toEqual([]);
  expect(
    await b.send('board.main.command', {
      ...(await b.stamp()),
      kind: 'CLEAR',
      payload: { board, baseVersion: 1 },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    await a.send('board.main.command', {
      ...(await a.stamp()),
      kind: 'CLEAR',
      payload: { board, baseVersion: 1 },
    }),
  ).toMatchObject({ data: { sequence: 2 } });
  expect(
    hostControlsAckSchema.parse(
      await host.send('host.help.enter', {
        ...(await host.control()),
        payload: { groupId: context.scope.groupId },
      }),
    ),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await snapshot(host, source)).context).toEqual(board);
  expect(
    await host.send('board.main.command', {
      ...(await host.stamp()),
      kind: 'COMMIT',
      payload: { board, baseVersion: 2, stroke: brush },
    }),
  ).toMatchObject({ data: { sequence: 3 } });
  expect(
    hostControlsAckSchema.parse(
      await host.send('host.help.leave', { ...(await host.control()), payload: {} }),
    ),
  ).toMatchObject({ data: { status: 'completed' } });
  expect(
    await host.send('board.main.command', {
      ...(await host.stamp()),
      kind: 'COMMIT',
      payload: { board, baseVersion: 3, stroke: brush },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect((await snapshot(b, source)).strokes).toHaveLength(1);
  expect((await snapshot(c, other)).strokes).toEqual([]);
  expect(f.native.some((transport) => !transport.closed)).toBe(true);
}, 60_000);

// Mongo/auth/Socket.IO/native composition are real. Object I/O is an explicit
// test double; this is not evidence for private R2 or a decoded browser frame.
it('binds fresh board images to scoped chat, isolates Host access and fences stale sends through mounted handlers', async () => {
  const store = await createFrameFixtureStorage();
  registerDisposer(store.dispose);
  let uploadBarrier: { entered(): void; wait: Promise<void> } | undefined;
  const s = await fixture(store.options, undefined, {
    scratchRoot: store.options.budget.scratchRoot,
    storage: {
      ...store.storage,
      async put(...args) {
        const barrier = uploadBarrier;
        if (barrier) {
          barrier.entered();
          await barrier.wait;
        }
        return store.storage.put(...args);
      },
    },
  });
  const groupId = await group(s.a, [s.a, s.b]);
  await group(s.c, [s.c, s.d]);
  const source = await s.share(s.host);
  const stagedFrame = await stageActivityFrame(s, s.a, source);
  await stagedFrame.post('/commit', stagedFrame.commit).expect(200);
  const snap = await s.snapshot(s.a, source);
  const boardCapture = { board: snap.context, frameId: snap.frame!.frameId };
  const image = await sharp({
    create: { width: 16, height: 9, channels: 3, background: '#ff4655' },
  })
    .png()
    .toBuffer();
  const context = async (actor: typeof s.a) => {
    const scope = (await actor.context()).scope;
    return {
      ...(await actor.stamp()),
      scope: scope.type === 'MAIN' ? { type: 'MAIN' } : { type: 'GROUP', groupId: scope.groupId },
    };
  };
  const stage = async (destination: object, expectedStatus = 200) => {
    const timestamp = Date.now().toString(16).padStart(12, '0');
    const uploadId = `${timestamp.slice(0, 8)}-${timestamp.slice(8)}-7${randomUUID().slice(15)}`;
    const stamp = await context(s.a);
    const { requestId: _requestId, ...fileStamp } = stamp;
    void _requestId;
    const response = await s.f.http
      .put(`/api/v1/channels/${s.f.channel.id}/uploads/${uploadId}`)
      .set('Origin', origin)
      .set('Cookie', s.a.account.cookie)
      .set('X-CSRF-Token', s.a.account.data.csrfToken)
      .set('X-Upload-Bytes', String(image.length))
      .set('X-Upload-Sha256', createHash('sha256').update(image).digest('hex'))
      .set(
        'X-Meeting-Chat-Context',
        JSON.stringify({ ...fileStamp, socketId: s.a.socket.id, destination, boardCapture }),
      )
      .attach('file', image, { filename: 'board.png', contentType: 'image/png' })
      .expect(expectedStatus);
    return { fileId: response.body.data?.fileId as string, stamp };
  };
  const everyone = { type: 'EVERYONE' };
  const toHost = { type: 'HOST', participantId: s.host.participantId };
  const first = await stage(everyone);
  expect(first.fileId).not.toBe(stagedFrame.fileId);
  const input = {
    ...first.stamp,
    clientMessageId: randomUUID(),
    text: '',
    imageId: first.fileId,
    destination: everyone,
    boardCapture,
  };
  expect(
    await s.a.send('meeting.chat.send', {
      ...input,
      boardCapture: { ...boardCapture, frameId: null },
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  const incoming: unknown[] = [];
  s.c.socket.on('meeting.chat.message', (packet) => incoming.push(packet));
  const delivered = new Promise<unknown>((resolve) =>
    s.b.socket.once('meeting.chat.message', resolve),
  );
  const sent = await s.a.send('meeting.chat.send', input);
  expect(sent).toMatchObject({ data: { message: { image: { fileId: first.fileId } } } });
  expect(await delivered).toMatchObject({ message: { image: { fileId: first.fileId } } });
  expect(await s.a.send('meeting.chat.send', { ...input, requestId: randomUUID() })).toMatchObject({
    data: { message: { id: sent.data.message.id } },
  });
  expect(incoming).toEqual([]);
  const get = async (actor: typeof s.a, fileId: string) => {
    const { requestId: _requestId, ...stamp } = await context(actor);
    void _requestId;
    return s.f.http
      .get(`/api/v1/channels/${s.f.channel.id}/files/${fileId}/content`)
      .set('Cookie', actor.account.cookie)
      .set('X-Meeting-Chat-Context', JSON.stringify({ ...stamp, socketId: actor.socket.id }));
  };
  expect((await get(s.b, first.fileId)).status).toBe(200);
  expect((await get(s.c, first.fileId)).status).toBe(404);
  expect((await get(s.host, first.fileId)).status).toBe(404);
  const second = await stage(toHost);
  expect(
    await s.a.send('meeting.chat.send', {
      ...second.stamp,
      clientMessageId: randomUUID(),
      text: '',
      imageId: second.fileId,
      destination: toHost,
      boardCapture,
    }),
  ).toMatchObject({ data: { message: { image: { fileId: second.fileId } } } });
  expect((await get(s.host, second.fileId)).body).toEqual(image);
  expect((await stagedFrame.get(s.host)).status).not.toBe(200);
  expect(
    await s.host.send('board.main.command', {
      ...(await s.host.stamp()),
      kind: 'SNAPSHOT',
      payload: { source, scope: { type: 'GROUP', groupId } },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  const staleHost = await stage(toHost);
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  uploadBarrier = {
    entered,
    wait: new Promise<void>((resolve) => {
      release = resolve;
    }),
  };
  const uploading = stage(toHost, 409);
  await started;
  expect(
    await s.host.send('host.transfer', {
      ...(await s.host.control()),
      payload: { targetParticipantId: s.c.participantId },
    }),
  ).toMatchObject({ data: { status: 'completed' } });
  release();
  await uploading;
  uploadBarrier = undefined;
  expect(
    await s.a.send('meeting.chat.send', {
      ...staleHost.stamp,
      clientMessageId: randomUUID(),
      text: '',
      imageId: staleHost.fileId,
      destination: toHost,
      boardCapture,
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  expect((await get(s.c, second.fileId)).status).toBe(404);
  const staleScope = await stage(everyone);
  expect(
    await s.a.send('discussion.leave', { ...(await s.a.control()), payload: { groupId } }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect(
    await s.a.send('meeting.chat.send', {
      ...staleScope.stamp,
      clientMessageId: randomUUID(),
      text: '',
      imageId: staleScope.fileId,
      destination: everyone,
      boardCapture,
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(
    await s.a.send('meeting.chat.send', {
      ...(await context(s.a)),
      clientMessageId: randomUUID(),
      text: '',
      imageId: staleScope.fileId,
      destination: everyone,
      boardCapture,
    }),
  ).toHaveProperty('error');
  expect((await stagedFrame.get(s.b)).status).toBe(200);
  expect(
    await s.c.send('discussion.close', { ...(await s.c.control()), payload: { groupId } }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await stagedFrame.get(s.b)).status).not.toBe(200);
  expect((await get(s.host, second.fileId)).status).toBe(200);
  expect(
    await database.connection
      .db!.collection('messages')
      .countDocuments({ 'image.fileId': first.fileId }),
  ).toBe(1);
}, 60_000);

it('keeps the staged capture identity authoritative when a send omits or replaces it after resume', async () => {
  const store = await createFrameFixtureStorage();
  registerDisposer(store.dispose);
  const s = await fixture(store.options, undefined, {
    scratchRoot: store.options.budget.scratchRoot,
    storage: store.storage,
  });
  const groupId = await group(s.a, [s.a, s.b]);
  const source = await s.share(s.host);
  const frame = await stageActivityFrame(s, s.a, source);
  await frame.post('/commit', frame.commit).expect(200);
  const snapshot = await s.snapshot(s.a, source);
  const boardCapture = { board: snapshot.context, frameId: snapshot.frame!.frameId };
  const { requestId: _requestId, ...stamp } = await s.a.stamp();
  void _requestId;
  const fileContext = {
    ...stamp,
    socketId: s.a.socket.id,
    scope: { type: 'GROUP', groupId },
    destination: { type: 'EVERYONE' },
  };
  const image = await sharp({
    create: { width: 16, height: 9, channels: 3, background: '#ff4655' },
  })
    .png()
    .toBuffer();
  const time = Date.now().toString(16).padStart(12, '0');
  const uploadId = `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
  const upload = (id: string, capture?: typeof boardCapture) =>
    s.f.http
      .put(`/api/v1/channels/${s.f.channel.id}/uploads/${id}`)
      .set('Origin', origin)
      .set('Cookie', s.a.account.cookie)
      .set('X-CSRF-Token', s.a.account.data.csrfToken)
      .set(
        'X-Meeting-Chat-Context',
        JSON.stringify({ ...fileContext, ...(capture && { boardCapture: capture }) }),
      )
      .set('X-Upload-Bytes', String(image.length))
      .set('X-Upload-Sha256', createHash('sha256').update(image).digest('hex'))
      .attach('file', image, { filename: 'capture.png', contentType: 'image/png' })
      .expect(200);
  const uploaded = await upload(uploadId, boardCapture);
  const fileId = uploaded.body.data.fileId as string;
  const files = database.connection.db!.collection('files');
  expect((await files.findOne({ uploadId }))?.scope.meetingCapture).toEqual(boardCapture);
  const send = (capture?: NonNullable<MeetingChatSendInput['boardCapture']>, imageId = fileId) =>
    s.a.send('meeting.chat.send', {
      ...stamp,
      requestId: randomUUID(),
      scope: { type: 'GROUP', groupId },
      clientMessageId: randomUUID(),
      text: '',
      imageId,
      destination: { type: 'EVERYONE' },
      ...(capture && { boardCapture: capture }),
    });
  expect(await send()).toMatchObject({ error: { code: 'CONFLICT' } });
  const ordinaryId = uploadId.slice(0, 15) + randomUUID().slice(15);
  const ordinary = await upload(ordinaryId);
  const ordinaryFileId = ordinary.body.data.fileId as string;
  expect((await files.findOne({ uploadId: ordinaryId }))?.scope).not.toHaveProperty(
    'meetingCapture',
  );
  expect(await send(boardCapture, ordinaryFileId)).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(await send(undefined, ordinaryFileId)).toMatchObject({
    data: { message: { image: { fileId: ordinaryFileId } } },
  });
  // Upload/status retry cannot remove the durable capture condition either.
  await s.f.http
    .get(`/api/v1/channels/${s.f.channel.id}/uploads/${uploadId}`)
    .set('Cookie', s.a.account.cookie)
    .set('X-Meeting-Chat-Context', JSON.stringify(fileContext))
    .expect(404);
  await frame
    .post('/resume', {
      ...frame.request,
      ...(await s.a.stamp()),
      frameId: boardCapture.frameId,
      baseVersion: snapshot.version,
    })
    .expect(200);
  const live = await s.snapshot(s.a, source);
  expect(live.frame).toBeNull();
  const currentStamp = await s.a.stamp();
  expect(currentStamp.expectedPolicyRevision).toBe(stamp.expectedPolicyRevision);
  expect(currentStamp.audienceEpoch).toBe(stamp.audienceEpoch);
  // This new identity passes runtime validation, but does not own the staged receipt.
  expect(await send({ board: live.context, frameId: null })).toMatchObject({
    error: { code: 'CONFLICT' },
  });
  expect(await send()).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(await send(boardCapture)).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(await files.findOne({ uploadId })).toMatchObject({
    state: 'STAGED',
    binding: null,
    scope: { meetingCapture: boardCapture },
  });
  expect(
    await database.connection.db!.collection('messages').countDocuments({ 'image.fileId': fileId }),
  ).toBe(0);
}, 60_000);

async function frameFixture(now?: () => number) {
  const storage = await createFrameFixtureStorage();
  registerDisposer(storage.dispose);
  const f = await fixture(storage.options, now);
  return { f, ...storage };
}

// source-s2-m5-05: use the mounted M4 start and M2 FRAME API, not direct board grants.
async function startActivities(s: Awaited<ReturnType<typeof fixture>>) {
  const { expectedPolicyRevision: _revision, ...read } = await s.host.control();
  void _revision;
  const previous = data(
    activityDraftAckSchema.parse(
      await s.host.send('activity.draft.get', {
        ...read,
        payload: {},
      }),
    ),
  ).result.draft;
  const draft = data(
    activityDraftAckSchema.parse(
      await s.host.send('activity.draft.save', {
        ...(await s.host.control()),
        payload: {
          draftId: previous?.draftId ?? null,
          expectedDraftRevision: previous?.draftRevision ?? null,
          durationMinutes: 1,
          assignment: {
            mode: 'MANUAL',
            groups: [
              { name: 'A', participantIds: [s.a.participantId, s.b.participantId] },
              { name: 'B', participantIds: [s.c.participantId, s.d.participantId] },
            ],
          },
        },
      }),
    ),
  ).result.draft!;
  const started = data(
    activityLifecycleAckSchema.parse(
      await s.host.send('activity.start', {
        ...(await s.host.control()),
        payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
      }),
    ),
  );
  expect(started.status).toBe('completed');
  return started.result.round;
}

async function stageActivityFrame(
  s: Awaited<ReturnType<typeof fixture>>,
  actor: Awaited<ReturnType<typeof fixture>>['a'],
  source: MainBoardSource,
) {
  const initial = await s.snapshot(actor, source);
  const begun = data(
    boardIntentAckSchema.parse(
      await actor.send('board.freeze.command', {
        ...(await actor.stamp()),
        kind: 'BEGIN',
        payload: { board: initial.context, baseVersion: initial.version },
      }),
    ),
  );
  if (begun.kind !== 'BEGIN') throw new Error('Intent required');
  const request = {
    ...(await actor.stamp()),
    socketId: actor.socket.id!,
    payload: { board: initial.context },
  };
  const api = '/api/v1/live-sessions/board/frames';
  const post = (route: string, body: object) =>
    s.f.http
      .post(api + route)
      .set('Origin', origin)
      .set('Cookie', actor.account.cookie)
      .set('X-CSRF-Token', actor.account.data.csrfToken)
      .send(body);
  const prepared = await post('/prepare', { ...request, intent: begun.intent }).expect(200);
  const fileId = prepared.body.data.fileId as string;
  const png = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#234567' } })
    .png()
    .toBuffer();
  await s.f.http
    .put(`${api}/${fileId}`)
    .set('Origin', origin)
    .set('Cookie', actor.account.cookie)
    .set('X-CSRF-Token', actor.account.data.csrfToken)
    .set('X-Board-Context', JSON.stringify(request))
    .set('X-Upload-Bytes', String(png.length))
    .set('X-Upload-Sha256', createHash('sha256').update(png).digest('hex'))
    .attach('file', png, { filename: 'frame.png', contentType: 'image/png' })
    .expect(200);
  const commit = {
    ...request,
    fileId,
    intentId: begun.intent.intentId,
    baseVersion: initial.version + 1,
  };
  const get = async (viewer: typeof actor) =>
    s.f.http
      .get(`${api}/${fileId}/content`)
      .set('Cookie', viewer.account.cookie)
      .set(
        'X-Board-Context',
        JSON.stringify({ ...request, ...(await viewer.stamp()), socketId: viewer.socket.id! }),
      );
  return { request, fileId, commit, post, get };
}

it('isolates simultaneous ACTIVITY frames, host help, self-return/rejoin and source-free resume through real APIs', async () => {
  const { f: s } = await frameFixture();
  const round = await startActivities(s);
  const sourceA = await s.share(s.a),
    sourceB = await s.share(s.c);
  const [a, b] = await Promise.all([
    stageActivityFrame(s, s.a, sourceA),
    stageActivityFrame(s, s.c, sourceB),
  ]);
  const [frozenA, frozenB] = await Promise.all([
    a.post('/commit', a.commit).expect(200),
    b.post('/commit', b.commit).expect(200),
  ]);
  expect(frozenA.body.data.frame.frameId).not.toBe(frozenB.body.data.frame.frameId);
  expect((await s.snapshot(s.b, sourceA)).frame?.fileId).toBe(a.fileId);
  expect((await s.snapshot(s.d, sourceB)).frame?.fileId).toBe(b.fileId);
  const outsider: unknown[] = [];
  s.c.socket.on('board.main.changed', (packet) => outsider.push(packet));
  const snap = await s.snapshot(s.b, sourceA);
  expect(
    await s.b.send('board.main.command', {
      ...(await s.b.stamp()),
      kind: 'COMMIT',
      payload: { board: snap.context, baseVersion: snap.version, stroke: brush },
    }),
  ).toMatchObject({ data: { event: { stroke: { frameId: snap.frame!.frameId } } } });
  expect((await s.snapshot(s.d, sourceB)).strokes).toEqual([]);
  expect(outsider).toEqual([]);
  expect((await a.get(s.b)).status).toBe(200);
  expect((await a.get(s.c)).status).toBe(409);
  expect((await a.get(s.host)).status).toBe(403);
  expect(
    await s.c.send('board.freeze.command', {
      ...(await s.c.stamp()),
      kind: 'BEGIN',
      payload: { board: a.request.payload.board, baseVersion: 2 },
    }),
  ).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(
    (await a.post('/commit', { ...a.commit, ...(await s.c.stamp()), socketId: s.c.socket.id! }))
      .status,
  ).toBe(403);
  for (const [frame, actor] of [
    [a, s.a],
    [b, s.c],
  ] as const) {
    const scope = (await actor.context()).scope;
    if (scope.type !== 'GROUP') throw new Error('Group expected');
    expect(
      await s.host.send('host.help.enter', {
        ...(await s.host.control()),
        payload: { groupId: scope.groupId },
      }),
    ).toMatchObject({ data: { status: 'completed' } });
    expect((await frame.get(s.host)).status).toBe(200);
    if (frame === b) expect((await a.get(s.host)).status).toBe(409);
  }
  await s.host.send('host.help.leave', { ...(await s.host.control()), payload: {} });
  expect((await b.get(s.host)).status).toBe(403);
  const scopeA = (await s.a.context()).scope;
  if (scopeA.type !== 'GROUP') throw new Error('Group expected');
  expect(
    await s.a.send('activity.leave', {
      ...(await s.a.control()),
      payload: { roundId: round.roundId, groupId: scopeA.groupId },
    }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await a.get(s.a)).status).toBe(403);
  const retained = await s.snapshot(s.b, sourceA);
  expect(retained.frame?.fileId).toBe(a.fileId);
  expect(
    await s.a.send('activity.join', {
      ...(await s.a.control()),
      payload: { roundId: round.roundId, groupId: scopeA.groupId },
    }),
  ).toMatchObject({ data: { status: 'completed' } });
  expect((await a.get(s.a)).status).toBe(200);
  // Leaving the source owner closed A's SCREEN, but must preserve its FROZEN context.
  const resume = {
    ...a.request,
    ...(await s.b.stamp()),
    socketId: s.b.socket.id!,
    frameId: retained.frame!.frameId,
    baseVersion: retained.version,
  };
  await s.f.http
    .post('/api/v1/live-sessions/board/frames/resume')
    .set('Origin', origin)
    .set('Cookie', s.b.account.cookie)
    .set('X-CSRF-Token', s.b.account.data.csrfToken)
    .send(resume)
    .expect(200);
  expect(
    await s.b.send('board.main.command', {
      ...(await s.b.stamp()),
      kind: 'SNAPSHOT',
      payload: {
        scope: scopeA.type === 'GROUP' ? { type: 'GROUP', groupId: scopeA.groupId } : scopeA,
        source: sourceA,
      },
    }),
  ).toMatchObject({ error: { code: 'SOURCE_CHANGED' } });
  expect((await s.snapshot(s.d, sourceB)).frame?.fileId).toBe(b.fileId);
}, 60_000);

it('expires ACTIVITY through M4, rejects a staged commit and keeps replacement-round frames through old cleanup', async () => {
  let time = Date.now();
  const { f: s } = await frameFixture(() => time);
  const round = await startActivities(s);
  const source = await s.share(s.a);
  const staged = await stageActivityFrame(s, s.a, source);
  const otherSource = await s.share(s.c);
  const published = await stageActivityFrame(s, s.c, otherSource);
  await published.post('/commit', published.commit).expect(200);
  const oldScope = (await s.a.context()).scope;
  let returned = false;
  s.host.socket.on('session.changed', (event: { projection?: { phase?: string } }) => {
    if (event.projection?.phase === 'GUIDANCE') returned = true;
  });
  time = Date.parse(round.deadline);
  await s.f.registry.sweepExpired();
  expect((await staged.post('/commit', staged.commit)).status).toBe(409);
  await vi.waitFor(() => expect(returned).toBe(true), { timeout: 6000 });
  expect((await published.get(s.d)).status).toBe(403);
  expect((await s.a.context()).scope).toEqual({ type: 'MAIN' });
  expect(
    await s.a.send('activity.join', {
      ...(await s.a.control()),
      payload: {
        roundId: round.roundId,
        groupId: oldScope.type === 'GROUP' ? oldScope.groupId : randomUUID(),
      },
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  const replacement = await startActivities(s);
  expect(replacement.roundId).not.toBe(round.roundId);
  const freshSource = await s.share(s.a);
  const fresh = await stageActivityFrame(s, s.a, freshSource);
  await fresh.post('/commit', fresh.commit).expect(200);
  await s.f.registry.sweepExpired();
  await s.f.frames!.sweep();
  expect((await s.snapshot(s.a, freshSource)).frame?.fileId).toBe(fresh.fileId);
  expect((await fresh.get(s.b)).status).toBe(200);
  expect((await s.f.frames!.row(staged.fileId)).state).toBe('DELETE_PENDING');
}, 60_000);

it('rejects non-PNG and oversize dimensions before a FRAME object can be published', async () => {
  const {
    f: { f, host, a, b, share, snapshot },
    objects,
  } = await frameFixture();
  await group(a, [a, b]);
  const source = await share(host);
  for (const invalid of ['jpeg', 'wide'] as const) {
    const before = await snapshot(a, source);
    const begun = data(
      boardIntentAckSchema.parse(
        await a.send('board.freeze.command', {
          ...(await a.stamp()),
          kind: 'BEGIN',
          payload: { board: before.context, baseVersion: before.version },
        }),
      ),
    );
    if (begun.kind !== 'BEGIN') throw new Error('Intent required');
    const request = {
      ...(await a.stamp()),
      socketId: a.socket.id!,
      payload: { board: before.context },
    };
    const api = '/api/v1/live-sessions/board/frames';
    const prepared = await f.http
      .post(api + '/prepare')
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .send({ ...request, intent: begun.intent })
      .expect(200);
    const image = sharp({
      create: {
        width: invalid === 'wide' ? 2048 : 16,
        height: 9,
        channels: 3,
        background: '#000000',
      },
    });
    const bytes = await (invalid === 'jpeg' ? image.jpeg() : image.png()).toBuffer();
    await f.http
      .put(`${api}/${prepared.body.data.fileId}`)
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .set('X-Board-Context', JSON.stringify(request))
      .set('X-Upload-Bytes', String(bytes.length))
      .set('X-Upload-Sha256', createHash('sha256').update(bytes).digest('hex'))
      .attach('file', bytes, { filename: 'frame.png', contentType: 'image/png' })
      .expect(415);
    expect((await snapshot(a, source)).frame).toBeNull();
    expect(objects.size).toBe(0);
    await a.send('board.freeze.command', {
      ...(await a.stamp()),
      kind: 'CANCEL',
      payload: { board: before.context, intentId: begun.intent.intentId },
    });
  }
}, 60_000);

it.each(['DISCUSSION', 'ACTIVITY'] as const)(
  'cold-invalidates a durable %s FRAME allocation before reopening admission and keeps an unrelated canary',
  async (mode) => {
    const { f: scenario } = await frameFixture();
    const { f, host, a, b, share, snapshot } = scenario;
    if (mode === 'ACTIVITY') await startActivities(scenario);
    else await group(a, [a, b]);
    const source = await share(mode === 'ACTIVITY' ? a : host);
    const initial = await snapshot(a, source);
    const begun = data(
      boardIntentAckSchema.parse(
        await a.send('board.freeze.command', {
          ...(await a.stamp()),
          kind: 'BEGIN',
          payload: { board: initial.context, baseVersion: initial.version },
        }),
      ),
    );
    if (begun.kind !== 'BEGIN') throw new Error('Intent required');
    const request = {
      ...(await a.stamp()),
      socketId: a.socket.id!,
      payload: { board: initial.context },
    };
    const api = '/api/v1/live-sessions/board/frames';
    const prepared = await f.http
      .post(api + '/prepare')
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .send({ ...request, intent: begun.intent })
      .expect(200);
    const fileId = prepared.body.data.fileId as string;
    const png = await sharp({
      create: { width: 16, height: 9, channels: 3, background: '#123456' },
    })
      .png()
      .toBuffer();
    await f.http
      .put(`${api}/${fileId}`)
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .set('X-Board-Context', JSON.stringify(request))
      .set('X-Upload-Bytes', String(png.length))
      .set('X-Upload-Sha256', createHash('sha256').update(png).digest('hex'))
      .attach('file', png, { filename: 'frame.png', contentType: 'image/png' })
      .expect(200);
    const beforeCrash = await snapshot(a, source);
    await f.http
      .post(api + '/commit')
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .send({
        ...request,
        fileId,
        intentId: begun.intent.intentId,
        baseVersion: beforeCrash.version,
      })
      .expect(200);
    const allocated = await f.frames!.row(fileId);
    const files = database.connection.db!.collection('files');
    const canary = await files.insertOne({ purpose: 'ATTACHMENT', canary: randomUUID() });
    // Simulates loss of admission/RAM. This is a provider/bootstrap integration,
    // not an OS process kill or an R2 crash-recovery acceptance claim.
    f.setRuntimeReady(false);
    const bootstrap = createSessionBootstrap(database, {
      isOffline: () => true,
      prepareStaleSession: createStaleSessionArtifactReconciler(database),
    });
    expect(bootstrap.isReady()).toBe(false);
    await bootstrap.run();
    expect(bootstrap.isReady()).toBe(true);
    expect(await files.findOne({ _id: allocated._id })).toMatchObject({
      purpose: 'FRAME',
      state: 'DELETE_PENDING',
    });
    expect(await f.frames!.port.bind(allocated.boardFrame.bind!)).toMatchObject({
      status: 'rejected',
    });
    await f.http
      .get(`${api}/${fileId}/content`)
      .set('Cookie', a.account.cookie)
      .set('X-Board-Context', JSON.stringify(request))
      .expect(503);
    // The production maintenance sweep may already own the bounded cleanup pass.
    // Observe its completed deletion rather than treating a coalesced call as an ACK.
    await vi.waitFor(
      async () => {
        await f.frames!.sweep();
        expect(await files.findOne({ _id: allocated._id })).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(await files.findOne({ _id: canary.insertedId })).toBeTruthy();
  },
  60_000,
);

it('freezes a 1728×1080 PNG through the mounted FRAME API, shares it after owner leave and resumes without a source', async () => {
  const {
    f: { f, host, a, b, c, d, share, snapshot },
    objects,
  } = await frameFixture();
  const groupA = await group(a, [a, b]);
  await group(c, [c, d]);
  const source = await share(host);
  const initial = await snapshot(a, source);
  const intent = data(
    boardIntentAckSchema.parse(
      await a.send('board.freeze.command', {
        ...(await a.stamp()),
        kind: 'BEGIN',
        payload: { board: initial.context, baseVersion: initial.version },
      }),
    ),
  );
  if (intent.kind !== 'BEGIN') throw new Error('Intent required');
  const current = await snapshot(a, source);
  const request = {
    ...(await a.stamp()),
    socketId: a.socket.id!,
    payload: { board: initial.context },
  };
  const api = '/api/v1/live-sessions/board/frames';
  const prepare = await f.http
    .post(api + '/prepare')
    .set('Origin', origin)
    .set('Cookie', a.account.cookie)
    .set('X-CSRF-Token', a.account.data.csrfToken)
    .send({ ...request, intent: intent.intent })
    .expect(200);
  const fileId = prepare.body.data.fileId as string;
  const dimensions = { width: 1728, height: 1080 };
  const bytes = await sharp({
    create: { ...dimensions, channels: 3, background: '#234567' },
  })
    .png()
    .toBuffer();
  await f.http
    .put(`${api}/${fileId}`)
    .set('Origin', origin)
    .set('Cookie', a.account.cookie)
    .set('X-CSRF-Token', a.account.data.csrfToken)
    .set('X-Board-Context', JSON.stringify(request))
    .set('X-Upload-Bytes', String(bytes.length))
    .set('X-Upload-Sha256', createHash('sha256').update(bytes).digest('hex'))
    .attach('file', bytes, { filename: 'frame.png', contentType: 'image/png' })
    .expect(200);
  const commit = {
    ...request,
    requestId: randomUUID(),
    fileId,
    intentId: intent.intent.intentId,
    baseVersion: current.version,
  };
  const post = () =>
    f.http
      .post(api + '/commit')
      .set('Origin', origin)
      .set('Cookie', a.account.cookie)
      .set('X-CSRF-Token', a.account.data.csrfToken)
      .send(commit);
  const bind = f.frames!.port.bind;
  let loseBindAck = true;
  f.frames!.port.bind = async (command) => {
    const ack = await bind(command);
    if (loseBindAck && ack.status === 'completed') {
      loseBindAck = false;
      return { status: 'pending', command };
    }
    return ack;
  };
  await post().expect(503);
  expect((await snapshot(a, source)).frame).toBeNull();
  const frozen = await post().expect(200);
  expect(frozen.body.data).toMatchObject({
    kind: 'FRAME',
    frame: { fileId, ...dimensions },
  });
  expect((await post().expect(200)).body.data).toEqual(frozen.body.data);
  const shared = await snapshot(b, source);
  expect(shared.frame?.frameId).toBe(frozen.body.data.frame.frameId);
  expect((await snapshot(c, source)).frame).toBeNull();
  expect((await snapshot(host, source)).frame).toBeUndefined();
  const bRequest = {
    ...(await b.stamp()),
    socketId: b.socket.id!,
    payload: { board: shared.context },
  };
  await f.http
    .get(`${api}/${fileId}/content`)
    .set('Cookie', b.account.cookie)
    .set('X-Board-Context', JSON.stringify(bRequest))
    .expect(200)
    .expect('Cache-Control', 'no-store, private');
  await f.http
    .get(`${api}/${fileId}/content`)
    .set('Cookie', c.account.cookie)
    .set(
      'X-Board-Context',
      JSON.stringify({ ...bRequest, ...(await c.stamp()), socketId: c.socket.id! }),
    )
    .expect(409);
  const ink = await b.send('board.main.command', {
    ...(await b.stamp()),
    kind: 'COMMIT',
    payload: { board: shared.context, baseVersion: shared.version, stroke: brush },
  });
  expect(ink).toMatchObject({ data: { event: { stroke: { frameId: shared.frame!.frameId } } } });
  await a.send('discussion.leave', { ...(await a.control()), payload: { groupId: groupA } });
  expect((await snapshot(b, source)).frame?.fileId).toBe(fileId);
  await f.http
    .get(`${api}/${fileId}/content`)
    .set('Cookie', a.account.cookie)
    .set('X-Board-Context', JSON.stringify(request))
    .expect(403);
  // End the borrowed live transport. FRAME context must survive this callback.
  f.native[0]!.close();
  const retained = await snapshot(b, source);
  expect(retained.frame?.fileId).toBe(fileId);
  const resume = {
    ...bRequest,
    ...(await b.stamp()),
    requestId: randomUUID(),
    frameId: retained.frame!.frameId,
    baseVersion: retained.version,
  };
  const resumePost = () =>
    f.http
      .post(api + '/resume')
      .set('Origin', origin)
      .set('Cookie', b.account.cookie)
      .set('X-CSRF-Token', b.account.data.csrfToken)
      .send(resume);
  const release = f.frames!.port.release;
  let loseReleaseAck = true;
  f.frames!.port.release = async (command) => {
    const ack = await release(command);
    if (loseReleaseAck && ack.status === 'completed') {
      loseReleaseAck = false;
      return { status: 'pending', command };
    }
    return ack;
  };
  await resumePost().expect(503);
  await resumePost().expect(200);
  await resumePost().expect(200);
  await f.http
    .get(`${api}/${fileId}/content`)
    .set('Cookie', b.account.cookie)
    .set('X-Board-Context', JSON.stringify(bRequest))
    .expect(409);
  await f.frames!.sweep();
  expect(objects.size).toBe(0);
  const row = await database.connection
    .db!.collection('files')
    .findOne({ 'boardFrame.allocation.intentId': intent.intent.intentId });
  expect(row).toMatchObject({ state: 'DELETE_PENDING', objectState: 'NONE', reservedBytes: 0 });
}, 60_000);
