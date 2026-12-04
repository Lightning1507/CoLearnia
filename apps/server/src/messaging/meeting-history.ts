import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  meetingChatHistoryAckSchema,
  meetingChatHistoryInputSchema,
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
    event: 'meeting.chat.history',
    listener: (raw: unknown, ack?: (value: unknown) => void) => void,
  ): unknown;
};
type WithContext = (
  socketId: string,
  input: Pick<MeetingChatHistoryInput, 'sessionId' | 'epoch' | 'callGeneration'>,
  check: (result: LiveContextResult) => LiveContext,
) => Promise<LiveContext>;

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

  async function history(socketId: string, input: MeetingChatHistoryInput) {
    const authorize = () =>
      withContext(socketId, input, (current) => {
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
    const context = await authorize();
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
    const conversationFilter = {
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
        projection: { _id: 1 },
        limit: 2,
      })
      .toArray();
    if (matching.length > 1) throw new HistoryDenied('DEPENDENCY_UNAVAILABLE');
    const conversation = matching[0];
    if (!conversation) {
      if (input.before) throw new HistoryDenied('NOT_FOUND');
      await authorize();
      return { messages: [], nextBefore: null };
    }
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
          projection: { senderId: 1, text: 1, createdAt: 1 },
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
    await authorize();
    const page = rows.slice(0, input.limit);
    return {
      messages: page.map((row) => ({
        id: row._id.toHexString(),
        senderId: row.senderId.toHexString(),
        text: row.text,
        createdAt: row.createdAt.toISOString(),
      })),
      nextBefore: rows.length > input.limit ? page.at(-1)!._id.toHexString() : null,
    };
  }

  return (socket: SocketPort, readAuth: () => AuthenticatedContext | null) => {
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
