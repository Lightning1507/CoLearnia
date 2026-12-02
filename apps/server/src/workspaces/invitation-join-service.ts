import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ClientSession } from 'mongoose';
import {
  invitationAcceptSchema,
  invitationAcceptStatusInputSchema,
  invitationPreviewInputSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  InvitationPreview,
  InvitationAcceptResult,
} from '@colearnia/contracts';
import { authModels } from '../auth/models.js';
import type { Database } from '../lib/database.js';
import type { OperationCoordinator, CoordinationContext } from '../lib/operation-coordinator.js';
import type { AccessRevocationBarrier } from './access-revocation.js';
import {
  workspaceModels,
  workspaceCollectionValidators,
  hasPendingMembershipRemoval,
} from './workspace-models.js';
import { hashInvitationToken } from './invitation-crypto.js';
import { InvitationError } from './invitation-service.js';
import type { createInvitationService } from './invitation-service.js';

const maxTimeMS = 5000;
export function createInvitationJoinService(options: {
  database: Database;
  coordinator: OperationCoordinator;
  barrier: AccessRevocationBarrier;
  invitations: ReturnType<typeof createInvitationService>;
  indexesReady: () => boolean;
}) {
  const { database, coordinator, invitations, barrier } = options;
  const { Workspace, Membership, Invitation } = workspaceModels(database.connection);
  const { User, AuthSession } = authModels(database.connection);
  let ready = false;
  function available() {
    if (!ready || !invitations.isReady() || !options.indexesReady())
      throw new InvitationError('DEPENDENCY_UNAVAILABLE');
  }
  function assertIdentityCurrent(
    actor: AuthenticatedContext,
    held: CoordinationContext,
    sessionExpiresAt: number,
  ) {
    held.assertHeld({ userId: actor.userId });
    if (
      Math.min(Date.parse(actor.expiresAt), sessionExpiresAt) <= Date.now() ||
      !barrier.isCurrent(actor, undefined, held)
    )
      throw new InvitationError('AUTH_REQUIRED');
  }
  async function identity(
    actor: AuthenticatedContext,
    held: CoordinationContext,
    session?: ClientSession,
  ) {
    held.assertHeld({ userId: actor.userId });
    if (Date.parse(actor.expiresAt) <= Date.now() || !barrier.isCurrent(actor, undefined, held))
      throw new InvitationError('AUTH_REQUIRED');
    const auth = await AuthSession.findOne({
      _id: actor.authSessionId,
      userId: actor.userId,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    })
      .select('expiresAt')
      .session(session ?? null)
      .maxTimeMS(maxTimeMS)
      .lean();
    const user = await User.exists({ _id: actor.userId, status: 'ACTIVE' })
      .session(session ?? null)
      .maxTimeMS(maxTimeMS);
    if (barrier.workspaceDeletionDenies(actor.userId, held).has(held.scope.workspaceId ?? ''))
      throw new InvitationError('NOT_FOUND');
    if (!auth || !user) throw new InvitationError('AUTH_REQUIRED');
    const expiresAt = auth.expiresAt.getTime();
    assertIdentityCurrent(actor, held, expiresAt);
    return expiresAt;
  }
  async function resolve(token: string) {
    available();
    const row = await Invitation.findOne({ tokenHash: hashInvitationToken(token), enabled: true })
      .select('workspaceId')
      .maxTimeMS(maxTimeMS)
      .lean();
    if (!row) throw new InvitationError('NOT_FOUND');
    return row.workspaceId.toHexString();
  }
  return {
    async start() {
      ready = false;
      const info = await database.connection
        .db!.listCollections({ name: 'memberships' }, { nameOnly: false })
        .maxTimeMS(maxTimeMS)
        .next();
      ready =
        info?.options?.validationLevel === 'strict' &&
        info.options.validationAction === 'error' &&
        isDeepStrictEqual(info.options.validator, workspaceCollectionValidators.memberships);
      return ready;
    },
    async preview(raw: unknown, actor?: AuthenticatedContext): Promise<InvitationPreview> {
      const input = invitationPreviewInputSchema.safeParse(raw);
      if (!input.success) throw new InvitationError('VALIDATION_ERROR');
      const workspaceId = await resolve(input.data.token);
      return coordinator.run(
        { ...(actor && { userId: actor.userId }), workspaceId },
        async (held) => {
          if (actor) await identity(actor, held);
          const invitation = await invitations.currentTokenHeld(
            workspaceId,
            input.data.token,
            held,
          );
          const workspace = await Workspace.findOne({ _id: workspaceId, deletedAt: null })
            .select('name')
            .maxTimeMS(maxTimeMS)
            .lean();
          if (!workspace) throw new InvitationError('NOT_FOUND');
          const member =
            actor &&
            (await Membership.findOne({ workspaceId, userId: actor.userId })
              .maxTimeMS(maxTimeMS)
              .lean());
          if (member && hasPendingMembershipRemoval(member)) throw new InvitationError('CONFLICT');
          return {
            workspaceId,
            workspaceName: workspace.name,
            invitationRevision: invitation.revision,
            membership: member
              ? {
                  membershipId: member._id.toHexString(),
                  incarnation: member.incarnation,
                  revision: member.revision,
                  status: member.status,
                }
              : null,
          };
        },
      );
    },
    async status(actor: AuthenticatedContext, raw: unknown): Promise<InvitationAcceptResult> {
      available();
      const parsed = invitationAcceptStatusInputSchema.safeParse(raw);
      if (!parsed.success) throw new InvitationError('VALIDATION_ERROR');
      const workspaceId = parsed.data.workspaceId.toLowerCase();
      const operationId = parsed.data.operationId.toLowerCase();
      return coordinator.run({ userId: actor.userId, workspaceId }, async (held) => {
        await identity(actor, held);
        const member = await Membership.findOne({ workspaceId, userId: actor.userId })
          .select('+joinReceipt')
          .readConcern('majority')
          .maxTimeMS(maxTimeMS)
          .lean();
        const receipt = member?.joinReceipt;
        const confirmed =
          receipt?.operationId === operationId && receipt.authSessionId === actor.authSessionId;
        const workspace = await Workspace.exists({ _id: workspaceId, deletedAt: null }).maxTimeMS(
          maxTimeMS,
        );
        return {
          workspaceId,
          operationId,
          status: confirmed ? 'confirmed' : 'unknown',
          active: !!(
            confirmed &&
            workspace &&
            member?.status === 'ACTIVE' &&
            !hasPendingMembershipRemoval(member) &&
            member.incarnation === receipt.incarnation
          ),
        };
      });
    },
    async accept(actor: AuthenticatedContext, raw: unknown): Promise<InvitationAcceptResult> {
      available();
      const parsed = invitationAcceptSchema.safeParse(raw);
      if (!parsed.success) throw new InvitationError('VALIDATION_ERROR');
      const input = {
        ...parsed.data,
        operationId: parsed.data.operationId.toLowerCase(),
        expectedMembership: parsed.data.expectedMembership
          ? {
              ...parsed.data.expectedMembership,
              membershipId: parsed.data.expectedMembership.membershipId.toLowerCase(),
            }
          : null,
      };
      if (
        input.expectedActor.userId.toLowerCase() !== actor.userId.toLowerCase() ||
        input.expectedActor.expiresAt !== actor.expiresAt
      )
        throw new InvitationError('AUTH_REQUIRED');
      const workspaceId = input.workspaceId.toLowerCase();
      const fingerprint = createHash('sha256')
        .update(
          JSON.stringify([
            workspaceId,
            actor.userId,
            actor.authSessionId,
            hashInvitationToken(input.token),
            input.expectedInvitationRevision,
            input.expectedMembership,
          ]),
        )
        .digest('hex');
      return coordinator.run({ userId: actor.userId, workspaceId }, async (held) => {
        await identity(actor, held);
        // Replay is historical evidence, never a second grant (including after kick/rotation).
        const previous = await Membership.findOne({ workspaceId, userId: actor.userId })
          .select('+joinReceipt')
          .readConcern('majority')
          .maxTimeMS(maxTimeMS)
          .lean();
        if (previous?.joinReceipt?.operationId === input.operationId) {
          if (previous.joinReceipt.fingerprint !== fingerprint)
            throw new InvitationError('CONFLICT');
          const workspace = await Workspace.exists({ _id: workspaceId, deletedAt: null }).maxTimeMS(
            maxTimeMS,
          );
          return {
            operationId: input.operationId,
            workspaceId,
            status: 'confirmed',
            active:
              !!workspace &&
              previous.status === 'ACTIVE' &&
              !hasPendingMembershipRemoval(previous) &&
              previous.incarnation === previous.joinReceipt.incarnation,
          };
        }
        try {
          await database.transaction(async (session) => {
            const sessionExpiresAt = await identity(actor, held, session);
            const current = await invitations.currentTokenHeld(
              workspaceId,
              input.token,
              held,
              session,
            );
            if (current.revision !== input.expectedInvitationRevision)
              throw new InvitationError('CONFLICT');
            const workspace = await Workspace.exists({ _id: workspaceId, deletedAt: null })
              .session(session)
              .maxTimeMS(maxTimeMS);
            if (!workspace) throw new InvitationError('NOT_FOUND');
            const member = await Membership.findOne({ workspaceId, userId: actor.userId })
              .session(session)
              .maxTimeMS(maxTimeMS)
              .lean();
            if (member && hasPendingMembershipRemoval(member))
              throw new InvitationError('CONFLICT');
            assertIdentityCurrent(actor, held, sessionExpiresAt);
            // Another tab may have joined already: preserve role/incarnation/revision.
            if (member?.status === 'ACTIVE') {
              const result = await Membership.updateOne(
                {
                  _id: member._id,
                  status: 'ACTIVE',
                  incarnation: member.incarnation,
                  revision: member.revision,
                },
                {
                  $set: {
                    joinReceipt: {
                      operationId: input.operationId,
                      authSessionId: actor.authSessionId,
                      fingerprint,
                      incarnation: member.incarnation,
                    },
                  },
                },
                { session, maxTimeMS },
              );
              if (result.matchedCount !== 1) throw new InvitationError('CONFLICT');
              assertIdentityCurrent(actor, held, sessionExpiresAt);
              return;
            }
            const stamp = input.expectedMembership;
            if (
              member
                ? !stamp ||
                  stamp.membershipId !== member._id.toHexString() ||
                  stamp.incarnation !== member.incarnation ||
                  stamp.revision !== member.revision
                : stamp !== null
            )
              throw new InvitationError('CONFLICT');
            if (
              member &&
              (member.incarnation >= Number.MAX_SAFE_INTEGER ||
                member.revision >= Number.MAX_SAFE_INTEGER)
            )
              throw new InvitationError('CONFLICT');
            const incarnation = member ? member.incarnation + 1 : 1;
            const joinReceipt = {
              operationId: input.operationId,
              authSessionId: actor.authSessionId,
              fingerprint,
              incarnation,
            };
            if (!member)
              await Membership.create(
                [
                  {
                    workspaceId,
                    userId: actor.userId,
                    role: 'MEMBER',
                    status: 'ACTIVE',
                    incarnation,
                    revision: 0,
                    joinedAt: new Date(),
                    removedAt: null,
                    joinReceipt,
                  },
                ],
                { session },
              );
            else {
              const result = await Membership.updateOne(
                {
                  _id: member._id,
                  status: 'REMOVED',
                  incarnation: member.incarnation,
                  revision: member.revision,
                },
                {
                  $set: {
                    role: 'MEMBER',
                    status: 'ACTIVE',
                    removedAt: null,
                    joinedAt: new Date(),
                    joinReceipt,
                  },
                  $inc: { incarnation: 1, revision: 1 },
                },
                { session, maxTimeMS },
              );
              if (result.modifiedCount !== 1) throw new InvitationError('CONFLICT');
            }
            // Reject inside the callback so expiry during a read/write aborts all changes.
            assertIdentityCurrent(actor, held, sessionExpiresAt);
          });
        } catch (error) {
          if (error instanceof InvitationError) throw error;
          throw new InvitationError('DEPENDENCY_UNAVAILABLE');
        }
        try {
          await identity(actor, held);
        } catch {
          // Commit already completed. A late expiry/read failure is NOT a pre-commit rejection.
          // Retain the receipt and ask the client to reconcile, never replay implicitly.
          throw new InvitationError('DEPENDENCY_UNAVAILABLE');
        }
        return { operationId: input.operationId, workspaceId, status: 'confirmed', active: true };
      });
    },
  };
}
