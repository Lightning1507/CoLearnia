import { createHash, randomUUID } from 'node:crypto';
import sharp from 'sharp';
import { createFrameFixtureStorage } from './board-frame-fixture.js';
import { createSessionBootstrap } from '../src/live/session-manager/session-bootstrap.js';
import { createStaleSessionArtifactReconciler } from '../src/files/stale-session-artifacts.js';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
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
import type { MainBoardSource } from '@colearnia/contracts';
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
async function fixture(boardFrames?: NonNullable<Parameters<typeof setup>[0]>['boardFrames']) {
  const f = await setup({
    productionRuntime: true,
    boardConfig: { liveStrokeTtlMs: 30_000, intentTtlMs: 5000 },
    ...(boardFrames && { boardFrames }),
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
async function frameFixture() {
  const storage = await createFrameFixtureStorage();
  registerDisposer(storage.dispose);
  const f = await fixture(storage.options);
  return { f, ...storage };
}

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

it('cold-invalidates a durable FRAME allocation before reopening admission and keeps an unrelated canary', async () => {
  const {
    f: { f, host, a, b, share, snapshot },
  } = await frameFixture();
  await group(a, [a, b]);
  const source = await share(host);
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
  const png = await sharp({ create: { width: 16, height: 9, channels: 3, background: '#123456' } })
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
    .send({ ...request, fileId, intentId: begun.intent.intentId, baseVersion: beforeCrash.version })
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
  await f.frames!.sweep();
  expect(await files.findOne({ _id: allocated._id })).toBeNull();
  expect(await files.findOne({ _id: canary.insertedId })).toBeTruthy();
}, 60_000);

it('freezes a real PNG through the mounted FRAME API, shares it after owner leave and resumes without a source', async () => {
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
  const bytes = await sharp({
    create: { width: 64, height: 36, channels: 3, background: '#234567' },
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
    frame: { fileId, width: 64, height: 36 },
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
