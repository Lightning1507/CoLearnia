import { setTimeout as delay } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import {
  textConversationInvalidatedEventSchema,
  textConversationSubscribeAckSchema,
  textMessageCreatedEventSchema,
  textMessageHistoryResponseSchema,
  type TextHistoryMessage,
  type TextMessageHistoryQuery,
  type TextMessageScope,
} from '@colearnia/contracts';
import {
  abortable,
  CapacityRequestError,
  command,
  envelope,
  httpRequest,
  type Deliveries,
} from './client.js';
import type { Actor } from './fixture.js';
import type { MessageIntegrity } from './message-integrity.js';

type Port = {
  listen(
    message: (raw: unknown) => void,
    invalid: (raw: unknown) => void,
    disconnect: () => void,
  ): () => void;
  subscribe(after: string | undefined, signal: AbortSignal): Promise<unknown>;
  history(query: TextMessageHistoryQuery, signal: AbortSignal): Promise<unknown>;
  unsubscribe(id: string): void;
};
type Buffered = { kind: 'message' | 'invalid'; raw: unknown };

// Independent canonical TEXT protocol consumer. Checkpoints remain opaque; root
// and thread share a sequence counter, so gaps in this scope are NOT missing rows.
export function createTextCapacityConsumer(input: {
  scope: TextMessageScope;
  port: Port;
  signal: AbortSignal;
  deliver(message: TextHistoryMessage, source: 'live' | 'snapshot' | 'catch-up'): boolean;
}) {
  const { scope, port } = input;
  const stats = {
    resyncNotices: 0,
    accessRevokedNotices: 0,
    recoveredDeliveries: 0,
    recoveryFailures: 0,
    protocolErrors: 0,
    stalePackets: 0,
    recoveryRounds: 0,
    serverBusyRetries: 0,
    snapshotPages: 0,
    catchupPages: 0,
    catchupRows: 0,
    maxRecoveryMs: 0,
    lastError: '',
  };
  let phase: 'syncing' | 'live' | 'revoked' | 'blocked' | 'stopped' = 'syncing';
  let checkpoint: string | undefined, subscription: string | undefined;
  let generation = 0,
    ended = false,
    dirty = false;
  let task: Promise<void> | undefined, round: AbortController | undefined;
  let buffer: Buffered[] = [],
    bytes = 0;
  const matches = (message: TextMessageScope) =>
    message.channelId === scope.channelId &&
    message.conversationId === scope.conversationId &&
    message.rootMessageId === scope.rootMessageId;
  const retire = () => {
    const old = subscription;
    subscription = undefined;
    if (old) port.unsubscribe(old);
  };
  function fail(code: string, revoked = false) {
    if (ended) return;
    ended = true;
    phase = revoked ? 'revoked' : 'blocked';
    if (revoked) checkpoint = undefined;
    stats.lastError = code;
    stats.recoveryFailures++;
    generation++;
    round?.abort();
    retire();
    buffer = [];
    bytes = 0;
  }
  function enqueue(kind: Buffered['kind'], raw: unknown) {
    bytes += Buffer.byteLength(JSON.stringify(raw));
    if (buffer.length >= 128 || bytes > 256_000) return fail('TEXT_BUFFER_BOUND');
    buffer.push({ kind, raw });
  }
  function receiveMessage(raw: unknown) {
    if (ended) return;
    const parsed = textMessageCreatedEventSchema.safeParse(raw);
    if (!parsed.success) {
      stats.protocolErrors++;
      return fail('TEXT_INVALID_EVENT');
    }
    if (!subscription) return enqueue('message', raw);
    if (parsed.data.subscriptionId !== subscription) {
      stats.stalePackets++;
      return;
    }
    if (!matches(parsed.data.message)) {
      stats.protocolErrors++;
      return fail('TEXT_SCOPE_MISMATCH', true);
    }
    if (phase !== 'live') return enqueue('message', raw);
    input.deliver(parsed.data.message, 'live');
    // A live sequence is not a completed opaque checkpoint.
  }
  function receiveInvalid(raw: unknown) {
    if (ended) return;
    const parsed = textConversationInvalidatedEventSchema.safeParse(raw);
    if (!parsed.success) {
      stats.protocolErrors++;
      return fail('TEXT_INVALID_NOTICE');
    }
    if (!subscription) return enqueue('invalid', raw);
    if (parsed.data.subscriptionId !== subscription) {
      stats.stalePackets++;
      return;
    }
    if (parsed.data.reason === 'ACCESS_REVOKED') {
      stats.accessRevokedNotices++;
      checkpoint = undefined;
      return fail('TEXT_ACCESS_REVOKED', true);
    }
    stats.resyncNotices++;
    dirty = true;
    phase = 'syncing';
    generation++;
    round?.abort();
    retire();
    void schedule();
  }
  async function run() {
    const deadline = performance.now() + 12000;
    for (let attempts = 0; dirty && !ended; attempts++) {
      if (attempts >= 4 || performance.now() >= deadline) return fail('TEXT_RECOVERY_BOUND');
      dirty = false;
      phase = 'syncing';
      const turn = ++generation,
        began = performance.now(),
        after = checkpoint;
      round = new AbortController();
      const signal = AbortSignal.any([
        input.signal,
        round.signal,
        AbortSignal.timeout(Math.max(1, Math.ceil(deadline - began))),
      ]);
      const current = () => !ended && generation === turn && !signal.aborted;
      try {
        retire();
        stats.recoveryRounds++;
        let ack: ReturnType<typeof textConversationSubscribeAckSchema.parse> | undefined;
        for (const wait of [0, 100, 250, 500]) {
          if (wait) await delay(wait, undefined, { signal });
          signal.throwIfAborted();
          try {
            ack = textConversationSubscribeAckSchema.parse(await port.subscribe(after, signal));
            if ('error' in ack) throw new CapacityRequestError(ack.error.code);
            break;
          } catch (error) {
            if (
              !(error instanceof CapacityRequestError) ||
              error.code !== 'SERVER_BUSY' ||
              wait === 500
            )
              throw error;
            stats.serverBusyRetries++;
          }
        }
        if (!ack || !('data' in ack)) throw new CapacityRequestError('TEXT_INVALID_ACK');
        if (!current()) {
          port.unsubscribe(ack.data.subscriptionId);
          signal.throwIfAborted();
          continue;
        }
        subscription = ack.data.subscriptionId;
        if (!matches(ack.data.scope)) throw new CapacityRequestError('TEXT_SCOPE_MISMATCH');
        const early = buffer;
        buffer = [];
        bytes = 0;
        // An early revoke/resync wins over any buffered data and over HTTP reads.
        for (const item of early.filter((item) => item.kind === 'invalid'))
          receiveInvalid(item.raw);
        if (!current()) continue;
        for (const item of early.filter((item) => item.kind === 'message'))
          receiveMessage(item.raw);
        const through = ack.data.throughCheckpoint;
        let cursor: string | undefined,
          previous = 0;
        const visited = new Set<string>();
        for (let pageNumber = 0; ; pageNumber++) {
          if (pageNumber >= 64) throw new CapacityRequestError('TEXT_PAGE_BOUND');
          const query: TextMessageHistoryQuery = after
            ? {
                mode: 'catch-up',
                afterCheckpoint: after,
                throughCheckpoint: through,
                syncToken: ack.data.syncToken,
                limit: 30,
                ...(cursor && { cursor }),
              }
            : {
                mode: 'snapshot',
                throughCheckpoint: through,
                syncToken: ack.data.syncToken,
                limit: 30,
              };
          let raw: unknown;
          // Match the web adapter's bounded SERVER_BUSY history retries.
          // Keep each attempt/recovery duration visible; never retry forever.
          for (const wait of [0, 100, 250, 500]) {
            if (wait) await delay(wait, undefined, { signal });
            signal.throwIfAborted();
            try {
              raw = await port.history(query, signal);
              break;
            } catch (error) {
              if (
                !(error instanceof CapacityRequestError) ||
                error.code !== 'SERVER_BUSY' ||
                wait === 500
              )
                throw error;
              stats.serverBusyRetries++;
            }
          }
          const response = textMessageHistoryResponseSchema.parse(raw);
          if (!current()) {
            signal.throwIfAborted();
            break;
          }
          const page = response.data;
          if (
            page.mode !== query.mode ||
            !('throughCheckpoint' in page) ||
            page.throughCheckpoint !== through ||
            !matches(page.scope) ||
            page.items.length > 30
          )
            throw new CapacityRequestError('TEXT_INVALID_PAGE');
          const ids = new Set<string>();
          let nextPrevious = previous;
          for (const message of page.items) {
            if (
              ids.has(message.id) ||
              (after && (message.commitSeq === undefined || message.commitSeq <= nextPrevious))
            )
              throw new CapacityRequestError('TEXT_INVALID_ORDER');
            ids.add(message.id);
            nextPrevious = message.commitSeq ?? nextPrevious;
          }
          if (
            after &&
            page.nextCursor !== null &&
            (!page.items.length || visited.has(page.nextCursor))
          )
            throw new CapacityRequestError('TEXT_INVALID_CURSOR');
          previous = nextPrevious;
          if (after) {
            stats.catchupPages++;
            stats.catchupRows += page.items.length;
          } else stats.snapshotPages++;
          for (const message of page.items) {
            if (input.deliver(message, after ? 'catch-up' : 'snapshot'))
              stats.recoveredDeliveries++;
          }
          if (!after || page.nextCursor === null) break;
          visited.add(page.nextCursor);
          cursor = page.nextCursor;
        }
        if (!current()) {
          signal.throwIfAborted();
          continue;
        }
        // Only a complete, current HTTP turn can promote H. No token decoding.
        checkpoint = through;
        phase = 'live';
        const pending = buffer;
        buffer = [];
        bytes = 0;
        for (const item of pending.filter((item) => item.kind === 'invalid'))
          receiveInvalid(item.raw);
        if (!current()) continue;
        for (const item of pending.filter((item) => item.kind === 'message'))
          receiveMessage(item.raw);
        stats.maxRecoveryMs = Math.max(stats.maxRecoveryMs, performance.now() - began);
      } catch (error) {
        if (ended || (generation !== turn && dirty)) continue;
        const code = error instanceof CapacityRequestError ? error.code : 'TEXT_RECOVERY_FAILED';
        fail(code, ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(code));
      }
    }
  }
  function schedule() {
    if (!task && !ended) {
      task = Promise.resolve()
        .then(run)
        .finally(() => {
          task = undefined;
          if (dirty && !ended) void schedule();
        });
    }
    return task ?? Promise.resolve();
  }
  const unlisten = port.listen(receiveMessage, receiveInvalid, () => fail('TEXT_DISCONNECTED'));
  function stop() {
    if (phase === 'stopped') return;
    ended = true;
    phase = 'stopped';
    generation++;
    round?.abort();
    retire();
    unlisten();
    input.signal.removeEventListener('abort', stop);
    buffer = [];
    bytes = 0;
  }
  input.signal.addEventListener('abort', stop, { once: true });
  if (input.signal.aborted) stop();
  return {
    stats,
    stop,
    getSnapshot: () => ({ phase, checkpoint }),
    reconcile() {
      if (!ended) dirty = true;
      return schedule();
    },
  };
}

