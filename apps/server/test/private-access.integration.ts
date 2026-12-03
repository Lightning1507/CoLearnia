import { randomBytes, randomUUID } from 'node:crypto';
import { mongo } from 'mongoose';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { authModels } from '../src/auth/models.js';
import { hashAuthToken } from '../src/auth/session-credentials.js';
import { workspaceModels } from '../src/workspaces/workspace-models.js';
import { channelModels, channelCollectionValidators } from '../src/workspaces/channel-models.js';
import { createWorkspaceAccessService } from '../src/workspaces/access-service.js';
import { createAccessRevocationCoordinator } from '../src/workspaces/access-revocation.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { createPrivateAccessService } from '../src/workspaces/private-access-service.js';
import { testReplicaUri } from './replica-uri.js';
const name = `colearnia_test_scrum103_${randomUUID().replaceAll('-', '')}`;
const db = createDatabase(testReplicaUri(name));
const { User, AuthSession } = authModels(db.connection);
const { Workspace, Membership } = workspaceModels(db.connection);
const { Channel, ChannelAccessGrant: Grant } = channelModels(db.connection);
let owns = false;
beforeAll(async () => {
  await db.connect();
  expect(db.connection.name).toBe(name);
  owns = true;
  for (const model of [User, AuthSession, Workspace, Membership, Channel, Grant]) {
    await model.createCollection();
    await model.createIndexes();
  }
  await db.connection.db!.command({
    collMod: 'channelAccessGrants',
    validator: channelCollectionValidators.channelAccessGrants,
    validationLevel: 'strict',
    validationAction: 'error',
  });
});
afterAll(async () => {
  try {
    if (owns && db.connection.name === name) await db.connection.dropDatabase();
  } finally {
    await db.close();
  }
});
async function user() {
  const u = await User.create({
    emailNormalized: randomUUID() + '@example.test',
    displayName: 'Thử PRIVATE',
    passwordHash: 'test-only-unusable',
  });
  const expiresAt = new Date(Date.now() + 180000);
  const session = await AuthSession.create({
    userId: u._id,
    tokenHash: hashAuthToken(randomBytes(32).toString('base64url')),
    expiresAt,
  });
  return { userId: u.id, authSessionId: session.id, expiresAt: expiresAt.toISOString() };
}
function runtime() {
  const coordinator = createOperationCoordinator();
  let mandatory = true,
    residual = false;
  const messaging = {
    fence: vi.fn(() => ({ throughResourceGeneration: 0 })),
    revoke: vi.fn(async ({ revocationId }: { revocationId: string }) =>
      mandatory
        ? { status: 'completed' as const, revocationId }
        : { status: 'blocked' as const, revocationId, retryRequired: true as const },
    ),
    release: vi.fn(() => true),
  };
  const live = {
    revoke: vi.fn(async (event: { operationId: string }) => ({
      operationId: event.operationId,
      permissionRevoked: mandatory,
      pendingInvalidated: mandatory,
      cleanupPending: !mandatory || residual,
    })),
  };
  const revocations = createAccessRevocationCoordinator({ coordinator, messaging, live });
  const access = createWorkspaceAccessService(
    db,
    coordinator,
    () => true,
    revocations.barrier,
    'test-only-cursor',
  );
  const service = createPrivateAccessService({
    database: db,
    coordinator,
    access,
    revocations,
    indexesReady: () => true,
    cursorSecret: 'test-only',
  });
  return {
    service,
    access,
    revocations,
    messaging,
    live,
    setMandatory(v: boolean) {
      mandatory = v;
    },
    setResidual(v: boolean) {
      residual = v;
    },
  };
}
async function fixture() {
  const owner = await user(),
    admin = await user(),
    member = await user(),
    outside = await user();
  const w = await Workspace.create({ ownerId: owner.userId, name: 'PRIVATE fixture' });
  for (const [actor, role] of [
    [owner, 'OWNER'],
    [admin, 'ADMIN'],
    [member, 'MEMBER'],
  ] as const)
    await Membership.create({
      workspaceId: w.id,
      userId: actor.userId,
      role,
      joinedAt: new Date(),
    });
  const c = await Channel.create({
    workspaceId: w.id,
    name: 'Riêng tư',
    type: 'TEXT',
    accessMode: 'PRIVATE',
  });
  const rt = runtime();
  expect(await rt.service.start()).toBe(true);
  async function input(auth = member) {
    const m = await Membership.findOne({ workspaceId: w.id, userId: auth.userId }).lean();
    const channel = await Channel.findById(c.id).lean();
    return {
      membershipId: m!._id.toHexString(),
      input: {
        operationId: randomUUID(),
        expectedIncarnation: m!.incarnation,
        expectedMembershipRevision: m!.revision,
        expectedChannelRevision: channel!.revision,
      },
    };
  }
  async function change(action: 'ADD' | 'REMOVE', actor = owner, target = member) {
    const v = await input(target);
    return rt.service.mutate(actor, w.id, c.id, v.membershipId, action, v.input);
  }
  async function readable(auth = member, access = rt.access) {
    return (
      await access.resolveChannelAccess({ identity: auth, workspaceId: w.id, channelId: c.id })
    ).canReadContent;
  }
  return { ...rt, owner, admin, member, outside, w, c, input, change, readable };
}
it('admin manages without content, self-add, member/outsider rejected, stale membership cannot gain access', async () => {
  const f = await fixture();
  expect(await f.readable(f.owner)).toBe(false);
  expect((await f.service.list(f.admin, f.w.id, f.c.id, {})).items).toEqual([]);
  await expect(f.service.list(f.member, f.w.id, f.c.id, {})).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  await expect(f.service.list(f.outside, f.w.id, f.c.id, {})).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  await f.change('ADD', f.admin, f.admin);
  expect(await f.readable(f.admin)).toBe(true);
  const old = await f.input();
  await Membership.updateOne({ _id: old.membershipId }, { $inc: { incarnation: 1 } });
  await expect(
    f.service.mutate(f.owner, f.w.id, f.c.id, old.membershipId, 'ADD', old.input),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('CAS and exact replay do not remove a newer grant, and cross-channel IDs are rejected', async () => {
  const f = await fixture();
  const v = await f.input();
  const add = await f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'ADD', v.input);
  expect(await f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'ADD', v.input)).toEqual(
    add,
  );
  await expect(
    f.service.mutate(f.admin, f.w.id, f.c.id, v.membershipId, 'ADD', v.input),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(
    f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'REMOVE', {
      ...v.input,
      operationId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  const remove = await f.input();
  await f.service.mutate(f.owner, f.w.id, f.c.id, remove.membershipId, 'REMOVE', remove.input);
  await f.change('ADD');
  expect(await f.readable()).toBe(true);
  await expect(
    f.service.mutate(f.owner, f.w.id, f.c.id, remove.membershipId, 'REMOVE', remove.input),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await f.readable()).toBe(true);
});
it('durable PENDING denies after restart; recovery progresses without original admin authority', async () => {
  const f = await fixture();
  await f.change('ADD');
  f.setMandatory(false);
  expect(await f.change('REMOVE')).toMatchObject({ status: 'pending' });
  const restarted = runtime();
  expect(await restarted.service.start()).toBe(true);
  await expect(f.readable(f.member, restarted.access)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await restarted.access.listChannels(f.member, f.w.id, { limit: 20 })).items).toEqual([]);
  await Membership.updateOne(
    { workspaceId: f.w.id, userId: f.admin.userId },
    { $set: { role: 'MEMBER' } },
  );
  await restarted.service.recover();
  expect((await Grant.findOne({ channelId: f.c.id }))!.revokedAt).toBeInstanceOf(Date);
  expect(restarted.revocations.metrics().operations).toBe(0);
});
it('completed with residual cleanup permits re-add; old captured cleanup does not capture new resources', async () => {
  const f = await fixture();
  await f.change('ADD');
  f.setResidual(true);
  const removed = await f.change('REMOVE');
  expect(removed).toMatchObject({ status: 'completed', cleanupPending: true });
  const fences = f.messaging.fence.mock.calls.length;
  await f.change('ADD');
  expect(await f.readable()).toBe(true);
  f.setResidual(false);
  await f.service.recover();
  expect(f.messaging.fence).toHaveBeenCalledTimes(fences);
  expect(await f.readable()).toBe(true);
  expect(f.revocations.metrics().operations).toBe(0);
});
it('rejoin does not restore a grant; explicit add replaces incarnation; pagination cursor binds channel/actor', async () => {
  const f = await fixture();
  await f.change('ADD');
  await f.change('ADD', f.owner, f.admin);
  const page = await f.service.list(f.owner, f.w.id, f.c.id, { limit: 1 });
  expect(page.nextCursor).toBeTruthy();
  await expect(
    f.service.list(f.admin, f.w.id, f.c.id, { limit: 1, after: page.nextCursor }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(
    (await f.service.list(f.owner, f.w.id, f.c.id, { limit: 1, after: page.nextCursor })).items,
  ).toHaveLength(1);
  await Membership.updateOne(
    { workspaceId: f.w.id, userId: f.member.userId },
    { $inc: { incarnation: 1 } },
  );
  await expect(f.readable()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await f.change('ADD');
  expect(await f.readable()).toBe(true);
});
it('lost write response is reconciled from durable receipt without applying twice', async () => {
  const f = await fixture(),
    v = await f.input();
  const original = db.transaction.bind(db);
  let lost = false;
  const fault = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (!lost && (await Grant.exists({ 'grantOperation.operationId': v.input.operationId }))) {
      lost = true;
      throw new Error('synthetic response loss after commit');
    }
    return result;
  });
  try {
    await expect(
      f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'ADD', v.input),
    ).rejects.toThrow('synthetic response loss');
  } finally {
    fault.mockRestore();
  }
  expect(lost).toBe(true);
  expect(await f.service.readOperation(f.owner, f.w.id, f.c.id, v.input.operationId)).toMatchObject(
    { status: 'completed', action: 'ADD' },
  );
  const revision = (await Channel.findById(f.c.id))!.revision;
  await f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'ADD', v.input);
  expect((await Channel.findById(f.c.id))!.revision).toBe(revision);
});

it.each([true, false])(
  'lost REMOVE intent ACK immediately invokes cleanup without recovery (mandatory=%s)',
  async (mandatory) => {
    const f = await fixture();
    await f.change('ADD');
    const v = await f.input();
    const revision = (await Channel.findById(f.c.id))!.revision;
    f.setMandatory(mandatory);
    const original = db.transaction.bind(db);
    let lost = false;
    const fault = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
      const result = await original(...args);
      if (!lost && (await Grant.exists({ 'grantOperation.operationId': v.input.operationId }))) {
        lost = true;
        expect((await Grant.findOne({ channelId: f.c.id }))!.grantOperation!.state).toBe('PENDING');
        throw new mongo.MongoNetworkError('Synthetic lost REMOVE commit acknowledgement');
      }
      return result;
    });
    try {
      const result = await f.service.mutate(
        f.owner,
        f.w.id,
        f.c.id,
        v.membershipId,
        'REMOVE',
        v.input,
      );
      expect(result).toMatchObject({
        operationId: v.input.operationId,
        action: 'REMOVE',
        status: mandatory ? 'completed' : 'pending',
        permissionRevoked: mandatory,
        cleanupPending: !mandatory,
      });
      expect(f.messaging.fence).toHaveBeenCalledTimes(1);
      expect(f.messaging.revoke).toHaveBeenCalledTimes(1);
      expect(f.live.revoke).toHaveBeenCalledTimes(1);
      expect(lost).toBe(true);
      expect((await Channel.findById(f.c.id))!.revision).toBe(revision + 1);
      await expect(f.readable()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    } finally {
      fault.mockRestore();
    }
    // Exact retry uses the durable intent, never writes another channel revision.
    f.setMandatory(true);
    expect(
      await f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'REMOVE', v.input),
    ).toMatchObject({ status: 'completed' });
    expect((await Channel.findById(f.c.id))!.revision).toBe(revision + 1);
    await f.change('ADD');
    await f.service.recover();
    expect(await f.readable()).toBe(true);
  },
);

