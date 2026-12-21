import { randomBytes, randomUUID } from 'node:crypto';
import mongoose, { Types } from 'mongoose';
import { createDatabase, defaultDatabaseOptions } from '../../src/lib/database.js';
import { authModels } from '../../src/auth/models.js';
import { hashPassword } from '../../src/auth/password-hash.js';
import { hashAuthToken } from '../../src/auth/session-credentials.js';
import {
  workspaceModels,
  workspaceCollectionValidators,
} from '../../src/workspaces/workspace-models.js';
import { channelModels, channelCollectionValidators } from '../../src/workspaces/channel-models.js';
import { auditModel } from '../../src/workspaces/workspace-audit.js';
import { conversationModel } from '../../src/messaging/conversation.js';
import { textMessageModel } from '../../src/messaging/text-message.js';
import { meetingHistoryScopeIndex } from '../../src/messaging/meeting-history.js';
import { textSendLedgerIndex } from '../../src/messaging/text-send-ledger.js';
import {
  sessionModels,
  sessionCollectionValidators,
} from '../../src/live/session-manager/session-models.js';
import { createCsrf, csrfCookie } from '../../src/auth/csrf.js';
import { authCookie } from '../../src/auth/session-credentials.js';
import { localMongoUri, ownedDatabaseName, type CapacityConfig } from './config.js';

