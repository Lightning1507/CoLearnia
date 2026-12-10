import {
  directMessageCreatedEventSchema,
  directInvalidatedEventSchema,
  directSubscribeAckSchema,
} from '@colearnia/contracts';
import type { DirectMessage, DirectMessageScope, DirectHistoryQuery } from '@colearnia/contracts';
type Page = {
  mode: string;
  messages: DirectMessage[];
  nextBefore?: string | null;
  through?: number;
  nextAfter?: number | null;
};
type Port = {
  listen(
    message: (v: unknown) => void,
    invalid: (v: unknown) => void,
    disconnect: () => void,
  ): () => void;
  subscribe(signal: AbortSignal): Promise<unknown>;
  history(query: DirectHistoryQuery, signal: AbortSignal): Promise<Page>;
  unsubscribe(id: string): void;
};
export type DirectSyncState = {
  phase: 'syncing' | 'live' | 'resync' | 'revoked' | 'blocked';
  messages: DirectMessage[];
  older: string | null;
};
export function createDirectSync(
  scope: DirectMessageScope,
  port: Port,
  changed: (s: DirectSyncState) => void,
) {
  let state: DirectSyncState = { phase: 'syncing', messages: [], older: null };
  let generation = 0,
    cleanup = () => {},
    task: Promise<void> | undefined;
  let checkpoint: number | undefined;
  let olderTask: Promise<void> | undefined, liveSignal: AbortSignal | undefined;
  const notify = () => changed({ ...state, messages: [...state.messages] });
  const size = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
  const validScope = (m: DirectMessage) =>
    m.workspaceId === scope.workspaceId && m.conversationId === scope.conversationId;
  function merge(rows: DirectMessage[]) {
    if (rows.some((m) => !validScope(m))) throw new Error('Wrong DM scope');
    const map = new Map(state.messages.map((m) => [m.id, m]));
    for (const m of rows) map.set(m.id, m);
    const messages = [...map.values()].sort((a, b) => a.commitSeq - b.commitSeq);
    if (messages.length > 500 || size(messages) > 2_000_000)
      throw new Error('DM projection capacity');
    state = { ...state, messages };
  }
  function invalidate(phase: DirectSyncState['phase']) {
    generation++;
    cleanup();
    cleanup = () => {};
    task = undefined;
    olderTask = undefined;
    liveSignal = undefined;
    state = { phase, messages: phase === 'resync' ? state.messages : [], older: null };
    notify();
    if (phase !== 'resync') checkpoint = undefined;
  }
  async function run() {
    const turn = ++generation;
    cleanup();
    const abort = new AbortController();
    liveSignal = abort.signal;
    let subscription: string | undefined,
      ready = false,
      buffer: unknown[] = [],
      bytes = 0;
    const current = () => generation === turn && !abort.signal.aborted;
    const onEvent = (value: unknown, invalid: boolean) => {
      if (!current()) return;
      if (!subscription) {
        buffer.push({ value, invalid });
        bytes += size(value);
        if (buffer.length > 128 || bytes > 256_000) invalidate('resync');
        return;
      }
      if (invalid) {
        const event = directInvalidatedEventSchema.safeParse(value);
        if (event.success && event.data.subscriptionId === subscription) {
          invalidate(event.data.reason === 'ACCESS_REVOKED' ? 'revoked' : 'resync');
          if (event.data.reason === 'RESYNC_REQUIRED')
            queueMicrotask(() => {
              if (state.phase === 'resync') void reconcile();
            });
        }
        return;
      }
      const event = directMessageCreatedEventSchema.safeParse(value);
      if (!event.success || event.data.subscriptionId !== subscription) return;
      if (!validScope(event.data.message)) {
        invalidate('revoked');
        return;
      }
      if (!ready) {
        buffer.push({ value, invalid });
        bytes += size(value);
        if (buffer.length > 128 || bytes > 256_000) invalidate('resync');
      } else {
        try {
          merge([event.data.message]);
          while (
            checkpoint !== undefined &&
            state.messages.some((m) => m.commitSeq === checkpoint! + 1)
          )
            checkpoint++;
          notify();
        } catch {
          invalidate('blocked');
        }
      }
    };
    const unlisten = port.listen(
      (v) => onEvent(v, false),
      (v) => onEvent(v, true),
      () => invalidate('resync'),
    );
    const timer = setTimeout(() => {
      if (current() && !ready) invalidate('resync');
    }, 12_000);
    cleanup = () => {
      abort.abort();
      clearTimeout(timer);
      unlisten();
      buffer = [];
      if (subscription) port.unsubscribe(subscription);
    };
    state = { ...state, phase: 'syncing' };
    notify();
    try {
      let ack = directSubscribeAckSchema.parse(await port.subscribe(abort.signal));
      for (const delay of [100, 250, 500]) {
        if (!current() || !('error' in ack) || ack.error.code !== 'SERVER_BUSY') break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            abort.signal.removeEventListener('abort', done);
            resolve();
          }, delay);
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          abort.signal.addEventListener('abort', done, { once: true });
        });
        if (!current()) return;
        ack = directSubscribeAckSchema.parse(await port.subscribe(abort.signal));
      }
      if (!current()) {
        if ('data' in ack) port.unsubscribe(ack.data.subscriptionId);
        return;
      }
      if ('error' in ack) throw ack.error;
      subscription = ack.data.subscriptionId;
      if (
        ack.data.workspaceId !== scope.workspaceId ||
        ack.data.conversationId !== scope.conversationId
      )
        throw { code: 'FORBIDDEN' };
      // Revoke received before ACK must win over any private history request.
      const early = buffer;
      buffer = [];
      bytes = 0;
      for (const item of early as { value: unknown; invalid: boolean }[])
        onEvent(item.value, item.invalid);
      if (!current()) return;
      const snapshot = await port.history({ mode: 'history', limit: 30 }, abort.signal);
      if (!current()) return;
      if (snapshot.mode !== 'history') throw new Error('Wrong history mode');
      const previousCheckpoint = checkpoint;
      state = {
        phase: 'syncing',
        messages: previousCheckpoint === undefined ? [] : state.messages,
        older: snapshot.nextBefore ?? null,
      };
      merge(snapshot.messages);
      let after = previousCheckpoint ?? Math.max(0, ...state.messages.map((m) => m.commitSeq));
      for (let page = 0; after < ack.data.through; page++) {
        if (page >= 64) throw new Error('DM catch-up budget');
        const next = await port.history(
          { mode: 'catch-up', after, through: ack.data.through, limit: 30 },
          abort.signal,
        );
        if (!current()) return;
        if (next.mode !== 'catch-up' || next.through !== ack.data.through)
          throw new Error('Wrong catch-up');
        merge(next.messages);
        if (next.nextAfter === null) break;
        if (next.nextAfter === undefined || next.nextAfter <= after)
          throw new Error('Repeated DM cursor');
        after = next.nextAfter;
      }
      checkpoint = Math.max(after, ack.data.through);
      const pending = buffer;
      buffer = [];
      bytes = 0;
      ready = true;
      for (const item of pending as { value: unknown; invalid: boolean }[])
        onEvent(item.value, item.invalid);
      if (!current()) return;
      clearTimeout(timer);
      state = { ...state, phase: 'live' };
      notify();
    } catch (error) {
      if (!current()) return;
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      invalidate(['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(code) ? 'revoked' : 'resync');
    }
  }
  const reconcile = () => {
    if (state.phase === 'revoked') return Promise.resolve();
    if (!task) {
      const next = run();
      task = next;
      void next.finally(() => {
        if (task === next) task = undefined;
      });
    }
    return task;
  };
  return {
    reconcile,
    getSnapshot: () => state,
    stop: () => invalidate('syncing'),
    confirm(message: DirectMessage) {
      if (state.phase !== 'live' || !liveSignal || liveSignal.aborted) return;
      try {
        merge([message]);
        while (
          checkpoint !== undefined &&
          state.messages.some((m) => m.commitSeq === checkpoint! + 1)
        )
          checkpoint++;
        notify();
      } catch {
        invalidate('blocked');
      }
    },
    async loadOlder() {
      if (olderTask || state.phase !== 'live' || !state.older || !liveSignal) return olderTask;
      const turn = generation,
        before = state.older,
        signal = liveSignal;
      olderTask = (async () => {
        try {
          const page = await port.history({ mode: 'history', before, limit: 30 }, signal);
          if (turn !== generation || signal.aborted) return;
          if (page.mode !== 'history' || page.nextBefore === before)
            throw new Error('Wrong DM page');
          merge(page.messages);
          state = { ...state, older: page.nextBefore ?? null };
          notify();
        } catch (error) {
          if (turn === generation) {
            const code =
              error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
            invalidate(
              ['AUTH_REQUIRED', 'FORBIDDEN', 'NOT_FOUND'].includes(code) ? 'revoked' : 'resync',
            );
          }
        }
      })().finally(() => {
        if (turn === generation) olderTask = undefined;
      });
      return olderTask;
    },
  };
}
