import { createHmac, timingSafeEqual } from 'node:crypto';
import { mongo, Types } from 'mongoose';
import type {
  AuthenticatedContext,
  CommonErrorCode,
  TextHistoryMessage,
  TextMessageHistoryQuery,
  TextMessageHistoryPage,
  ChannelAccessSnapshot,
} from '@colearnia/contracts';
import {
  displayNameSchema,
  textMessageMaxCodePoints,
  textAttachmentMaxCount,
  workspaceDocumentIdSchema,
} from '@colearnia/contracts';
import { z } from 'zod';
import type { Database } from '../lib/database.js';
import { databaseQueryOptions, isDatabaseUnavailableError } from '../lib/database.js';
import type { DatabaseDeadline } from '../lib/database.js';
import { authModels } from '../auth/models.js';
import { UploadError } from '../files/upload-error.js';
import type { createUploadService } from '../files/upload-service.js';
import { CoordinationError } from '../lib/operation-coordinator.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import { channelModels } from '../workspaces/channel-models.js';
import { WorkspaceAccessError } from '../workspaces/access-service.js';
import type { createWorkspaceAccessService } from '../workspaces/access-service.js';
import { conversationModel } from './conversation.js';
import { createTextMessageRepository, TextCommitBusyError } from './text-message.js';
import type { TextCommitRecovery } from './text-message.js';
import { TextSendLedgerError } from './text-send-ledger.js';
import type { TextSendLedger } from './text-send-ledger.js';
import type { MessagingBudget } from './budget.js';
import {
  createTextSyncRegistry,
  TextSyncError,
  type TextSyncLimits,
  type SyncEntry,
} from './text-sync.js';

class TextError extends Error {
  constructor(readonly code: CommonErrorCode) {
    super(code);
  }
}

export function textErrorCode(error: unknown): CommonErrorCode {
  if (
    error instanceof TextError ||
    error instanceof TextSyncError ||
    error instanceof WorkspaceAccessError ||
    error instanceof TextSendLedgerError ||
    error instanceof UploadError
  )
    return error.code;
  if (error instanceof z.ZodError) return 'VALIDATION_ERROR';
  if (error instanceof TextCommitBusyError) return 'SERVER_BUSY';
  if (error instanceof CoordinationError && error.code !== 'INVALID_CONTEXT') return 'SERVER_BUSY';
  if (
    isDatabaseUnavailableError(error) ||
    (error instanceof mongo.MongoError && error.hasErrorLabel('UnknownTransactionCommitResult'))
  )
    return 'DEPENDENCY_UNAVAILABLE';
  return 'INTERNAL_ERROR';
}

const legacyCursorFields = [
  workspaceDocumentIdSchema,
  workspaceDocumentIdSchema,
  z.iso.datetime(),
  workspaceDocumentIdSchema,
] as const;
const legacyCursorBody = z.tuple(legacyCursorFields);
const cursorBody = z.union([
  z.tuple([
    ...legacyCursorFields,
    z.number().int().nonnegative().safe().nullable(),
    workspaceDocumentIdSchema,
  ]),
  legacyCursorBody,
  legacyCursorBody.rest(z.number().int().nonnegative().safe()).refine((v) => v.length === 5),
]);
type CursorBody = z.infer<typeof cursorBody>;
type Handler = 'text' | 'history' | 'subscription';
type Slot = { handler: Handler; user: string; workspace?: string; bytes: number };

