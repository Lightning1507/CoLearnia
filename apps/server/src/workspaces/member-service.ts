import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type {
  AuthenticatedContext,
  MemberMutation,
  MemberOperation,
  MemberRoleMutation,
} from '@colearnia/contracts';
import {
  memberListQuerySchema,
  memberOperationSchema,
  memberPageSchema,
} from '@colearnia/contracts';
import type { Database } from '../lib/database.js';
import { isDatabaseUnavailableError } from '../lib/database.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { authModels } from '../auth/models.js';
import { workspaceModels, workspaceCollectionValidators } from './workspace-models.js';
import { allowsWorkspaceAction } from './access-policy.js';
import type { createWorkspaceAccessService } from './access-service.js';
import type { createAccessRevocationCoordinator } from './access-revocation.js';

export class MemberError extends Error {
  constructor(
    public readonly code:
      | 'CONFLICT'
      | 'NOT_FOUND'
      | 'FORBIDDEN'
      | 'VALIDATION_ERROR'
      | 'DEPENDENCY_UNAVAILABLE'
      | 'SERVER_BUSY',
  ) {
    super(code);
  }
}
type Operation = {
  operationId: string;
  fingerprint: string;
  actorUserId: string;
  action: 'ROLE' | 'REMOVE';
  role: 'ADMIN' | 'MEMBER';
  incarnation: number;
  revision: number;
  state: 'PENDING' | 'COMMITTED' | 'SETTLED';
  startedAt: Date;
};
type Row = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  userId: Types.ObjectId;
  incarnation: number;
  revision: number;
  role: 'OWNER' | 'ADMIN' | 'MEMBER';
  status: string;
  memberOperation?: Operation | null;
};
const maxTimeMS = 5000;
const id = (value: string) => value.toLowerCase();
export function memberFingerprint(
  workspaceId: string,
  userId: string,
  input: MemberMutation,
  role?: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        id(workspaceId),
        id(userId),
        id(input.operationId),
        id(input.expectedMembershipId),
        input.expectedIncarnation,
        input.expectedRevision,
        role ?? 'REMOVE',
      ]),
    )
    .digest('hex');
}
export function createMemberCursor(secret: string) {
  const sign = (value: string) =>
    createHmac('sha256', secret).update('member-list:').update(value).digest();
  return {
    encode(scope: string, after: string) {
      const data = Buffer.from(JSON.stringify([scope, after])).toString('base64url');
      return data + '.' + sign(data).toString('base64url');
    },
    decode(value: string, scope: string) {
      try {
        const [data, mac, extra] = value.split('.');
        if (!data || !mac || extra !== undefined) throw new Error();
        const signature = Buffer.from(mac, 'base64url');
        if (signature.length !== 32 || !timingSafeEqual(signature, sign(data))) throw new Error();
        const decoded: unknown = JSON.parse(Buffer.from(data, 'base64url').toString());
        if (
          !Array.isArray(decoded) ||
          decoded.length !== 2 ||
          decoded[0] !== scope ||
          typeof decoded[1] !== 'string' ||
          !/^[a-f0-9]{24}$/.test(decoded[1])
        )
          throw new Error();
        return decoded[1];
      } catch {
        throw new MemberError('VALIDATION_ERROR');
      }
    },
  };
}
export function createMemberService(options: {
  database: Database;
  coordinator: OperationCoordinator;
  access: ReturnType<typeof createWorkspaceAccessService>;
  revocations: ReturnType<typeof createAccessRevocationCoordinator>;
  indexesReady: () => boolean;
  cursorSecret: string;
}) {
  const { database, coordinator, access, revocations } = options;
  const { Membership } = workspaceModels(database.connection);
  const { User } = authModels(database.connection);
  const cursor = createMemberCursor(options.cursorSecret);
  let recovering: Promise<void> | undefined;
  let stopped = false;
  let ready = false;
  let recoveryAfter: Types.ObjectId | undefined;
  const inFlight = new Map<string, Promise<MemberOperation>>();
  function available() {
    if (!ready || !options.indexesReady() || !database.isConnected())
      throw new MemberError('DEPENDENCY_UNAVAILABLE');
  }
  function outcome(row: Row, cleanupPending = row.memberOperation?.state !== 'SETTLED') {
    const op = row.memberOperation!;
    const committed = op.state !== 'PENDING';
    return memberOperationSchema.parse({
      operationId: op.operationId,
      workspaceId: row.workspaceId.toHexString(),
      userId: row.userId.toHexString(),
      membershipId: row._id.toHexString(),
      incarnation: op.incarnation,
      action: op.action,
      status: committed ? 'completed' : 'pending',
      permissionRevoked: op.action === 'REMOVE' && committed,
      pendingInvalidated: op.action === 'REMOVE' && committed,
      cleanupPending,
    });
  }
  async function drive(row: Row): Promise<MemberOperation> {
    const op = row.memberOperation!;
    if (op.state === 'SETTLED') {
      await revocations.retireMembership(op.operationId);
      return outcome(row, false);
    }
    // Access was revoked before a later incarnation was admitted. Residual byte
    // cleanup belongs to the old adapter generation, never recapture this member.
    if (op.state === 'COMMITTED' && row.incarnation !== op.incarnation) {
      const cleanup = await revocations.retryCleanup(op.operationId);
      if (!cleanup || cleanup.cleanupPending) return outcome(row, true);
      await Membership.updateOne(
        {
          _id: row._id,
          incarnation: row.incarnation,
          'memberOperation.operationId': op.operationId,
          'memberOperation.fingerprint': op.fingerprint,
          'memberOperation.state': 'COMMITTED',
        },
        { $set: { 'memberOperation.state': 'SETTLED' } },
        { writeConcern: { w: 'majority' }, maxTimeMS },
      );
      await revocations.retireMembership(op.operationId);
      return outcome(row, false);
    }
    const running = inFlight.get(op.operationId);
    if (running) return running;
    if (inFlight.size >= 16) throw new MemberError('SERVER_BUSY');
    const scope = {
      _id: row._id,
      incarnation: op.incarnation,
      'memberOperation.operationId': op.operationId,
      'memberOperation.fingerprint': op.fingerprint,
    };
    async function readBack(): Promise<'committed' | 'not_committed' | 'unknown'> {
      const current = await Membership.findOne(scope)
        .readConcern('majority')
        .maxTimeMS(maxTimeMS)
        .lean();
      if (!current) return 'unknown';
      if (
        current.memberOperation?.state !== 'PENDING' &&
        current.status === 'REMOVED' &&
        current.revision === op.revision + 1
      )
        return 'committed';
      return current.status === 'ACTIVE' && current.revision === op.revision
        ? 'not_committed'
        : 'unknown';
    }
    const task = (async () => {
      const result = await revocations.revoke({
        userId: row.userId.toHexString(),
        event: {
          kind: 'WORKSPACE_MEMBERSHIP',
          workspaceId: row.workspaceId.toHexString(),
          userId: row.userId.toHexString(),
          membershipId: row._id.toHexString(),
          membershipIncarnation: op.incarnation,
          revision: op.revision,
          operationId: op.operationId,
        },
        persistence: {
          commitAfterMandatoryRevocation: true,
          async prepareHeld() {
            const current = await Membership.exists(scope)
              .readConcern('majority')
              .maxTimeMS(maxTimeMS);
            if (!current) throw new MemberError('CONFLICT');
            return { authSessionIds: [] };
          },
          async commitHeld() {
            // Single-document atomic CAS: receipt and membership change have one outcome.
            await Membership.updateOne(
              {
                ...scope,
                status: 'ACTIVE',
                revision: op.revision,
                'memberOperation.state': 'PENDING',
              },
              {
                $set: {
                  status: 'REMOVED',
                  removedAt: op.startedAt,
                  'memberOperation.state': 'COMMITTED',
                },
                $inc: { revision: 1 },
              },
              { writeConcern: { w: 'majority' }, maxTimeMS },
            );
            return (await readBack()) === 'committed' ? 'committed' : 'unknown';
          },
          reconcileHeld: readBack,
        },
      });
      if (result.permissionRevoked && result.pendingInvalidated) {
        // Completion of access revocation and remaining resource cleanup are separate.
        await Membership.updateOne(
          { ...scope, status: 'REMOVED', 'memberOperation.state': 'COMMITTED' },
          { $set: { 'memberOperation.state': result.cleanupPending ? 'COMMITTED' : 'SETTLED' } },
          { writeConcern: { w: 'majority' }, maxTimeMS },
        );
      }
      const current = await Membership.findOne(scope)
        .readConcern('majority')
        .maxTimeMS(maxTimeMS)
        .lean();
      if (!current) throw new MemberError('CONFLICT');
      if (current.memberOperation?.state === 'SETTLED')
        await revocations.retireMembership(op.operationId);
      return outcome(current, result.cleanupPending);
    })();
    inFlight.set(op.operationId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(op.operationId);
    }
  }
  async function recover() {
    if (!ready || !options.indexesReady() || !database.isConnected() || stopped) return;
    if (recovering) return recovering;
    recovering = (async () => {
      // Bounded pages and bounded service concurrency. Admission reads durable denies
      // independently, so one unavailable cleanup provider cannot grant access on restart.
      const deadline = Date.now() + 5000;
      const retried = await revocations.retryNextMembershipCleanup();
      if (
        retried &&
        !retried.result.cleanupPending &&
        retried.event.kind === 'WORKSPACE_MEMBERSHIP'
      ) {
        const event = retried.event;
        const target = {
          _id: event.membershipId,
          workspaceId: event.workspaceId,
          userId: event.userId,
        };
        await Membership.updateOne(
          {
            ...target,
            'memberOperation.operationId': event.operationId,
            'memberOperation.incarnation': event.membershipIncarnation,
            'memberOperation.revision': event.revision,
            'memberOperation.state': 'COMMITTED',
          },
          { $set: { 'memberOperation.state': 'SETTLED' } },
          { writeConcern: { w: 'majority' }, maxTimeMS },
        );
        // A zero-match write is not proof of settlement. Read back the exact
        // target before release; missing/unknown data retains its captured fence.
        const persisted = await Membership.findOne(target)
          .readConcern('majority')
          .maxTimeMS(maxTimeMS)
          .lean();
        const receipt = persisted?.memberOperation;
        const settled =
          receipt?.operationId === event.operationId &&
          receipt.incarnation === event.membershipIncarnation &&
          receipt.revision === event.revision &&
          receipt.state === 'SETTLED';
        const superseded =
          persisted &&
          receipt &&
          receipt.operationId !== event.operationId &&
          persisted.incarnation > event.membershipIncarnation &&
          persisted.revision > event.revision &&
          receipt.incarnation === persisted.incarnation &&
          receipt.revision > event.revision;
        if (settled || superseded) await revocations.retireMembership(retried.operationId);
      }
      if (Date.now() >= deadline || stopped) return;
      for (let page = 0; page < 1 && !stopped; page++) {
        const rows = await Membership.find({
          'memberOperation.state': { $in: ['PENDING', 'COMMITTED'] },
          ...(recoveryAfter ? { _id: { $gt: recoveryAfter } } : {}),
        })
          .sort({ _id: 1 })
          .limit(16)
          .maxTimeMS(maxTimeMS)
          .lean();
        for (const row of rows) {
          if (stopped) break;
          try {
            await drive(row);
          } catch {
            /* Retain durable denial for the next bounded sweep. */
          }
          recoveryAfter = row._id;
          if (Date.now() >= deadline) return;
        }
        if (rows.length < 16) recoveryAfter = undefined;
      }
    })();
    try {
      await recovering;
    } finally {
      recovering = undefined;
    }
  }
  return {
    // Call only after reviewed membership validators/indexes have passed preflight.
    async start() {
      if (!options.indexesReady() || !database.isConnected()) return;
      const info = await database.connection
        .db!.listCollections({ name: 'memberships' }, { nameOnly: false })
        .maxTimeMS(maxTimeMS)
        .next();
      ready =
        !!info &&
        info.options?.validationAction !== 'warn' &&
        info.options?.validationLevel !== 'off' &&
        isDeepStrictEqual(info.options?.validator, workspaceCollectionValidators.memberships);
      // Durable deny is checked by access-service before admission. Recovery runs
      // separately after runtime cleanup providers have been bound by composition.
      return ready;
    },
    recover,
    stop() {
      stopped = true;
      ready = false;
    },
    async list(auth: AuthenticatedContext, workspaceId: string, query: unknown) {
      available();
      const parsed = memberListQuerySchema.parse(query);
      return coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        const actor = await access.requireWorkspacePermissionHeld(
          { identity: auth, workspaceId, action: 'read' },
          held,
        );
        const scope = [
          workspaceId,
          auth.userId,
          actor.membership.id,
          actor.membership.incarnation,
        ].join(':');
        const after = parsed.after ? cursor.decode(parsed.after, scope) : undefined;
        const rows = await Membership.find({
          workspaceId,
          status: 'ACTIVE',
          removedAt: null,
          ...(after ? { _id: { $gt: after } } : {}),
        })
          .select('_id workspaceId userId role status incarnation revision memberOperation')
          .sort({ _id: 1 })
          .limit(parsed.limit + 1)
          .maxTimeMS(maxTimeMS)
          .lean();
        const selected = rows.slice(0, parsed.limit);
        const users = await User.find({
          _id: { $in: selected.map((row) => row.userId) },
          status: 'ACTIVE',
        })
          .select('_id displayName')
          .maxTimeMS(maxTimeMS)
          .lean();
        const names = new Map(users.map((user) => [user._id.toHexString(), user.displayName]));
        const state = {
          workspace: {
            id: workspaceId,
            ownerId: actor.membership.role === 'OWNER' ? auth.userId : '',
            deleted: false,
          },
          membership: actor.membership,
        };
        // Check permissions again after I/O; do not retain client role as authority.
        await access.requireWorkspacePermissionHeld(
          { identity: auth, workspaceId, action: 'read' },
          held,
        );
        return memberPageSchema.parse({
          items: selected
            .filter(
              (row) =>
                row.memberOperation?.state !== 'PENDING' && names.has(row.userId.toHexString()),
            )
            .map((row) => {
              const target = {
                id: row._id.toHexString(),
                workspaceId,
                userId: row.userId.toHexString(),
                role: row.role,
                status: row.status as 'ACTIVE',
                incarnation: row.incarnation,
                revision: row.revision,
              };
              return {
                userId: target.userId,
                membershipId: target.id,
                incarnation: target.incarnation,
                revision: target.revision,
                displayName: names.get(target.userId),
                role: target.role,
                canChangeRole: allowsWorkspaceAction(state, auth.userId, 'changeRole', target),
                canRemove: allowsWorkspaceAction(state, auth.userId, 'removeMember', target),
              };
            }),
          nextCursor:
            rows.length > parsed.limit
              ? cursor.encode(scope, selected.at(-1)!._id.toHexString())
              : null,
        });
      });
    },
    async mutate(
      auth: AuthenticatedContext,
      workspaceId: string,
      userId: string,
      input: MemberMutation | MemberRoleMutation,
    ) {
      available();
      const role = 'role' in input ? input.role : undefined;
      const digest = memberFingerprint(workspaceId, userId, input, role);
      const operationId = id(input.operationId);
      let prepared: Row | undefined;
      try {
        prepared = await coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
          // Authorize workspace visibility before looking up any operation outcome.
          await access.requireWorkspacePermissionHeld(
            { identity: auth, workspaceId, action: 'read' },
            held,
          );
          const prior = await Membership.findOne({ 'memberOperation.operationId': operationId })
            .maxTimeMS(maxTimeMS)
            .lean();
          if (prior) {
            const op = prior.memberOperation!;
            if (
              op.actorUserId !== auth.userId ||
              op.fingerprint !== digest ||
              prior.workspaceId.toHexString() !== workspaceId
            )
              throw new MemberError('CONFLICT');
            await access.requireWorkspacePermissionHeld(
              { identity: auth, workspaceId, action: 'createChannel' },
              held,
            );
            return prior;
          }
          const permission = await access.requireWorkspacePermissionHeld(
            {
              identity: auth,
              workspaceId,
              action: role ? 'changeRole' : 'removeMember',
              targetUserId: userId,
            },
            held,
          );
          const target = permission.targetMembership!;
          if (
            target.id !== id(input.expectedMembershipId) ||
            target.incarnation !== input.expectedIncarnation ||
            target.revision !== input.expectedRevision ||
            target.revision === Number.MAX_SAFE_INTEGER
          )
            throw new MemberError('CONFLICT');
          // Reject before accepting a durable deny when this runtime has no
          // cleanup path. Previously accepted intents still recover after binding.
          if (!role && !revocations.isCleanupReady())
            throw new MemberError('DEPENDENCY_UNAVAILABLE');
          const operation: Operation = {
            operationId,
            fingerprint: digest,
            actorUserId: auth.userId,
            action: role ? 'ROLE' : 'REMOVE',
            role: role ?? 'MEMBER',
            incarnation: target.incarnation,
            revision: target.revision,
            state: role ? 'SETTLED' : 'PENDING',
            startedAt: new Date(),
          };
          return database.transaction(async (session) => {
            const result = await Membership.findOneAndUpdate(
              {
                _id: target.id,
                workspaceId,
                userId,
                status: 'ACTIVE',
                incarnation: target.incarnation,
                revision: target.revision,
                $or: [
                  { memberOperation: { $exists: false } },
                  { 'memberOperation.state': { $in: ['COMMITTED', 'SETTLED'] } },
                ],
              },
              {
                $set: { memberOperation: operation, ...(role ? { role } : {}) },
                ...(role ? { $inc: { revision: 1 } } : {}),
              },
              { session, returnDocument: 'after', maxTimeMS },
            ).lean();
            if (!result) throw new MemberError('CONFLICT');
            return result;
          });
        });
      } catch (error) {
        if (isDatabaseUnavailableError(error)) throw new MemberError('DEPENDENCY_UNAVAILABLE');
        throw error; // Unknown transaction outcome: UI reads back the same operation, never invents success.
      }
      return role ? outcome(prepared, false) : drive(prepared);
    },
    async readOperation(auth: AuthenticatedContext, workspaceId: string, operationId: string) {
      available();
      const row = await coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        await access.requireWorkspacePermissionHeld(
          { identity: auth, workspaceId, action: 'createChannel' },
          held,
        );
        const row = await Membership.findOne({
          workspaceId,
          'memberOperation.operationId': id(operationId),
          'memberOperation.actorUserId': auth.userId,
        })
          .maxTimeMS(maxTimeMS)
          .lean();
        if (!row) throw new MemberError('NOT_FOUND');
        return row;
      });
      // GET reads only. Background recovery owns progress even if this actor/tab is gone.
      return outcome(row);
    },
  };
}
