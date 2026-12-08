import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import {
  directHistoryQuerySchema,
  directMessageSchema,
  directMessageScopeSchema,
  directMessageSendBodySchema,
  directMessageSendInputSchema,
  directSubscribeInputSchema,
  directUnsubscribeInputSchema,
  requestIdSchema,
  textAttachmentMaxCount,
  textMessageMaxCodePoints,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  CommonErrorCode,
  DirectHistoryQuery,
  DirectMessage,
  DirectMessageScope,
  DirectMessageSendBody,
} from '@colearnia/contracts';
import { Router } from 'express';
import { authFailure, requireVerifiedSession } from '../auth/http-auth.js';
import type { AuthResponse, createHttpAuth } from '../auth/http-auth.js';
import { DatabaseDeadlineError } from '../lib/database.js';
import type { Database, DatabaseDeadline } from '../lib/database.js';
import type { CoordinationContext, OperationCoordinator } from '../lib/operation-coordinator.js';
import type { createUploadService } from '../files/upload-service.js';
import type { MessagingBudget } from './budget.js';
import type { DirectAccess, ResolveDirectAccess } from './direct-access.js';
import type { MessagingRevocationTarget } from './ports.js';
import { createTextMessageRepository } from './text-message.js';
import type { TextCommitRecovery } from './text-message.js';
import type { TextSendLedger } from './text-send-ledger.js';
import type { TextSyncLimits } from './text-sync.js';
import { textErrorCode } from './text-service.js';

type DirectEvent = 'dm.message.created' | 'dm.invalidated';
type Emit = (event: DirectEvent, payload: unknown) => boolean;
type Subscription = {
  id: string;
  owner: string;
  actor: AuthenticatedContext;
  scope: DirectMessageScope;
  recipientId: string;
  emit: Emit;
  timer: NodeJS.Timeout;
};
type Handler = 'history' | 'text' | 'subscription';

class DirectChatError extends Error {
  constructor(readonly code: CommonErrorCode) {
    super(code);
  }
}
const codeFor = (error: unknown) =>
  error instanceof DirectChatError ? error.code : textErrorCode(error);

