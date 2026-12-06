import { Router } from 'express';
import { mongo, Types } from 'mongoose';
import { directConversationOpenInputSchema, workspaceParamsSchema } from '@colearnia/contracts';
import type { AuthenticatedContext } from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import { DatabaseDeadlineError, databaseQueryOptions } from '../lib/database.js';
import type { Database } from '../lib/database.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import type { MessagingBudget } from './budget.js';
import { conversationModel } from './conversation.js';
import { textErrorCode } from './text-service.js';

export function createDirectConversationService(
  database: Database,
  coordinator: OperationCoordinator,
  access: ReturnType<typeof createWorkspaceAccessService>,
  ready: () => boolean,
  budget: MessagingBudget | undefined,
) {
  const Conversation = conversationModel(database.connection);
  const limit = budget?.handlers.text;
  let inFlight = 0;

  return async function open(
    actor: AuthenticatedContext,
    workspaceId: string,
    recipientId: string,
  ) {
    const actorId = actor.userId.toLowerCase();
    workspaceId = workspaceId.toLowerCase();
    recipientId = recipientId.toLowerCase();
    if (actorId === recipientId) throw new WorkspaceAccessError('VALIDATION_ERROR');
    if (!budget || !limit || !ready() || !database.isConnected())
      throw new WorkspaceAccessError('DEPENDENCY_UNAVAILABLE');
    if (inFlight >= Math.min(limit.processInFlight, budget.database.maxPoolSize))
      throw new CoordinationError('BUSY');

    const deadline = performance.now() + limit.executionMs;
    const query = () =>
      databaseQueryOptions(() => {
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) throw new DatabaseDeadlineError();
        return Math.min(budget.database.queryTimeoutMs, remaining);
      });
    inFlight++;
    try {
      return await coordinator.run(
        { userId: actorId, workspaceId },
        async (held) => {
          await access.requireWorkspacePermissionHeld(
            {
              identity: actor,
              workspaceId,
              action: 'read',
              targetUserId: recipientId,
            },
            held,
          );
          const pair = [actorId, recipientId].sort();
          const filter = {
            workspaceId,
            kind: 'DIRECT',
            'scope.pairKey': pair.join(':'),
          };
          const find = () => Conversation.findOne(filter).setOptions(query()).lean();
          let conversation = await find();
          if (!conversation) {
            const validation = new Conversation({
              workspaceId,
              kind: 'DIRECT',
              scope: {
                participantUserIds: pair.map((id) => new Types.ObjectId(id)),
                pairKey: filter['scope.pairKey'],
              },
            });
            await validation.validate();
            try {
              const now = new Date();
              await Conversation.collection.insertOne(
                { ...validation.toObject(), createdAt: now, updatedAt: now },
                { ...query(), writeConcern: { w: 'majority' } },
              );
              conversation = await find();
            } catch (error) {
              if (!(error instanceof mongo.MongoServerError) || error.code !== 11000) throw error;
              conversation = await find();
              if (!conversation) throw error;
            }
          }
          if (!conversation) throw new WorkspaceAccessError('NOT_FOUND');
          const participants = conversation.scope.participantUserIds?.map((id) => id.toHexString());
          if (
            conversation.closedAt ||
            participants?.length !== 2 ||
            participants[0] !== pair[0] ||
            participants[1] !== pair[1]
          )
            throw new WorkspaceAccessError('NOT_FOUND');
          if (Date.parse(actor.expiresAt) <= Date.now())
            throw new WorkspaceAccessError('AUTH_REQUIRED');
          return { id: conversation._id.toHexString(), workspaceId, recipientId };
        },
        {
          waitTimeoutMs: Math.min(
            coordinator.maxWaitTimeoutMs,
            limit.queueWaitMs,
            limit.executionMs,
          ),
        },
      );
    } finally {
      inFlight--;
    }
  };
}

export function createDirectConversationRouter(
  auth: ReturnType<typeof createHttpAuth>,
  open: ReturnType<typeof createDirectConversationService>,
) {
  const router = Router();
  router.post(
    '/:workspaceId/direct-conversations',
    auth.requireAuth,
    auth.requireCsrf,
    async (req, res: AuthResponse) => {
      res.setHeader('Cache-Control', 'no-store');
      const actor = requireVerifiedSession(res);
      if (!actor) return;
      try {
        const { workspaceId } = workspaceParamsSchema.parse(req.params);
        const { recipientId } = directConversationOpenInputSchema.parse(req.body);
        const data = await open(actor.context, workspaceId, recipientId);
        res.json({ data, requestId: res.locals.requestId });
      } catch (error) {
        const code = textErrorCode(error);
        authFailure(res, code, 'Không mở được cuộc trò chuyện riêng.');
      }
    },
  );
  return router;
}
