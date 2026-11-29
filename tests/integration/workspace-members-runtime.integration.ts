import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  Membership,
  Channel,
  Conversation,
  origin,
  mediaTransportCreateAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import {
  memberOperationResponseSchema,
  textConversationSubscribeAckSchema,
} from '../../packages/contracts/src/index.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
it('HTTP kick fences real TEXT subscription and native MAIN resources, preserves peer and independent Workspace', async () => {
  const f = await setup({ productionRuntime: true, text: true, members: true });
  const peer = await f.signUp('Thành viên bị loại');
  const membership = await f.member(peer);
  const hostSocket = await f.connect(f.host);
  const peerSocket = await f.connect(peer);
  await f.join(f.host, hostSocket);
  const joined = await f.join(peer, peerSocket);
  const transport = mediaTransportCreateAckSchema.parse(
    await peerSocket.timeout(5000).emitWithAck('media.transport.create', {
      requestId: randomUUID(),
      sessionId: joined.ticket.sessionId,
      epoch: joined.ticket.epoch,
      callGeneration: joined.result.callGeneration,
      expectedPolicyRevision: 2,
      payload: { direction: 'SEND' },
    }),
  );
  if ('error' in transport) throw new Error(transport.error.code);
  expect(f.native.length).toBeGreaterThan(0);
  expect(f.native.at(-1)!.closed).toBe(false);
  const channel = await Channel.create({
    workspaceId: f.target.workspaceId,
    name: 'TEXT',
    type: 'TEXT',
    accessMode: 'WORKSPACE',
  });
  await Conversation.create({
    workspaceId: f.target.workspaceId,
    kind: 'CHANNEL',
    scope: { channelId: channel.id },
  });
  const subscribed = textConversationSubscribeAckSchema.parse(
    await peerSocket.timeout(5000).emitWithAck('conversation.subscribe', {
      requestId: randomUUID(),
      payload: { channelId: channel.id, rootMessageId: null },
    }),
  );
  expect(subscribed).not.toHaveProperty('error');
  const list = await f.http
    .get(`/api/v1/workspaces/${f.target.workspaceId}/members`)
    .set('Cookie', peer.cookie)
    .expect(200);
  expect(list.body.data.items).toHaveLength(2);
  const input = {
    operationId: randomUUID(),
    expectedMembershipId: membership.id,
    expectedIncarnation: 1,
    expectedRevision: 0,
  };
  await f.http
    .delete(`/api/v1/workspaces/${f.target.workspaceId}/members/${peer.auth.userId}`)
    .set('Cookie', f.host.cookie)
    .send(input)
    .expect(403);
  const invalidated = new Promise((resolve) =>
    peerSocket.once('conversation.invalidated', resolve),
  );
  const removed = await f.http
    .delete(`/api/v1/workspaces/${f.target.workspaceId}/members/${peer.auth.userId}`)
    .set('Cookie', f.host.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send(input)
    .expect(200);
  expect(memberOperationResponseSchema.parse(removed.body).data).toMatchObject({
    status: 'completed',
    permissionRevoked: true,
    pendingInvalidated: true,
  });
  await expect(invalidated).resolves.toMatchObject({ reason: 'ACCESS_REVOKED' });
  expect(f.registry.stats().ownerships).toBe(1);
  expect((await Membership.findById(membership.id))!.status).toBe('REMOVED');
  await f.http
    .get(`/api/v1/workspaces/${f.target.workspaceId}/members`)
    .set('Cookie', peer.cookie)
    .expect(404);
  await f.http.get('/api/v1/auth/me').set('Cookie', peer.cookie).expect(200);
  await expect(
    f.registry.issue(peer.auth, f.target, { requestId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.native.at(-1)!.closed).toBe(true);
  expect(f.errors).toEqual([]);
});

it('promote/demote does not close content resources or change call host; kicking that host is access revoke, not voluntary end', async () => {
  const f = await setup({ productionRuntime: true, text: true, members: true });
  const peer = await f.signUp('Host thử là thành viên Workspace');
  const membership = await f.member(peer);
  const peerSocket = await f.connect(peer);
  const joined = await f.join(peer, peerSocket);
  await f.join(f.host, await f.connect(f.host));
  const packet = {
    requestId: randomUUID(),
    sessionId: joined.ticket.sessionId,
    epoch: joined.ticket.epoch,
    callGeneration: joined.result.callGeneration,
    expectedPolicyRevision: 2,
    payload: { direction: 'SEND' },
  };
  const transport = mediaTransportCreateAckSchema.parse(
    await peerSocket.timeout(5000).emitWithAck('media.transport.create', packet),
  );
  if ('error' in transport) throw new Error(transport.error.code);
  for (const [revision, role] of [
    [0, 'ADMIN'],
    [1, 'MEMBER'],
  ] as const) {
    await f.http
      .patch(`/api/v1/workspaces/${f.target.workspaceId}/members/${peer.auth.userId}`)
      .set('Cookie', f.host.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send({
        operationId: randomUUID(),
        expectedMembershipId: membership.id,
        expectedIncarnation: 1,
        expectedRevision: revision,
        role,
      })
      .expect(200);
    expect(f.native.at(-1)!.closed).toBe(false);
    expect(f.registry.stats().ownerships).toBe(2);
  }
  // A fresh media command must still authorize with the updated membership stamp.
  const receive = mediaTransportCreateAckSchema.parse(
    await peerSocket.timeout(5000).emitWithAck('media.transport.create', {
      ...packet,
      requestId: randomUUID(),
      payload: { direction: 'RECV' },
    }),
  );
  if ('error' in receive) throw new Error(receive.error.code);
  await f.http
    .delete(`/api/v1/workspaces/${f.target.workspaceId}/members/${peer.auth.userId}`)
    .set('Cookie', f.host.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', f.host.data.csrfToken)
    .send({
      operationId: randomUUID(),
      expectedMembershipId: membership.id,
      expectedIncarnation: 1,
      expectedRevision: 2,
    })
    .expect(200);
  expect(f.registry.stats().ownerships).toBe(1);
});
