import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import request from 'supertest';
import { mongo } from 'mongoose';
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
import { encryptInvitation, invitationKeys } from '../src/workspaces/invitation-crypto.js';
import { testReplicaUri } from './replica-uri.js';
const name = `colearnia_test_scrum100_${randomUUID().replaceAll('-', '')}`;
const db = createDatabase(testReplicaUri(name));
const { User, AuthSession } = authModels(db.connection);
const { Workspace, Membership, Invitation } = workspaceModels(db.connection);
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
  for (const model of [User, AuthSession, Workspace, Membership, Invitation]) {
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
    admin = await user(),
    member = await user(),
    outsider = await user();
  const workspace = await Workspace.create({ name: 'Workspace link mời', ownerId: owner.user._id });
  for (const [actor, role] of [
    [owner, 'OWNER'],
    [admin, 'ADMIN'],
    [member, 'MEMBER'],
  ] as const)
    await Membership.create({
      workspaceId: workspace._id,
      userId: actor.user._id,
      role,
      joinedAt: new Date(),
    });
  const coordinator = createOperationCoordinator();
  const revocations = createAccessRevocationCoordinator({ coordinator });
  const access = createWorkspaceAccessService(db, coordinator, () => true, revocations.barrier);
  const service = createInvitationService({
    database: db,
    coordinator,
    access,
    indexesReady: () => true,
    keys,
  });
  expect(await service.start()).toBe(true);
  const auth = createHttpAuth(
    origin,
    secret,
    createSessionReader(db, () => true),
  );
  const router = createWorkspaceRouter(
    auth,
    async () => {
      throw new Error('Unused workspace create in invitation tests');
    },
    access,
    undefined,
    undefined,
    service,
  );
  const app = createApp(
    loadConfig({ APP_ORIGIN: origin }),
    () => {
      throw new Error('Unused health probe');
    },
    undefined,
    router,
  );
  const path = `/api/v1/workspaces/${workspace.id}/invitations`;
  function headers(actor = owner) {
    const csrf = auth.issueCsrf(actor.token);
    return {
      Origin: origin,
      Cookie: `${authCookie}=${actor.token}; ${csrfCookie}=${csrf.cookie}`,
      'X-CSRF-Token': csrf.token,
    };
  }
  async function create() {
    const res = await request(app).post(path).set(headers()).send({ operationId: randomUUID() });
    expect(res.status).toBe(200);
    return res.body.data.current;
  }
  return {
    owner,
    admin,
    member,
    outsider,
    workspace,
    coordinator,
    access,
    service,
    app,
    path,
    headers,
    create,
  };
}
it('real HTTP/cookie/CSRF: one persistent link, read/copy, disable, rotate, old token denial, no membership cleanup', async () => {
  const f = await fixture();
  expect((await request(f.app).get(f.path).set(f.headers())).body.data.status).toBe('absent');
  const [a, b] = await Promise.all([f.create(), f.create()]);
  expect(a.token).toBe(b.token);
  expect(await Invitation.countDocuments({ workspaceId: f.workspace.id })).toBe(1);
  const read = await request(f.app).get(f.path).set(f.headers());
  expect(read.headers['cache-control']).toBe('no-store');
  expect(read.body.data.token).toBe(a.token);
  expect(JSON.stringify(read.body)).not.toMatch(/tokenHash|encryptedToken|receipt/);
  const disable = { operationId: randomUUID(), expectedRevision: a.revision };
  expect(
    (
      await request(f.app)
        .delete(f.path + '/current')
        .set(f.headers())
        .send(disable)
    ).body.data.current,
  ).toMatchObject({ status: 'disabled', token: null, revision: 1 });
  await f.coordinator.run({ workspaceId: f.workspace.id }, async (held) => {
    await expect(f.service.currentTokenHeld(f.workspace.id, a.token, held)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
  expect(
    (await request(f.app).post(f.path).set(f.headers()).send({ operationId: randomUUID() })).status,
  ).toBe(409);
  const rotated = await request(f.app)
    .post(f.path + '/regenerate')
    .set(f.headers(f.admin))
    .send({ operationId: randomUUID(), expectedRevision: 1 });
  expect(rotated.status).toBe(200);
  expect(rotated.body.data.current.token).not.toBe(a.token);
  expect(
    (
      await request(f.app)
        .delete(f.path + '/current')
        .set(f.headers())
        .send(disable)
    ).status,
  ).toBe(409);
  expect(await Membership.countDocuments({ workspaceId: f.workspace.id, status: 'ACTIVE' })).toBe(
    3,
  );
  expect((await Invitation.findOne({ workspaceId: f.workspace.id }))!.toJSON()).not.toHaveProperty(
    'receipt',
  );
});
it('two admins CAS, durable retry across service restart, payload mismatch and superseded receipt', async () => {
  const f = await fixture(),
    state = await f.create();
  const inputs = [
    { operationId: randomUUID(), expectedRevision: state.revision },
    { operationId: randomUUID(), expectedRevision: state.revision },
  ];
  const results = await Promise.all([
    request(f.app)
      .post(f.path + '/regenerate')
      .set(f.headers())
      .send(inputs[0]),
    request(f.app)
      .post(f.path + '/regenerate')
      .set(f.headers(f.admin))
      .send(inputs[1]),
  ]);
  expect(results.map((row) => row.status).sort()).toEqual([200, 409]);
  const winner = results[0]!.status === 200 ? 0 : 1;
  const actor = winner === 0 ? f.owner : f.admin;
  const input = inputs[winner]!;
  const restarted = createInvitationService({
    database: db,
    coordinator: f.coordinator,
    access: f.access,
    indexesReady: () => true,
    keys,
  });
  await restarted.start();
  const replay = await restarted.mutate(actor.auth, f.workspace.id, 'ROTATE', input);
  expect(replay.current).toEqual(results[winner]!.body.data.current);
  await expect(
    restarted.mutate(actor.auth, f.workspace.id, 'DISABLE', input),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  await restarted.mutate(f.admin.auth, f.workspace.id, 'ROTATE', {
    operationId: randomUUID(),
    expectedRevision: replay.current.revision,
  });
  expect(await restarted.read(actor.auth, f.workspace.id, input.operationId)).toMatchObject({
    status: 'unknown',
  });
  await expect(restarted.mutate(actor.auth, f.workspace.id, 'ROTATE', input)).rejects.toMatchObject(
    { code: 'CONFLICT' },
  );
});
it('denies member/outsider/anonymous, wrong Origin/CSRF, spoofed actor and role loss before a queued write', async () => {
  const f = await fixture();
  expect((await request(f.app).get(f.path)).status).toBe(401);
  expect((await request(f.app).get(f.path).set(f.headers(f.member))).status).toBe(403);
  expect((await request(f.app).get(f.path).set(f.headers(f.outsider))).status).toBe(404);
  expect(
    (
      await request(f.app)
        .post(f.path)
        .set(f.headers())
        .set('Origin', 'https://wrong.test')
        .send({ operationId: randomUUID() })
    ).body.error.code,
  ).toBe('CSRF_INVALID');
  expect(
    (
      await request(f.app)
        .post(f.path)
        .set(f.headers())
        .set('X-CSRF-Token', 'wrong')
        .send({ operationId: randomUUID() })
    ).status,
  ).toBe(403);
  expect(
    (
      await request(f.app)
        .post(f.path)
        .set(f.headers())
        .send({ operationId: randomUUID(), actorId: f.owner.user.id })
    ).status,
  ).toBe(400);
  const downgrade = f.coordinator.run({ workspaceId: f.workspace.id }, async () => {
    await Membership.updateOne(
      { workspaceId: f.workspace.id, userId: f.admin.user.id },
      { $set: { role: 'MEMBER' }, $inc: { revision: 1 } },
    );
  });
  const write = f.service.mutate(f.admin.auth, f.workspace.id, 'CREATE', {
    operationId: randomUUID(),
  });
  await downgrade;
  await expect(write).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(await Invitation.countDocuments({ workspaceId: f.workspace.id })).toBe(0);
});
it('lost commit acknowledgement stays uncertain, receipt read confirms without a second rotation', async () => {
  const f = await fixture(),
    previous = await f.create();
  const input = { operationId: randomUUID(), expectedRevision: previous.revision };
  const original = db.transaction.bind(db);
  let thrown = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (
      !thrown &&
      (await Invitation.exists({
        workspaceId: f.workspace.id,
        'receipt.operationId': input.operationId,
      }))
    ) {
      thrown = true;
      throw new Error('Synthetic lost commit ACK');
    }
    return result;
  });
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, 'ROTATE', input),
  ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  vi.restoreAllMocks();
  const outcome = await f.service.read(f.owner.auth, f.workspace.id, input.operationId);
  expect(outcome).toMatchObject({
    status: 'confirmed',
    current: { revision: previous.revision + 1 },
  });
  const replay = await f.service.mutate(f.owner.auth, f.workspace.id, 'ROTATE', input);
  expect(replay).toEqual(outcome);
});
it.each(['read', 'mutation', 'operation'] as const)(
  'maps an Invitation read timeout to HTTP 503 during %s without changing the link',
  async (phase) => {
    const f = await fixture(),
      previous = await f.create();
    const input = { operationId: randomUUID(), expectedRevision: previous.revision };
    // Inject at the Invitation driver read only; auth/ACL and HTTP use real DB/providers.
    vi.spyOn(Invitation.collection, 'findOne').mockRejectedValueOnce(
      new mongo.MongoServerError({ code: 50, message: 'Synthetic Invitation query timeout' }),
    );
    const response =
      phase === 'mutation'
        ? await request(f.app)
            .post(f.path + '/regenerate')
            .set(f.headers())
            .send(input)
        : await request(f.app)
            .get(phase === 'operation' ? f.path + '/operations/' + input.operationId : f.path)
            .set(f.headers());
    expect(response.status).toBe(503);
    expect(response.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
    expect(JSON.stringify(response.body)).not.toMatch(/Synthetic|tokenHash|encryptedToken/);
    expect(await f.service.read(f.owner.auth, f.workspace.id)).toEqual(previous);
  },
);
it('a failed read-back after a real commit returns 503; receipt reconciliation confirms without replaying the mutation', async () => {
  const f = await fixture(),
    previous = await f.create();
  const input = { operationId: randomUUID(), expectedRevision: previous.revision };
  const original = db.transaction.bind(db);
  let injected = false;
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    const result = await original(...args);
    if (
      !injected &&
      (await Invitation.exists({
        workspaceId: f.workspace.id,
        'receipt.operationId': input.operationId,
      }))
    ) {
      injected = true;
      vi.spyOn(Invitation.collection, 'findOne').mockRejectedValueOnce(
        new mongo.MongoNetworkError('Synthetic lost read-back response'),
      );
    }
    return result;
  });
  const response = await request(f.app)
    .post(f.path + '/regenerate')
    .set(f.headers())
    .send(input);
  expect(injected).toBe(true);
  expect(response.status).toBe(503);
  expect(response.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  vi.restoreAllMocks();
  const outcome = await request(f.app)
    .get(f.path + '/operations/' + input.operationId)
    .set(f.headers());
  expect(outcome.status).toBe(200);
  expect(outcome.body.data).toMatchObject({
    status: 'confirmed',
    current: { revision: previous.revision + 1 },
  });
  expect(outcome.body.data.current.token).not.toBe(previous.token);
  const replay = await request(f.app)
    .post(f.path + '/regenerate')
    .set(f.headers())
    .send(input);
  expect(replay.status).toBe(200);
  expect(replay.body.data).toEqual(outcome.body.data);
});
it('keeps unexpected Invitation read defects as HTTP 500 instead of hiding them as dependency outages', async () => {
  const f = await fixture();
  vi.spyOn(Invitation.collection, 'findOne').mockRejectedValueOnce(
    new Error('Synthetic programming defect'),
  );
  const response = await request(f.app).get(f.path).set(f.headers());
  expect(response.status).toBe(500);
  expect(response.body.error.code).toBe('INTERNAL_ERROR');
  expect(JSON.stringify(response.body)).not.toContain('Synthetic');
});
it('fails closed for missing keys/validator and corrupt ciphertext, with no silent token replacement', async () => {
  const f = await fixture();
  const missing = createInvitationService({
    database: db,
    coordinator: f.coordinator,
    access: f.access,
    indexesReady: () => true,
    keys: undefined,
  });
  expect(await missing.start()).toBe(false);
  await expect(missing.read(f.owner.auth, f.workspace.id)).rejects.toMatchObject({
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  const state = await f.create();
  await Invitation.updateOne(
    { workspaceId: f.workspace.id },
    { $set: { 'encryptedToken.authTag': 'A'.repeat(22) } },
  );
  await expect(f.service.read(f.owner.auth, f.workspace.id)).rejects.toMatchObject({
    code: 'DEPENDENCY_UNAVAILABLE',
  });
  expect((await Invitation.findOne({ workspaceId: f.workspace.id }))!.revision).toBe(
    state.revision,
  );
  const legacy = structuredClone(workspaceCollectionValidators.invitations);
  delete (legacy.$jsonSchema.properties as Record<string, unknown>)['receipt'];
  await db.connection.db!.command({ collMod: 'invitations', validator: legacy });
  try {
    expect(await f.service.start()).toBe(false);
  } finally {
    await db.connection.db!.command({
      collMod: 'invitations',
      validator: workspaceCollectionValidators.invitations,
    });
  }
});
it('native validator rejects malformed receipt; existing encrypted links without receipt remain readable', async () => {
  const f = await fixture();
  await Invitation.create({
    workspaceId: f.workspace.id,
    createdByUserId: f.owner.user.id,
    ...encryptInvitation(f.workspace.id, keys),
  });
  expect(await f.service.read(f.owner.auth, f.workspace.id)).toMatchObject({ status: 'enabled' });
  await expect(
    Invitation.collection.updateOne(
      { workspaceId: f.workspace._id },
      { $set: { receipt: { operationId: 'bad' } } },
    ),
  ).rejects.toMatchObject({ code: 121 });
});

it('a durable PENDING membership removal and a revoked login cannot read or mutate invitations', async () => {
  const f = await fixture();
  await f.create();
  await Membership.updateOne(
    { workspaceId: f.workspace.id, userId: f.admin.user.id },
    {
      $set: {
        memberOperation: {
          operationId: randomUUID(),
          fingerprint: 'a'.repeat(64),
          actorUserId: f.owner.user.id,
          action: 'REMOVE',
          role: 'MEMBER',
          incarnation: 1,
          revision: 0,
          state: 'PENDING',
          startedAt: new Date(),
        },
      },
    },
  );
  expect((await request(f.app).get(f.path).set(f.headers(f.admin))).status).toBe(404);
  expect(
    (
      await request(f.app)
        .post(f.path + '/regenerate')
        .set(f.headers(f.admin))
        .send({ operationId: randomUUID(), expectedRevision: 0 })
    ).status,
  ).toBe(404);
  await AuthSession.updateOne(
    { _id: f.owner.auth.authSessionId },
    { $set: { revokedAt: new Date() } },
  );
  expect((await request(f.app).get(f.path).set(f.headers())).status).toBe(401);
  expect((await Invitation.findOne({ workspaceId: f.workspace.id }))!.revision).toBe(0);
});
it('hands SCRUM-101 a token checker on the caller transaction, rejects stale tokens after rotate', async () => {
  const f = await fixture(),
    previous = await f.create();
  const next = await f.service.mutate(f.owner.auth, f.workspace.id, 'ROTATE', {
    operationId: randomUUID(),
    expectedRevision: previous.revision,
  });
  await f.coordinator.run(
    { userId: f.owner.auth.userId, workspaceId: f.workspace.id },
    async (held) => {
      await db.transaction(async (session) => {
        await expect(
          f.service.currentTokenHeld(f.workspace.id, previous.token, held, session),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(next.current.status).toBe('enabled');
        if (next.current.status !== 'enabled') throw new Error('Expected enabled invitation');
        expect(
          await f.service.currentTokenHeld(f.workspace.id, next.current.token, held, session),
        ).toMatchObject({ revision: 1 });
      });
    },
  );
});
