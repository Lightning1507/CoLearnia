import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Types } from 'mongoose';
import type { ClientSession } from 'mongoose';
import {
  invitationCreateSchema,
  invitationMutationSchema,
  invitationStateSchema,
  requestIdSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  InvitationAction,
  InvitationState,
  InvitationOperation,
} from '@colearnia/contracts';
import type { Database } from '../lib/database.js';
import { isDatabaseUnavailableError } from '../lib/database.js';
import { preflightIndexes } from '../lib/database-preflight.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import type { createWorkspaceAccessService } from './access-service.js';
import {
  workspaceModels,
  workspaceIndexRequirements,
  workspaceCollectionValidators,
} from './workspace-models.js';
import { decryptInvitation, encryptInvitation, hashInvitationToken } from './invitation-crypto.js';
import type { InvitationEnvelope, InvitationKeys } from './invitation-crypto.js';

export class InvitationError extends Error {
  constructor(
    public readonly code:
      'AUTH_REQUIRED' | 'CONFLICT' | 'VALIDATION_ERROR' | 'DEPENDENCY_UNAVAILABLE' | 'NOT_FOUND',
  ) {
    super(code);
  }
}
type Row = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  enabled: boolean;
  revision: number;
  tokenHash: string;
  encryptedToken: InvitationEnvelope;
  receipt?: {
    operationId: string;
    actorUserId: Types.ObjectId;
    fingerprint: string;
    action: string;
    resultRevision: number;
  } | null;
};
const maxTimeMS = 5000;
export function createInvitationService(options: {
  database: Database;
  coordinator: OperationCoordinator;
  access: ReturnType<typeof createWorkspaceAccessService>;
  indexesReady: () => boolean;
  keys: InvitationKeys | undefined;
}) {
  const { database, coordinator, access, keys } = options;
  const { Invitation } = workspaceModels(database.connection);
  let ready = false;
  function available() {
    if (!ready || !keys || !database.isConnected() || !options.indexesReady())
      throw new InvitationError('DEPENDENCY_UNAVAILABLE');
  }
  async function row(workspaceId: string) {
    try {
      return await Invitation.findOne({ workspaceId })
        .select('+tokenHash +encryptedToken +receipt')
        .readConcern('majority')
        .maxTimeMS(maxTimeMS)
        .lean();
    } catch (error) {
      // Covers initial reads, operation reconciliation and read-back after commit.
      // A read failure cannot establish whether a preceding mutation committed.
      if (!database.isConnected() || isDatabaseUnavailableError(error))
        throw new InvitationError('DEPENDENCY_UNAVAILABLE');
      throw error;
    }
  }
  function state(workspaceId: string, value: Row | null): InvitationState {
    if (!value) return { workspaceId, status: 'absent', revision: null, token: null };
    if (!value.enabled)
      return { workspaceId, status: 'disabled', revision: value.revision, token: null };
    try {
      return invitationStateSchema.parse({
        workspaceId,
        status: 'enabled',
        revision: value.revision,
        token: decryptInvitation(workspaceId, value.tokenHash, value.encryptedToken, keys!),
      });
    } catch {
      throw new InvitationError('DEPENDENCY_UNAVAILABLE');
    }
  }
  return {
    async start() {
      ready = false;
      if (!keys || !database.isConnected() || !options.indexesReady()) return false;
      const info = await database.connection
        .db!.listCollections({ name: 'invitations' }, { nameOnly: false })
        .maxTimeMS(maxTimeMS)
        .next();
      const indexes = await preflightIndexes(
        database.connection,
        workspaceIndexRequirements.filter((item) => item.collection === 'invitations'),
      );
      ready =
        indexes.ready &&
        !!info &&
        info.options?.validationLevel === 'strict' &&
        info.options?.validationAction !== 'warn' &&
        isDeepStrictEqual(info.options?.validator, workspaceCollectionValidators.invitations);
      return ready;
    },
    isReady: () => ready && !!keys && database.isConnected() && options.indexesReady(),
    async read(
      auth: AuthenticatedContext,
      workspaceId: string,
      operationId?: string,
    ): Promise<InvitationState | InvitationOperation> {
      available();
      workspaceId = workspaceId.toLowerCase();
      if (operationId) operationId = requestIdSchema.parse(operationId).toLowerCase();
      return coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        await access.requireWorkspacePermissionHeld(
          { identity: auth, workspaceId, action: 'manageInvitation' },
          held,
        );
        const current = await row(workspaceId);
        const result = state(workspaceId, current);
        await access.requireWorkspacePermissionHeld(
          { identity: auth, workspaceId, action: 'manageInvitation' },
          held,
        );
        if (!operationId) return result;
        return {
          operationId,
          status:
            current?.receipt?.operationId === operationId &&
            current.receipt.actorUserId.toHexString() === auth.userId.toLowerCase() &&
            current.receipt.resultRevision === current.revision
              ? 'confirmed'
              : 'unknown',
          current: result,
        };
      });
    },
    async mutate(
      auth: AuthenticatedContext,
      workspaceId: string,
      action: InvitationAction,
      raw: unknown,
    ): Promise<InvitationOperation> {
      available();
      workspaceId = workspaceId.toLowerCase();
      const parsed = (
        action === 'CREATE' ? invitationCreateSchema : invitationMutationSchema
      ).safeParse(raw);
      if (!parsed.success) throw new InvitationError('VALIDATION_ERROR');
      const operationId = parsed.data.operationId.toLowerCase();
      const expectedRevision =
        action === 'CREATE' ? null : invitationMutationSchema.parse(raw).expectedRevision;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([workspaceId, auth.userId.toLowerCase(), action, expectedRevision]))
        .digest('hex');
      return coordinator.run({ userId: auth.userId, workspaceId }, async (held) => {
        const authorize = () =>
          access.requireWorkspacePermissionHeld(
            { identity: auth, workspaceId, action: 'manageInvitation' },
            held,
          );
        await authorize();
        let current = await row(workspaceId);
        if (current?.receipt?.operationId === operationId) {
          if (
            current.receipt.resultRevision !== current.revision ||
            current.receipt.fingerprint !== fingerprint ||
            current.receipt.actorUserId.toHexString() !== auth.userId.toLowerCase()
          )
            throw new InvitationError('CONFLICT');
          await authorize();
          return { operationId, status: 'confirmed', current: state(workspaceId, current) };
        }
        // CREATE on an existing enabled link is a read: it never rotates or overwrites a receipt.
        if (action === 'CREATE' && current) {
          if (!current.enabled) throw new InvitationError('CONFLICT');
          await authorize();
          return { operationId, status: 'confirmed', current: state(workspaceId, current) };
        }
        if (action !== 'CREATE' && (!current || current.revision !== expectedRevision))
          throw new InvitationError('CONFLICT');
        if (current?.revision === Number.MAX_SAFE_INTEGER) throw new InvitationError('CONFLICT');
        if (action === 'DISABLE' && !current!.enabled) {
          await authorize();
          return { operationId, status: 'confirmed', current: state(workspaceId, current) };
        }
        const revision = current ? current.revision + 1 : 0;
        const receipt = {
          operationId,
          actorUserId: new Types.ObjectId(auth.userId),
          fingerprint,
          action,
          resultRevision: revision,
        };
        // Prepare randomness once, outside the retryable transaction callback.
        const credentials =
          action === 'DISABLE' ? undefined : encryptInvitation(workspaceId, keys!);
        const recordId = current?._id ?? new Types.ObjectId();
        try {
          await database.transaction(async (session) => {
            if (!current) {
              await Invitation.create(
                [
                  {
                    _id: recordId,
                    workspaceId,
                    createdByUserId: auth.userId,
                    ...credentials,
                    receipt,
                    enabled: true,
                    revision,
                  },
                ],
                { session },
              );
            } else {
              const result = await Invitation.updateOne(
                { _id: recordId, workspaceId, revision: expectedRevision },
                { $set: { ...credentials, receipt, enabled: action !== 'DISABLE', revision } },
                { session, maxTimeMS },
              );
              if (result.modifiedCount !== 1) throw new InvitationError('CONFLICT');
            }
          });
        } catch (error) {
          if (error instanceof InvitationError) throw error;
          // Includes ambiguous commit/network errors: no optimistic success, no automatic replay.
          throw new InvitationError('DEPENDENCY_UNAVAILABLE');
        }
        current = await row(workspaceId);
        await authorize();
        if (
          !current ||
          current.receipt?.operationId !== operationId ||
          current.revision !== revision
        )
          throw new InvitationError('DEPENDENCY_UNAVAILABLE');
        return { operationId, status: 'confirmed', current: state(workspaceId, current) };
      });
    },
    // SCRUM-101 calls inside its User -> Workspace gate/transaction. This checks
    // only the invitation, not auth, membership creation or PRIVATE grants.
    async currentTokenHeld(
      workspaceId: string,
      token: string,
      held: { assertHeld(scope: { workspaceId: string }): void },
      session?: ClientSession,
    ) {
      available();
      workspaceId = workspaceId.toLowerCase();
      held.assertHeld({ workspaceId });
      let tokenHash: string;
      try {
        tokenHash = hashInvitationToken(token);
      } catch {
        throw new InvitationError('NOT_FOUND');
      }
      const found = await Invitation.findOne({ workspaceId, enabled: true, tokenHash })
        .session(session ?? null)
        .select('_id revision')
        .maxTimeMS(maxTimeMS)
        .lean();
      if (!found) throw new InvitationError('NOT_FOUND');
      return { invitationId: found._id.toHexString(), revision: found.revision };
    },
  };
}