// The real server permits one pending TEXT subscribe ACK per socket. Share this
// queue across root/thread consumers, including their unsubscribe commands.
export function textSubscriptionCommands(socket: Socket) {
  let tail = Promise.resolve();
  return (event: string, payload: unknown, signal?: AbortSignal) => {
    const work = tail.then(() => {
      signal?.throwIfAborted();
      return command(socket, event, envelope(payload));
    });
    tail = work.then(
      () => {},
      () => {},
    );
    return work;
  };
}

export function textConsumer(input: {
  origin: string;
  socket: Socket;
  scope: TextMessageScope;
  actor: Actor;
  actorIndex: number;
  deliveries: Deliveries;
  integrity: MessageIntegrity;
  signal: AbortSignal;
  subscriptionCommand: ReturnType<typeof textSubscriptionCommands>;
}) {
  const { socket, scope, subscriptionCommand: send } = input;
  const unsubscribe = (id: string) => {
    if (socket.connected)
      void send('conversation.unsubscribe', { subscriptionId: id }).catch(() => {});
  };
  return createTextCapacityConsumer({
    scope,
    signal: input.signal,
    deliver(message, source) {
      if (!input.integrity.observe(message, source === 'live' ? 'event' : 'history')) return false;
      if (source !== 'live')
        return input.deliveries.reconcile(message.clientMessageId, input.actorIndex, true, true);
      input.deliveries.receive(message.clientMessageId, input.actorIndex, true);
      return false;
    },
    port: {
      listen(message, invalid, disconnect) {
        socket.on('message.created', message);
        socket.on('conversation.invalidated', invalid);
        socket.on('disconnect', disconnect);
        return () => {
          socket.off('message.created', message);
          socket.off('conversation.invalidated', invalid);
          socket.off('disconnect', disconnect);
        };
      },
      subscribe(after, signal) {
        // Keep the wire command queued until its ACK, even after cancellation.
        // Its own late-ACK hook must still return a lease obtained after stop.
        const pending = send(
          'conversation.subscribe',
          {
            channelId: scope.channelId,
            rootMessageId: scope.rootMessageId,
            ...(after && { afterCheckpoint: after }),
          },
          signal,
        );
        void pending.then(
          (raw) => {
            const ack = textConversationSubscribeAckSchema.safeParse(raw);
            if (signal.aborted && ack.success && 'data' in ack.data)
              unsubscribe(ack.data.data.subscriptionId);
          },
          () => {},
        );
        return abortable(pending, signal);
      },
      async history(query, signal) {
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries(query))
          if (value !== undefined) params.set(key, String(value));
        return (
          await httpRequest(
            input.origin,
            '/api/v1/channels/' +
              scope.channelId +
              '/messages' +
              (scope.rootMessageId ? '/' + scope.rootMessageId + '/replies' : '') +
              '?' +
              params.toString(),
            input.actor,
            undefined,
            undefined,
            signal,
          )
        ).json;
      },
      unsubscribe,
    },
  });
}
