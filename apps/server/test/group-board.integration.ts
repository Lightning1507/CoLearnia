import { randomUUID } from 'node:crypto';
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
} from './main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
const brush = { color: '#ff4655', width: 0.008, points: [{ x: 0.2, y: 0.3 }] };
function data<T extends { data: unknown } | { error: { code: string } }>(ack: T) {
  if ('error' in ack) throw new Error(ack.error.code);
  return ack.data as Extract<T, { data: unknown }>['data'];
}
async function fixture() {
  const f = await setup({
    productionRuntime: true,
    boardConfig: { liveStrokeTtlMs: 30_000, intentTtlMs: 5000 },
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
    return { socket, participantId: joined.result.participantId, context, stamp, control, send };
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
