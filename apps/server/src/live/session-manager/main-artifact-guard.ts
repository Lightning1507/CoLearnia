import { Types } from 'mongoose';
import type { mongo } from 'mongoose';
import { sessionCleanupRequestSchema } from '@colearnia/contracts';
import type { SessionCleanupRequest, SessionCleanupResult } from '@colearnia/contracts';
import type { Database } from '../../lib/database.js';

const retentionMs = 24 * 60 * 60 * 1000;
const batchSize = 32;

export const groupArtifactIndexes = [
  {
    collection: 'files',
    name: 'ix_frame_group_close',
    key: { 'scope.sessionId': 1, 'scope.epoch': 1, purpose: 1, 'scope.groupId': 1 },
  },
  {
    collection: 'conversations',
    name: 'ix_meeting_group_close',
    key: { 'scope.sessionId': 1, kind: 1, 'scope.groupId': 1 },
  },
] as const;

// A scope close is issued only after runtime authority for that scope is fenced.
// A participant transition invalidates that participant's delivery, not shared artifacts.
export function createMainArtifactCloser(database: Database, domain: 'messaging' | 'board') {
  return async (raw: SessionCleanupRequest): Promise<SessionCleanupResult> => {
    const { reason, ...identity } = sessionCleanupRequestSchema.parse(raw);
    const { target } = identity;
    const groupId =
      target.type === 'SCOPE' && target.scope.type === 'GROUP' ? target.scope.groupId : undefined;
    const success = (): SessionCleanupResult => ({
      ...identity,
      outcome: { permissionRevoked: true, pendingInvalidated: true, cleanupPending: false },
    });
    if (target.type !== 'SCOPE' || (!groupId && reason !== 'SESSION_ENDED')) return success();

    try {
      if (!database.isConnected()) throw new Error('Database unavailable');
      const db = database.connection.db!;
      const sessionId = new Types.ObjectId(identity.sessionId);
      const query = { timeoutMS: 750, readConcern: { level: 'majority' as const } };
      const session = await db
        .collection('liveSessions')
        .findOne(
          { _id: sessionId, epoch: identity.epoch },
          { ...query, projection: { workspaceId: 1, channelId: 1 } },
        );
      if (
        !(session?.workspaceId instanceof Types.ObjectId) ||
        !(session.channelId instanceof Types.ObjectId)
      )
        throw new Error('Session identity unavailable');

      const now = new Date();
      const group = groupId ? { 'scope.groupId': groupId } : {};
      const filter: mongo.Filter<mongo.Document> =
        domain === 'messaging'
          ? {
              kind: groupId ? 'GROUP' : { $in: ['SESSION', 'GROUP', 'HOST_PRIVATE'] },
              'scope.channelId': session.channelId,
              closedAt: null,
              ...group,
            }
          : {
              purpose: 'FRAME',
              'scope.epoch': identity.epoch,
              state: { $in: ['STAGED', 'READY', 'DELETE_PENDING'] },
              ...(groupId ? { groupClosedAt: null } : { cleanupAfter: null }),
              ...group,
            };
      Object.assign(filter, { workspaceId: session.workspaceId, 'scope.sessionId': sessionId });
      filter.$expr = {
        $and: [
          ...Object.entries(filter)
            .filter(([, value]) => value instanceof Types.ObjectId || typeof value === 'string')
            .map(([key, value]) => ({ $eq: ['$' + key, value] })),
          { $eq: [{ $type: domain === 'messaging' ? '$kind' : '$state' }, 'string'] },
        ],
      };

      const collection = db.collection(domain === 'messaging' ? 'conversations' : 'files');
      const rows = await collection
        .find(filter, {
          ...query,
          projection: { _id: 1 },
          limit: batchSize + 1,
        })
        .toArray();
      const fields =
        domain === 'messaging'
          ? { closedAt: now, purgeAt: new Date(now.getTime() + retentionMs), updatedAt: now }
          : { state: 'DELETE_PENDING', cleanupAfter: now, ...(groupId && { groupClosedAt: now }) };
      if (rows.length)
        await collection.updateMany(
          { ...filter, _id: { $in: rows.slice(0, batchSize).map(({ _id }) => _id) } },
          { $set: fields },
          { timeoutMS: 750, writeConcern: { w: 'majority' } },
        );
      // Preserve the transition barrier and let its maintenance retry the next batch.
      if (rows.length > batchSize) throw new Error('Artifact cleanup has more batches');
      const candidate = {
        'scope.sessionId': sessionId,
        ...group,
        ...(domain === 'messaging'
          ? { kind: groupId ? 'GROUP' : { $in: ['SESSION', 'GROUP', 'HOST_PRIVATE'] } }
          : { purpose: 'FRAME' }),
      };
      const safe =
        domain === 'messaging'
          ? [
              { $eq: ['$scope.channelId', session.channelId] },
              { $eq: [{ $type: '$kind' }, 'string'] },
              { $eq: [{ $type: '$closedAt' }, 'date'] },
              { $eq: [{ $type: '$purgeAt' }, 'date'] },
              { $lte: ['$closedAt', '$purgeAt'] },
            ]
          : [
              { $eq: ['$scope.epoch', identity.epoch] },
              { $eq: ['$purpose', 'FRAME'] },
              { $eq: [{ $type: '$cleanupAfter' }, 'date'] },
              ...(groupId
                ? [
                    { $eq: ['$state', 'DELETE_PENDING'] },
                    { $eq: [{ $type: '$groupClosedAt' }, 'date'] },
                  ]
                : [{ $in: ['$state', ['STAGED', 'READY', 'DELETE_PENDING']] }]),
            ];
      const unhandled = await collection.findOne(
        {
          ...candidate,
          $expr: {
            $not: [
              {
                $and: [
                  { $eq: ['$workspaceId', session.workspaceId] },
                  { $eq: ['$scope.sessionId', sessionId] },
                  ...(groupId ? [{ $eq: ['$scope.groupId', groupId] }] : []),
                  ...safe,
                ],
              },
            ],
          },
        },
        { ...query, projection: { _id: 1 } },
      );
      if (unhandled) throw new Error('Unrecognized artifact remains in closed scope');
      return success();
    } catch {
      return {
        ...identity,
        outcome: {
          permissionRevoked: false,
          pendingInvalidated: false,
          cleanupPending: true,
          errorCode: 'DEPENDENCY_UNAVAILABLE',
          retryable: true,
        },
      };
    }
  };
}
