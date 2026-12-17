import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { Types } from 'mongoose';
import {
  meetingChatSendAckSchema,
  meetingChatSendInputSchema,
  requestIdSchema,
  sameSessionScope,
  sessionControlBudget,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  CommonErrorCode,
  LiveContext,
  MeetingChatMessage,
  MeetingChatSendInput,
  SessionScopeRef,
} from '@colearnia/contracts';
import type { ClientSession } from 'mongoose';
import type { Database } from '../lib/database.js';
import { DatabaseBusyError, DatabaseDeadlineError, databaseQueryOptions } from '../lib/database.js';
import { UploadError } from '../files/upload-error.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import type { createMainJoinRegistry } from '../live/session-manager/main-join-registry.js';
import type { createMeetingChatAdmission } from './meeting-chat-admission.js';
import type { SessionPolicyInput } from '../live/policy/session-policy.js';
import type { HeldShareLease } from '../live/session-manager/share-lease.js';
import {
  meetingPrivatePair,
  meetingIncomingMessage,
  privateMeetingFilter,
  meetingHistoryScopeIndex,
} from './meeting-history.js';

type Registry = ReturnType<typeof createMainJoinRegistry>;
export type MeetingImageBinder = (
  input: {
    context: LiveContext;
    conversationId: string;
    fileId: string;
    messageId: Types.ObjectId;
    boardCapture?: MeetingChatSendInput['boardCapture'];
    validateCapture?(capture: NonNullable<MeetingChatSendInput['boardCapture']>): void;
  },
  session: ClientSession,
  remaining: () => number,
) => Promise<NonNullable<MeetingChatMessage['image']>>;

type SocketPort = {
  id: string;
  on(
    event: 'meeting.chat.send',
    listener: (raw: unknown, ack?: (value: unknown) => void) => void,
  ): unknown;
};

export class SendDenied extends Error {
  constructor(readonly code: CommonErrorCode) {
    super('Meeting chat send denied');
  }
}

function stableId(parts: readonly string[]) {
  return new Types.ObjectId(
    createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24),
  );
}

export async function prepareMeetingTarget(
  database: Database,
  context: LiveContext,
  destination: MeetingChatSendInput['destination'],
  remaining: () => number,
) {
  const db = database.connection.db;
  if (!db || !database.isConnected()) throw new SendDenied('DEPENDENCY_UNAVAILABLE');
  const query = {
    timeoutMS: Math.min(150, remaining()),
    readConcern: { level: 'majority' as const },
  };
  let privateUsers: readonly [string, string] | undefined;
  if (destination.type === 'HOST') {
    if (!context.host || context.host.participantId !== destination.participantId)
      throw new SendDenied('CONFLICT');
    if (context.host.userId === context.auth.userId) throw new SendDenied('FORBIDDEN');
    privateUsers =
      context.host.userId < context.auth.userId
        ? [context.host.userId, context.auth.userId]
        : [context.auth.userId, context.host.userId];
  }
  if (destination.type === 'HOST_REPLY') {
    if (context.role !== 'HOST') throw new SendDenied('FORBIDDEN');
    const conversationId = new Types.ObjectId(destination.conversationId);
    const existing = await db
      .collection('conversations')
      .findOne({ ...privateMeetingFilter(context), _id: conversationId }, query);
    privateUsers = meetingPrivatePair(existing?.scope?.participantUserIds, context.auth.userId);
    if (!privateUsers) throw new SendDenied('NOT_FOUND');
    const partner = privateUsers[0] === context.auth.userId ? privateUsers[1] : privateUsers[0];
    if (
      !(await db.collection('messages').findOne(meetingIncomingMessage(conversationId, partner), {
        ...query,
        projection: { _id: 1 },
      }))
    )
      throw new SendDenied('FORBIDDEN');
  }
  const workspaceId = new Types.ObjectId(context.access.workspaceId);
  const channelId = new Types.ObjectId(context.access.channelId);
  const sessionId = new Types.ObjectId(context.sessionId);
  const kind = privateUsers ? 'HOST_PRIVATE' : context.scope.type === 'MAIN' ? 'SESSION' : 'GROUP';
  const groupId =
    kind === 'GROUP' && context.scope.type === 'GROUP' ? context.scope.groupId : undefined;
  const pairKey = privateUsers?.join(':');
  const scope = {
    channelId,
    sessionId,
    ...(groupId && { groupId }),
    ...(privateUsers && {
      pairKey,
      participantUserIds: privateUsers.map((value) => new Types.ObjectId(value)),
    }),
  };
  const identity = {
    ...(destination.type === 'HOST_REPLY' && {
      _id: new Types.ObjectId(destination.conversationId),
    }),
    workspaceId,
    kind,
    'scope.sessionId': sessionId,
    'scope.channelId': channelId,
    'scope.groupId': groupId ?? { $exists: false },
    ...(pairKey && {
      'scope.pairKey': pairKey,
      'scope.participantUserIds': scope.participantUserIds,
    }),
  };
  const conversationId = stableId([context.sessionId, kind, groupId ?? pairKey ?? '']);
  const conversations = db.collection('conversations');
  const matches = await conversations
    .find(identity, {
      timeoutMS: remaining(),
      hint: meetingHistoryScopeIndex.name,
      limit: 2,
      readConcern: { level: 'majority' },
      projection: { closedAt: 1 },
    })
    .toArray();
  if (matches.length > 1) throw new SendDenied('DEPENDENCY_UNAVAILABLE');
  const existing = matches[0];
  if (existing && existing.closedAt !== null) throw new SendDenied('CONFLICT');

  // Establish the conversation before starting the message transaction. An
  // uncertain first write can leave an empty conversation, never an orphan message.
  const id = existing?._id ?? conversationId;
  if (!existing && destination.type === 'HOST_REPLY') throw new SendDenied('NOT_FOUND');
  if (!existing) {
    const now = new Date();
    await conversations.updateOne(
      { _id: id, ...identity, closedAt: null },
      {
        $setOnInsert: {
          workspaceId,
          kind,
          scope,
          closedAt: null,
          purgeAt: null,
          createdAt: now,
          updatedAt: now,
        },
      },
      { upsert: true, timeoutMS: remaining(), writeConcern: { w: 'majority' } },
    );
  }

  return { db, conversations, identity, id, privateUsers };
}

