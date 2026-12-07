import { mongo, Schema, Types } from 'mongoose';
import { setTimeout as wait } from 'node:timers/promises';
import type { ClientSession, Connection } from 'mongoose';
import {
  textAttachmentSchema,
  directMessageSendBodySchema,
  textHistoryMaxLimit,
  textMessageSendBodySchema,
} from '@colearnia/contracts';
import type { TextHistoryMessage } from '@colearnia/contracts';
import type { IndexRequirement } from '../lib/database-preflight.js';
import { authModels } from '../auth/models.js';
import { DatabaseDeadlineError, databaseQueryOptions } from '../lib/database.js';
import type { createDatabase, DatabaseDeadline, RecoverCommit } from '../lib/database.js';
import { conversationModel } from './conversation.js';
import type { TextSendLedger, TextSendScope } from './text-send-ledger.js';
import { textSendFingerprint } from './text-send-ledger.js';

export const textMessageIndexes = [
  {
    collection: 'messages',
    name: 'uq_message_retry',
    key: { conversationId: 1, senderId: 1, clientMessageId: 1 },
    unique: true,
  },
  {
    collection: 'messages',
    name: 'ix_message_scope_cursor',
    key: { conversationId: 1, rootMessageId: 1, createdAt: -1, _id: -1 },
  },
] as const satisfies readonly IndexRequirement[];

export const textSyncIndexes = [
  {
    collection: 'messages',
    name: 'ix_message_scope_commit',
    key: { conversationId: 1, rootMessageId: 1, commitSeq: 1 },
  },
] as const satisfies readonly IndexRequirement[];

const bodySchema = textMessageSendBodySchema.omit({ rootMessageId: true });
const attachmentSchema = new Schema(
  {
    fileId: { type: String, required: true },
    originalName: { type: String, required: true },
    mimeType: { type: String, required: true, enum: textAttachmentSchema.shape.mimeType.options },
    byteSize: { type: Number, required: true },
  },
  { _id: false },
);
const schema = new Schema(
  {
    conversationId: { type: Schema.Types.ObjectId, required: true },
    senderId: { type: Schema.Types.ObjectId, required: true },
    clientMessageId: { type: String, required: true },
    text: {
      type: String,
      required(this: { attachmentIds?: Types.ObjectId[] }) {
        return !this.attachmentIds?.length;
      },
    },
    rootMessageId: { type: Schema.Types.ObjectId, default: null, immutable: true },
    attachmentIds: { type: [Schema.Types.ObjectId], default: [] },
    attachments: { type: [attachmentSchema], default: undefined },
    replyCount: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
    replyCountRevision: { type: Number, min: 1, validate: Number.isSafeInteger },
    commitSeq: { type: Number, min: 1, validate: Number.isSafeInteger },
    createdAt: { type: Date, required: true, immutable: true },
  },
  { collection: 'messages', strict: 'throw', versionKey: false },
);

schema.pre('validate', function () {
  const ids = this.attachmentIds?.map((id) => id.toHexString()) ?? [];
  const result = (this.text === '' ? directMessageSendBodySchema : bodySchema).safeParse({
    clientMessageId: this.clientMessageId,
    text: this.text,
    ...(ids.length > 0 && { attachmentIds: ids }),
  });
  if (result.success) {
    this.clientMessageId = result.data.clientMessageId;
  } else {
    for (const issue of result.error.issues) this.invalidate(String(issue.path[0]), issue.message);
  }
  const attachments = this.toObject().attachments ?? [];
  if (
    ids.length !== attachments.length ||
    attachments.some(
      (attachment, index) =>
        attachment.fileId !== ids[index] || !textAttachmentSchema.safeParse(attachment).success,
    )
  ) {
    this.invalidate('attachmentIds', 'Attachment metadata must match the ordered file IDs');
  }
});
for (const index of [...textMessageIndexes, ...textSyncIndexes]) {
  schema.index(index.key, { name: index.name, ...('unique' in index && { unique: index.unique }) });
}

function registerTextMessageModel(connection: Connection) {
  return connection.model('TextMessage', schema);
}

const registeredModels = new WeakMap<Connection, ReturnType<typeof registerTextMessageModel>>();

export function textMessageModel(connection: Connection) {
  const existing = registeredModels.get(connection);
  if (existing) return existing;
  const model = registerTextMessageModel(connection);
  registeredModels.set(connection, model);
  return model;
}

