import { spawn } from 'node:child_process';
import { channelModels } from '../src/workspaces/channel-models.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createInvitationJoinService } from '../src/workspaces/invitation-join-service.js';
import { createInvitationJoinRouter } from '../src/workspaces/invitation-join-routes.js';
import { createDatabase } from '../src/lib/database.js';
import { authModels } from '../src/auth/models.js';
import { authCookie, hashAuthToken } from '../src/auth/session-credentials.js';
import { createHttpAuth } from '../src/auth/http-auth.js';
import { csrfCookie } from '../src/auth/csrf.js';
import { createSessionReader } from '../src/auth/read-session.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config/env.js';
import {
  workspaceModels,
  workspaceCollectionValidators,
} from '../src/workspaces/workspace-models.js';
import { createWorkspaceAccessService } from '../src/workspaces/access-service.js';
import { createAccessRevocationCoordinator } from '../src/workspaces/access-revocation.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { createInvitationService } from '../src/workspaces/invitation-service.js';
import { createWorkspaceRouter } from '../src/workspaces/workspace-routes.js';
import { invitationKeys } from '../src/workspaces/invitation-crypto.js';
import { testReplicaUri } from './replica-uri.js';
const name = `colearnia_test_scrum101_${randomUUID().replaceAll('-', '')}`;
const db = createDatabase(testReplicaUri(name));
const { User, AuthSession } = authModels(db.connection);
const { Workspace, Membership, Invitation } = workspaceModels(db.connection);
const { Channel, ChannelAccessGrant } = channelModels(db.connection);
const origin = 'http://127.0.0.1:5178',
  secret = 'synthetic-test-secret-at-least-32-characters';
const keys = invitationKeys({
  INVITATION_ACTIVE_KEY_ID: 'test',
  INVITATION_KEYS_JSON: JSON.stringify({ test: randomBytes(32).toString('base64url') }),
})!;
let owns = false;
beforeAll(async () => {
  await db.connect();
  expect(db.connection.name).toBe(name);
  owns = true;
  for (const model of [
    User,
    AuthSession,
    Workspace,
    Membership,
    Invitation,
    Channel,
    ChannelAccessGrant,
  ]) {
    await model.createCollection();
    await model.createIndexes();
  }
  for (const collection of ['memberships', 'invitations'] as const)
    await db.connection.db!.command({
      collMod: collection,
      validator: workspaceCollectionValidators[collection],
      validationLevel: 'strict',
      validationAction: 'error',
    });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  try {
    if (owns && db.connection.name === name) await db.connection.dropDatabase();
  } finally {
    await db.close();
  }
});
async function user() {
  const user = await User.create({
    emailNormalized: `${randomUUID()}@example.test`,
    displayName: 'Thử link mời',
    passwordHash: 'test-unusable-hash',
  });
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + 120000);
  const session = await AuthSession.create({
    userId: user._id,
    tokenHash: hashAuthToken(token),
    expiresAt,
  });
  return {
    user,
    token,
    auth: { userId: user.id, authSessionId: session.id, expiresAt: expiresAt.toISOString() },
  };
}