export function createTextService(
  database: Database,
  coordinator: OperationCoordinator,
  access: ReturnType<typeof createWorkspaceAccessService>,
  indexesReady: () => boolean,
  secret: string,
  budget: MessagingBudget | undefined,
  observe?: (event: 'slot-acquired' | 'lookup-done' | 'slot-released') => void,
  authSessionFenceTrial = false,
  syncLimits?: TextSyncLimits,
  syncReady: () => boolean = () => false,
  commitRecovery?: TextCommitRecovery,
  sendLedger?: TextSendLedger,
  bindAttachments?: ReturnType<typeof createUploadService>['bindStagedAttachmentsHeld'],
) {
  const { Channel } = channelModels(database.connection);
  const { User } = authModels(database.connection);
  const Conversation = conversationModel(database.connection);
  const messages = createTextMessageRepository(database, commitRecovery, sendLedger);
  const sendBuckets = new Map<string, { tokens: number; at: number }>();
  const active = new Set<Slot>();
  const sync = syncLimits ? createTextSyncRegistry(secret, syncLimits) : undefined;
  const syncRevocation = sync && (sendLedger?.bindRevocation(sync.revocation) ?? sync.revocation);
  const delivering = new Set<string>();

  // A bucket fully refills in two seconds. Bound idle state even during a burst of distinct users.
  function admitSend(user: string) {
    const now = performance.now();
    for (const [key, state] of sendBuckets) {
      if (now - state.at < 2000) break;
      sendBuckets.delete(key);
    }
    const previous = sendBuckets.get(user);
    if (!previous && sendBuckets.size >= 1024) throw new TextError('SERVER_BUSY');
    const tokens = previous ? Math.min(10, previous.tokens + (now - previous.at) * 0.005) : 10;
    if (tokens < 1) throw new TextError('RATE_LIMITED');
    sendBuckets.delete(user);
    sendBuckets.set(user, { tokens: tokens - 1, at: now });
  }

  const waiting = new Set<Slot>();

  function sign(encoded: string) {
    return createHmac('sha256', secret).update('text-history:').update(encoded).digest();
  }

  function encodeCursor(body: CursorBody) {
    const encoded = Buffer.from(JSON.stringify(body)).toString('base64url');
    return encoded + '.' + sign(encoded).toString('base64url');
  }

  function decodeCursor(value: string, channel: string, conversation: string, root: string | null) {
    const [encoded, signature, extra] = value.split('.');
    if (!encoded || !signature || extra !== undefined) throw new TextError('VALIDATION_ERROR');
    const expected = sign(encoded);
    const actual = Buffer.from(signature, 'base64url');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new TextError('VALIDATION_ERROR');
    }
    const [channelId, conversationId, createdAt, id, through, cursorRoot] = cursorBody.parse(
      JSON.parse(Buffer.from(encoded, 'base64url').toString()),
    );
    if (channelId !== channel || conversationId !== conversation || (cursorRoot ?? null) !== root) {
      throw new TextError('VALIDATION_ERROR');
    }
    return {
      conversationId: new Types.ObjectId(conversationId),
      createdAt: new Date(createdAt),
      id: new Types.ObjectId(id),
      through: through ?? undefined,
    };
  }

  async function run<T>(
    handler: Handler,
    actor: AuthenticatedContext,
    channelId: string,
    requestBytes: number,
    responseReserve: number,
    work: (
      scope: { channelId: string; conversationId: Types.ObjectId; access: ChannelAccessSnapshot },
      remaining: () => number,
      held: CoordinationContext,
    ) => Promise<T>,
  ) {
    if (Date.parse(actor.expiresAt) <= Date.now()) throw new TextError('AUTH_REQUIRED');
    const limit = budget?.handlers[handler];
    if (!budget || !limit || !indexesReady() || !database.isConnected()) {
      throw new TextError('DEPENDENCY_UNAVAILABLE');
    }
    if (requestBytes > limit.payloadBytes) throw new TextError('PAYLOAD_TOO_LARGE');
    const bytes = requestBytes + responseReserve;
    const user = actor.userId.toLowerCase();
    const sameHandler = [...active].filter((item) => item.handler === handler);
    if (
      active.size >=
        Math.min(
          budget.process.inFlight - budget.revocation.reservedInFlight,
          budget.database.maxPoolSize,
        ) ||
      [...active].reduce((sum, item) => sum + item.bytes, bytes) + (sync?.retainedBytes() ?? 0) >
        budget.process.bytes ||
      sameHandler.length >= limit.processInFlight ||
      sameHandler.reduce((sum, item) => sum + item.bytes, bytes) +
        (handler === 'subscription' ? (sync?.retainedBytes() ?? 0) : 0) >
        limit.processBytes ||
      sameHandler.filter((item) => item.user === user).length >= limit.perUserInFlight
    )
      throw new TextError('SERVER_BUSY');

    const slot: Slot = {
      handler,
      user,
      bytes,
    };
    active.add(slot);
    const deadline = performance.now() + limit.executionMs;
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (ms <= 0) throw new TextError('DEPENDENCY_UNAVAILABLE');
      return Math.min(ms, budget.database.queryTimeoutMs);
    };
    try {
      observe?.('slot-acquired');
      const channel = await Channel.findOne({ _id: channelId, deletedAt: null })
        .select('workspaceId')
        .setOptions(databaseQueryOptions(remaining))
        .lean();
      observe?.('lookup-done');
      if (!channel) throw new TextError('NOT_FOUND');
      const workspaceId = channel.workspaceId.toHexString();
      const others = [...active].filter((item) => item !== slot && item.handler === handler);
      if (
        others.filter((item) => item.workspace === workspaceId).length >= limit.perScopeInFlight
      ) {
        throw new TextError('SERVER_BUSY');
      }
      slot.workspace = workspaceId;
      const mayQueue =
        waiting.size < budget.process.queued &&
        [...waiting].filter((item) => item.handler === handler).length < limit.processQueued;
      if (mayQueue) waiting.add(slot);
      return await coordinator.run(
        { userId: user, workspaceId },
        async (held) => {
          waiting.delete(slot);
          remaining();
          const current = await access.resolveChannelAccessHeld(
            { identity: actor, channelId, workspaceId },
            held,
            remaining,
            handler !== 'text',
          );
          if (current.channelType !== 'TEXT') throw new TextError('NOT_FOUND');
          if (!current.canReadContent) throw new TextError('FORBIDDEN');
          const conversation = await Conversation.findOne({
            kind: 'CHANNEL',
            workspaceId,
            'scope.channelId': channelId,
            closedAt: null,
          })
            .select('_id')
            .setOptions(databaseQueryOptions(remaining))
            .lean();
          if (!conversation) throw new TextError('NOT_FOUND');
          if (Date.parse(actor.expiresAt) <= Date.now()) throw new TextError('AUTH_REQUIRED');
          if (handler === 'text') admitSend(user);
          const result = await work(
            { channelId, conversationId: conversation._id, access: current },
            remaining,
            held,
          );
          if (Date.parse(actor.expiresAt) <= Date.now()) throw new TextError('AUTH_REQUIRED');
          remaining();
          return result;
        },
        {
          noWait: !mayQueue,
          waitTimeoutMs: Math.min(limit.queueWaitMs, remaining(), coordinator.maxWaitTimeoutMs),
        },
      );
    } finally {
      waiting.delete(slot);
      active.delete(slot);
      observe?.('slot-released');
    }
  }

  type Scope = { channelId: string; conversationId: Types.ObjectId };
  type Stored = Pick<
    Awaited<ReturnType<typeof messages.listRoots>>['items'][number],
    | '_id'
    | 'senderId'
    | 'clientMessageId'
    | 'text'
    | 'attachments'
    | 'createdAt'
    | 'rootMessageId'
    | 'replyCount'
    | 'commitSeq'
  >;
  async function senderNames(ids: readonly Types.ObjectId[], remaining: DatabaseDeadline) {
    if (!ids.length) return new Map<string, string>();
    const unique = [...new Set(ids.map((id) => id.toHexString()))];
    const users = await User.find({ _id: { $in: unique } })
      .select('_id displayName')
      .setOptions(databaseQueryOptions(remaining))
      .lean();
    const names = new Map<string, string>();
    for (const user of users) {
      const name = displayNameSchema.safeParse(user.displayName);
      if (name.success) names.set(user._id.toHexString(), name.data);
    }
    return names;
  }

  function toDto(
    scope: Scope,
    row: Stored,
    names: ReadonlyMap<string, string>,
    includeAttachments = true,
  ): TextHistoryMessage {
    if (row.text == null) throw new Error('Stored TEXT message has no text');
    const senderId = row.senderId.toHexString();
    const senderDisplayName = names.get(senderId);
    return {
      channelId: scope.channelId,
      conversationId: scope.conversationId.toHexString(),
      rootMessageId: row.rootMessageId?.toHexString() ?? null,
      id: row._id.toHexString(),
      senderId,
      ...(senderDisplayName && { senderDisplayName }),
      clientMessageId: row.clientMessageId,
      text: row.text,
      ...(includeAttachments && row.attachments?.length && { attachments: row.attachments }),
      createdAt: row.createdAt.toISOString(),
      ...(row.rootMessageId == null && { replyCount: row.replyCount ?? 0 }),
      ...(row.commitSeq == null ? {} : { commitSeq: row.commitSeq }),
    };
  }

  async function publishCommitted(message: TextHistoryMessage, replyCount?: number) {
    const revision = message.commitSeq;
    if (!sync || !syncReady() || revision === undefined) return;
    // Reserve at most one pending delivery per lease, then drain serially.
    // Do not manufacture a process/pool overload by fanning out N DB checks at once.
    const pending = sync
      .entries()
      .filter(
        (entry) =>
          entry.scope.channelId === message.channelId &&
          entry.scope.conversationId === message.conversationId &&
          (entry.scope.rootMessageId === message.rootMessageId ||
            entry.scope.rootMessageId === null),
      );
    const ready = pending.filter((entry) => {
      if (delivering.has(entry.id)) {
        sync.close(entry, 'RESYNC_REQUIRED');
        return false;
      }
      delivering.add(entry.id);
      return true;
    });
    for (const entry of ready) {
      try {
        await run(
          'subscription',
          entry.actor,
          entry.scope.channelId,
          Buffer.byteLength(JSON.stringify(message)),
          0,
          async (scope) => {
            sync.current(entry, entry.actor, scope.access);
            if (scope.conversationId.toHexString() !== entry.scope.conversationId)
              throw new TextSyncError('CONFLICT');
            if (entry.scope.rootMessageId === message.rootMessageId) {
              if (!entry.emit('message.created', { subscriptionId: entry.id, message }))
                sync.close(entry, 'RESYNC_REQUIRED');
            } else if (
              replyCount === undefined ||
              !entry.emit('thread.reply-count.updated', {
                subscriptionId: entry.id,
                channelId: message.channelId,
                conversationId: message.conversationId,
                rootMessageId: message.rootMessageId,
                replyCount,
                revision,
              })
            ) {
              sync.close(entry, 'RESYNC_REQUIRED');
            }
          },
        );
      } catch (error) {
        const code = textErrorCode(error);
        sync.close(
          entry,
          ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(code)
            ? 'ACCESS_REVOKED'
            : 'RESYNC_REQUIRED',
        );
      } finally {
        delivering.delete(entry.id);
      }
    }
  }

  return {
    syncRevocation,
    stop: () => sync?.stop(),
    closeSubscriptions: (owner: string) => sync?.closeOwner(owner),
    unsubscribe: (id: string, owner: string) => sync?.unsubscribe(id, owner),
    async subscribe(
      actor: AuthenticatedContext,
      channelId: string,
      owner: string,
      emit: SyncEntry['emit'],
      afterCheckpoint?: string,
      persistOnSocket = false,
      rootMessageId: string | null = null,
    ) {
      if (!sync || !syncReady()) throw new TextError('DEPENDENCY_UNAVAILABLE');
      let entry: SyncEntry | undefined;
      try {
        return await run(
          'subscription',
          actor,
          channelId,
          afterCheckpoint?.length ?? 0,
          8192,
          async (scope, remaining) => {
            if (
              rootMessageId &&
              !(await messages.rootExists(
                scope.conversationId,
                new Types.ObjectId(rootMessageId),
                remaining,
              ))
            )
              throw new TextError('NOT_FOUND');
            const through = await messages.highWater(scope.conversationId, remaining);
            entry = sync.open(
              {
                actor,
                scope: {
                  channelId,
                  conversationId: scope.conversationId.toHexString(),
                  rootMessageId,
                },
                access: scope.access,
                owner,
                emit,
              },
              through,
              afterCheckpoint,
              persistOnSocket,
            );
            return {
              scope: entry.scope,
              subscriptionId: entry.id,
              syncToken: entry.token,
              throughCheckpoint: entry.throughCheckpoint,
            };
          },
        );
      } catch (error) {
        if (entry) sync.close(entry);
        throw error;
      }
    },
    publishCommitted,
    async send(
      actor: AuthenticatedContext,
      channelId: string,
      input: {
        clientMessageId: string;
        text: string;
        rootMessageId?: string | undefined;
        attachmentIds?: string[] | undefined;
      },
    ) {
      const rootMessageId = input.rootMessageId
        ? new Types.ObjectId(input.rootMessageId)
        : undefined;
      if (sendLedger && !syncReady()) throw new TextError('DEPENDENCY_UNAVAILABLE');
      const result = await run(
        'text',
        actor,
        channelId,
        Buffer.byteLength(JSON.stringify(input)),
        0,
        async (scope, remaining, held) => {
          const senderId = new Types.ObjectId(actor.userId);
          // Resolve the display name before writing so this read cannot obscure a successful send.
          const names = await senderNames([senderId], remaining);
          const result = await messages.append(
            {
              conversationId: scope.conversationId,
              senderId,
              clientMessageId: input.clientMessageId,
              text: input.text,
              rootMessageId,
              attachmentIds: input.attachmentIds,
              bindAttachments(fileIds, messageId, session, deadline) {
                if (!bindAttachments) throw new TextError('DEPENDENCY_UNAVAILABLE');
                return bindAttachments(
                  {
                    actor,
                    conversationId: scope.conversationId.toHexString(),
                    access: scope.access,
                    fileIds,
                    messageId,
                  },
                  held,
                  session,
                  deadline,
                );
              },
              createdAt: new Date(),
              ...(authSessionFenceTrial ? { fenceAuthSessionId: actor.authSessionId } : {}),
              ...(sendLedger
                ? {
                    sendScope: {
                      workspaceId: scope.access.workspaceId,
                      channelId,
                      authSessionId: actor.authSessionId,
                    },
                  }
                : {}),
            },
            remaining,
          );
          if (result.outcome === 'session-denied') throw new TextError('AUTH_REQUIRED');
          if (result.outcome === 'not-found') throw new TextError('NOT_FOUND');
          if (result.outcome === 'conflict') throw new TextError('CONFLICT');
          return {
            outcome: result.outcome,
            message: toDto(scope, result.message, names),
            replyCount: 'replyCount' in result ? result.replyCount : undefined,
          };
        },
      );
      if (result.outcome === 'created') void publishCommitted(result.message, result.replyCount);
      return { outcome: result.outcome, message: result.message };
    },
    replyCounts(actor: AuthenticatedContext, channelId: string, rootMessageIds: string[]) {
      return run(
        'history',
        actor,
        channelId,
        Buffer.byteLength(JSON.stringify(rootMessageIds)),
        4096 + rootMessageIds.length * 512,
        async (scope, remaining) => {
          const rows = await messages.replyCounts(scope.conversationId, rootMessageIds, remaining);
          if (rows.length !== rootMessageIds.length) throw new TextError('NOT_FOUND');
          return {
            channelId,
            conversationId: scope.conversationId.toHexString(),
            counts: rows.map((row) => ({
              rootMessageId: row._id.toHexString(),
              replyCount: row.replyCount ?? 0,
              revision: row.replyCountRevision ?? 0,
            })),
          };
        },
      );
    },
    history(
      actor: AuthenticatedContext,
      channelId: string,
      query: TextMessageHistoryQuery | { limit: number; cursor?: string | undefined },
      includeSenderNames = false,
      includeAttachments = false,
      rootMessageId: string | null = null,
    ) {
      return run(
        'history',
        actor,
        channelId,
        Buffer.byteLength(JSON.stringify(query)),
        // Include the lookahead row and reserve for BSON, DTO and JSON serialization.
        // A supplementary scalar can need 12 bytes in escaped JSON.
        4096 +
          (query.limit + 1) *
            (textMessageMaxCodePoints * 20 +
              1024 +
              (includeAttachments ? textAttachmentMaxCount * 1280 : 0)),
        async (scope, remaining): Promise<TextMessageHistoryPage> => {
          const root = rootMessageId ? new Types.ObjectId(rootMessageId) : null;
          if (root && !(await messages.rootExists(scope.conversationId, root, remaining)))
            throw new TextError('NOT_FOUND');
          const namesFor = (rows: Stored[]) =>
            senderNames(includeSenderNames ? rows.map((row) => row.senderId) : [], remaining);
          const conversationId = scope.conversationId.toHexString();
          const mode = 'mode' in query ? query.mode : 'history';
          if (mode !== 'history' && 'syncToken' in query) {
            if (!sync || !syncReady()) throw new TextError('DEPENDENCY_UNAVAILABLE');
            const entry = sync.find(query.syncToken, actor, scope.access);
            if (
              entry.scope.conversationId !== conversationId ||
              entry.scope.channelId !== channelId ||
              entry.scope.rootMessageId !== rootMessageId ||
              query.throughCheckpoint !== entry.throughCheckpoint
            )
              throw new TextSyncError('CONFLICT');
            if (query.mode === 'catch-up') {
              if (entry.after === undefined || query.afterCheckpoint !== entry.afterCheckpoint)
                throw new TextSyncError('CONFLICT');
              const position = query.cursor ? sync.position(entry, query.cursor) : entry.after;
              const page = await messages.catchUp(
                scope.conversationId,
                position,
                entry.through,
                query.limit,
                remaining,
                root,
              );
              const names = await namesFor(page.items);
              sync.currentHistory(entry, actor, scope.access);
              return {
                mode: 'catch-up',
                scope: entry.scope,
                throughCheckpoint: entry.throughCheckpoint,
                items: page.items.map((row) => ({
                  ...toDto(scope, row, names, includeAttachments),
                  commitSeq: row.commitSeq!,
                })),
                nextCursor: page.more ? sync.cursor(entry, page.items.at(-1)!.commitSeq!) : null,
              };
            }
            if (entry.after !== undefined) throw new TextSyncError('CONFLICT');
            const page = await messages.listRoots(
              scope.conversationId,
              query.limit,
              undefined,
              remaining(),
              entry.through,
              root,
            );
            const names = await namesFor(page.items);
            sync.currentHistory(entry, actor, scope.access);
            const next = page.nextCursor;
            return {
              mode: 'snapshot',
              scope: entry.scope,
              throughCheckpoint: entry.throughCheckpoint,
              items: page.items.map((row) => toDto(scope, row, names, includeAttachments)),
              nextCursor: next
                ? encodeCursor([
                    channelId,
                    conversationId,
                    next.createdAt.toISOString(),
                    next.id.toHexString(),
                    ...(rootMessageId
                      ? ([entry.through, rootMessageId] as const)
                      : ([entry.through] as const)),
                  ])
                : null,
            };
          }
          const cursor =
            'cursor' in query && query.cursor
              ? decodeCursor(query.cursor, channelId, conversationId, rootMessageId)
              : undefined;
          const page = await messages.listRoots(
            scope.conversationId,
            query.limit,
            cursor,
            remaining(),
            cursor?.through,
            root,
          );
          const names = await namesFor(page.items);
          const next = page.nextCursor;
          return {
            mode: 'history' as const,
            scope: { channelId, conversationId, rootMessageId },
            items: page.items.map((row) => toDto(scope, row, names, includeAttachments)),
            nextCursor: next
              ? encodeCursor([
                  channelId,
                  conversationId,
                  next.createdAt.toISOString(),
                  next.id.toHexString(),
                  ...(rootMessageId
                    ? ([cursor?.through ?? null, rootMessageId] as const)
                    : cursor?.through === undefined
                      ? []
                      : ([cursor.through] as const)),
                ])
              : null,
          };
        },
      );
    },
  };
}
