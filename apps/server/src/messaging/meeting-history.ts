import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  meetingChatHistoryAckSchema,
  meetingChatHistoryInputSchema,
  meetingChatInboxAckSchema,
  meetingChatInboxInputSchema,
  requestIdSchema,
  sameSessionScope,
  sessionControlBudget,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  LiveContext,
  LiveContextResult,
  MeetingChatHistoryInput,
} from '@colearnia/contracts';
import type { createMeetingChatAdmission } from './meeting-chat-admission.js';
import type { Database } from '../lib/database.js';
import { CoordinationError } from '../lib/operation-coordinator.js';

export const meetingHistoryScopeIndex = {
  name: 'ix_meeting_history_scope',
  key: { workspaceId: 1, kind: 1, 'scope.sessionId': 1, 'scope.channelId': 1, 'scope.groupId': 1 },
} as const;

type SocketPort = {
  id: string;
  on(
    event: 'meeting.chat.history' | 'meeting.chat.inbox',
    listener: (raw: unknown, ack?: (value: unknown) => void) => void,
  ): unknown;
};
type WithContext = (
  socketId: string,
  input: Pick<MeetingChatHistoryInput, 'sessionId' | 'epoch' | 'callGeneration'>,
  check: (result: LiveContextResult) => LiveContext,
) => Promise<LiveContext>;

export function privateMeetingFilter(context: LiveContext) {
  const ownId = new Types.ObjectId(context.auth.userId);
  return {
    workspaceId: new Types.ObjectId(context.access.workspaceId),
    kind: 'HOST_PRIVATE',
    'scope.sessionId': new Types.ObjectId(context.sessionId),
    'scope.channelId': new Types.ObjectId(context.access.channelId),
    'scope.participantUserIds': ownId,
    closedAt: null,
    $expr: {
      $and: [
        { $eq: ['$workspaceId', new Types.ObjectId(context.access.workspaceId)] },
        { $eq: ['$kind', 'HOST_PRIVATE'] },
        { $eq: ['$scope.sessionId', new Types.ObjectId(context.sessionId)] },
        { $eq: ['$scope.channelId', new Types.ObjectId(context.access.channelId)] },
        { $eq: [{ $type: '$closedAt' }, 'null'] },
        {
          $eq: [
            {
              $size: {
                $cond: [{ $isArray: '$scope.participantUserIds' }, '$scope.participantUserIds', []],
              },
            },
            2,
          ],
        },
      ],
    },
  };
}

export function meetingPrivatePair(participants: unknown, currentUserId: string) {
  if (
    !Array.isArray(participants) ||
    participants.length !== 2 ||
    !participants.every((value) => value instanceof Types.ObjectId)
  )
    return;
  const [first, second] = participants.map((value: Types.ObjectId) => value.toHexString());
  if (!first || !second || first >= second) return;
  if (first === currentUserId || second === currentUserId) return [first, second] as const;
}

export function meetingIncomingMessage(conversationId: Types.ObjectId, partnerId: string) {
  return { conversationId, senderId: new Types.ObjectId(partnerId), rootMessageId: null };
}

class HistoryDenied extends Error {
  constructor(readonly code: string) {
    super('Meeting history unavailable');
  }
}

