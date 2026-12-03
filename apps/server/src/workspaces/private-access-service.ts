import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type { AuthenticatedContext, PrivateAccessMutation } from '@colearnia/contracts';
import {
  privateAccessOperationSchema,
  privateAccessPageSchema,
  privateAccessQuerySchema,
} from '@colearnia/contracts';
import type { Database } from '../lib/database.js';
import { isDatabaseUnavailableError } from '../lib/database.js';
import { preflightIndexes } from '../lib/database-preflight.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import { authModels } from '../auth/models.js';
import { workspaceModels, hasPendingMembershipRemoval } from './workspace-models.js';
import {
  channelModels,
  channelCollectionValidators,
  privateAccessIndexRequirements,
} from './channel-models.js';
import { createMemberCursor } from './member-service.js';
import { WorkspaceAccessError } from './access-service.js';
import type { createWorkspaceAccessService } from './access-service.js';
import type { createAccessRevocationCoordinator } from './access-revocation.js';

export class PrivateAccessError extends Error {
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
type Receipt = {
  revocationId: string;
  operationId: string;
  fingerprint: string;
  actorUserId: string;
  userId: string;
  incarnation: number;
  revision: number;
  action: 'ADD' | 'REMOVE';
  state: 'PENDING' | 'COMMITTED' | 'SETTLED';
  startedAt: Date;
};
type Row = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  channelId: Types.ObjectId;
  membershipId: Types.ObjectId;
  membershipIncarnation: number;
  revokedAt?: Date | null;
  grantOperation?: Receipt | null;
};
const maxTimeMS = 5000;
export function privateAccessFingerprint(
  workspaceId: string,
  channelId: string,
  membershipId: string,
  action: string,
  input: PrivateAccessMutation,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        workspaceId,
        channelId,
        membershipId,
        action,
        input.operationId.toLowerCase(),
        input.expectedIncarnation,
        input.expectedMembershipRevision,
        input.expectedChannelRevision,
      ]),
    )
    .digest('hex');
}
// Domain-separate internal cleanup IDs from client operation IDs used by other
// mutation services sharing the same revocation ledger.
export function privateAccessRevocationId(operationId: string) {
  const bytes = createHash('sha256')
    .update('private-access:')
    .update(operationId.toLowerCase())
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 128;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
export function createPrivateAccessService(options: {
  database: Database;
  coordinator: OperationCoordinator;
  access: ReturnType<typeof createWorkspaceAccessService>;
  revocations: ReturnType<typeof createAccessRevocationCoordinator>;
  indexesReady: () => boolean;
  cursorSecret: string;
}) {
  const { database, coordinator, access, revocations } = options;
  const { Channel, ChannelAccessGrant: Grant } = channelModels(database.connection);
  const { Membership } = workspaceModels(database.connection);
  const { User } = authModels(database.connection);
  // Domain separation from the member-list cursor, even with the same secret.
  const cursor = createMemberCursor('private-access:' + options.cursorSecret);
  let ready = false,
    stopped = false;
  let recovering: Promise<void> | undefined;
  let recoveryAfter: Types.ObjectId | undefined;
  const inFlight = new Map<string, Promise<ReturnType<typeof outcome>>>();
  function available() {
    if (!ready || stopped || !options.indexesReady() || !database.isConnected())
      throw new PrivateAccessError('DEPENDENCY_UNAVAILABLE');
  }
  async function authorize(
    auth: AuthenticatedContext,
    workspaceId: string,
    channelId: string,
    held: CoordinationContext,
  ) {
    // Do not resolve content access here: an outstanding self-revoke must not
    // prevent an administrator from managing channel metadata/receipts.
    const actor = await access.requireWorkspacePermissionHeld(
      { identity: auth, workspaceId, action: 'createChannel' },
      held,
    );
    const channel = await Channel.findOne({
      _id: channelId,
      workspaceId,
      accessMode: 'PRIVATE',
      deletedAt: null,
    })
      .maxTimeMS(maxTimeMS)
      .lean();
    if (!channel) throw new PrivateAccessError('NOT_FOUND');
    return { actor, channel };
  }
  function outcome(row: Row) {
    const op = row.grantOperation!;
    const committed = op.state !== 'PENDING';
    return privateAccessOperationSchema.parse({
      operationId: op.operationId,
      workspaceId: row.workspaceId.toHexString(),
      channelId: row.channelId.toHexString(),
      membershipId: row.membershipId.toHexString(),
      incarnation: op.incarnation,
      action: op.action,
      status: committed ? 'completed' : 'pending',
      permissionRevoked: op.action === 'REMOVE' && committed,
      pendingInvalidated: op.action === 'REMOVE' && committed,
      cleanupPending: op.state !== 'SETTLED',
    });
  }
  function exact(row: Row) {
    return {
      _id: row._id,
      'grantOperation.operationId': row.grantOperation!.operationId,
      'grantOperation.fingerprint': row.grantOperation!.fingerprint,
      membershipIncarnation: row.grantOperation!.incarnation,
    };
  }
  async function settleCaptured(event: {
    operationId: string;
    channelId: string;
    membershipId: string;
    membershipIncarnation: number;
    revision: number;
  }) {
    const scope = { channelId: event.channelId, membershipId: event.membershipId };
    await Grant.updateOne(
      {
        ...scope,
        'grantOperation.revocationId': event.operationId,
        'grantOperation.revision': event.revision,
        'grantOperation.incarnation': event.membershipIncarnation,
        'grantOperation.state': 'COMMITTED',
      },
      { $set: { 'grantOperation.state': 'SETTLED' } },
      { writeConcern: { w: 'majority' }, maxTimeMS },
    );
    const row = await Grant.findOne(scope).readConcern('majority').maxTimeMS(maxTimeMS).lean();
    const op = row?.grantOperation;
    // A later accepted intent can supersede a COMMITTED receipt; it cannot erase
    // a PENDING one. Release only the captured old resource generation.
    if (
      op &&
      ((op.revocationId === event.operationId && op.state === 'SETTLED') ||
        (op.revocationId !== event.operationId && op.revision > event.revision))
    )
      await revocations.retirePrivateAccess(event.operationId);
  }
  async function drive(row: Row) {
    const op = row.grantOperation!;
    if (op.state === 'SETTLED') {
      await revocations.retirePrivateAccess(op.revocationId);
      return outcome(row);
    }
    const prior = inFlight.get(op.operationId);
    if (prior) return prior;
    if (inFlight.size >= 16) throw new PrivateAccessError('SERVER_BUSY');
    const task = (async () => {
      const scope = exact(row);
      async function readBack(): Promise<'committed' | 'not_committed' | 'unknown'> {
        const current = await Grant.findOne(scope)
          .readConcern('majority')
          .maxTimeMS(maxTimeMS)
          .lean();
        if (!current) return 'unknown';
        if (current.revokedAt && current.grantOperation?.state !== 'PENDING') return 'committed';
        return current.grantOperation?.state === 'PENDING' && !current.revokedAt
          ? 'not_committed'
          : 'unknown';
      }
      const event = {
        kind: 'PRIVATE_CHANNEL_ACCESS' as const,
        workspaceId: row.workspaceId.toHexString(),
        channelId: row.channelId.toHexString(),
        userId: op.userId,
        membershipId: row.membershipId.toHexString(),
        membershipIncarnation: op.incarnation,
        revision: op.revision,
        operationId: op.revocationId,
      };
      const result = await revocations.revoke({
        userId: op.userId,
        event,
        persistence: {
          commitAfterMandatoryRevocation: true,
          async prepareHeld() {
            if (!(await Grant.exists(scope).maxTimeMS(maxTimeMS)))
              throw new PrivateAccessError('CONFLICT');
            return { authSessionIds: [] };
          },
          async commitHeld() {
            await Grant.updateOne(
              { ...scope, 'grantOperation.state': 'PENDING', revokedAt: null },
              { $set: { revokedAt: op.startedAt, 'grantOperation.state': 'COMMITTED' } },
              { writeConcern: { w: 'majority' }, maxTimeMS },
            );
            return (await readBack()) === 'committed' ? 'committed' : 'unknown';
          },
          reconcileHeld: readBack,
        },
      });
      if (result.permissionRevoked && result.pendingInvalidated && !result.cleanupPending)
        await settleCaptured(event);
      const current = await Grant.findOne(scope)
        .readConcern('majority')
        .maxTimeMS(maxTimeMS)
        .lean();
      if (!current) throw new PrivateAccessError('CONFLICT');
      return outcome(current);
    })();
    inFlight.set(op.operationId, task);
    try {
      return await task;
    } finally {
      inFlight.delete(op.operationId);
    }
  }
  async function recover() {
    if (!ready || stopped || !options.indexesReady() || !database.isConnected()) return;
    if (recovering) return recovering;
    recovering = (async () => {
      const deadline = Date.now() + 5000;
      const captured = await revocations.retryNextPrivateAccessCleanup();
      if (
        captured &&
        !captured.result.cleanupPending &&
        captured.event.kind === 'PRIVATE_CHANNEL_ACCESS'
      )
        await settleCaptured(captured.event);
      if (Date.now() >= deadline || stopped) return;
      const rows = await Grant.find({
        'grantOperation.action': 'REMOVE',
        'grantOperation.state': { $in: ['PENDING', 'COMMITTED'] },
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
          /* Durable deny remains; retry boundedly. */
        }
        recoveryAfter = row._id;
        if (Date.now() >= deadline) return;
      }
      if (rows.length < 16) recoveryAfter = undefined;
    })();
    try {
      await recovering;
    } finally {
      recovering = undefined;
    }
  }
  return {
    async start() {
      if (!options.indexesReady() || !database.isConnected()) return false;
      const info = await database.connection
        .db!.listCollections({ name: 'channelAccessGrants' }, { nameOnly: false })
        .maxTimeMS(maxTimeMS)
        .next();
      ready =
        !!info &&
        info.options?.validationAction !== 'warn' &&
        info.options?.validationLevel !== 'off' &&
        isDeepStrictEqual(
          info.options?.validator,
          channelCollectionValidators.channelAccessGrants,
        ) &&
        (await preflightIndexes(database.connection, privateAccessIndexRequirements)).ready;
      return ready;
    },
    recover,
    stop() {
      stopped = true;
      ready = false;
    },
    async list(auth: AuthenticatedContext, workspaceId: string, channelId: string, query: unknown) {
      available();
      const parsed = privateAccessQuerySchema.parse(query);
      return coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        const { actor, channel } = await authorize(auth, workspaceId, channelId, held);
        const scope = [
          workspaceId,
          channelId,
          auth.userId,
          actor.membership.id,
          actor.membership.incarnation,
        ].join(':');
        let after: string | undefined;
        try {
          after = parsed.after ? cursor.decode(parsed.after, scope) : undefined;
        } catch {
          throw new PrivateAccessError('VALIDATION_ERROR');
        }
        const rows = await Grant.find({
          workspaceId,
          channelId,
          ...(after ? { membershipId: { $gt: after } } : {}),
        })
          .sort({ membershipId: 1 })
          .limit(parsed.limit + 1)
          .maxTimeMS(maxTimeMS)
          .lean();
        const selected = rows.slice(0, parsed.limit);
        const members = await Membership.find({
          _id: { $in: selected.map((r) => r.membershipId) },
          workspaceId,
        })
          .maxTimeMS(maxTimeMS)
          .lean();
        const users = await User.find({
          _id: { $in: members.map((m) => m.userId) },
          status: 'ACTIVE',
        })
          .select('_id displayName')
          .maxTimeMS(maxTimeMS)
          .lean();
        const names = new Map(users.map((u) => [u._id.toHexString(), u.displayName]));
        const memberships = new Map(members.map((m) => [m._id.toHexString(), m]));
        await authorize(auth, workspaceId, channelId, held);
        return privateAccessPageSchema.parse({
          channelRevision: channel.revision,
          items: selected.flatMap((row) => {
            const m = memberships.get(row.membershipId.toHexString());
            const name = m && names.get(m.userId.toHexString());
            if (!m || !name) return [];
            const stale =
              m.status !== 'ACTIVE' ||
              hasPendingMembershipRemoval(m) ||
              m.incarnation !== row.membershipIncarnation;
            return [
              {
                membershipId: m._id.toHexString(),
                userId: m.userId.toHexString(),
                incarnation: m.incarnation,
                membershipRevision: m.revision,
                displayName: name,
                state: stale
                  ? 'STALE'
                  : row.grantOperation?.state === 'PENDING'
                    ? 'REVOKING'
                    : row.revokedAt
                      ? 'REVOKED'
                      : 'GRANTED',
              },
            ];
          }),
          nextCursor:
            rows.length > parsed.limit
              ? cursor.encode(scope, selected.at(-1)!.membershipId.toHexString())
              : null,
        });
      });
    },
    async mutate(
      auth: AuthenticatedContext,
      workspaceId: string,
      channelId: string,
      membershipId: string,
      action: 'ADD' | 'REMOVE',
      input: PrivateAccessMutation,
    ) {
      available();
      const digest = privateAccessFingerprint(workspaceId, channelId, membershipId, action, input);
      let prepared: Row;
      try {
        prepared = await coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
          const { channel } = await authorize(auth, workspaceId, channelId, held);
          const prior = await Grant.findOne({
            'grantOperation.operationId': input.operationId.toLowerCase(),
          })
            .maxTimeMS(maxTimeMS)
            .lean();
          if (prior) {
            if (
              prior.grantOperation!.actorUserId !== auth.userId ||
              prior.grantOperation!.fingerprint !== digest
            )
              throw new PrivateAccessError('CONFLICT');
            return prior;
          }
          if (
            channel.revision !== input.expectedChannelRevision ||
            channel.revision >= Number.MAX_SAFE_INTEGER
          )
            throw new PrivateAccessError('CONFLICT');
          const target = await Membership.findOne({
            _id: membershipId,
            workspaceId,
            status: 'ACTIVE',
            removedAt: null,
          })
            .maxTimeMS(maxTimeMS)
            .lean();
          if (
            !target ||
            hasPendingMembershipRemoval(target) ||
            target.incarnation !== input.expectedIncarnation ||
            target.revision !== input.expectedMembershipRevision
          )
            throw new PrivateAccessError('CONFLICT');
          const existing = await Grant.findOne({ channelId, membershipId })
            .maxTimeMS(maxTimeMS)
            .lean();
          if (existing?.grantOperation?.state === 'PENDING')
            throw new PrivateAccessError('CONFLICT');
          // A new ADD intent must not rotate an uninterrupted grant's issuance
          // watermark or invalidate files already staged under that grant.
          // Exact operation replay was handled above; revoked/old-incarnation
          // grants may still receive a genuinely new issuance below.
          if (
            action === 'ADD' &&
            existing &&
            !existing.revokedAt &&
            existing.membershipIncarnation === target.incarnation
          )
            throw new PrivateAccessError('CONFLICT');
          if (
            action === 'REMOVE' &&
            (!existing ||
              existing.revokedAt ||
              existing.membershipIncarnation !== target.incarnation)
          )
            throw new PrivateAccessError('CONFLICT');
          if (action === 'REMOVE' && !revocations.isCleanupReady())
            throw new PrivateAccessError('DEPENDENCY_UNAVAILABLE');
          const now = new Date();
          const receipt: Receipt = {
            revocationId: privateAccessRevocationId(input.operationId),
            operationId: input.operationId.toLowerCase(),
            fingerprint: digest,
            actorUserId: auth.userId,
            userId: target.userId.toHexString(),
            incarnation: target.incarnation,
            revision: channel.revision,
            action,
            state: action === 'ADD' ? 'SETTLED' : 'PENDING',
            startedAt: now,
          };
          return database.transaction(async (session) => {
            if (Date.parse(auth.expiresAt) <= Date.now())
              throw new WorkspaceAccessError('AUTH_REQUIRED');
            const changed = await Channel.updateOne(
              { _id: channelId, workspaceId, revision: channel.revision, deletedAt: null },
              { $inc: { revision: 1 } },
              { session, maxTimeMS },
            );
            if (changed.modifiedCount !== 1) throw new PrivateAccessError('CONFLICT');
            const values = {
              workspaceId,
              channelId,
              membershipId,
              membershipIncarnation: target.incarnation,
              grantedByUserId: action === 'ADD' ? auth.userId : existing!.grantedByUserId,
              grantedAt: action === 'ADD' ? now : existing!.grantedAt,
              revokedAt: action === 'ADD' ? null : (existing!.revokedAt ?? null),
              grantOperation: receipt,
            };
            if (!existing) {
              const created = (await Grant.create([values], { session }))[0]!.toObject();
              if (Date.parse(auth.expiresAt) <= Date.now())
                throw new WorkspaceAccessError('AUTH_REQUIRED');
              return created;
            }
            const row = await Grant.findOneAndUpdate(
              { _id: existing._id, 'grantOperation.state': { $ne: 'PENDING' } },
              { $set: values },
              { session, returnDocument: 'after', maxTimeMS },
            ).lean();
            if (!row) throw new PrivateAccessError('CONFLICT');
            if (Date.parse(auth.expiresAt) <= Date.now())
              throw new WorkspaceAccessError('AUTH_REQUIRED');
            return row;
          });
        });
      } catch (error) {
        if (!isDatabaseUnavailableError(error)) throw error;
        if (action !== 'REMOVE') throw new PrivateAccessError('DEPENDENCY_UNAVAILABLE');
        // The transaction may have committed PENDING even when its ACK was lost.
        // The coordinator has released its gate: confirm only this exact intent,
        // then drive mandatory revocation without waiting for the recovery sweep.
        let confirmed: Row | null;
        try {
          confirmed = await Grant.findOne({
            workspaceId,
            channelId,
            membershipId,
            membershipIncarnation: input.expectedIncarnation,
            'grantOperation.operationId': input.operationId.toLowerCase(),
            'grantOperation.fingerprint': digest,
            'grantOperation.actorUserId': auth.userId,
            'grantOperation.action': 'REMOVE',
            'grantOperation.incarnation': input.expectedIncarnation,
            'grantOperation.revision': input.expectedChannelRevision,
          })
            .readConcern('majority')
            .maxTimeMS(maxTimeMS)
            .lean();
        } catch (readError) {
          if (!isDatabaseUnavailableError(readError)) throw readError;
          throw new PrivateAccessError('DEPENDENCY_UNAVAILABLE');
        }
        if (!confirmed) throw new PrivateAccessError('DEPENDENCY_UNAVAILABLE');
        prepared = confirmed;
      }
      return action === 'REMOVE' ? drive(prepared) : outcome(prepared);
    },
    async readOperation(
      auth: AuthenticatedContext,
      workspaceId: string,
      channelId: string,
      operationId: string,
    ) {
      available();
      return coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        await authorize(auth, workspaceId, channelId, held);
        const row = await Grant.findOne({
          workspaceId,
          channelId,
          'grantOperation.operationId': operationId.toLowerCase(),
          'grantOperation.actorUserId': auth.userId,
        })
          .maxTimeMS(maxTimeMS)
          .lean();
        if (!row) throw new PrivateAccessError('NOT_FOUND');
        return outcome(row);
      });
    },
  };
}
