import { Types } from 'mongoose';
import { sessionEpochSchema, sessionGroupIdSchema } from '@colearnia/contracts';
import type { Database } from '../lib/database.js';
import type { OperationCoordinator } from '../lib/operation-coordinator.js';
import { groupArtifactIndexes } from '../live/session-manager/main-artifact-guard.js';
import type { createR2Storage } from '../object-storage/r2-storage.js';

const frameIndex = 'ix_frame_pending_cleanup';
const meetingIndex = 'ix_meeting_purge';
const fileConversationIndex = 'ix_file_conversation';
const fileKeyIndex = 'ix_file_bucket_key';
const messageAttachmentIndex = 'ix_message_attachment_reference';
export const meetingArtifactIndexes = [
  ...groupArtifactIndexes,
  {
    collection: 'files',
    name: frameIndex,
    key: { purpose: 1, storageBucket: 1, cleanupAfter: 1, _id: 1 },
  },
  { collection: 'files', name: fileConversationIndex, key: { 'scope.conversationId': 1 } },
  { collection: 'files', name: fileKeyIndex, key: { storageBucket: 1, storageKey: 1 } },
  { collection: 'conversations', name: meetingIndex, key: { purgeAt: 1, _id: 1 } },
  { collection: 'messages', name: messageAttachmentIndex, key: { attachmentIds: 1 } },
] as const;
const chatKinds = ['SESSION', 'GROUP', 'HOST_PRIVATE'];
type Storage = Pick<ReturnType<typeof createR2Storage>, 'delete' | 'matchesAttachment'>;
type File = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  purpose: string;
  scope: {
    sessionId?: Types.ObjectId;
    epoch?: string;
    conversationId?: Types.ObjectId;
    groupId?: string;
  };
  groupClosedAt?: Date;
  state: string;
  objectState: string;
  storageBucket?: string;
  storageKey?: string;
  expectedBytes?: number;
  binding?: { kind: string; messageId?: Types.ObjectId } | null;
  cleanupAfter?: Date;
};
type Chat = {
  _id: Types.ObjectId;
  workspaceId: Types.ObjectId;
  kind: string;
  scope: { sessionId: Types.ObjectId; channelId: Types.ObjectId; groupId?: string };
  closedAt: Date;
  purgeAt: Date;
};
type Cursor = { time: Date; id: Types.ObjectId };

function after(field: 'cleanupAfter' | 'purgeAt', cursor?: Cursor) {
  return cursor
    ? {
        $or: [{ [field]: { $gt: cursor.time } }, { [field]: cursor.time, _id: { $gt: cursor.id } }],
      }
    : {};
}