export function createMeetingHistory(
  database: Database,
  withContext: WithContext,
  admit: ReturnType<typeof createMeetingChatAdmission>,
) {
  const query = { timeoutMS: 750, readConcern: { level: 'majority' as const } };

  function authorize(socketId: string, input: Omit<MeetingChatHistoryInput, 'limit'>) {
    return withContext(socketId, input, (current) => {
      if (!current.ok) throw new HistoryDenied(current.errorCode);
      const { context } = current;
      if (
        context.policyRevision !== input.expectedPolicyRevision ||
        context.audienceEpoch !== input.audienceEpoch ||
        !sameSessionScope(context.scope, input.scope)
      )
        throw new HistoryDenied('CONFLICT');
      return context;
    });
  }

  async function history(socketId: string, input: MeetingChatHistoryInput) {
    const context = await authorize(socketId, input);
    const db = database.connection.db;
    if (!db || !database.isConnected()) throw new HistoryDenied('DEPENDENCY_UNAVAILABLE');
    const kind = input.scope.type === 'MAIN' ? 'SESSION' : 'GROUP';
    const sessionId = new Types.ObjectId(context.sessionId);
    const workspaceId = new Types.ObjectId(context.access.workspaceId);
    const channelId = new Types.ObjectId(context.access.channelId);
    const scope = {
      'scope.sessionId': sessionId,
      'scope.channelId': channelId,
      ...(input.scope.type === 'GROUP' && { 'scope.groupId': input.scope.groupId }),
    };
    const conversationFilter = input.conversationId
      ? { ...privateMeetingFilter(context), _id: new Types.ObjectId(input.conversationId) }
      : {
          workspaceId,
          kind,
          ...scope,
          closedAt: null,
          $expr: {
            $and: [
              { $eq: ['$workspaceId', workspaceId] },
              { $eq: ['$kind', kind] },
              { $eq: [{ $type: '$closedAt' }, 'null'] },
              ...Object.entries(scope).map(([key, value]) => ({ $eq: ['$' + key, value] })),
            ],
          },
        };
    const conversations = db.collection('conversations');
    const matching = await conversations
      .find(conversationFilter, {
        ...query,
        hint: meetingHistoryScopeIndex.name,
        projection: { _id: 1, 'scope.participantUserIds': 1 },
        limit: 2,
      })
      .toArray();
    if (matching.length > 1) throw new HistoryDenied('DEPENDENCY_UNAVAILABLE');
    const conversation = matching[0];
    if (!conversation) {
      if (input.before || input.conversationId) throw new HistoryDenied('NOT_FOUND');
      await authorize(socketId, input);
      return { messages: [], nextBefore: null };
    }
    if (
      input.conversationId &&
      !meetingPrivatePair(conversation.scope?.participantUserIds, context.auth.userId)
    )
      throw new HistoryDenied('NOT_FOUND');
    const messages = db.collection('messages');
    const filter = {
      conversationId: conversation._id,
      rootMessageId: null,
      $expr: { $eq: ['$conversationId', conversation._id] },
    };
    const anchor = input.before
      ? await messages.findOne(
          { ...filter, _id: new Types.ObjectId(input.before) },
          { ...query, projection: { createdAt: 1 } },
        )
      : null;
    if (input.before && !(anchor?.createdAt instanceof Date)) throw new HistoryDenied('NOT_FOUND');
    const rows = await messages
      .find(
        {
          ...filter,
          ...(anchor && {
            $or: [
              { createdAt: { $lt: anchor.createdAt } },
              { createdAt: anchor.createdAt, _id: { $lt: anchor._id } },
            ],
          }),
        },
        {
          ...query,
          projection: { senderId: 1, clientMessageId: 1, text: 1, createdAt: 1, image: 1 },
          sort: { createdAt: -1, _id: -1 },
          limit: input.limit + 1,
        },
      )
      .toArray();
    if (
      !(await conversations.findOne(
        { ...conversationFilter, _id: conversation._id },
        { ...query, projection: { _id: 1 } },
      ))
    )
      throw new HistoryDenied('CONFLICT');
    await authorize(socketId, input);
    const page = rows.slice(0, input.limit);
    return {
      messages: page.map((row) => ({
        id: row._id.toHexString(),
        ...(input.receiptVersion === 2 && { clientMessageId: row.clientMessageId }),
        senderId: row.senderId.toHexString(),
        text: row.text,
        ...(row.image && { image: row.image }),
        createdAt: row.createdAt.toISOString(),
      })),
      nextBefore: rows.length > input.limit ? page.at(-1)!._id.toHexString() : null,
    };
  }

  async function inbox(
    socketId: string,
    input: ReturnType<typeof meetingChatInboxInputSchema.parse>,
  ) {
    const context = await authorize(socketId, input);
    const db = database.connection.db;
    if (!db || !database.isConnected()) throw new HistoryDenied('DEPENDENCY_UNAVAILABLE');
    const filter = privateMeetingFilter(context);
    const collection = db.collection('conversations');
    if (
      input.before &&
      !(await collection.findOne(
        { ...filter, _id: new Types.ObjectId(input.before) },
        { ...query, projection: { _id: 1 } },
      ))
    )
      throw new HistoryDenied('NOT_FOUND');
    const page = await collection
      .find(
        {
          ...filter,
          ...(input.conversationId
            ? { _id: new Types.ObjectId(input.conversationId) }
            : input.before && { _id: { $lt: new Types.ObjectId(input.before) } }),
        },
        { ...query, projection: { 'scope.participantUserIds': 1 }, sort: { _id: -1 }, limit: 21 },
      )
      .toArray();
    const entries = page.slice(0, 20).flatMap((row) => {
      const pair = meetingPrivatePair(row.scope?.participantUserIds, context.auth.userId);
      if (!pair) return [];
      return [
        {
          id: row._id.toHexString(),
          partnerId: pair[0] === context.auth.userId ? pair[1] : pair[0],
          canReply: false,
        },
      ];
    });
    if (context.role === 'HOST') {
      // At most one indexed existence probe per displayed pair, under one page deadline.
      const signal = AbortSignal.timeout(query.timeoutMS);
      const messages = db.collection('messages');
      for (const entry of entries) {
        entry.canReply = Boolean(
          await messages.findOne(
            meetingIncomingMessage(new Types.ObjectId(entry.id), entry.partnerId),
            { ...query, signal, projection: { _id: 1 } },
          ),
        );
      }
    }
    const users = entries.length
      ? await db
          .collection('users')
          .find(
            {
              _id: { $in: entries.map(({ partnerId }) => new Types.ObjectId(partnerId)) },
            },
            { ...query, projection: { displayName: 1 } },
          )
          .toArray()
      : [];
    const names = new Map(users.map((user) => [user._id.toHexString(), user.displayName]));
    await authorize(socketId, input);
    return {
      conversations: entries.map((entry) => ({
        ...entry,
        partnerName:
          typeof names.get(entry.partnerId) === 'string'
            ? names.get(entry.partnerId).slice(0, 180)
            : 'Thành viên',
      })),
      nextBefore: page.length > 20 ? page[19]!._id.toHexString() : null,
    };
  }

  return (socket: SocketPort, readAuth: () => AuthenticatedContext | null) => {
    socket.on('meeting.chat.inbox', (raw, ack) => {
      if (typeof ack !== 'function') return;
      if (Buffer.byteLength(JSON.stringify(raw) ?? 'null') > sessionControlBudget.maxControlBytes)
        return;
      const parsed = meetingChatInboxInputSchema.safeParse(raw);
      const requestId = parsed.success ? parsed.data.requestId : randomUUID();
      const fail = (code: string) =>
        ack({ requestId, error: { code, message: 'Chưa thể đọc hộp thư Host.' } });
      if (!readAuth()) return fail('AUTH_REQUIRED');
      if (!parsed.success) return fail('VALIDATION_ERROR');
      const release = admit(socket.id);
      if (!release) return fail('SERVER_BUSY');
      void inbox(socket.id, parsed.data)
        .then((data) => ack(meetingChatInboxAckSchema.parse({ requestId, data })))
        .catch((error: unknown) =>
          fail(error instanceof HistoryDenied ? error.code : 'DEPENDENCY_UNAVAILABLE'),
        )
        .finally(release);
    });
    socket.on('meeting.chat.history', (raw, ack) => {
      if (typeof ack !== 'function') return;
      const rawId =
        raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
      const requestId = requestIdSchema.safeParse(rawId).data ?? randomUUID();
      const fail = (code: string) =>
        ack({ requestId, error: { code, message: 'Chưa thể đọc chat cuộc họp.' } });
      if (!readAuth()) return fail('AUTH_REQUIRED');
      if (Buffer.byteLength(JSON.stringify(raw) ?? 'null') > sessionControlBudget.maxControlBytes)
        return fail('PAYLOAD_TOO_LARGE');
      const parsed = meetingChatHistoryInputSchema.safeParse(raw);
      if (!parsed.success) return fail('VALIDATION_ERROR');
      const release = admit(socket.id);
      if (!release) return fail('SERVER_BUSY');
      void history(socket.id, parsed.data)
        .then((data) => ack(meetingChatHistoryAckSchema.parse({ requestId, data })))
        .catch((error: unknown) =>
          fail(
            error instanceof HistoryDenied
              ? error.code
              : error instanceof CoordinationError
                ? 'SERVER_BUSY'
                : 'DEPENDENCY_UNAVAILABLE',
          ),
        )
        .finally(release);
    });
  };
}