export class CapacityFixtureError extends Error {
  constructor(
    readonly stage: string,
    readonly source: string,
    readonly cleanupConfirmed: boolean,
  ) {
    super('CAPACITY_FIXTURE_FAILED');
  }
}
export type Actor = {
  id: string;
  email: string;
  password: string;
  cookie: string;
  csrfToken: string;
};
export async function createCapacityFixture(
  config: CapacityConfig,
  secret: string,
  runId: string,
  signal: AbortSignal = AbortSignal.timeout(120000),
) {
  const name = ownedDatabaseName(runId),
    nonce = randomUUID();
  const database = createDatabase(localMongoUri(name, config.mongoPort), defaultDatabaseOptions);
  let owned = false,
    disposed = false,
    ownershipAttempted = false;
  const guard = () => {
    if (signal.aborted) throw new Error('CAPACITY_FIXTURE_ABORTED');
  };
  let stage = 'CONNECT';
  async function cleanup() {
    try {
      if (!owned) return disposed || !ownershipAttempted;
      if (!database.isConnected()) await database.connect();
      if (database.connection.name !== name || !database.connection.db) return false;
      const marker = await database.connection.db
        .collection('capacityOwner')
        .findOne({ nonce }, { maxTimeMS: 5000 });
      if (!marker || marker.runId !== runId) throw new Error('Capacity DB ownership not confirmed');
      await database.connection.dropDatabase();
      owned = false;
      disposed = true;
      return true;
    } finally {
      await database.close();
    }
  }
  try {
    guard();
    await database.connect();
    const db = database.connection.db!;
    if (
      database.connection.name !== name ||
      (await db.listCollections({}, { nameOnly: true }).toArray()).length
    )
      throw new Error('Capacity DB must be new and empty');
    ownershipAttempted = true;
    await db.collection('capacityOwner').insertOne({ nonce, runId });
    owned = true;
    const hello = await db.admin().command({ hello: 1 });
    if (hello.setName !== 'rs0' || hello.isWritablePrimary !== true)
      throw new Error('Local replica set rs0 primary required');
    const buildInfo = await db.admin().command({ buildInfo: 1 });
    const runtimeVersions = { mongoose: mongoose.version, mongoServer: String(buildInfo.version) };
    const auth = authModels(database.connection),
      workspaces = workspaceModels(database.connection);
    const channels = channelModels(database.connection);
    const Conversation = conversationModel(database.connection),
      Message = textMessageModel(database.connection);
    stage = 'MODELS';
    const models = [
      ...Object.values(auth),
      ...Object.values(workspaces),
      ...Object.values(channels),
      Conversation,
      Message,
      auditModel(database.connection),
      ...Object.values(sessionModels(database.connection)),
    ];
    for (const model of models) {
      guard();
      await model.createCollection();
      await model.createIndexes();
    }
    stage = 'VALIDATORS';
    for (const [collection, validator] of Object.entries({
      ...workspaceCollectionValidators,
      ...channelCollectionValidators,
      ...sessionCollectionValidators,
    })) {
      guard();
      if (!(await db.listCollections({ name: collection }, { nameOnly: true }).toArray()).length)
        await db.createCollection(collection);
      await db.command({
        collMod: collection,
        validator,
        validationAction: 'error',
        validationLevel: 'strict',
        maxTimeMS: 5000,
      });
    }
    await db.collection('conversations').createIndex(meetingHistoryScopeIndex.key, {
      name: meetingHistoryScopeIndex.name,
      maxTimeMS: 30000,
    });
    await db.createCollection(textSendLedgerIndex.collection);
    await db.collection(textSendLedgerIndex.collection).createIndex(textSendLedgerIndex.key, {
      name: textSendLedgerIndex.name,
      unique: true,
      maxTimeMS: 30000,
    });
    stage = 'ACCOUNTS';
    const password = 'Capacity-' + randomBytes(20).toString('base64url');
    const passwordHash = await hashPassword(password);
    const actors: Actor[] = [];
    for (let i = 0; i <= config.users; i++) {
      guard();
      const user = await auth.User.create({
        emailNormalized: 'capacity-' + i + '-' + runId + '@example.test',
        displayName: 'Synthetic participant ' + i,
        passwordHash,
      });
      const token = randomBytes(32).toString('base64url');
      await auth.AuthSession.create({
        userId: user._id,
        tokenHash: hashAuthToken(token),
        expiresAt: new Date(Date.now() + 30 * 60_000),
      });
      const proof = createCsrf(secret).issue(token);
      actors.push({
        id: user.id,
        email: user.emailNormalized,
        password,
        cookie: authCookie + '=' + token + '; ' + csrfCookie + '=' + proof.cookie,
        csrfToken: proof.token,
      });
    }
    stage = 'WORKSPACE';
    const workspace = await workspaces.Workspace.create({
      name: 'Capacity synthetic',
      ownerId: actors[0]!.id,
    });
    for (let i = 0; i < config.users; i++)
      await workspaces.Membership.create({
        workspaceId: workspace._id,
        userId: actors[i]!.id,
        role: i === 0 ? 'OWNER' : 'MEMBER',
        status: 'ACTIVE',
        incarnation: 1,
        revision: 0,
        joinedAt: new Date(),
      });
    stage = 'CHANNELS';
    const general = await channels.Channel.create({
      workspaceId: workspace._id,
      name: 'general',
      type: 'TEXT',
      accessMode: 'WORKSPACE',
    });
    const privateChannel = await channels.Channel.create({
      workspaceId: workspace._id,
      name: 'private-capacity',
      type: 'TEXT',
      accessMode: 'PRIVATE',
    });
    const live = await channels.Channel.create({
      workspaceId: workspace._id,
      name: 'live-capacity',
      type: 'LIVE',
      accessMode: 'WORKSPACE',
    });
    stage = 'HISTORY';
    const conversation = await Conversation.create({
      workspaceId: workspace._id,
      kind: 'CHANNEL',
      scope: { channelId: general._id },
      lastMessageCommitSeq: config.history,
    });
    await Conversation.create({
      workspaceId: workspace._id,
      kind: 'CHANNEL',
      scope: { channelId: privateChannel._id },
    });
    let rootId = '';
    for (let offset = 0; offset < config.history; offset += 500) {
      guard();
      const batch = Array.from({ length: Math.min(500, config.history - offset) }, (_, j) => ({
        _id: new Types.ObjectId(),
        conversationId: conversation._id,
        senderId: new Types.ObjectId(actors[0]!.id),
        clientMessageId: randomUUID(),
        text: 'h'.repeat(config.messageChars),
        rootMessageId: null,
        attachmentIds: [],
        replyCount: 0,
        commitSeq: offset + j + 1,
        createdAt: new Date(Date.now() - (config.history - offset - j) * 1000),
      }));
      rootId ||= batch[0]!._id.toHexString();
      await db.collection('messages').insertMany(batch);
    }
    return {
      database,
      runtimeVersions,
      name,
      actors,
      workspaceId: workspace.id,
      channelId: general.id,
      privateChannelId: privateChannel.id,
      liveChannelId: live.id,
      conversationId: conversation.id,
      rootId,
      cleanup,
    };
  } catch (error) {
    let cleanupConfirmed = false;
    try {
      cleanupConfirmed = await cleanup();
    } catch {
      /* Report unconfirmed, never retry another DB. */
    }
    const source =
      error instanceof Error && /^[A-Za-z0-9_]{1,60}$/.test(error.name) ? error.name : 'Unknown';
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'number'
        ? '_' + error.code
        : '';
    throw new CapacityFixtureError(stage, source + code, cleanupConfirmed);
  }
}
export type CapacityFixture = Awaited<ReturnType<typeof createCapacityFixture>>;
