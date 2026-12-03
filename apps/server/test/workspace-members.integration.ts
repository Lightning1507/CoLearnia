import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/lib/database.js';
import { authModels } from '../src/auth/models.js';
import { hashAuthToken } from '../src/auth/session-credentials.js';
import {
  workspaceModels,
  workspaceCollectionValidators,
} from '../src/workspaces/workspace-models.js';
import { createWorkspaceAccessService } from '../src/workspaces/access-service.js';
import { createAccessRevocationCoordinator } from '../src/workspaces/access-revocation.js';
import { createOperationCoordinator } from '../src/lib/operation-coordinator.js';
import { createTextSyncRegistry } from '../src/messaging/text-sync.js';
import { createChannelCreator } from '../src/workspaces/create-channel.js';
import { createMemberService } from '../src/workspaces/member-service.js';
import { testReplicaUri } from './replica-uri.js';
import type { MemberMutation } from '@colearnia/contracts';

const name = `colearnia_test_scrum102_${randomUUID().replaceAll('-', '')}`;
const db = createDatabase(testReplicaUri(name));
const { User, AuthSession } = authModels(db.connection);
const { Membership, Workspace } = workspaceModels(db.connection);
let owns = false;
beforeAll(async () => {
  await db.connect();
  expect(db.connection.name).toBe(name);
  owns = true;
  for (const model of [User, AuthSession, Membership, Workspace]) {
    await model.createCollection();
    await model.createIndexes();
  }
  await db.connection.db!.command({
    collMod: 'memberships',
    validator: workspaceCollectionValidators.memberships,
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
  const user = await User.create({
    emailNormalized: `${randomUUID()}@example.test`,
    displayName: 'Thành viên thử',
    passwordHash: 'test-only-unusable-hash',
  });
  const expiresAt = new Date(Date.now() + 120000);
  const auth = await AuthSession.create({
    userId: user._id,
    tokenHash: hashAuthToken(randomBytes(32).toString('base64url')),
    expiresAt,
  });
  return {
    user,
    auth: { userId: user.id, authSessionId: auth.id, expiresAt: expiresAt.toISOString() },
  };
}
function runtime(options: { unbound?: boolean; bounded?: boolean } = {}) {
  const coordinator = createOperationCoordinator();
  let cleanup = true;
  const messaging = {
    fence: vi.fn(() => ({ throughResourceGeneration: 0 })),
    revoke: vi.fn(async ({ revocationId }: { revocationId: string }) =>
      cleanup
        ? { status: 'completed' as const, revocationId }
        : { status: 'blocked' as const, revocationId, retryRequired: true as const },
    ),
  };
  const live = {
    revoke: vi.fn(async (event: { operationId: string }) => ({
      operationId: event.operationId,
      permissionRevoked: cleanup,
      pendingInvalidated: cleanup,
      cleanupPending: !cleanup,
    })),
  };
  const sync = options.bounded
    ? createTextSyncRegistry('test-only-secret', {
        subscriptions: 2,
        perUser: 2,
        leaseMs: 1000,
        revocationRecords: 1,
      })
    : undefined;
  const revocations = createAccessRevocationCoordinator({
    coordinator,
    ...(options.unbound ? {} : { messaging: sync?.revocation ?? messaging, live }),
    ...(options.bounded ? { maxOperations: 1 } : {}),
  });
  const access = createWorkspaceAccessService(
    db,
    coordinator,
    () => true,
    revocations.barrier,
    'test-cursor-secret',
  );
  const service = createMemberService({
    database: db,
    coordinator,
    access,
    revocations,
    indexesReady: () => true,
    cursorSecret: 'test-cursor-secret',
  });
  return {
    service,
    coordinator,
    access,
    revocations,
    messaging,
    live,
    setCleanup(value: boolean) {
      cleanup = value;
    },
  };
}
async function fixture(rt = runtime()) {
  const owner = await user(),
    admin = await user(),
    member = await user();
  const workspace = await Workspace.create({ name: 'Thử thành viên', ownerId: owner.user._id });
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
  await rt.service.start();
  async function input(userId = member.user.id): Promise<MemberMutation> {
    const target = await Membership.findOne({ workspaceId: workspace._id, userId }).lean();
    return {
      operationId: randomUUID(),
      expectedMembershipId: target!._id.toHexString(),
      expectedIncarnation: target!.incarnation,
      expectedRevision: target!.revision,
    };
  }
  return { owner, admin, member, workspace, ...rt, input };
}
it.each(['foreground', 'recovery'] as const)(
  'recovers a lost SETTLED write ACK in %s without browser replay or recapturing fences',
  async (phase) => {
    const f = await fixture(runtime({ bounded: true }));
    const input = await f.input();
    if (phase === 'recovery') {
      f.live.revoke.mockResolvedValueOnce({
        operationId: input.operationId,
        permissionRevoked: true,
        pendingInvalidated: true,
        cleanupPending: true,
      });
      await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
    }
    const update = Membership.collection.updateOne.bind(Membership.collection);
    let lost = false;
    const fault = vi
      .spyOn(Membership.collection, 'updateOne')
      .mockImplementation(async (...args) => {
        const result = await update(...args);
        const body = args[1] as { $set?: Record<string, unknown> };
        if (!lost && body.$set?.['memberOperation.state'] === 'SETTLED') {
          lost = true;
          throw new Error('Synthetic lost ACK after real SETTLED write');
        }
        return result;
      });
    try {
      await expect(
        phase === 'foreground'
          ? f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input)
          : f.service.recover(),
      ).rejects.toThrow('Synthetic lost ACK');
    } finally {
      fault.mockRestore();
    }
    expect(lost).toBe(true);
    expect((await Membership.findById(input.expectedMembershipId))!).toMatchObject({
      status: 'REMOVED',
      revision: 1,
      memberOperation: expect.objectContaining({
        operationId: input.operationId,
        state: 'SETTLED',
      }),
    });
    expect(f.revocations.metrics().operations).toBe(1);
    const cleanupCalls = f.live.revoke.mock.calls.length;
    // Unknown read-back cannot release a fence merely because update matched zero.
    const unavailable = vi.spyOn(Membership.collection, 'findOne').mockImplementation(async () => {
      throw new Error('Synthetic majority read unavailable');
    });
    try {
      await expect(f.service.recover()).rejects.toThrow('Synthetic majority read');
    } finally {
      unavailable.mockRestore();
    }
    expect(f.revocations.metrics().operations).toBe(1);
    await f.service.recover();
    await f.service.recover();
    expect(f.revocations.metrics().operations).toBe(0);
    expect(f.live.revoke).toHaveBeenCalledTimes(cleanupCalls);
    expect((await Membership.findById(input.expectedMembershipId))!.revision).toBe(1);
    await expect(f.access.openWorkspace(f.member.auth, f.workspace.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // A later legitimate incarnation can kick again within the same one-slot budget.
    await Membership.updateOne(
      { _id: input.expectedMembershipId },
      {
        $set: { status: 'ACTIVE', removedAt: null },
        $inc: { incarnation: 1, revision: 1 },
      },
    );
    expect(
      (await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, await f.input()))
        .status,
    ).toBe('completed');
    expect(f.revocations.metrics().operations).toBe(0);
  },
);

it('lists current members in bounded scoped pages, rejects forged/cross-actor cursors, returns no credentials', async () => {
  const f = await fixture();
  const page = await f.service.list(f.member.auth, f.workspace.id, { limit: 1 });
  expect(page.items).toHaveLength(1);
  expect(page.nextCursor).toBeTruthy();
  expect(page.items[0]).not.toHaveProperty('email');
  expect(page.items[0]).not.toHaveProperty('passwordHash');
  const next = await f.service.list(f.member.auth, f.workspace.id, {
    limit: 2,
    after: page.nextCursor,
  });
  expect(next.items).toHaveLength(2);
  expect(next.items.map((x) => x.membershipId)).not.toContain(page.items[0]!.membershipId);
  await expect(
    f.service.list(f.owner.auth, f.workspace.id, { after: page.nextCursor }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  await expect(
    f.service.list(f.member.auth, f.workspace.id, { after: page.nextCursor + 'x' }),
  ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(page.items.every((x) => !x.canRemove && !x.canChangeRole)).toBe(true);
});
it('only owner changes role, records a replayable CAS receipt and never invokes content cleanup', async () => {
  const f = await fixture(),
    input = { ...(await f.input()), role: 'ADMIN' as const };
  await expect(
    f.service.mutate(f.admin.auth, f.workspace.id, f.member.user.id, input),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await expect(
    f.service.mutate(f.member.auth, f.workspace.id, f.member.user.id, input),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(
    (await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input)).status,
  ).toBe('completed');
  expect((await Membership.findById(input.expectedMembershipId))!.role).toBe('ADMIN');
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  expect((await Membership.findById(input.expectedMembershipId))!.revision).toBe(1);
  expect(f.messaging.revoke).not.toHaveBeenCalled();
  expect(f.live.revoke).not.toHaveBeenCalled();
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, { ...input, role: 'MEMBER' }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, {
      ...input,
      operationId: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: 'CONFLICT' });
});
it('admin can remove MEMBER, cannot remove OWNER/ADMIN/self; exact replay only', async () => {
  const f = await fixture();
  for (const actor of [f.owner, f.admin])
    await expect(
      f.service.mutate(f.admin.auth, f.workspace.id, actor.user.id, await f.input(actor.user.id)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  const input = await f.input();
  const result = await f.service.mutate(f.admin.auth, f.workspace.id, f.member.user.id, input);
  expect(result).toMatchObject({
    status: 'completed',
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: false,
  });
  expect((await Membership.findById(input.expectedMembershipId))!.status).toBe('REMOVED');
  expect(f.live.revoke).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: 'WORKSPACE_MEMBERSHIP',
      workspaceId: f.workspace.id,
      membershipIncarnation: 1,
    }),
  );
  expect(await f.service.readOperation(f.admin.auth, f.workspace.id, input.operationId)).toEqual(
    result,
  );
  await f.service.mutate(f.admin.auth, f.workspace.id, f.member.user.id, input);
  expect(f.live.revoke).toHaveBeenCalledTimes(1);
  await expect(f.access.openWorkspace(f.member.auth, f.workspace.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});
it('pending cleanup keeps durable deny even with a fresh runtime; recovery resumes the accepted target', async () => {
  const f = await fixture(),
    input = await f.input();
  f.setCleanup(false);
  expect(
    (await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input)).status,
  ).toBe('pending');
  expect((await Membership.findById(input.expectedMembershipId))!.status).toBe('ACTIVE');
  const second = runtime();
  second.setCleanup(false);
  await second.service.start();
  await expect(second.access.openWorkspace(f.member.auth, f.workspace.id)).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
  second.setCleanup(true);
  await second.service.recover();
  expect(
    (await second.service.readOperation(f.owner.auth, f.workspace.id, input.operationId)).status,
  ).toBe('completed');
});
it('kick does not revoke auth or other Workspace; rejoin incarnation survives old replay', async () => {
  const f = await fixture(),
    input = await f.input();
  const other = await Workspace.create({ name: 'Workspace khác', ownerId: f.member.user._id });
  await Membership.create({
    workspaceId: other._id,
    userId: f.member.user._id,
    role: 'OWNER',
    joinedAt: new Date(),
  });
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  expect((await f.access.openWorkspace(f.member.auth, other.id)).id).toBe(other.id);
  expect((await AuthSession.findById(f.member.auth.authSessionId))!.revokedAt).toBeNull();
  await Membership.updateOne(
    { _id: input.expectedMembershipId },
    {
      $set: { status: 'ACTIVE', removedAt: null, role: 'MEMBER' },
      $inc: { incarnation: 1, revision: 1 },
    },
  );
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  expect((await Membership.findById(input.expectedMembershipId))!.status).toBe('ACTIVE');
  expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
});
it('concurrent role commands cannot both overwrite the same revision', async () => {
  const f = await fixture();
  const input = await f.input();
  const results = await Promise.allSettled(
    [1, 2].map(() =>
      f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, {
        ...input,
        operationId: randomUUID(),
        role: 'ADMIN',
      }),
    ),
  );
  expect(results.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((x) => x.status === 'rejected')).toHaveLength(1);
});
it('read-back cannot enumerate an operation as another member/admin or another Workspace', async () => {
  const f = await fixture(),
    input = await f.input();
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, {
    ...input,
    role: 'ADMIN',
  });
  await expect(
    f.service.readOperation(f.admin.auth, f.workspace.id, input.operationId),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(f.service.list((await user()).auth, f.workspace.id, {})).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

it('reconciles an accepted kick after actor loses ADMIN, without requiring its browser to stay open', async () => {
  const f = await fixture(),
    input = await f.input();
  f.setCleanup(false);
  expect(
    (await f.service.mutate(f.admin.auth, f.workspace.id, f.member.user.id, input)).status,
  ).toBe('pending');
  await f.service.mutate(f.owner.auth, f.workspace.id, f.admin.user.id, {
    ...(await f.input(f.admin.user.id)),
    role: 'MEMBER',
  });
  await expect(
    f.service.readOperation(f.admin.auth, f.workspace.id, input.operationId),
  ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  f.setCleanup(true);
  await f.service.recover();
  expect((await Membership.findById(input.expectedMembershipId))!.status).toBe('REMOVED');
});
it('aborted mutation leaves no role change or receipt and can be retried safely', async () => {
  const f = await fixture(),
    input = { ...(await f.input()), role: 'ADMIN' as const };
  const update = Membership.collection.findOneAndUpdate.bind(Membership.collection);
  let lose = true;
  const fault = vi
    .spyOn(Membership.collection, 'findOneAndUpdate')
    .mockImplementation(async (...args) => {
      const result = await update(...args);
      // A post-write callback error makes the whole transaction abort, so this case
      // verifies rollback rather than claiming it is an unknown COMMIT simulation.
      if (lose) {
        lose = false;
        throw new Error('Synthetic write callback failure');
      }
      return result;
    });
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input),
  ).rejects.toThrow();
  fault.mockRestore();
  expect((await Membership.findById(input.expectedMembershipId))!.role).toBe('MEMBER');
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  expect((await Membership.findById(input.expectedMembershipId))!.revision).toBe(1);
});
it('startup fails closed without the reviewed validator, even if callers claim indexes are ready', async () => {
  const f = await fixture();
  await db.connection.db!.command({
    collMod: 'memberships',
    validator: {},
    validationLevel: 'off',
  });
  try {
    const restarted = runtime();
    expect(await restarted.service.start()).toBe(false);
    await expect(restarted.service.list(f.owner.auth, f.workspace.id, {})).rejects.toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
    });
  } finally {
    await db.connection.db!.command({
      collMod: 'memberships',
      validator: workspaceCollectionValidators.memberships,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
});

it('unknown ACK after real transaction COMMIT is recovered by exact receipt without a second role write', async () => {
  const f = await fixture(),
    input = { ...(await f.input()), role: 'ADMIN' as const };
  const original = db.transaction.bind(db);
  let lost = false;
  const fault = vi
    .spyOn(db, 'transaction')
    .mockImplementation(async (...args: Parameters<typeof db.transaction>) => {
      const value = await original(...args);
      if (!lost && value && typeof value === 'object' && 'memberOperation' in value) {
        lost = true;
        throw new Error('Synthetic response lost after real COMMIT');
      }
      return value;
    });
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input),
  ).rejects.toThrow();
  fault.mockRestore();
  expect(
    (await f.service.readOperation(f.owner.auth, f.workspace.id, input.operationId)).status,
  ).toBe('completed');
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  expect((await Membership.findById(input.expectedMembershipId))!.revision).toBe(1);
});

it('explicit provisioning check is read-only and apply only installs the reviewed schema/index delta', async () => {
  const { spawn } = await import('node:child_process');
  const { resolve } = await import('node:path');
  const previous = structuredClone(workspaceCollectionValidators.memberships);
  delete (previous.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)['memberOperation'];
  // Historical pre-SCRUM-102 baseline predates both receipt extensions.
  delete (previous.$and[0]!.$jsonSchema!.properties as Record<string, unknown>)['joinReceipt'];
  await db.connection.db!.command({
    collMod: 'memberships',
    validator: previous,
    validationLevel: 'strict',
    validationAction: 'error',
  });
  async function run(mode: string) {
    return new Promise<{ code: number | null; output: string }>((resolveRun, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', 'scripts/member-preflight.ts', mode],
        {
          cwd: resolve('apps/server'),
          env: { ...process.env, MONGO_URI: testReplicaUri(name) },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      let output = '';
      child.stdout.on('data', (data) => {
        output += String(data);
      });
      child.stderr.on('data', (data) => {
        output += String(data);
      });
      child.once('error', reject);
      child.once('exit', (code) => resolveRun({ code, output }));
      child.stdin.end(mode === 'apply' ? 'APPLY\n' : '');
    });
  }
  try {
    const checked = await run('check');
    expect(checked.code).toBe(1);
    expect(checked.output).toContain('validator: not ready');
    const before = await db.connection
      .db!.listCollections({ name: 'memberships' }, { nameOnly: false })
      .next();
    expect(before!.options?.validator).toEqual(previous);
    const applied = await run('apply');
    expect(applied.code).toBe(0);
    expect(applied.output).toContain('validator/indexes verified');
    const ready = await run('check');
    expect(ready.code).toBe(0);
    expect(ready.output).toContain('member indexes: ready; validator: ready');
    const f = runtime();
    expect(await f.service.start()).toBe(true);
  } finally {
    await db.connection.db!.command({
      collMod: 'memberships',
      validator: workspaceCollectionValidators.memberships,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
});

it('completes membership revoke with residual cleanup and settles it on bounded recovery', async () => {
  const f = await fixture(),
    input = await f.input();
  f.live.revoke.mockResolvedValueOnce({
    operationId: input.operationId,
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: true,
  });
  expect(
    await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input),
  ).toMatchObject({
    status: 'completed',
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: true,
  });
  expect((await Membership.findById(input.expectedMembershipId))!).toMatchObject({
    status: 'REMOVED',
    revision: 1,
    memberOperation: expect.objectContaining({ state: 'COMMITTED' }),
  });
  expect(
    await f.service.readOperation(f.owner.auth, f.workspace.id, input.operationId),
  ).toMatchObject({ status: 'completed', cleanupPending: true });
  await f.service.recover();
  expect(
    await f.service.readOperation(f.owner.auth, f.workspace.id, input.operationId),
  ).toMatchObject({ status: 'completed', cleanupPending: false });
  expect((await Membership.findById(input.expectedMembershipId))!.revision).toBe(1);
  expect(f.messaging.fence).toHaveBeenCalledOnce();
});
it('residual cleanup after rejoin uses only a captured operation; restart never fences the new incarnation', async () => {
  const f = await fixture(),
    input = await f.input();
  f.live.revoke.mockResolvedValueOnce({
    operationId: input.operationId,
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: true,
  });
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  await Membership.updateOne(
    { _id: input.expectedMembershipId },
    { $set: { status: 'ACTIVE', removedAt: null }, $inc: { incarnation: 1, revision: 1 } },
  );
  const second = runtime();
  await second.service.start();
  await second.service.recover();
  expect(second.messaging.fence).not.toHaveBeenCalled();
  expect(second.live.revoke).not.toHaveBeenCalled();
  expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
  await f.service.recover();
  expect(f.messaging.fence).toHaveBeenCalledOnce();
  expect(f.live.revoke.mock.calls.every(([value]) => value.operationId === input.operationId)).toBe(
    true,
  );
  expect((await Membership.findById(input.expectedMembershipId))!).toMatchObject({
    status: 'ACTIVE',
    incarnation: 2,
    revision: 2,
    memberOperation: expect.objectContaining({ state: 'SETTLED' }),
  });
  expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
});
it('stale confirmation after another admin removed the target has no write or receipt for the rejected operation', async () => {
  const f = await fixture(),
    stale = await f.input();
  await f.service.mutate(f.admin.auth, f.workspace.id, f.member.user.id, await f.input());
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, stale),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(
    f.service.readOperation(f.owner.auth, f.workspace.id, stale.operationId),
  ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect((await Membership.findById(stale.expectedMembershipId))!.revision).toBe(1);
});

it('reconciles captured residual cleanup even after a new role operation replaces its DB receipt', async () => {
  const f = await fixture(),
    input = await f.input();
  f.live.revoke.mockResolvedValueOnce({
    operationId: input.operationId,
    permissionRevoked: true,
    pendingInvalidated: true,
    cleanupPending: true,
  });
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
  await Membership.updateOne(
    { _id: input.expectedMembershipId },
    { $set: { status: 'ACTIVE', removedAt: null }, $inc: { incarnation: 1, revision: 1 } },
  );
  const roleInput = { ...(await f.input()), role: 'ADMIN' as const };
  await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, roleInput);
  await f.service.recover();
  expect(f.live.revoke).toHaveBeenCalledTimes(2);
  expect(f.messaging.fence).toHaveBeenCalledOnce();
  expect((await Membership.findById(input.expectedMembershipId))!).toMatchObject({
    status: 'ACTIVE',
    role: 'ADMIN',
    incarnation: 2,
    revision: 3,
    memberOperation: expect.objectContaining({
      operationId: roleInput.operationId,
      state: 'SETTLED',
    }),
  });
  expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
});

it('fresh channel creator denies a PENDING admin before recovery installs any RAM fence', async () => {
  const f = await fixture();
  f.setCleanup(false);
  const input = await f.input(f.admin.user.id);
  expect(
    (await f.service.mutate(f.owner.auth, f.workspace.id, f.admin.user.id, input)).status,
  ).toBe('pending');
  const fresh = runtime();
  const createConversation = vi.fn();
  const create = createChannelCreator({
    database: db,
    coordinator: fresh.coordinator,
    barrier: fresh.revocations.barrier,
    indexesReady: () => true,
    createConversation,
  });
  for (const type of ['TEXT', 'LIVE']) {
    await expect(
      create(
        { name: 'Denied', type, accessMode: 'WORKSPACE', requestId: randomUUID() },
        f.workspace.id,
        f.admin.auth,
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  }
  expect(createConversation).not.toHaveBeenCalled();
  expect(fresh.revocations.metrics().operations).toBe(0);
});

it('missing cleanup adapters reject kick before intent, while role changes remain available', async () => {
  const f = await fixture(runtime({ unbound: true }));
  const input = await f.input();
  await expect(
    f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input),
  ).rejects.toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE' });
  expect(f.revocations.metrics().operations).toBe(0);
  await f.service.recover();
  const row = await Membership.findById(input.expectedMembershipId).lean();
  expect(row).toMatchObject({ status: 'ACTIVE', revision: input.expectedRevision });
  expect(row?.memberOperation).toBeUndefined();
  expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
  expect(
    (
      await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, {
        ...input,
        role: 'ADMIN',
      })
    ).status,
  ).toBe('completed');
});

it('durably settled kicks release real TEXT fences and coordinator slots beyond a one-entry budget', async () => {
  const f = await fixture(runtime({ bounded: true }));
  for (let attempt = 0; attempt < 4; attempt++) {
    const input = await f.input();
    const result = await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input);
    expect(result).toMatchObject({ status: 'completed', cleanupPending: false });
    expect((await Membership.findById(input.expectedMembershipId))?.memberOperation?.state).toBe(
      'SETTLED',
    );
    expect(f.revocations.metrics().operations).toBe(0);
    await expect(f.access.openWorkspace(f.member.auth, f.workspace.id)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    // Test-owned rejoin simulates the next incarnation under the same serialized flow.
    await Membership.updateOne(
      { _id: input.expectedMembershipId },
      {
        $set: { status: 'ACTIVE', removedAt: null },
        $inc: { incarnation: 1, revision: 1 },
      },
    );
    expect((await f.access.openWorkspace(f.member.auth, f.workspace.id)).id).toBe(f.workspace.id);
    expect(await f.service.mutate(f.owner.auth, f.workspace.id, f.member.user.id, input)).toEqual(
      result,
    );
    expect(f.revocations.metrics().operations).toBe(0);
  }
  const result = await f.revocations.revoke({
    userId: f.member.user.id,
    event: {
      kind: 'AUTH_SESSION',
      operationId: randomUUID(),
      revision: 0,
      authSessionId: f.member.auth.authSessionId,
    },
    persistence: {
      prepareHeld: async () => ({ authSessionIds: [] }),
      commitHeld: async () => 'committed',
      reconcileHeld: async () => 'committed',
    },
  });
  expect(result).toMatchObject({ permissionRevoked: true, cleanupPending: false });
});
