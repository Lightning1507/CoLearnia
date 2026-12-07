import { Types } from 'mongoose';
import type { AuthenticatedContext, DirectMessageScope } from '@colearnia/contracts';
import { databaseQueryOptions } from '../lib/database.js';
import type { Database, DatabaseDeadline } from '../lib/database.js';
import type { CoordinationContext } from '../lib/operation-coordinator.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import { conversationModel } from './conversation.js';

export function createDirectAccess(
  database: Database,
  access: Pick<ReturnType<typeof createWorkspaceAccessService>, 'requireWorkspacePermissionHeld'>,
  ready: () => boolean,
) {
  const Conversation = conversationModel(database.connection);
  return async (
    actor: AuthenticatedContext,
    scope: DirectMessageScope,
    held: CoordinationContext,
    remaining: DatabaseDeadline,
  ) => {
    held.assertHeld({ userId: actor.userId, workspaceId: scope.workspaceId });
    if (!ready()) throw new WorkspaceAccessError('DEPENDENCY_UNAVAILABLE');
    const row = await Conversation.findOne({
      _id: scope.conversationId,
      workspaceId: scope.workspaceId,
      kind: 'DIRECT',
      closedAt: null,
      'scope.participantUserIds': actor.userId,
    })
      .select('scope')
      .setOptions(databaseQueryOptions(remaining))
      .lean();
    const participants = row?.scope.participantUserIds;
    if (!row || participants?.length !== 2) throw new WorkspaceAccessError('NOT_FOUND');
    const [first, second] = participants.map((id) => id.toHexString());
    if (!first || !second || first >= second || row.scope.pairKey !== `${first}:${second}`)
      throw new WorkspaceAccessError('NOT_FOUND');
    const recipientId = first === actor.userId ? second : first;
    if (recipientId === actor.userId || !participants.some((id) => id.equals(actor.userId)))
      throw new WorkspaceAccessError('NOT_FOUND');
    const { membership, targetMembership } = await access.requireWorkspacePermissionHeld(
      {
        identity: actor,
        workspaceId: scope.workspaceId,
        action: 'read',
        targetUserId: recipientId,
        requireCurrentTarget: true,
      },
      held,
      remaining,
    );
    if (!targetMembership) throw new WorkspaceAccessError('NOT_FOUND');
    return {
      ...scope,
      id: new Types.ObjectId(scope.conversationId),
      recipientId,
      memberships: [membership, targetMembership] as const,
    };
  };
}
export type ResolveDirectAccess = ReturnType<typeof createDirectAccess>;
export type DirectAccess = Awaited<ReturnType<ResolveDirectAccess>>;