async function fixture() {
  const owner = await user(),
    guest = await user();
  const workspace = await Workspace.create({ name: 'Workspace lời mời', ownerId: owner.user._id });
  await Membership.create({
    workspaceId: workspace.id,
    userId: owner.user.id,
    role: 'OWNER',
    joinedAt: new Date(),
  });
  const coordinator = createOperationCoordinator();
  const revocations = createAccessRevocationCoordinator({ coordinator });
  const access = createWorkspaceAccessService(db, coordinator, () => true, revocations.barrier);
  const invitations = createInvitationService({
    database: db,
    coordinator,
    access,
    indexesReady: () => true,
    keys,
  });
  await invitations.start();
  const joins = createInvitationJoinService({
    database: db,
    coordinator,
    barrier: revocations.barrier,
    invitations,
    indexesReady: () => true,
  });
  expect(await joins.start()).toBe(true);
  const link = await invitations.mutate(owner.auth, workspace.id, 'CREATE', {
    operationId: randomUUID(),
  });
  if (link.current.status !== 'enabled') throw new Error('Expected enabled link');
  const token = link.current.token;
  const auth = createHttpAuth(
    origin,
    secret,
    createSessionReader(db, () => true),
  );
  const router = createWorkspaceRouter(
    auth,
    async () => {
      throw new Error('unused');
    },
    access,
    undefined,
    undefined,
    invitations,
  );
  const app = createApp(
    loadConfig({ APP_ORIGIN: origin }),
    () => {
      throw new Error('unused');
    },
    undefined,
    router,
    undefined,
    undefined,
    undefined,
    undefined,
    createInvitationJoinRouter(auth, joins),
  );
  function headers(actor?: typeof guest) {
    const csrf = auth.issueCsrf(actor?.token);
    return {
      Origin: origin,
      Cookie: `${actor ? `${authCookie}=${actor.token}; ` : ''}${csrfCookie}=${csrf.cookie}`,
      'X-CSRF-Token': csrf.token,
    };
  }
  async function input(actor = guest) {
    const preview = await joins.preview({ token }, actor.auth);
    const member = preview.membership;
    return {
      token,
      operationId: randomUUID(),
      workspaceId: workspace.id,
      expectedInvitationRevision: preview.invitationRevision,
      expectedActor: { userId: actor.user.id, expiresAt: actor.auth.expiresAt },
      expectedMembership: member
        ? {
            membershipId: member.membershipId,
            incarnation: member.incarnation,
            revision: member.revision,
          }
        : null,
    };
  }
  return {
    owner,
    guest,
    workspace,
    token,
    invitations,
    joins,
    app,
    headers,
    input,
    access,
    coordinator,
    revocations,
  };
}
it('mounts preview/accept/status with real cookies and CSRF; anonymous preview grants nothing', async () => {
  const f = await fixture();
  const preview = await request(f.app)
    .post('/api/v1/invitations/preview')
    .set(f.headers())
    .send({ token: f.token });
  expect(preview.status).toBe(200);
  expect(Object.keys(preview.body.data).sort()).toEqual([
    'invitationRevision',
    'membership',
    'workspaceId',
    'workspaceName',
  ]);
  expect(await Membership.countDocuments({ workspaceId: f.workspace.id })).toBe(1);
  const input = await f.input();
  expect(
    (await request(f.app).post('/api/v1/invitations/accept').set(f.headers()).send(input)).status,
  ).toBe(401);
  expect(
    (
      await request(f.app)
        .post('/api/v1/invitations/accept')
        .set(f.headers(f.guest))
        .set('Origin', 'http://invalid.test')
        .send(input)
    ).status,
  ).toBe(403);
  const joined = await request(f.app)
    .post('/api/v1/invitations/accept')
    .set(f.headers(f.guest))
    .send(input);
  expect(joined.status).toBe(200);
  expect(joined.body.data.active).toBe(true);
  const status = await request(f.app)
    .post('/api/v1/invitations/accept-status')
    .set(f.headers(f.guest))
    .send({ workspaceId: f.workspace.id, operationId: input.operationId });
  expect(status.body.data).toMatchObject({ status: 'confirmed', active: true });
});
it('two tabs join once; existing OWNER stays OWNER and incarnation/revision are unchanged', async () => {
  const f = await fixture();
  const first = await f.input(),
    second = await f.input();
  await Promise.all([f.joins.accept(f.guest.auth, first), f.joins.accept(f.guest.auth, second)]);
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(1);
  expect(
    await Membership.findOne({ workspaceId: f.workspace.id, userId: f.guest.user.id }).lean(),
  ).toMatchObject({ incarnation: 1, revision: 0, role: 'MEMBER' });
  await f.joins.accept(f.owner.auth, await f.input(f.owner));
  expect(
    await Membership.findOne({ workspaceId: f.workspace.id, userId: f.owner.user.id }).lean(),
  ).toMatchObject({ incarnation: 1, revision: 0, role: 'OWNER' });
});
it('old accept replay after kick is historical only; explicit rejoin increments once and loses ADMIN', async () => {
  const f = await fixture();
  const input = await f.input();
  await f.joins.accept(f.guest.auth, input);
  const member = await Membership.findOne({
    workspaceId: f.workspace.id,
    userId: f.guest.user.id,
  }).orFail();
  await Membership.updateOne(
    { _id: member.id },
    { $set: { status: 'REMOVED', role: 'ADMIN', removedAt: new Date(), revision: 2 } },
  );
  expect(await f.joins.accept(f.guest.auth, input)).toMatchObject({
    status: 'confirmed',
    active: false,
  });
  const next = await f.input();
  await f.joins.accept(f.guest.auth, next);
  await f.joins.accept(f.guest.auth, next);
  expect(await Membership.findById(member.id).lean()).toMatchObject({
    status: 'ACTIVE',
    incarnation: 2,
    revision: 3,
    role: 'MEMBER',
  });
  await Membership.updateOne(
    { _id: member.id },
    { $set: { status: 'REMOVED', removedAt: new Date(), revision: 4 } },
  );
  await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('rejects rotated/disabled link, stale removed membership and pending removal', async () => {
  const f = await fixture();
  const input = await f.input();
  await f.invitations.mutate(f.owner.auth, f.workspace.id, 'ROTATE', {
    operationId: randomUUID(),
    expectedRevision: input.expectedInvitationRevision,
  });
  await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(0);
  const g = await fixture();
  const stale = await g.input();
  await Membership.create({
    workspaceId: g.workspace.id,
    userId: g.guest.user.id,
    role: 'MEMBER',
    status: 'REMOVED',
    removedAt: new Date(),
    joinedAt: new Date(),
    incarnation: 2,
    revision: 1,
  });
  await expect(g.joins.accept(g.guest.auth, stale)).rejects.toMatchObject({ code: 'CONFLICT' });
  const current = await g.input();
  await Membership.updateOne(
    { workspaceId: g.workspace.id, userId: g.guest.user.id },
    {
      $set: {
        memberOperation: {
          operationId: randomUUID(),
          fingerprint: 'a'.repeat(64),
          actorUserId: g.owner.user.id,
          action: 'REMOVE',
          role: 'MEMBER',
          incarnation: 2,
          revision: 1,
          state: 'PENDING',
          startedAt: new Date(),
        },
      },
    },
  );
  await expect(g.joins.accept(g.guest.auth, current)).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('rollback leaves no membership; lost commit ACK reconciles after service restart and rotation', async () => {
  const f = await fixture();
  const input = await f.input();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) =>
    transaction(async (session) => {
      await work(session);
      throw new Error('abort synthetic transaction');
    }),
  );
  await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(0);
  vi.restoreAllMocks();
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    await transaction(work);
    throw new Error('synthetic lost ACK');
  });
  await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  vi.restoreAllMocks();
  await f.invitations.mutate(f.owner.auth, f.workspace.id, 'DISABLE', {
    operationId: randomUUID(),
    expectedRevision: 0,
  });
  expect(
    await f.joins.status(f.guest.auth, {
      workspaceId: input.workspaceId,
      operationId: input.operationId,
    }),
  ).toMatchObject({
    status: 'confirmed',
    active: true,
  });
  const newSession = await user();
  expect(
    await f.joins.status(newSession.auth, {
      workspaceId: input.workspaceId,
      operationId: input.operationId,
    }),
  ).toMatchObject({
    status: 'unknown',
    active: false,
  });
});
it('rejoin preserves the old removal receipt and its incarnation boundary', async () => {
  const f = await fixture();
  await f.joins.accept(f.guest.auth, await f.input());
  const op = {
    operationId: randomUUID(),
    fingerprint: 'a'.repeat(64),
    actorUserId: f.owner.user.id,
    action: 'REMOVE',
    role: 'MEMBER',
    incarnation: 1,
    revision: 0,
    state: 'COMMITTED',
    startedAt: new Date(),
  };
  await Membership.updateOne(
    { workspaceId: f.workspace.id, userId: f.guest.user.id },
    { $set: { status: 'REMOVED', removedAt: new Date(), revision: 1, memberOperation: op } },
  );
  await f.joins.accept(f.guest.auth, await f.input());
  const joined = await Membership.findOne({
    workspaceId: f.workspace.id,
    userId: f.guest.user.id,
  }).lean();
  expect(joined).toMatchObject({
    incarnation: 2,
    memberOperation: { operationId: op.operationId, incarnation: 1, state: 'COMMITTED' },
  });
});