export function createDirectChat(options: {
  database: Database;
  coordinator: OperationCoordinator;
  resolve: ResolveDirectAccess;
  ready: () => boolean;
  sendReady: () => boolean;
  budget?: MessagingBudget | undefined;
  syncLimits?: TextSyncLimits | undefined;
  recovery?: TextCommitRecovery | undefined;
  ledger?: TextSendLedger | undefined;
  bind?: ReturnType<typeof createUploadService>['bindDirectAttachmentsHeld'] | undefined;
}) {
  const { database, coordinator, budget } = options;
  const repo = createTextMessageRepository(database, options.recovery, options.ledger);
  const subscriptions = new Map<string, Subscription>();
  const delivering = new Set<string>();
  const active = new Set<{
    handler: Handler;
    userId: string;
    workspaceId: string;
    bytes: number;
  }>();
  let stopped = false;

  async function run<T>(
    handler: Handler,
    actor: AuthenticatedContext,
    rawScope: DirectMessageScope,
    requestBytes: number,
    reserve: number,
    action: (
      access: DirectAccess,
      held: CoordinationContext,
      remaining: DatabaseDeadline,
    ) => Promise<T>,
    complete?: (result: T) => void,
  ) {
    const spec = budget?.handlers[handler];
    if (stopped || !options.ready() || !budget || !spec || !database.isConnected())
      throw new DirectChatError('DEPENDENCY_UNAVAILABLE');
    if (Date.parse(actor.expiresAt) <= Date.now()) throw new DirectChatError('AUTH_REQUIRED');
    if (requestBytes > spec.payloadBytes) throw new DirectChatError('PAYLOAD_TOO_LARGE');
    const scope = {
      workspaceId: rawScope.workspaceId.toLowerCase(),
      conversationId: rawScope.conversationId.toLowerCase(),
    };
    const bytes = requestBytes + reserve;
    const slots = [...active];
    const same = slots.filter((slot) => slot.handler === handler);
    if (
      slots.length >=
        Math.min(
          2,
          budget.database.maxPoolSize - 1,
          budget.process.inFlight - budget.revocation.reservedInFlight,
        ) ||
      same.length >= spec.processInFlight ||
      same.filter((slot) => slot.userId === actor.userId).length >= spec.perUserInFlight ||
      same.filter((slot) => slot.workspaceId === scope.workspaceId).length >=
        spec.perScopeInFlight ||
      slots.reduce((total, slot) => total + slot.bytes, bytes) > budget.process.bytes ||
      same.reduce((total, slot) => total + slot.bytes, bytes) > spec.processBytes
    )
      throw new DirectChatError('SERVER_BUSY');
    const slot = { handler, userId: actor.userId, workspaceId: scope.workspaceId, bytes };
    const deadline = performance.now() + spec.executionMs;
    const remaining = () => {
      const ms = Math.floor(deadline - performance.now());
      if (ms <= 0) throw new DatabaseDeadlineError();
      return Math.min(ms, budget.database.queryTimeoutMs);
    };
    active.add(slot);
    try {
      return await coordinator.run(
        { userId: actor.userId, workspaceId: scope.workspaceId },
        async (held) => {
          const access = await options.resolve(actor, scope, held, remaining);
          const result = await action(access, held, remaining);
          if (Date.parse(actor.expiresAt) <= Date.now()) throw new DirectChatError('AUTH_REQUIRED');
          remaining();
          complete?.(result);
          return result;
        },
        {
          noWait: handler === 'subscription',
          waitTimeoutMs: Math.min(spec.queueWaitMs, coordinator.maxWaitTimeoutMs, remaining()),
        },
      );
    } finally {
      active.delete(slot);
    }
  }

  type Row = Pick<
    Awaited<ReturnType<typeof repo.catchUp>>['items'][number],
    '_id' | 'senderId' | 'clientMessageId' | 'text' | 'createdAt' | 'commitSeq' | 'attachments'
  >;
  function dto(row: Row, scope: DirectMessageScope) {
    return directMessageSchema.parse({
      workspaceId: scope.workspaceId,
      conversationId: scope.conversationId,
      id: row._id.toHexString(),
      senderId: row.senderId.toHexString(),
      clientMessageId: row.clientMessageId,
      text: row.text,
      createdAt: row.createdAt.toISOString(),
      commitSeq: row.commitSeq,
      ...(row.attachments?.length && { attachments: row.attachments }),
    });
  }

  function close(entry: Subscription, reason?: 'ACCESS_REVOKED' | 'RESYNC_REQUIRED') {
    if (!subscriptions.delete(entry.id)) return;
    clearTimeout(entry.timer);
    if (reason) entry.emit('dm.invalidated', { subscriptionId: entry.id, reason });
  }

  async function publish(message: DirectMessage) {
    const entries = [...subscriptions.values()].filter(
      ({ scope }) =>
        scope.workspaceId === message.workspaceId &&
        scope.conversationId === message.conversationId,
    );
    const ready = entries.filter((entry) => {
      if (delivering.has(entry.id)) {
        close(entry, 'RESYNC_REQUIRED');
        return false;
      }
      delivering.add(entry.id);
      return true;
    });
    const bytes = Buffer.byteLength(JSON.stringify(message));
    for (const entry of ready) {
      try {
        if (!subscriptions.has(entry.id)) continue;
        await run('subscription', entry.actor, entry.scope, 0, bytes, async () => {
          if (
            subscriptions.has(entry.id) &&
            !entry.emit('dm.message.created', { subscriptionId: entry.id, message })
          )
            close(entry);
        });
      } catch (error) {
        close(
          entry,
          ['AUTH_REQUIRED', 'NOT_FOUND', 'FORBIDDEN'].includes(codeFor(error))
            ? 'ACCESS_REVOKED'
            : 'RESYNC_REQUIRED',
        );
      } finally {
        delivering.delete(entry.id);
      }
    }
  }

  return {
    async send(
      actor: AuthenticatedContext,
      scope: DirectMessageScope,
      input: DirectMessageSendBody,
    ) {
      if (!options.ledger || !options.sendReady())
        throw new DirectChatError('DEPENDENCY_UNAVAILABLE');
      const result = await run(
        'text',
        actor,
        scope,
        Buffer.byteLength(JSON.stringify(input)),
        16_384,
        async (current, held, remaining) => {
          const result = await repo.append(
            {
              conversationId: current.id,
              conversationKind: 'DIRECT',
              senderId: new Types.ObjectId(actor.userId),
              ...input,
              createdAt: new Date(),
              fenceAuthSessionId: actor.authSessionId,
              sendScope: {
                workspaceId: current.workspaceId,
                peerUserId: current.recipientId,
                authSessionId: actor.authSessionId,
              },
              bindAttachments(files, messageId, session, deadline) {
                if (!options.bind) throw new DirectChatError('DEPENDENCY_UNAVAILABLE');
                return options.bind(
                  { actor, access: current, fileIds: files, messageId },
                  held,
                  session,
                  deadline,
                );
              },
            },
            remaining,
          );
          if (result.outcome === 'conflict') throw new DirectChatError('CONFLICT');
          if (result.outcome === 'not-found') throw new DirectChatError('NOT_FOUND');
          if (result.outcome === 'session-denied') throw new DirectChatError('AUTH_REQUIRED');
          return { outcome: result.outcome, message: dto(result.message, current) };
        },
      );
      if (result.outcome === 'created') void publish(result.message);
      return result;
    },
    history(actor: AuthenticatedContext, scope: DirectMessageScope, input: DirectHistoryQuery) {
      const reserve =
        (input.limit + 1) * (textMessageMaxCodePoints * 20 + textAttachmentMaxCount * 1280 + 1024);
      return run(
        'history',
        actor,
        scope,
        Buffer.byteLength(JSON.stringify(input)),
        reserve,
        async (current, _held, remaining) => {
          if (input.mode === 'catch-up') {
            const high = await repo.highWater(current.id, remaining);
            const through = input.through ?? high;
            if (input.after > through || through > high)
              throw new DirectChatError('VALIDATION_ERROR');
            const page = await repo.catchUp(
              current.id,
              input.after,
              through,
              input.limit,
              remaining,
            );
            return {
              mode: 'catch-up' as const,
              messages: page.items.map((row) => dto(row, current)),
              through,
              nextAfter: page.more ? page.items.at(-1)!.commitSeq! : null,
            };
          }
          const before = input.before
            ? await repo.findRootCursor(current.id, new Types.ObjectId(input.before), remaining)
            : undefined;
          if (input.before && !before) throw new DirectChatError('NOT_FOUND');
          const page = await repo.listRoots(current.id, input.limit, before, remaining());
          return {
            mode: 'history' as const,
            messages: page.items.map((row) => dto(row, current)),
            nextBefore: page.nextCursor?.id.toHexString() ?? null,
          };
        },
      );
    },
    async subscribe(
      actor: AuthenticatedContext,
      scope: DirectMessageScope,
      owner: string,
      emit: Emit,
    ) {
      const limits = options.syncLimits;
      if (!limits) throw new DirectChatError('DEPENDENCY_UNAVAILABLE');
      const { acknowledgement } = await run(
        'subscription',
        actor,
        scope,
        0,
        1024,
        async (current, _held, remaining) => {
          const through = await repo.highWater(current.id, remaining);
          const id = randomUUID();
          const cleanScope = {
            workspaceId: current.workspaceId,
            conversationId: current.conversationId,
          };
          return {
            acknowledgement: { ...cleanScope, subscriptionId: id, through },
            recipientId: current.recipientId,
          };
        },
        ({ acknowledgement, recipientId }) => {
          // Still under the same workspace gate, after the final auth and deadline checks.
          if (stopped) throw new DirectChatError('DEPENDENCY_UNAVAILABLE');
          const { subscriptionId: id, workspaceId, conversationId } = acknowledgement;
          const previous = [...subscriptions.values()].find(
            (entry) =>
              entry.owner === owner &&
              entry.scope.workspaceId === workspaceId &&
              entry.scope.conversationId === conversationId,
          );
          const total = subscriptions.size - Number(previous !== undefined);
          const owned = [...subscriptions.values()].filter(
            (entry) => entry !== previous && entry.actor.userId === actor.userId,
          ).length;
          if (total >= limits.subscriptions || owned >= limits.perUser)
            throw new DirectChatError('SERVER_BUSY');
          const entry: Subscription = {
            id,
            owner,
            actor,
            scope: { workspaceId, conversationId },
            recipientId,
            emit,
            timer: setTimeout(
              () =>
                close(
                  entry,
                  Date.parse(actor.expiresAt) <= Date.now() ? 'ACCESS_REVOKED' : 'RESYNC_REQUIRED',
                ),
              Math.max(
                0,
                Math.min(limits.leaseMs, Date.parse(actor.expiresAt) - Date.now(), 2_147_483_647),
              ),
            ).unref(),
          };
          subscriptions.set(id, entry);
          if (previous) close(previous);
        },
      );
      return acknowledgement;
    },
    unsubscribe(owner: string, id?: string) {
      for (const entry of subscriptions.values()) {
        if (entry.owner === owner && (!id || entry.id === id)) close(entry);
      }
    },
    fence(target: MessagingRevocationTarget) {
      for (const entry of subscriptions.values()) {
        if (
          (target.kind === 'WORKSPACE' &&
            entry.scope.workspaceId === target.workspaceId &&
            (!target.userId ||
              entry.actor.userId === target.userId ||
              entry.recipientId === target.userId)) ||
          (target.kind === 'AUTH_SESSION' &&
            entry.actor.userId === target.userId &&
            entry.actor.authSessionId === target.authSessionId) ||
          (target.kind === 'USER' && entry.actor.userId === target.userId)
        )
          close(entry, 'ACCESS_REVOKED');
      }
    },
    stop() {
      stopped = true;
      for (const entry of subscriptions.values()) close(entry);
    },
  };
}

