import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import {
  setup,
  initializeDatabase,
  closeDatabase,
  disposeFixtures,
  Channel,
  Conversation,
  Membership,
  origin,
  mediaTransportCreateAckSchema,
} from '../../apps/server/test/main-auth-media-harness.js';
import {
  privateAccessOperationResponseSchema,
  textConversationSubscribeAckSchema,
} from '../../packages/contracts/src/index.js';
beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);
it('real HTTP PRIVATE administration fences TEXT and closes native LIVE only in the revoked channel', async () => {
  const f = await setup({ productionRuntime: true, text: true, privateAccess: true });
  const peer = await f.signUp('PRIVATE peer');
  await f.member(peer);
  // Fixture-owned data only: configure the generated LIVE channel as PRIVATE.
  await Channel.collection.updateOne({ _id: f.channel._id }, { $set: { accessMode: 'PRIVATE' } });
  const text = await Channel.create({
    workspaceId: f.target.workspaceId,
    name: 'PRIVATE TEXT',
    type: 'TEXT',
    accessMode: 'PRIVATE',
  });
  await Conversation.create({
    workspaceId: f.target.workspaceId,
    kind: 'CHANNEL',
    scope: { channelId: text.id },
  });
  async function change(channelId: string, account: typeof peer, remove = false) {
    const member = await Membership.findOne({
      workspaceId: f.target.workspaceId,
      userId: account.auth.userId,
    }).lean();
    const channel = await Channel.findById(channelId).lean();
    const endpoint = `/api/v1/workspaces/${f.target.workspaceId}/channels/${channelId}/access-grants/${member!._id.toHexString()}`;
    const input = {
      operationId: randomUUID(),
      expectedIncarnation: member!.incarnation,
      expectedMembershipRevision: member!.revision,
      expectedChannelRevision: channel!.revision,
    };
    if (remove) await f.http.delete(endpoint).set('Cookie', f.host.cookie).send(input).expect(403);
    const response = await f.http[remove ? 'delete' : 'put'](endpoint)
      .set('Cookie', f.host.cookie)
      .set('Origin', origin)
      .set('X-CSRF-Token', f.host.data.csrfToken)
      .send(input)
      .expect(200);
    return privateAccessOperationResponseSchema.parse(response.body).data;
  }
  const list = await f.http
    .get(`/api/v1/workspaces/${f.target.workspaceId}/channels/${f.channel.id}/access-grants`)
    .set('Cookie', f.host.cookie)
    .expect(200);
  expect(list.body.data.items).toEqual([]);
  await expect(
    f.registry.issue(f.host.auth, f.target, { requestId: randomUUID() }),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await change(f.channel.id, f.host);
  await change(f.channel.id, peer);
  await change(text.id, peer);
  const hostSocket = await f.connect(f.host),
    peerSocket = await f.connect(peer);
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
  const native = f.native.at(-1)!;
  expect(native.closed).toBe(false);
  const sub = () => {
    expect(
      peerSocket.connected,
      'TEXT socket must remain connected when only LIVE access is removed',
    ).toBe(true);
    return peerSocket.timeout(5000).emitWithAck('conversation.subscribe', {
      requestId: randomUUID(),
      payload: { channelId: text.id, rootMessageId: null },
    });
  };
  expect(textConversationSubscribeAckSchema.parse(await sub())).not.toHaveProperty('error');
  expect(await change(f.channel.id, peer, true)).toMatchObject({
    status: 'completed',
    permissionRevoked: true,
    pendingInvalidated: true,
  });
  expect(native.closed).toBe(true);
  expect(f.registry.stats().ownerships).toBe(1);
  // The existing subscription survives; do not create duplicate subscriptions
  // whose simultaneous invalidation would deliberately trigger backpressure closure.
  expect(peerSocket.connected).toBe(true);
  const delivered = new Promise((resolve) => peerSocket.once('message.created', resolve));
  await f.http
    .post(`/api/v1/channels/${text.id}/messages`)
    .set('Cookie', peer.cookie)
    .set('Origin', origin)
    .set('X-CSRF-Token', peer.data.csrfToken)
    .send({ clientMessageId: randomUUID(), text: 'Still allowed in independent TEXT' })
    .expect(201);
  await expect(delivered).resolves.toBeDefined();
  const invalidated = new Promise((resolve) =>
    peerSocket.once('conversation.invalidated', resolve),
  );
  await change(text.id, peer, true);
  await expect(invalidated).resolves.toMatchObject({ reason: 'ACCESS_REVOKED' });
  expect(textConversationSubscribeAckSchema.parse(await sub())).toHaveProperty('error');
  await f.http.get('/api/v1/auth/me').set('Cookie', peer.cookie).expect(200);
  expect(
    (await Membership.findOne({ workspaceId: f.target.workspaceId, userId: peer.auth.userId }))!
      .status,
  ).toBe('ACTIVE');
  await change(text.id, peer);
  expect(textConversationSubscribeAckSchema.parse(await sub())).not.toHaveProperty('error');
  await f.privateAccess!.recover();
  expect(textConversationSubscribeAckSchema.parse(await sub())).not.toHaveProperty('error');
  expect(f.errors).toEqual([]);
});