it('old PRIVATE grant stays denied after rejoin while WORKSPACE channel remains usable', async () => {
  const f = await fixture();
  await f.joins.accept(f.guest.auth, await f.input());
  const membership = await Membership.findOne({
    workspaceId: f.workspace.id,
    userId: f.guest.user.id,
  }).orFail();
  const channel = await Channel.create({
    workspaceId: f.workspace.id,
    name: 'private',
    type: 'LIVE',
    accessMode: 'PRIVATE',
  });
  const common = await Channel.create({
    workspaceId: f.workspace.id,
    name: 'common',
    type: 'LIVE',
    accessMode: 'WORKSPACE',
  });
  await ChannelAccessGrant.create({
    workspaceId: f.workspace.id,
    channelId: channel.id,
    membershipId: membership.id,
    membershipIncarnation: 1,
    grantedByUserId: f.owner.user.id,
    grantedAt: new Date(),
  });
  await expect(
    f.access.resolveChannelAccess({
      identity: f.guest.auth,
      workspaceId: f.workspace.id,
      channelId: channel.id,
    }),
  ).resolves.toBeDefined();
  await Membership.updateOne(
    { _id: membership.id },
    { $set: { status: 'REMOVED', removedAt: new Date(), revision: 1 } },
  );
  await f.joins.accept(f.guest.auth, await f.input());
  await expect(
    f.access.resolveChannelAccess({
      identity: f.guest.auth,
      workspaceId: f.workspace.id,
      channelId: channel.id,
    }),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    f.access.resolveChannelAccess({
      identity: f.guest.auth,
      workspaceId: f.workspace.id,
      channelId: common.id,
    }),
  ).resolves.toBeDefined();
  const restarted = createInvitationJoinService({
    database: db,
    coordinator: f.coordinator,
    barrier: f.revocations.barrier,
    invitations: f.invitations,
    indexesReady: () => true,
  });
  await restarted.start();
  const receipt = await Membership.findById(membership.id).select('+joinReceipt').lean();
  expect(
    await restarted.status(f.guest.auth, {
      workspaceId: f.workspace.id,
      operationId: receipt!.joinReceipt!.operationId,
    }),
  ).toMatchObject({ status: 'confirmed', active: true });
});