it('uncommitted REMOVE cannot drive a different durable receipt', async () => {
  const f = await fixture();
  await f.change('ADD');
  const v = await f.input();
  const before = await Grant.findOne({ channelId: f.c.id }).lean();
  const revision = (await Channel.findById(f.c.id))!.revision;
  const fault = vi
    .spyOn(db, 'transaction')
    .mockRejectedValueOnce(new mongo.MongoNetworkError('Synthetic failure before commit'));
  try {
    await expect(
      f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'REMOVE', v.input),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  } finally {
    fault.mockRestore();
  }
  expect(await Grant.findOne({ channelId: f.c.id }).lean()).toEqual(before);
  expect((await Channel.findById(f.c.id))!.revision).toBe(revision);
  expect(f.messaging.fence).not.toHaveBeenCalled();
  expect(f.messaging.revoke).not.toHaveBeenCalled();
  expect(f.live.revoke).not.toHaveBeenCalled();
  expect(await f.readable()).toBe(true);
});

it('failed majority confirmation keeps REMOVE unknown and PENDING denied until recovery', async () => {
  const f = await fixture();
  await f.change('ADD');
  const v = await f.input();
  const original = db.transaction.bind(db);
  const findOne = Grant.findOne.bind(Grant);
  const readFault = vi.spyOn(Grant, 'findOne');
  let lost = false;
  const fault = vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (!lost && (await Grant.exists({ 'grantOperation.operationId': v.input.operationId }))) {
      lost = true;
      readFault.mockImplementationOnce((...queryArgs) => {
        const query = findOne(...queryArgs);
        vi.spyOn(query, 'exec').mockImplementationOnce(async () => {
          expect(query.getOptions().readConcern).toEqual({ level: 'majority' });
          throw new mongo.MongoNetworkError('Synthetic read-back failure');
        });
        return query;
      });
      throw new mongo.MongoNetworkError('Synthetic lost REMOVE commit acknowledgement');
    }
    return result;
  });
  try {
    await expect(
      f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'REMOVE', v.input),
    ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  } finally {
    fault.mockRestore();
    readFault.mockRestore();
  }
  expect((await Grant.findOne({ channelId: f.c.id }))!.grantOperation!.state).toBe('PENDING');
  expect(lost).toBe(true);
  await expect(f.readable()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(f.messaging.fence).not.toHaveBeenCalled();
  expect(f.live.revoke).not.toHaveBeenCalled();
  await f.service.recover();
  expect(f.messaging.fence).toHaveBeenCalledTimes(1);
  expect(f.live.revoke).toHaveBeenCalledTimes(1);
  expect(await f.service.readOperation(f.owner, f.w.id, f.c.id, v.input.operationId)).toMatchObject(
    { status: 'completed' },
  );
});