async function persist(
  database: Database,
  context: LiveContext,
  input: MeetingChatSendInput,
  bindImage?: MeetingImageBinder,
  validateCapture?: Parameters<MeetingImageBinder>[0]['validateCapture'],
) {
  const scopeTime =
    context.scope.type === 'GROUP' && context.scope.mode === 'ACTIVITY'
      ? Date.parse(context.scope.deadline) - Date.now()
      : 600;
  const deadline = performance.now() + Math.min(600, scopeTime);
  const remaining = () => {
    const budget = Math.floor(deadline - performance.now());
    if (budget < 1) throw new DatabaseDeadlineError();
    return budget;
  };
  const { db, conversations, identity, id, privateUsers } = await prepareMeetingTarget(
    database,
    context,
    input.destination,
    remaining,
  );
  const messages = db.collection('messages');
  const messageId = stableId([context.sessionId, context.auth.userId, input.clientMessageId]);
  const senderId = new Types.ObjectId(context.auth.userId);
  const { row, inserted } = await database.transaction(async (session, beforeQuery) => {
    const options = () => ({ session, ...databaseQueryOptions(beforeQuery!) });
    const saved = await messages.findOne(
      {
        $or: [
          { _id: messageId },
          { conversationId: id, senderId, clientMessageId: input.clientMessageId },
        ],
      },
      options(),
    );
    if (saved) {
      if (
        !id.equals(saved.conversationId) ||
        !senderId.equals(saved.senderId) ||
        saved.clientMessageId !== input.clientMessageId ||
        saved.text !== input.text ||
        (saved.image?.fileId ?? undefined) !== input.imageId ||
        saved.rootMessageId !== null ||
        !(saved.createdAt instanceof Date)
      )
        throw new SendDenied('CONFLICT');
      return {
        row: {
          _id: saved._id,
          createdAt: saved.createdAt,
          image: saved.image as MeetingChatMessage['image'],
        },
        inserted: false,
      };
    }
    const createdAt = new Date();
    // Update the same document as the closer, so a late/uncertain commit and
    // scope closure cannot acknowledge a message written after closure.
    const open = await conversations.updateOne(
      { _id: id, ...identity, $expr: { $eq: [{ $type: '$closedAt' }, 'null'] } },
      { $set: { updatedAt: createdAt } },
      options(),
    );
    if (open.matchedCount !== 1) throw new SendDenied('CONFLICT');
    if (input.imageId && !bindImage) throw new SendDenied('DEPENDENCY_UNAVAILABLE');
    const image =
      input.imageId &&
      (await bindImage!(
        {
          context,
          conversationId: id.toHexString(),
          fileId: input.imageId,
          messageId,
          ...(input.boardCapture && { boardCapture: input.boardCapture }),
          ...(validateCapture && { validateCapture }),
        },
        session,
        beforeQuery!,
      ));
    await messages.insertOne(
      {
        _id: messageId,
        conversationId: id,
        senderId,
        clientMessageId: input.clientMessageId,
        text: input.text,
        rootMessageId: null,
        attachmentIds: image ? [new Types.ObjectId(image.fileId)] : [],
        ...(image && { image }),
        replyCount: 0,
        createdAt,
      },
      options(),
    );
    return { row: { _id: messageId, createdAt, image: image || undefined }, inserted: true };
  }, remaining);
  return {
    message: {
      id: row._id.toHexString(),
      clientMessageId: input.clientMessageId,
      senderId: context.auth.userId,
      text: input.text,
      createdAt: row.createdAt.toISOString(),
      ...(row.image && { image: row.image }),
    },
    inserted,
    privateUsers,
  };
}