it('operator preflight upgrades the exact prior validator, preserves data and refuses custom rules', async () => {
  const f = await fixture();
  const beforeJoin = structuredClone(workspaceCollectionValidators.memberships);
  delete (beforeJoin.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)['joinReceipt'];
  await db.connection.db!.command({
    collMod: 'memberships',
    validator: beforeJoin,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  const run = (mode: string) =>
    new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(
        'pnpm',
        ['--filter', '@colearnia/server', 'exec', 'tsx', 'scripts/member-preflight.ts', mode],
        {
          cwd: process.cwd(),
          env: { ...process.env, MONGO_URI: testReplicaUri(name) },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += String(chunk);
        if (String(chunk).includes('Type APPLY:')) child.stdin.write('APPLY\n');
      });
      child.stderr.on('data', (chunk) => {
        output += String(chunk);
      });
      child.on('error', reject);
      child.on('exit', (code) => resolve({ code, output }));
    });
  expect((await run('check')).output).toContain('validator: not ready');
  expect((await run('apply')).code).toBe(0);
  expect((await run('check')).output).toContain('validator: ready');
  expect(await Membership.countDocuments({ workspaceId: f.workspace.id })).toBe(1);
  expect(await f.joins.start()).toBe(true);
  const custom = { $and: [workspaceCollectionValidators.memberships, { role: { $ne: 'ADMIN' } }] };
  await db.connection.db!.command({ collMod: 'memberships', validator: custom });
  expect((await run('apply')).code).not.toBe(0);
  const info = await db.connection
    .db!.listCollections({ name: 'memberships' }, { nameOnly: false })
    .next();
  expect(info?.options?.validator).toEqual(custom);
  await db.connection.db!.command({
    collMod: 'memberships',
    validator: workspaceCollectionValidators.memberships,
  });
});