export function createMeetingArtifactSweeper(input: {
  database: Database;
  coordinator: OperationCoordinator;
  storage: Storage;
  bucket: string;
  queryMs: number;
  ready(): boolean;
  reportFailure(): void;
}) {
  let frameCursor: Cursor | undefined;
  let chatCursor: Cursor | undefined;
  const query = { timeoutMS: input.queryMs, readConcern: { level: 'majority' as const } };
  const write = { timeoutMS: input.queryMs, writeConcern: { w: 'majority' as const } };

  async function sweep(now: Date) {
    const db = input.database.connection.db;
    if (!db || !input.ready()) return;
    const files = db.collection<File>('files');
    const chats = db.collection<Chat>('conversations');
    const messages = db.collection('messages');
    const sessions = db.collection('liveSessions');

    async function removeFile(row: File, conversationId?: Types.ObjectId) {
      if (
        !(row.workspaceId instanceof Types.ObjectId) ||
        row.storageBucket !== input.bucket ||
        typeof row.storageKey !== 'string' ||
        !row.storageKey.length ||
        !['STAGED', 'READY', 'DELETE_PENDING'].includes(row.state) ||
        !['NONE', 'STORED', 'WRITING'].includes(row.objectState)
      )
        throw new Error('Artifact storage identity is incomplete');

      if (
        row.objectState === 'WRITING' &&
        (!Number.isSafeInteger(row.expectedBytes) ||
          !(await input.storage.matchesAttachment(
            row.storageKey,
            row._id.toHexString(),
            row.expectedBytes!,
          )))
      )
        throw new Error('Artifact write is still unconfirmed');
      if (!input.ready()) return;

      const identity = {
        _id: row._id,
        workspaceId: row.workspaceId,
        purpose: row.purpose,
        scope: row.scope,
        storageBucket: row.storageBucket,
        storageKey: row.storageKey,
        binding: row.binding ?? null,
      };
      const objectState = row.objectState === 'WRITING' ? 'STORED' : row.objectState;
      const marked = await input.coordinator.run(
        { workspaceId: row.workspaceId.toHexString() },
        async () => {
          const sharedKey = await files.findOne(
            {
              storageBucket: identity.storageBucket,
              storageKey: identity.storageKey,
              _id: { $ne: row._id },
            },
            { ...query, hint: fileKeyIndex, projection: { _id: 1 } },
          );
          const outsideMessage = await messages.findOne(
            {
              attachmentIds: row._id,
              ...(conversationId && { conversationId: { $ne: conversationId } }),
            },
            { ...query, hint: messageAttachmentIndex, projection: { _id: 1 } },
          );
          const boundOutside =
            row.binding?.messageId &&
            (await messages.findOne(
              {
                _id: row.binding.messageId,
                ...(conversationId && { conversationId: { $ne: conversationId } }),
              },
              { ...query, projection: { _id: 1 } },
            ));
          if (sharedKey || outsideMessage || boundOutside)
            throw new Error('Artifact is referenced by another resource');
          return (
            (
              await files.updateOne(
                { ...identity, state: row.state, objectState: row.objectState },
                {
                  $set: {
                    state: 'DELETE_PENDING',
                    objectState,
                    cleanupAfter: row.cleanupAfter ?? now,
                  },
                },
                write,
              )
            ).matchedCount === 1
          );
        },
        { noWait: true },
      );
      if (!marked || !input.ready()) return;
      if (objectState === 'STORED') await input.storage.delete(row.storageKey);
      await files.deleteOne({ ...identity, state: 'DELETE_PENDING', objectState }, write);
    }

    async function frames() {
      const rows = await files
        .find(
          {
            purpose: 'FRAME',
            boardFrame: { $exists: false },
            storageBucket: input.bucket,
            state: { $in: ['STAGED', 'READY', 'DELETE_PENDING'] },
            cleanupAfter: { $gte: new Date(0), $lte: now },
            $expr: { $eq: [{ $type: '$cleanupAfter' }, 'date'] },
            ...after('cleanupAfter', frameCursor),
          },
          { ...query, hint: frameIndex, sort: { cleanupAfter: 1, _id: 1 }, limit: 4 },
        )
        .toArray();
      for (const row of rows) {
        if (!input.ready()) break;
        frameCursor = { time: row.cleanupAfter!, id: row._id };
        try {
          if (
            !(row.scope?.sessionId instanceof Types.ObjectId) ||
            !sessionEpochSchema.safeParse(row.scope.epoch).success
          )
            throw new Error('Frame has no valid session identity');
          const groupClosed =
            row.state === 'DELETE_PENDING' &&
            row.groupClosedAt instanceof Date &&
            row.groupClosedAt <= now &&
            sessionGroupIdSchema.safeParse(row.scope.groupId).success;
          const ended = await sessions.findOne(
            {
              _id: row.scope.sessionId,
              epoch: row.scope.epoch,
              workspaceId: row.workspaceId,
              status: groupClosed ? { $in: ['ACTIVE', 'ENDING', 'ENDED'] } : 'ENDED',
            },
            { ...query, projection: { _id: 1 } },
          );
          if (ended) await removeFile(row);
        } catch {
          input.reportFailure();
        }
      }
      if (rows.length < 4) frameCursor = undefined;
    }

    async function conversations() {
      const rows = await chats
        .find(
          {
            kind: { $in: chatKinds },
            purgeAt: { $gte: new Date(0), $lte: now },
            $expr: {
              $and: [
                { $eq: [{ $type: '$kind' }, 'string'] },
                { $eq: [{ $type: '$closedAt' }, 'date'] },
                { $eq: [{ $type: '$purgeAt' }, 'date'] },
                { $lte: ['$closedAt', '$purgeAt'] },
              ],
            },
            ...after('purgeAt', chatCursor),
          },
          { ...query, hint: meetingIndex, sort: { purgeAt: 1, _id: 1 }, limit: 2 },
        )
        .toArray();
      for (const chat of rows) {
        if (!input.ready()) break;
        chatCursor = { time: chat.purgeAt, id: chat._id };
        try {
          if (
            !(chat.scope?.sessionId instanceof Types.ObjectId) ||
            !(chat.scope.channelId instanceof Types.ObjectId) ||
            !(chat.workspaceId instanceof Types.ObjectId)
          )
            throw new Error('Conversation has no valid session identity');
          const ended = await sessions.findOne(
            {
              _id: chat.scope.sessionId,
              workspaceId: chat.workspaceId,
              channelId: chat.scope.channelId,
              status:
                chat.kind === 'GROUP' && sessionGroupIdSchema.safeParse(chat.scope.groupId).success
                  ? { $in: ['ACTIVE', 'ENDING', 'ENDED'] }
                  : 'ENDED',
            },
            { ...query, projection: { _id: 1 } },
          );
          if (!ended) continue;

          const file = await files.findOne(
            { 'scope.conversationId': chat._id },
            { ...query, hint: fileConversationIndex },
          );
          if (file) {
            if (
              file.purpose !== 'ATTACHMENT' ||
              !file.workspaceId?.equals(chat.workspaceId) ||
              !file.scope?.conversationId?.equals(chat._id)
            )
              throw new Error('Conversation file identity does not match');
            await removeFile(file, chat._id);
            continue;
          }
          const messageScope = { conversationId: chat._id };
          const batch = await messages
            .find(messageScope, { ...query, projection: { _id: 1 }, limit: 16 })
            .toArray();
          if (!input.ready()) break;
          if (batch.length) {
            await messages.deleteMany(
              { ...messageScope, _id: { $in: batch.map(({ _id }) => _id) } },
              write,
            );
            continue;
          }
          await chats.deleteOne(
            {
              _id: chat._id,
              kind: chat.kind,
              workspaceId: chat.workspaceId,
              scope: chat.scope,
              closedAt: chat.closedAt,
              purgeAt: chat.purgeAt,
            },
            write,
          );
        } catch {
          input.reportFailure();
        }
      }
      if (rows.length < 2) chatCursor = undefined;
    }

    // Missing rollout indexes on one collection must not starve the other cleanup.
    await frames().catch(input.reportFailure);
    await conversations().catch(input.reportFailure);
  }

  return { sweep };
}
