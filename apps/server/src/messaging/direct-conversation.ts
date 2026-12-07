import { Router } from 'express';
import { mongo, Types } from 'mongoose';
import {
  directConversationListQuerySchema,
  directConversationOpenInputSchema,
  workspaceParamsSchema,
} from '@colearnia/contracts';
import type { AuthenticatedContext, DirectConversationListQuery } from '@colearnia/contracts';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import { DatabaseDeadlineError, databaseQueryOptions } from '../lib/database.js';
import type { Database } from '../lib/database.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import { workspaceModels } from '../workspaces/workspace-models.js';
import type { MessagingBudget } from './budget.js';
import { conversationModel, directConversationListIndex } from './conversation.js';
import { textErrorCode } from './text-service.js';

export function createDirectConversationService(
  database: Database,
  coordinator: OperationCoordinator,
  access: ReturnType<typeof createWorkspaceAccessService>,
  ready: () => boolean,
  budget: MessagingBudget | undefined,
) {
  const Conversation = conversationModel(database.connection);
  const { Membership } = workspaceModels(database.connection);
  const limit = budget?.handlers.text;
  let inFlight = 0;

  async function run<T>(
    actor: AuthenticatedContext,
    workspaceId: string,
    work: (query: () => ReturnType<typeof databaseQueryOptions>) => Promise<T>,
    recipientId?: string,
  ) {
    const actorId = actor.userId.toLowerCase();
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
              ...(recipientId && { targetUserId: recipientId, requireCurrentTarget: true }),
            },
            held,
          );
          const result = await work(query);
          if (Date.parse(actor.expiresAt) <= Date.now())
            throw new WorkspaceAccessError('AUTH_REQUIRED');
          return result;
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
  }

  return {
    async open(actor: AuthenticatedContext, workspace: string, recipient: string) {
      const workspaceId = workspace.toLowerCase();
      const recipientId = recipient.toLowerCase();
      const actorId = actor.userId.toLowerCase();
      if (actorId === recipientId) throw new WorkspaceAccessError('VALIDATION_ERROR');
      return run(
        actor,
        workspaceId,
        async (query) => {
          const pair = [actorId, recipientId].sort();
          const filter = { workspaceId, kind: 'DIRECT', 'scope.pairKey': pair.join(':') };
          const find = () =>
            Conversation.findOne(filter).setOptions(query()).readConcern('majority').lean();
          let conversation = await find();
          if (!conversation) {
            const now = new Date();
            const created = new Conversation({
              workspaceId,
              kind: 'DIRECT',
              scope: {
                participantUserIds: pair.map((id) => new Types.ObjectId(id)),
                pairKey: filter['scope.pairKey'],
              },
              createdAt: now,
              updatedAt: now,
            });
            await created.validate();
            try {
              await Conversation.collection.insertOne(created.toObject(), {
                ...query(),
                writeConcern: { w: 'majority' },
              });
              return { id: created._id.toHexString(), workspaceId, recipientId };
            } catch (error) {
              if (!(error instanceof mongo.MongoServerError) || error.code !== 11000) throw error;
              conversation = await find();
              if (!conversation) throw error;
            }
          }
          const participants = conversation.scope.participantUserIds?.map((id) => id.toHexString());
          if (
            conversation.closedAt ||
            participants?.length !== 2 ||
            participants[0] !== pair[0] ||
            participants[1] !== pair[1]
          )
            throw new WorkspaceAccessError('NOT_FOUND');
          return { id: conversation._id.toHexString(), workspaceId, recipientId };
        },
        recipientId,
      );
    },

    list(actor: AuthenticatedContext, workspace: string, input: DirectConversationListQuery) {
      const workspaceId = workspace.toLowerCase();
      return run(actor, workspaceId, async (query) => {
        const workspaceKey = new Types.ObjectId(workspaceId);
        const userId = new Types.ObjectId(actor.userId);
        const rows = await Conversation.collection
          .aggregate<{ _id: Types.ObjectId; recipientId: Types.ObjectId }>(
            [
              {
                $match: {
                  workspaceId: workspaceKey,
                  kind: 'DIRECT',
                  closedAt: null,
                  'scope.participantUserIds': userId,
                  ...(input.before && { _id: { $lt: new Types.ObjectId(input.before) } }),
                },
              },
              { $sort: { _id: -1 } },
              { $match: { 'scope.participantUserIds': { $size: 2 } } },
              {
                $project: {
                  recipientId: {
                    $first: { $setDifference: ['$scope.participantUserIds', [userId]] },
                  },
                },
              },
              {
                $lookup: {
                  from: Membership.collection.name,
                  localField: 'recipientId',
                  foreignField: 'userId',
                  pipeline: [
                    {
                      $match: {
                        workspaceId: workspaceKey,
                        status: 'ACTIVE',
                        removedAt: null,
                        $nor: [
                          {
                            'memberOperation.action': 'REMOVE',
                            'memberOperation.state': 'PENDING',
                          },
                        ],
                      },
                    },
                    { $project: { _id: 1 } },
                    { $limit: 1 },
                  ],
                  as: 'activePeer',
                },
              },
              { $match: { 'activePeer.0': { $exists: true } } },
              { $limit: input.limit + 1 },
              { $project: { recipientId: 1 } },
            ],
            {
              ...query(),
              hint: directConversationListIndex.name,
              readConcern: { level: 'majority' },
              allowDiskUse: false,
            },
          )
          .toArray();
        const conversations = rows.slice(0, input.limit).map((row) => ({
          id: row._id.toHexString(),
          workspaceId,
          recipientId: row.recipientId.toHexString(),
        }));
        return {
          conversations,
          nextBefore: rows.length > input.limit ? conversations.at(-1)!.id : null,
        };
      });
    },
  };
}

export function createDirectConversationRouter(
  auth: ReturnType<typeof createHttpAuth>,
  service: ReturnType<typeof createDirectConversationService>,
) {
  const router = Router();
  const path = '/:workspaceId/direct-conversations';
  router.post(path, auth.requireAuth, auth.requireCsrf, async (req, res: AuthResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = requireVerifiedSession(res);
    if (!actor) return;
    try {
      const { workspaceId } = workspaceParamsSchema.parse(req.params);
      const { recipientId } = directConversationOpenInputSchema.parse(req.body);
      const data = await service.open(actor.context, workspaceId, recipientId);
      res.json({ data, requestId: res.locals.requestId });
    } catch (error) {
      authFailure(res, textErrorCode(error), 'Không mở được cuộc trò chuyện riêng.');
    }
  });

  router.get(path, auth.requireAuth, async (req, res: AuthResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = requireVerifiedSession(res);
    if (!actor) return;
    try {
      const { workspaceId } = workspaceParamsSchema.parse(req.params);
      const query = directConversationListQuerySchema.parse(req.query);
      const data = await service.list(actor.context, workspaceId, query);
      res.json({ data, requestId: res.locals.requestId });
    } catch (error) {
      authFailure(res, textErrorCode(error), 'Không tải được danh sách trò chuyện riêng.');
    }
  });
  return router;
}
