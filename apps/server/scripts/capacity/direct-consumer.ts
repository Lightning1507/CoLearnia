import { setTimeout as delay } from 'node:timers/promises';
import type { Socket } from 'socket.io-client';
import {
  directHistoryResponseSchema,
  directInvalidatedEventSchema,
  directMessageCreatedEventSchema,
  directSubscribeAckSchema,
} from '@colearnia/contracts';
import type { DirectMessage, DirectMessageScope } from '@colearnia/contracts';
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
  subscribe(signal: AbortSignal): Promise<unknown>;
  history(after: number, through: number, signal: AbortSignal): Promise<unknown>;
  unsubscribe(id: string): void;
};
type Phase = 'syncing' | 'live' | 'resync' | 'revoked' | 'blocked' | 'stopped';
type Buffered = { kind: 'message' | 'invalid'; raw: unknown };

// Test consumer of the canonical DIRECT wire protocol, independent of web internals.
// The fixture creates an empty DM, so the first continuous checkpoint is zero.
export function createDirectCapacityConsumer(input: {
  scope: DirectMessageScope;
  port: Port;
  signal: AbortSignal;
  deliver(message: DirectMessage, source: 'live' | 'catch-up'): boolean;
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
    maxRecoveryMs: 0,
    lastError: '',
  };
  let phase: Phase = 'syncing',
    checkpoint = 0,
    generation = 0;
  let subscription: string | undefined, task: Promise<void> | undefined;
  let round: AbortController | undefined,
    dirty = false,
    ended = false;
  let buffer: Buffered[] = [],
    bufferedBytes = 0;
  const ahead = new Set<number>();
  const matches = (m: DirectMessage) =>
    m.workspaceId === scope.workspaceId && m.conversationId === scope.conversationId;
  const retire = () => {
    const old = subscription;
    subscription = undefined;
    if (old) port.unsubscribe(old);
  };
  function fail(code: string, revoked = false) {
    if (ended) return;
    ended = true;
    phase = revoked ? 'revoked' : 'blocked';
    stats.lastError = code;
    stats.recoveryFailures++;
    generation++;
    round?.abort();
    retire();
    buffer = [];
    bufferedBytes = 0;
  }
  function enqueue(kind: Buffered['kind'], raw: unknown) {
    bufferedBytes += Buffer.byteLength(JSON.stringify(raw));
    if (buffer.length >= 128 || bufferedBytes > 256_000) return fail('DM_BUFFER_BOUND');
    buffer.push({ kind, raw });
  }
  function advance(sequence: number) {
    if (sequence <= checkpoint) return;
    ahead.add(sequence);
    while (ahead.delete(checkpoint + 1)) checkpoint++;
    if (ahead.size > 512) fail('DM_CHECKPOINT_BOUND');
  }
  function receiveMessage(raw: unknown) {
    if (ended) return;
    const parsed = directMessageCreatedEventSchema.safeParse(raw);
    if (!parsed.success) {
      stats.protocolErrors++;
      return fail('DM_INVALID_EVENT');
    }
    if (!subscription) return enqueue('message', raw);
    if (parsed.data.subscriptionId !== subscription) {
      stats.stalePackets++;
      return;
    }
    if (!matches(parsed.data.message)) {
      stats.protocolErrors++;
      return fail('DM_SCOPE_MISMATCH', true);
    }
    if (phase !== 'live') return enqueue('message', raw);
    input.deliver(parsed.data.message, 'live');
    advance(parsed.data.message.commitSeq);
  }
  function receiveInvalid(raw: unknown) {
    if (ended) return;
    const parsed = directInvalidatedEventSchema.safeParse(raw);
    if (!parsed.success) {
      stats.protocolErrors++;
      return fail('DM_INVALID_NOTICE');
    }
    if (!subscription) return enqueue('invalid', raw);
    if (parsed.data.subscriptionId !== subscription) {
      stats.stalePackets++;
      return;
    }
    if (parsed.data.reason === 'ACCESS_REVOKED') {
      stats.accessRevokedNotices++;
      return fail('DM_ACCESS_REVOKED', true);
    }
    stats.resyncNotices++;
    phase = 'resync';
    dirty = true;
    generation++;
    round?.abort();
    retire();
    void schedule();
  }
  async function run() {
    const deadline = performance.now() + 12000;
    for (let attempts = 0; dirty && !ended; attempts++) {
      if (attempts >= 4 || performance.now() >= deadline) return fail('DM_RECOVERY_BOUND');
      dirty = false;
      phase = 'syncing';
      const turn = ++generation,
        began = performance.now();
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
        let ack: ReturnType<typeof directSubscribeAckSchema.parse> | undefined;
        for (const wait of [0, 100, 250, 500]) {
          if (wait) await delay(wait, undefined, { signal });
          signal.throwIfAborted();
          try {
            ack = directSubscribeAckSchema.parse(await port.subscribe(signal));
            if ('error' in ack) throw new CapacityRequestError(ack.error.code);
            break;
          } catch (error) {
            if (
              !(error instanceof CapacityRequestError) ||
              error.code !== 'SERVER_BUSY' ||
              wait === 500
            )
              throw error;
          }
        }
        if (!ack || !('data' in ack)) throw new CapacityRequestError('DM_INVALID_ACK');
        if (!current()) {
          port.unsubscribe(ack.data.subscriptionId);
          continue;
        }
        subscription = ack.data.subscriptionId;
        if (
          ack.data.workspaceId !== scope.workspaceId ||
          ack.data.conversationId !== scope.conversationId
        )
          throw new CapacityRequestError('DM_SCOPE_MISMATCH');
        const early = buffer;
        buffer = [];
        bufferedBytes = 0;
        // Revoke before subscribe ACK must win over history reads.
        for (const event of early.filter((item) => item.kind === 'invalid'))
          receiveInvalid(event.raw);
        if (!current()) continue;
        for (const event of early.filter((item) => item.kind === 'message'))
          receiveMessage(event.raw);
        const through = ack.data.through;
        if (through < checkpoint) throw new CapacityRequestError('DM_CHECKPOINT_REGRESSION');
        let after = checkpoint;
        for (let page = 0; after < through; page++) {
          if (page >= 64) throw new CapacityRequestError('DM_PAGE_BOUND');
          const result = directHistoryResponseSchema.parse(
            await port.history(after, through, signal),
          ).data;
          if (!current()) break;
          if (result.mode !== 'catch-up' || result.through !== through)
            throw new CapacityRequestError('DM_INVALID_PAGE');
          let previous = after;
          for (const message of result.messages) {
            if (
              !matches(message) ||
              message.commitSeq !== previous + 1 ||
              message.commitSeq > through
            )
              throw new CapacityRequestError('DM_INVALID_PAGE');
            previous = message.commitSeq;
          }
          if (
            (result.nextAfter !== null && result.nextAfter !== previous) ||
            previous === after ||
            (result.nextAfter === null && previous !== through)
          )
            throw new CapacityRequestError('DM_INVALID_CURSOR');
          for (const message of result.messages) {
            if (input.deliver(message, 'catch-up')) stats.recoveredDeliveries++;
            advance(message.commitSeq);
          }
          after = result.nextAfter ?? through;
        }
        if (!current()) continue;
        if (checkpoint < through) throw new CapacityRequestError('DM_CHECKPOINT_GAP');
        phase = 'live';
        const pending = buffer;
        buffer = [];
        bufferedBytes = 0;
        for (const event of pending) {
          if (event.kind === 'invalid') receiveInvalid(event.raw);
          else receiveMessage(event.raw);
        }
        stats.maxRecoveryMs = Math.max(stats.maxRecoveryMs, performance.now() - began);
      } catch (error) {
        if (ended || (generation !== turn && dirty)) continue;
        const code = error instanceof CapacityRequestError ? error.code : 'DM_RECOVERY_FAILED';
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
  const unlisten = port.listen(receiveMessage, receiveInvalid, () => fail('DM_DISCONNECTED'));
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
    ahead.clear();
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

export function directConsumer(input: {
  origin: string;
  socket: Socket;
  scope: DirectMessageScope;
  actor: Actor;
  actorIndex: number;
  deliveries: Deliveries;
  integrity: MessageIntegrity;
  signal: AbortSignal;
}) {
  const { socket, scope } = input;
  const unsubscribe = (id: string) => {
    if (socket.connected) socket.emit('dm.unsubscribe', envelope({ subscriptionId: id }), () => {});
  };
  return createDirectCapacityConsumer({
    scope,
    signal: input.signal,
    deliver(message, source) {
      if (!input.integrity.observe(message, source === 'live' ? 'event' : 'history')) return false;
      if (source === 'catch-up')
        return input.deliveries.reconcile(message.clientMessageId, input.actorIndex, true);
      input.deliveries.receive(message.clientMessageId, input.actorIndex, true);
      return false;
    },
    port: {
      listen(message, invalid, disconnected) {
        socket.on('dm.message.created', message);
        socket.on('dm.invalidated', invalid);
        socket.on('disconnect', disconnected);
        return () => {
          socket.off('dm.message.created', message);
          socket.off('dm.invalidated', invalid);
          socket.off('disconnect', disconnected);
        };
      },
      subscribe(signal) {
        const pending = command(socket, 'dm.subscribe', envelope(scope));
        void pending.then(
          (raw) => {
            const ack = directSubscribeAckSchema.safeParse(raw);
            if (signal.aborted && ack.success && 'data' in ack.data)
              unsubscribe(ack.data.data.subscriptionId);
          },
          () => {},
        );
        return abortable(pending, signal);
      },
      async history(after, through, signal) {
        return (
          await httpRequest(
            input.origin,
            '/api/v1/workspaces/' +
              scope.workspaceId +
              '/direct-conversations/' +
              scope.conversationId +
              '/messages?mode=catch-up&after=' +
              after +
              '&through=' +
              through +
              '&limit=30',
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
