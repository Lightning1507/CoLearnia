import { Types } from 'mongoose';
import type { mongo } from 'mongoose';
import type { Database } from '../lib/database.js';
import {
  createColdSessionArtifactGuard,
  SessionBootstrapError,
} from '../live/session-manager/session-bootstrap.js';
import type { PrepareStaleSession } from '../live/session-manager/session-bootstrap.js';

const batchSize = 32;
const maxBatches = 8;
const queryTimeoutMs = 1500;
const meetingRetentionMs = 24 * 60 * 60 * 1000;

// Session bootstrap calls this only while the live runtime is offline. Each
// acknowledged batch is durable, so a restart can continue at the same filter.
export function createStaleSessionArtifactReconciler(database: Database): PrepareStaleSession {
  const verify = createColdSessionArtifactGuard(database);
  return async (input, signal) => {
    signal.throwIfAborted();
    const db = database.connection.db;
    if (!db || !database.isConnected()) throw new SessionBootstrapError();

    const workspaceId = new Types.ObjectId(input.workspaceId);
    const sessionId = new Types.ObjectId(input.sessionId);
    const channelId = new Types.ObjectId(input.channelId);
    const now = new Date();
    const query = { timeoutMS: queryTimeoutMs, signal };
    async function mark(
      collection: mongo.Collection,
      filter: mongo.Filter<mongo.Document>,
      update: mongo.UpdateFilter<mongo.Document> | mongo.Document[],
    ) {
      for (let batch = 0; batch < maxBatches; batch++) {
        signal.throwIfAborted();
        const rows = await collection
          .find(filter, {
            ...query,
            projection: { _id: 1 },
            limit: batchSize,
            readConcern: { level: 'majority' },
          })
          .toArray();
        if (!rows.length) return;
        signal.throwIfAborted();
        await collection.updateMany(
          { ...filter, _id: { $in: rows.map((row) => row._id) } },
          update,
          { ...query, writeConcern: { w: 'majority' } },
        );
        if (rows.length < batchSize) return;
      }
    }

    const conversations = db.collection('conversations');
    const meetingScope = {
      workspaceId,
      kind: { $in: ['SESSION', 'GROUP', 'HOST_PRIVATE'] },
      'scope.sessionId': sessionId,
      'scope.channelId': channelId,
    };
    const scalarScope = [
      { $eq: ['$workspaceId', workspaceId] },
      { $eq: ['$scope.sessionId', sessionId] },
      { $eq: ['$scope.channelId', channelId] },
      { $eq: [{ $type: '$kind' }, 'string'] },
    ];
    await mark(
      conversations,
      {
        ...meetingScope,
        closedAt: null,
        $expr: { $and: [...scalarScope, { $in: [{ $type: '$closedAt' }, ['missing', 'null']] }] },
      },
      {
        $set: {
          closedAt: now,
          purgeAt: new Date(now.getTime() + meetingRetentionMs),
          updatedAt: now,
        },
      },
    );
    await mark(
      conversations,
      {
        ...meetingScope,
        purgeAt: null,
        $expr: {
          $and: [
            ...scalarScope,
            { $eq: [{ $type: '$closedAt' }, 'date'] },
            { $in: [{ $type: '$purgeAt' }, ['missing', 'null']] },
          ],
        },
      },
      [{ $set: { purgeAt: { $add: ['$closedAt', meetingRetentionMs] }, updatedAt: now } }],
    );
    await mark(
      db.collection('files'),
      {
        workspaceId,
        purpose: 'FRAME',
        'scope.sessionId': sessionId,
        'scope.epoch': input.epoch,
        state: { $in: ['STAGED', 'READY'] },
        $expr: {
          $and: [
            { $eq: ['$workspaceId', workspaceId] },
            { $eq: ['$scope.sessionId', sessionId] },
            { $eq: ['$scope.epoch', input.epoch] },
            { $eq: ['$purpose', 'FRAME'] },
            { $eq: [{ $type: '$state' }, 'string'] },
            { $in: [{ $type: '$cleanupAfter' }, ['missing', 'null']] },
          ],
        },
      },
      { $set: { state: 'DELETE_PENDING', cleanupAfter: now } },
    );
    // Keep the old fail-closed check for malformed or out-of-scope artifacts.
    // Byte and quota reconciliation cannot be inferred from these markers.
    return verify(input, signal);
  };
}