export function createDirectChatRouter(
  auth: ReturnType<typeof createHttpAuth>,
  chat: ReturnType<typeof createDirectChat>,
) {
  const router = Router();
  const path = '/:workspaceId/direct-conversations/:conversationId/messages';
  router.get(path, auth.requireAuth, async (req, res: AuthResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = requireVerifiedSession(res);
    if (!actor) return;
    try {
      const data = await chat.history(
        actor.context,
        directMessageScopeSchema.parse(req.params),
        directHistoryQuerySchema.parse(req.query),
      );
      res.json({ data, requestId: res.locals.requestId });
    } catch (error) {
      authFailure(res, codeFor(error), 'Không đọc được tin nhắn riêng.');
    }
  });
  router.post(path, auth.requireAuth, auth.requireCsrf, async (req, res: AuthResponse) => {
    res.setHeader('Cache-Control', 'no-store');
    const actor = requireVerifiedSession(res);
    if (!actor) return;
    try {
      const data = await chat.send(
        actor.context,
        directMessageScopeSchema.parse(req.params),
        directMessageSendBodySchema.parse(req.body),
      );
      res
        .status(data.outcome === 'created' ? 201 : 200)
        .json({ data, requestId: res.locals.requestId });
    } catch (error) {
      authFailure(res, codeFor(error), 'Không gửi được tin nhắn riêng.');
    }
  });
  return router;
}