export type TextRootCursor = {
  conversationId: Types.ObjectId;
  createdAt: Date;
  id: Types.ObjectId;
};

export type TextCommitRecovery = {
  maxPending: number;
  retryDelaysMs: readonly number[];
};

export class TextCommitBusyError extends Error {}

// Transport code must authorize the actor and resolve the open TEXT conversation first.
export function createTextMessageRepository(
  database: ReturnType<typeof createDatabase>,
  recovery?: TextCommitRecovery,
  durable?: TextSendLedger,
) {
  const Message = textMessageModel(database.connection);
  const Conversation = conversationModel(database.connection);
  const { AuthSession } = authModels(database.connection);
  const pending = new Map<
    string,
    {
      messageId: Types.ObjectId;
      senderId: string;
      clientMessageId: string;
      fingerprint: string;
      handedOff: boolean;
      confirmed: boolean;
    }
  >();

  return {
    async highWater(conversationId: Types.ObjectId, remaining: DatabaseDeadline) {
      const conversation = await Conversation.findOne({ _id: conversationId, closedAt: null })
        .select('lastMessageCommitSeq')
        .readConcern('majority')
        .setOptions(databaseQueryOptions(remaining))
        .lean();
      const high = conversation?.lastMessageCommitSeq ?? 0;
      if (!conversation || !Number.isSafeInteger(high) || high < 0)
        throw new Error('Invalid sync watermark');
      return high;
    },
    async rootExists(
      conversationId: Types.ObjectId,
      rootId: Types.ObjectId,
      remaining: DatabaseDeadline,
    ) {
      return Message.exists({ _id: rootId, conversationId, rootMessageId: null }).setOptions(
        databaseQueryOptions(remaining),
      );
    },
    async replyCounts(
      conversationId: Types.ObjectId,
      rootIds: string[],
      remaining: DatabaseDeadline,
    ) {
      return Message.find({ conversationId, rootMessageId: null, _id: { $in: rootIds } })
        .select('_id replyCount replyCountRevision')
        .readConcern('majority')
        .setOptions(databaseQueryOptions(remaining))
        .lean();
    },
    async catchUp(
      conversationId: Types.ObjectId,
      after: number,
      through: number,
      limit: number,
      remaining: DatabaseDeadline,
      rootMessageId: Types.ObjectId | null = null,
    ) {
      const rows = await Message.find({
        conversationId,
        rootMessageId,
        commitSeq: { $gt: after, $lte: through },
      })
        .select(
          '_id senderId clientMessageId text attachments createdAt rootMessageId replyCount commitSeq',
        )
        .sort({ commitSeq: 1 })
        .limit(limit + 1)
        .readConcern('majority')
        .setOptions(databaseQueryOptions(remaining))
        .lean();
      return { items: rows.slice(0, limit), more: rows.length > limit };
    },
    async append(
      input: {
        conversationId: Types.ObjectId;
        senderId: Types.ObjectId;
        conversationKind?: 'DIRECT';
        clientMessageId: string;
        text: string;
        rootMessageId?: Types.ObjectId | undefined;
        attachmentIds?: readonly string[] | undefined;
        bindAttachments?: (
          fileIds: readonly string[],
          id: Types.ObjectId,
          session: ClientSession,
          remaining: DatabaseDeadline,
        ) => Promise<NonNullable<TextHistoryMessage['attachments']>>;
        createdAt: Date;
        fenceAuthSessionId?: string;
        sendScope?: TextSendScope;
      },
      remaining?: DatabaseDeadline,
    ) {
      const { conversationId, senderId, createdAt, rootMessageId } = input;
      const {
        clientMessageId,
        text,
        attachmentIds = [],
      } = (input.conversationKind === 'DIRECT' ? directMessageSendBodySchema : bodySchema).parse({
        clientMessageId: input.clientMessageId,
        text: input.text,
        attachmentIds: input.attachmentIds,
      });
      const key = conversationId.toString();
      const sender = senderId.toString();
      const fingerprint =
        recovery && textSendFingerprint(text, attachmentIds, rootMessageId?.toHexString());
      const findReceipt = (receiptId: Types.ObjectId, deadline: DatabaseDeadline) =>
        Message.findOne({ _id: receiptId, conversationId, senderId, clientMessageId })
          .readConcern('majority')
          .setOptions(databaseQueryOptions(deadline))
          .lean();
      const previous = durable ? undefined : pending.get(key);
      if (previous) {
        if (previous.senderId !== sender || previous.clientMessageId !== clientMessageId)
          throw new TextCommitBusyError();
        if (previous.fingerprint !== fingerprint) return { outcome: 'conflict' } as const;
        if (previous.handedOff && remaining) {
          const message = await findReceipt(previous.messageId, remaining);
          if (message) {
            previous.confirmed = true;
            if (pending.get(key) === previous) pending.delete(key);
            return { outcome: 'existing', message } as const;
          }
        }
        throw new DatabaseDeadlineError();
      }
      if (recovery && !durable && pending.size >= recovery.maxPending)
        throw new TextCommitBusyError();
      const id = new Types.ObjectId();
      const reservation = fingerprint
        ? {
            messageId: id,
            senderId: sender,
            clientMessageId,
            fingerprint,
            handedOff: false,
            confirmed: false,
          }
        : undefined;
      if (reservation && !durable) pending.set(key, reservation);
      let intent: Awaited<ReturnType<TextSendLedger['claim']>> | undefined;
      if (durable) {
        if (!input.sendScope || !remaining)
          throw new Error('Durable TEXT send requires authority and a deadline');
        intent = await durable.claim(
          {
            ...input.sendScope,
            conversationId,
            userId: sender,
            clientMessageId,
          },
          text,
          remaining,
          attachmentIds,
          rootMessageId?.toHexString(),
        );
      }
      const scope = {
        _id: conversationId,
        kind: input.conversationKind ?? 'CHANNEL',
        closedAt: null,
      };
      let inserted = false;
      const write = async (session: ClientSession, queryTime: DatabaseDeadline = () => 5000) => {
        inserted = false;
        if (durable && intent && !(await durable.consume(intent, session, queryTime)))
          return { outcome: 'session-denied' } as const;
        const rootFilter = { _id: rootMessageId, conversationId, rootMessageId: null };
        if (
          rootMessageId &&
          !(await Message.exists(rootFilter)
            .session(session)
            .setOptions(databaseQueryOptions(queryTime)))
        )
          return { outcome: 'not-found' } as const;
        const conversation = await Conversation.findOne(scope)
          .session(session)
          .setOptions(databaseQueryOptions(queryTime))
          .lean();
        if (!conversation) return { outcome: 'not-found' } as const;
        const existing = await Message.findOne({ conversationId, senderId, clientMessageId })
          .session(session)
          .setOptions(databaseQueryOptions(queryTime))
          .lean();
        if (existing) {
          const existingFiles = existing.attachmentIds ?? [];
          return existing.rootMessageId?.toHexString() === rootMessageId?.toHexString() &&
            existingFiles.length === attachmentIds.length &&
            existingFiles.every((fileId, index) => fileId.toHexString() === attachmentIds[index]) &&
            existing.text === text
            ? ({ outcome: 'existing', message: existing } as const)
            : ({ outcome: 'conflict' } as const);
        }
        if ((conversation.lastMessageCommitSeq ?? 0) >= Number.MAX_SAFE_INTEGER) {
          throw new Error('Conversation commit sequence exhausted');
        }
        if (input.fenceAuthSessionId !== undefined) {
          const match = await AuthSession.updateOne(
            {
              _id: input.fenceAuthSessionId,
              userId: senderId,
              revokedAt: null,
              $expr: { $gt: ['$expiresAt', '$$NOW'] },
              $or: [
                { textWriteSerial: { $exists: false } },
                { textWriteSerial: { $gte: 0, $lt: Number.MAX_SAFE_INTEGER } },
              ],
            },
            { $inc: { textWriteSerial: 1 } },
            { session, timestamps: false, ...databaseQueryOptions(queryTime) },
          );
          if (match.matchedCount !== 1) return { outcome: 'session-denied' } as const;
        }
        const updated = await Conversation.findOneAndUpdate(
          scope,
          { $inc: { lastMessageCommitSeq: 1 } },
          {
            session,
            returnDocument: 'after',
            timestamps: false,
            ...databaseQueryOptions(queryTime),
          },
        ).orFail();
        let attachments: TextHistoryMessage['attachments'];
        if (attachmentIds.length) {
          if (!input.bindAttachments) throw new Error('Attachment binding is required');
          attachments = await input.bindAttachments(attachmentIds, id, session, queryTime);
        }
        const count = rootMessageId
          ? await Message.findOneAndUpdate(
              rootFilter,
              {
                $inc: { replyCount: 1 },
                $set: { replyCountRevision: updated.lastMessageCommitSeq },
              },
              { session, returnDocument: 'after', ...databaseQueryOptions(queryTime) },
            ).orFail()
          : undefined;
        const message = new Message({
          _id: id,
          conversationId,
          senderId,
          clientMessageId,
          text,
          rootMessageId,
          attachmentIds,
          attachments,
          createdAt,
          commitSeq: updated.lastMessageCommitSeq,
        });
        await message.validate();
        const row = message.toObject();
        await Message.collection.insertOne(row, { session, ...databaseQueryOptions(queryTime) });
        inserted = true;
        return { outcome: 'created', message: row, replyCount: count?.replyCount } as const;
      };
      const recoverCommit: RecoverCommit | undefined =
        recovery &&
        reservation &&
        ((commitAgain, signal) => {
          if (!inserted) return;
          reservation.handedOff = true;
          return (async () => {
            for (const delay of recovery.retryDelaysMs) {
              if (reservation.confirmed || signal.aborted) break;
              await wait(delay, undefined, { signal, ref: false });
              if (reservation.confirmed || signal.aborted) break;
              try {
                await commitAgain();
                reservation.confirmed = true;
              } catch {
                // A command error does not prove rollback. Use only the same session.
              }
            }
            if (reservation.confirmed && pending.get(key) === reservation) pending.delete(key);
            // An exhausted attempt stays pending for the lifetime of this process.
          })().finally(() => {
            if (durable && intent) durable.release(intent);
          });
        });
      const append = database.transaction(write, remaining, recoverCommit);
      try {
        return await append;
      } catch (error) {
        const unknownCommit =
          error instanceof mongo.MongoError &&
          error.hasErrorLabel('UnknownTransactionCommitResult');
        if (!unknownCommit && durable && intent && remaining) {
          try {
            await durable.fence(intent, remaining);
          } catch {
            // A failed fence leaves the reservation protected for the next retry.
          }
        }
        if (!inserted || !remaining || !unknownCommit) {
          throw error;
        }
        // Only a majority-visible row for this exact attempt proves commit.
        // Absence, another timeout or a failed probe leave the original result unknown.
        try {
          const message = await findReceipt(id, remaining);
          if (message) {
            if (reservation) reservation.confirmed = true;
            return { outcome: 'created', message } as const;
          }
        } catch {
          // Preserve the original commit error when the proof is unavailable.
        }
        throw error;
      } finally {
        if (durable && intent && !reservation?.handedOff) durable.release(intent);
        if (reservation && !reservation.handedOff && pending.get(key) === reservation) {
          pending.delete(key);
        }
      }
    },
    async findRootCursor(
      conversationId: Types.ObjectId,
      id: Types.ObjectId,
      remaining: DatabaseDeadline,
    ) {
      const row = await Message.findOne({ conversationId, _id: id, rootMessageId: null })
        .select('createdAt')
        .readConcern('majority')
        .setOptions(databaseQueryOptions(remaining))
        .lean();
      return row ? { conversationId, id: row._id, createdAt: row.createdAt } : undefined;
    },
    async listRoots(
      conversationId: Types.ObjectId,
      limit: number,
      cursor?: TextRootCursor,
      maxTimeMS = 5000,
      through?: number,
      rootMessageId: Types.ObjectId | null = null,
    ) {
      if (!Number.isInteger(limit) || limit < 1 || limit > textHistoryMaxLimit) {
        throw new RangeError('Invalid text history limit');
      }
      if (
        cursor &&
        (!cursor.conversationId.equals(conversationId) ||
          !Number.isFinite(cursor.createdAt.getTime()))
      ) {
        throw new RangeError('Invalid text history cursor');
      }
      const rows = await Message.find({
        conversationId,
        rootMessageId,
        ...(through !== undefined && {
          $and: [{ $or: [{ commitSeq: { $lte: through } }, { commitSeq: { $exists: false } }] }],
        }),
        ...(cursor && {
          $or: [
            { createdAt: { $lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
          ],
        }),
      })
        .select(
          '_id senderId clientMessageId text attachments createdAt rootMessageId replyCount commitSeq',
        )
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .readConcern('majority')
        .setOptions(databaseQueryOptions(() => maxTimeMS))
        .lean();
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > limit && last
            ? { conversationId, createdAt: last.createdAt, id: last._id }
            : null,
      };
    },
  };
}