it('accept refuses a different account/session from the confirmation screen', async () => {
  const f = await fixture();
  const input = await f.input();
  await expect(f.joins.accept(f.owner.auth, input)).rejects.toMatchObject({
    code: 'AUTH_REQUIRED',
  });
  await expect(
    f.joins.accept(f.guest.auth, {
      ...input,
      expectedActor: {
        ...input.expectedActor,
        expiresAt: new Date(Date.now() + 300000).toISOString(),
      },
    }),
  ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(0);
});

for (const state of ['new', 'ACTIVE', 'REMOVED'] as const) {
  it(`aborts ${state} accept when the real DB session expires during invitation reads`, async () => {
    const f = await fixture();
    if (state !== 'new') await f.joins.accept(f.guest.auth, await f.input());
    if (state === 'REMOVED')
      await Membership.updateOne(
        { workspaceId: f.workspace.id, userId: f.guest.user.id },
        {
          $set: { status: 'REMOVED', removedAt: new Date(), revision: 1 },
        },
      );
    const before = await Membership.findOne({
      workspaceId: f.workspace.id,
      userId: f.guest.user.id,
    })
      .select('+joinReceipt')
      .lean();
    const input = await f.input();
    // DB expiry can be earlier than a stale actor projection; enforce the earlier value too.
    const expiresAt = new Date(Date.now() + 1500);
    await AuthSession.updateOne({ _id: f.guest.auth.authSessionId }, { $set: { expiresAt } });
    const original = f.invitations.currentTokenHeld.bind(f.invitations);
    vi.spyOn(f.invitations, 'currentTokenHeld').mockImplementationOnce(async (...args) => {
      const current = await original(...args);
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, expiresAt.getTime() - Date.now()) + 50),
      );
      return current;
    });
    await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    const after = await Membership.findOne({ workspaceId: f.workspace.id, userId: f.guest.user.id })
      .select('+joinReceipt')
      .lean();
    expect(after).toEqual(before);
  });
}
it('rolls back a new membership and receipt when expiry occurs during the write', async () => {
  const f = await fixture();
  const input = await f.input();
  const original = Membership.collection.insertOne.bind(Membership.collection);
  vi.spyOn(Membership.collection, 'insertOne').mockImplementationOnce(async (...args) => {
    const result = await original(...args);
    // Elapse only the application clock after the real transaction write; no fake Mongo commit.
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.guest.auth.expiresAt) + 1);
    return result;
  });
  await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({
    code: 'AUTH_REQUIRED',
  });
  vi.restoreAllMocks();
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(0);
});
it('returns an uncertain outcome if expiry happens after COMMIT, preserving the durable receipt', async () => {
  const f = await fixture();
  const input = await f.input();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
    const result = await transaction(work);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.guest.auth.expiresAt) + 1);
    return result;
  });
  const response = await request(f.app)
    .post('/api/v1/invitations/accept')
    .set(f.headers(f.guest))
    .send(input);
  expect(response.status).toBe(503);
  expect(response.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  vi.restoreAllMocks();
  const member = await Membership.findOne({ workspaceId: f.workspace.id, userId: f.guest.user.id })
    .select('+joinReceipt')
    .lean();
  expect(member).toMatchObject({
    status: 'ACTIVE',
    incarnation: 1,
    joinReceipt: { operationId: input.operationId },
  });
  expect(
    await f.joins.status(f.guest.auth, {
      workspaceId: f.workspace.id,
      operationId: input.operationId,
    }),
  ).toMatchObject({ status: 'confirmed', active: true });
  await f.joins.accept(f.guest.auth, input);
  expect(
    await Membership.countDocuments({ workspaceId: f.workspace.id, userId: f.guest.user.id }),
  ).toBe(1);
});

for (const state of ['ACTIVE', 'REMOVED'] as const) {
  it(`rolls back the ${state} membership update when expiry occurs during the write`, async () => {
    const f = await fixture();
    await f.joins.accept(f.guest.auth, await f.input());
    if (state === 'REMOVED')
      await Membership.updateOne(
        { workspaceId: f.workspace.id, userId: f.guest.user.id },
        {
          $set: { status: 'REMOVED', removedAt: new Date(), revision: 1 },
        },
      );
    const before = await Membership.findOne({
      workspaceId: f.workspace.id,
      userId: f.guest.user.id,
    })
      .select('+joinReceipt')
      .lean();
    const input = await f.input();
    const original = Membership.collection.updateOne.bind(Membership.collection);
    vi.spyOn(Membership.collection, 'updateOne').mockImplementationOnce(async (...args) => {
      const result = await original(...args);
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(f.guest.auth.expiresAt) + 1);
      return result;
    });
    await expect(f.joins.accept(f.guest.auth, input)).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    });
    vi.restoreAllMocks();
    expect(
      await Membership.findOne({ workspaceId: f.workspace.id, userId: f.guest.user.id })
        .select('+joinReceipt')
        .lean(),
    ).toEqual(before);
  });
}