it('concurrent admins cannot replace the same revision with different grants', async () => {
  const f = await fixture(),
    one = await f.input(f.owner),
    two = await f.input(f.member);
  const results = await Promise.allSettled([
    f.service.mutate(f.owner, f.w.id, f.c.id, one.membershipId, 'ADD', one.input),
    f.service.mutate(f.admin, f.w.id, f.c.id, two.membershipId, 'ADD', two.input),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: { code: 'CONFLICT' },
  });
  expect(await Grant.countDocuments({ channelId: f.c.id })).toBe(1);
});
it('REMOVE refuses admission before persisting intent when cleanup providers are unbound', async () => {
  const f = await fixture();
  await f.change('ADD');
  const coordinator = createOperationCoordinator(),
    revocations = createAccessRevocationCoordinator({ coordinator });
  const access = createWorkspaceAccessService(db, coordinator, () => true, revocations.barrier);
  const service = createPrivateAccessService({
    database: db,
    coordinator,
    access,
    revocations,
    indexesReady: () => true,
    cursorSecret: 'test-only',
  });
  expect(await service.start()).toBe(true);
  const v = await f.input();
  await expect(
    service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'REMOVE', v.input),
  ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  expect((await Grant.findOne({ channelId: f.c.id }))!.grantOperation!.action).toBe('ADD');
  expect(await f.readable()).toBe(true);
});
it('PENDING membership removal denies ADD even while the membership document remains ACTIVE', async () => {
  const f = await fixture(),
    v = await f.input();
  await Membership.collection.updateOne(
    { _id: new (await import('mongoose')).Types.ObjectId(v.membershipId) },
    { $set: { memberOperation: { state: 'PENDING' } } },
  );
  await expect(
    f.service.mutate(f.owner, f.w.id, f.c.id, v.membershipId, 'ADD', v.input),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await Grant.countDocuments({ channelId: f.c.id })).toBe(0);
});