type Ack = (value: unknown) => void;
export function createDirectSocket(chat: ReturnType<typeof createDirectChat>) {
  return (actor: AuthenticatedContext, owner: string, emit: Emit) => {
    let closed = false;
    let pending = false;
    async function command<P>(
      raw: unknown,
      ack: Ack | undefined,
      schema: { parse(input: unknown): { requestId: string; payload: P } },
      run: (input: P) => unknown,
    ) {
      if (closed || typeof ack !== 'function') return;
      const candidate =
        raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
      let requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
      const fail = (code: CommonErrorCode) =>
        ack({ requestId, error: { code, message: 'Không thực hiện được thao tác DM.' } });
      if (pending) return fail('SERVER_BUSY');
      pending = true;
      try {
        const { requestId: parsed, payload } = schema.parse(raw);
        requestId = parsed;
        const data = await run(payload);
        if (!closed) ack({ requestId, data });
        else chat.unsubscribe(owner);
      } catch (error) {
        if (!closed) fail(codeFor(error));
      } finally {
        pending = false;
      }
    }
    return {
      close() {
        closed = true;
        chat.unsubscribe(owner);
      },
      send: (raw: unknown, ack?: Ack) =>
        command(
          raw,
          ack,
          directMessageSendInputSchema,
          ({ workspaceId, conversationId, ...body }) =>
            chat.send(actor, { workspaceId, conversationId }, body),
        ),
      subscribe: (raw: unknown, ack?: Ack) =>
        command(raw, ack, directSubscribeInputSchema, (scope) =>
          chat.subscribe(actor, scope, owner, emit),
        ),
      unsubscribe: (raw: unknown, ack?: Ack) =>
        command(raw, ack, directUnsubscribeInputSchema, ({ subscriptionId }) => {
          chat.unsubscribe(owner, subscriptionId);
          return null;
        }),
    };
  };
}
