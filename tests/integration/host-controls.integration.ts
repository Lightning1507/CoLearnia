import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, afterEach, expect, it, vi } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  hostControlsAckSchema,
  mediaTransportCreateAckSchema,
  activityDraftAckSchema,
  activityLifecycleAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import { canReceiveMedia } from '../../apps/server/src/live/policy/session-policy.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('routes help/announcements through production sockets, revokes native scope and isolates the other group', async () => {
  let offset = 0;
  const f = await setup({ productionRuntime: true, now: () => Date.now() + offset });
  const hostSocket = await f.connect(f.host, { sessionProjectionVersion: 2 });
  const host = { socket: hostSocket, joined: await f.join(f.host, hostSocket) };
  const peers = [];
  for (let n = 0; n < 2; n++) {
    const account = await f.signUp();
    await f.member(account);
    const socket = await f.connect(account, { sessionProjectionVersion: 2 });
    peers.push({ socket, joined: await f.join(account, socket) });
  }
  const a = peers[0]!,
    b = peers[1]!;
  const identity = { sessionId: host.joined.ticket.sessionId, epoch: host.joined.ticket.epoch };
  const view = async (peer = host) =>
    f.registry.withContext(
      peer.socket.id!,
      {
        ...identity,
        callGeneration: peer.joined.result.callGeneration,
      },
      (resolved, _router, policy) => {
        if (!resolved.ok || !policy) throw new Error('Missing live context');
        return {
          revision: resolved.context.policyRevision,
          scope: resolved.context.scope,
          groups: [...policy.session.groups.values()],
          announcement: policy.session.announcement,
          receiveHost: canReceiveMedia(policy, host.joined.result.participantId, 'MIC'),
        };
      },
    );
  const command = async (peer = host) => ({
    ...identity,
    requestId: randomUUID(),
    callGeneration: peer.joined.result.callGeneration,
    expectedPolicyRevision: (await view(peer)).revision,
  });
  const send = (peer: typeof host, event: string, raw: unknown) =>
    peer.socket.timeout(5000).emitWithAck(event, raw);
  const saved = activityDraftAckSchema.parse(
    await send(host, 'activity.draft.save', {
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
  if ('error' in saved || !saved.data.result.draft) throw new Error('Draft failed');
  const draft = saved.data.result.draft;
  const started = activityLifecycleAckSchema.parse(
    await send(host, 'activity.start', {
      ...(await command()),
      payload: { draftId: draft.draftId, draftRevision: draft.draftRevision },
    }),
  );
  expect(started).toMatchObject({ data: { status: 'completed' } });
  const group = (await view(a)).scope;
  if (group.type !== 'GROUP') throw new Error('Missing activity membership');
  const aNotice = vi.fn(),
    bNotice = vi.fn();
  a.socket.on('host.help.changed', aNotice);
  b.socket.on('host.help.changed', bNotice);
  const transport = async () => {
    const ack = mediaTransportCreateAckSchema.parse(
      await send(host, 'media.transport.create', {
        ...(await command()),
        payload: { direction: 'SEND' },
      }),
    );
    if ('error' in ack) throw new Error(ack.error.code);
    return f.native.at(-1)!;
  };
  const mainTransport = await transport();
  const enter = hostControlsAckSchema.parse(
    await send(host, 'host.help.enter', {
      ...(await command()),
      payload: { groupId: group.groupId },
    }),
  );
  expect(enter).toMatchObject({ data: { status: 'completed' } });
  expect(mainTransport.closed).toBe(true);
  await vi.waitFor(() =>
    expect(aNotice).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'enter', groupId: group.groupId }),
    ),
  );
  expect(bNotice).not.toHaveBeenCalled();
  expect((await view(a)).receiveHost).toBe(true);
  expect((await view(b)).receiveHost).toBe(false);
  expect(
    await send(host, 'announcement.start', { ...(await command()), payload: {} }),
  ).toMatchObject({ error: { code: 'CONFLICT' } });
  const groupTransport = await transport();
  expect(await send(host, 'host.help.leave', { ...(await command()), payload: {} })).toMatchObject({
    data: { status: 'completed', result: { microphone: 'preserve' } },
  });
  expect(groupTransport.closed).toBe(true);
  expect((await view()).scope.type).toBe('MAIN');
  expect((await view(a)).receiveHost).toBe(false);
  await vi.waitFor(() =>
    expect(aNotice).toHaveBeenCalledWith(expect.objectContaining({ action: 'leave' })),
  );
  const announcement = hostControlsAckSchema.parse(
    await send(host, 'announcement.start', {
      ...(await command()),
      payload: {},
    }),
  );
  expect(announcement).toMatchObject({ data: { status: 'completed' } });
  offset += 30_001;
  await f.registry.sweepExpired();
  expect((await view()).announcement).toBeNull();
  expect(
    await send(host, 'host.help.enter', {
      ...(await command()),
      payload: { groupId: group.groupId },
    }),
  ).toMatchObject({ data: { status: 'completed' } });
  const expiringTransport = await transport();
  let ended = false;
  const phase = (event: { projection?: { phase: string } }) => {
    if (event.projection?.phase === 'GUIDANCE') ended = true;
  };
  host.socket.on('session.changed', phase);
  host.socket.on('host.changed', phase);
  try {
    offset += 30_001;
    await f.registry.sweepExpired();
    await vi.waitFor(() => expect(ended).toBe(true), { timeout: 6000 });
    expect(expiringTransport.closed).toBe(true);
    expect((await view()).scope.type).toBe('MAIN');
  } finally {
    host.socket.off('session.changed', phase);
    host.socket.off('host.changed', phase);
  }
  a.socket.off('host.help.changed', aNotice);
  b.socket.off('host.help.changed', bNotice);
});