it('redundant ADD preserves active grant receipt, revision and issuance, including legacy grants', async () => {
  const f = await fixture();
  const original = await f.input();
  const receipt = await f.service.mutate(
    f.owner,
    f.w.id,
    f.c.id,
    original.membershipId,
    'ADD',
    original.input,
  );
  const before = await Grant.findOne({ channelId: f.c.id }).lean();
  const channelBefore = (await Channel.findById(f.c.id))!.revision;
  const snapshot = () =>
    f.access.resolveChannelAccess({ identity: f.member, workspaceId: f.w.id, channelId: f.c.id });
  const watermark = (await snapshot()).privateGrantRevision;
  await expect(f.change('ADD')).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(await Grant.findOne({ channelId: f.c.id }).lean()).toEqual(before);
  expect((await Channel.findById(f.c.id))!.revision).toBe(channelBefore);
  expect((await snapshot()).privateGrantRevision).toBe(watermark);
  expect(
    await f.service.mutate(f.owner, f.w.id, f.c.id, original.membershipId, 'ADD', original.input),
  ).toEqual(receipt);
  // A valid grant created before receipts existed must also retain its issuance.
  await Grant.updateOne({ channelId: f.c.id }, { $unset: { grantOperation: 1 } });
  await expect(f.change('ADD')).rejects.toMatchObject({ code: 'CONFLICT' });
  expect((await snapshot()).privateGrantRevision).toBe(0);
  expect((await Channel.findById(f.c.id))!.revision).toBe(channelBefore);
});
