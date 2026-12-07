import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import {
  mainBoardAckSchema,
  mainBoardSourceSchema,
  mainBoardDeliverySchema,
  mediaProducerCreateAckSchema,
  mediaTransportCreateAckSchema,
  screenAcquireAckSchema,
  screenReleaseAckSchema,
  hostTransferAckSchema,
} from '@colearnia/contracts';
import type { MainBoardAck, MainBoardCommand } from '@colearnia/contracts';
import {
  closeDatabase,
  disposeFixtures,
  initializeDatabase,
  setup,
} from './main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

function data<T extends { requestId: string; data: unknown } | { error: { code: string } }>(
  ack: T,
) {
  if ('error' in ack) throw new Error(ack.error.code);
  return ack.data as Extract<T, { data: unknown }>['data'];
}

it('mounts MAIN board authority, shares committed strokes and fences stale ownership', async () => {
  const f = await setup({ productionRuntime: true });
  const peer = await f.signUp();
  await f.member(peer);
  async function enter(account: typeof f.host) {
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    const { ticket, result } = await f.join(account, socket);
    const identity = {
      sessionId: ticket.sessionId,
      epoch: ticket.epoch,
      callGeneration: result.callGeneration,
    };
    const stamp = () =>
      f.registry.withContext(socket.id!, identity, (resolved) => {
        if (!resolved.ok) throw new Error(resolved.errorCode);
        return {
          ...identity,
          requestId: randomUUID(),
          expectedPolicyRevision: resolved.context.policyRevision,
          audienceEpoch: resolved.context.audienceEpoch,
        };
      });
    const dispatch = (event: string, input: unknown) =>
      socket.timeout(5000).emitWithAck(event, input);
    const command = async (input: MainBoardCommand): Promise<MainBoardAck> =>
      mainBoardAckSchema.parse(await dispatch('board.main.command', input));
    return { socket, stamp, dispatch, command, participantId: result.participantId };
  }
  const host = await enter(f.host);
  const member = await enter(peer);
  const { audienceEpoch: _unused, ...mediaStamp } = await member.stamp();
  void _unused;
  const transport = data(
    mediaTransportCreateAckSchema.parse(
      await member.dispatch('media.transport.create', {
        ...mediaStamp,
        payload: { direction: 'SEND' },
      }),
    ),
  ).result;
  const { leaseId, leaseGeneration } = data(
    screenAcquireAckSchema.parse(
      await member.dispatch('screen.acquire', {
        ...mediaStamp,
        requestId: randomUUID(),
        payload: { scope: { type: 'MAIN' } },
      }),
    ),
  ).result;
  const publication = data(
    mediaProducerCreateAckSchema.parse(
      await member.dispatch('media.producer.create', {
        ...mediaStamp,
        requestId: randomUUID(),
        payload: {
          transportId: transport.transportId,
          sourceKind: 'SCREEN',
          lease: { leaseId, leaseGeneration },
          rtpParameters: {
            codecs: [{ mimeType: 'video/VP8', payloadType: 96, clockRate: 90000 }],
            encodings: [{ ssrc: 12345678 }],
          },
        },
      }),
    ),
  ).result.source;
  const { sourceId, sourceGeneration, sourceRevision, scope } = publication;
  const source = mainBoardSourceSchema.parse({ sourceId, sourceGeneration, sourceRevision, scope });
  async function snapshot(actor: typeof host) {
    const response = data(
      await actor.command({
        ...(await actor.stamp()),
        kind: 'SNAPSHOT',
        payload: { source },
      }),
    );
    if (response.kind !== 'SNAPSHOT') throw new Error('Expected a board snapshot');
    return response;
  }
  const { context } = await snapshot(host);
  expect((await snapshot(member)).context).toEqual(context);
  const brush = { color: '#ff4655', width: 0.008, points: [{ x: 0.2, y: 0.2 }] };
  const commit = {
    ...(await host.stamp()),
    kind: 'COMMIT',
    payload: { board: context, baseVersion: 0, stroke: brush },
  } satisfies MainBoardCommand;
  expect(await member.command({ ...commit, ...(await member.stamp()) })).toMatchObject({
    error: { code: 'FORBIDDEN' },
  });
  const next = () =>
    new Promise<unknown>((resolve) => member.socket.once('board.main.changed', resolve));
  const preview = next();
  expect(
    await host.command({
      ...(await host.stamp()),
      kind: 'PREVIEW',
      payload: { board: context, ...brush },
    }),
  ).toMatchObject({ data: { kind: 'PREVIEW' } });
  expect(mainBoardDeliverySchema.parse(await preview).board).toMatchObject({ kind: 'PREVIEW' });
  const delivered = next();
  const first = await host.command(commit);
  expect(first).toMatchObject({ data: { kind: 'MUTATION', sequence: 1, duplicate: false } });
  expect(mainBoardDeliverySchema.parse(await delivered).board).toMatchObject({
    kind: 'COMMIT',
    sequence: 1,
    stroke: { authorId: host.participantId, points: brush.points },
  });
  expect(await host.command(commit)).toMatchObject({ data: { duplicate: true, sequence: 1 } });

  const staleClear = {
    ...(await host.stamp()),
    kind: 'CLEAR',
    payload: { board: context, baseVersion: 1 },
  } satisfies MainBoardCommand;
  const { audienceEpoch: _audience, ...transferStamp } = await host.stamp();
  void _audience;
  expect(
    hostTransferAckSchema.parse(
      await host.dispatch('host.transfer', {
        ...transferStamp,
        payload: { targetParticipantId: member.participantId },
      }),
    ),
  ).toMatchObject({ data: { status: 'completed' } });
  expect(await host.command(staleClear)).toMatchObject({ error: { code: 'CONFLICT' } });
  expect(
    await member.command({
      ...(await member.stamp()),
      kind: 'UNDO',
      payload: { board: context, baseVersion: 1 },
    }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  expect((await snapshot(member)).strokes).toHaveLength(1);
  expect(
    await member.command({
      ...(await member.stamp()),
      kind: 'CLEAR',
      payload: { board: context, baseVersion: 1 },
    }),
  ).toMatchObject({ data: { kind: 'MUTATION', sequence: 2 } });
  expect((await snapshot(host)).strokes).toEqual([]);

  expect(
    screenReleaseAckSchema.parse(
      await member.dispatch('screen.release', {
        ...mediaStamp,
        requestId: randomUUID(),
        payload: { leaseId, leaseGeneration },
      }),
    ),
  ).toMatchObject({ data: { status: 'completed' } });
  expect(
    await host.command({
      ...(await host.stamp()),
      kind: 'SNAPSHOT',
      payload: { source },
    }),
  ).toMatchObject({ error: { code: 'SOURCE_CHANGED' } });
});