export function createMeetingSend(options: {
  database: Database;
  withContext: Registry['withContext'];
  bindImage?: MeetingImageBinder;
  admit: ReturnType<typeof createMeetingChatAdmission>;
  validateCapture?(
    context: LiveContext,
    input: MeetingChatSendInput,
    policy: SessionPolicyInput,
    share: HeldShareLease,
  ): void;
  recipients: Registry['meetingChatRecipients'];
  publish(
    socketId: string,
    event: {
      sessionId: string;
      epoch: string;
      callGeneration: number;
      audienceEpoch: number;
      scope: SessionScopeRef;
      recipientUserId?: string;
      destination: 'EVERYONE' | 'HOST';
      message: MeetingChatMessage;
    },
  ): void;
}) {
  return (socket: SocketPort, readAuth: () => AuthenticatedContext | null) => {
    socket.on('meeting.chat.send', (raw, ack) => {
      if (typeof ack !== 'function') return;
      const rawId =
        raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
      const requestId = requestIdSchema.safeParse(rawId).data ?? randomUUID();
      const fail = (code: string) =>
        ack({ requestId, error: { code, message: 'Chưa thể gửi chat cuộc họp.' } });
      if (!readAuth()) return fail('AUTH_REQUIRED');
      if (Buffer.byteLength(JSON.stringify(raw) ?? 'null') > sessionControlBudget.maxControlBytes)
        return fail('PAYLOAD_TOO_LARGE');
      const parsed = meetingChatSendInputSchema.safeParse(raw);
      if (!parsed.success) return fail('VALIDATION_ERROR');
      const release = options.admit(socket.id, true);
      if (!release) return fail('SERVER_BUSY');
      const input = parsed.data;
      void options
        .withContext(
          socket.id,
          input,
          async (current, _, policy, share) => {
            if (!current.ok) throw new SendDenied(current.errorCode);
            const { context } = current;
            if (
              context.policyRevision !== input.expectedPolicyRevision ||
              context.audienceEpoch !== input.audienceEpoch ||
              !sameSessionScope(context.scope, input.scope)
            )
              throw new SendDenied('CONFLICT');
            if (input.boardCapture) {
              if (!policy || !share || !options.validateCapture)
                throw new SendDenied('DEPENDENCY_UNAVAILABLE');
              options.validateCapture(context, input, policy, share);
            }
            const { message, inserted, privateUsers } = await persist(
              options.database,
              context,
              input,
              options.bindImage,
              (capture) => {
                if (!policy || !share || !options.validateCapture)
                  throw new SendDenied('DEPENDENCY_UNAVAILABLE');
                options.validateCapture(
                  context,
                  { ...input, boardCapture: capture },
                  policy,
                  share,
                );
              },
            );
            const recipients = inserted ? options.recipients(context, privateUsers) : [];
            return { message, recipients };
          },
          'BOUNDED_MEETING_WRITE',
        )
        .then(async (result) => {
          const { message, recipients } = await result;
          const { clientMessageId: _receipt, ...legacyMessage } = message;
          void _receipt;
          ack(
            meetingChatSendAckSchema.parse({
              requestId,
              data: { message: input.receiptVersion === 2 ? message : legacyMessage },
            }),
          );
          for (const { socketId, ...recipient } of recipients) {
            if (socketId !== socket.id)
              options.publish(socketId, {
                ...recipient,
                message,
                destination: input.destination.type === 'EVERYONE' ? 'EVERYONE' : 'HOST',
              });
          }
        })
        .catch((error: unknown) =>
          fail(
            error instanceof SendDenied || error instanceof UploadError
              ? error.code
              : error instanceof CoordinationError || error instanceof DatabaseBusyError
                ? 'SERVER_BUSY'
                : 'DEPENDENCY_UNAVAILABLE',
          ),
        )
        .finally(release);
    });
  };
}
