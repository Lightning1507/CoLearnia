import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { io, type Socket } from 'socket.io-client';
import { apiErrorSchema } from '@colearnia/contracts';
import type { Actor } from './fixture.js';
import { Measurements } from './measure.js';

export class CapacityRequestError extends Error {
  constructor(
    readonly code: string,
    readonly status = 0,
  ) {
    super(code);
  }
}
export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new CapacityRequestError('INVALID_RESPONSE');
  return value as Record<string, unknown>;
}
export function apiData(value: unknown) {
  return object(object(value).data);
}
export function errorCode(error: unknown) {
  return error instanceof CapacityRequestError && /^[A-Z0-9_]{1,48}$/.test(error.code)
    ? error.code
    : 'HARNESS_ERROR';
}
export function abortable<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new CapacityRequestError('CAPACITY_ABORTED'));
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
export async function httpRequest(
  origin: string,
  path: string,
  actor?: Actor,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
) {
  const target = new URL(origin);
  if (
    target.protocol !== 'http:' ||
    target.hostname !== '127.0.0.1' ||
    target.pathname !== '/' ||
    !path.startsWith('/') ||
    path.startsWith('//')
  )
    throw new CapacityRequestError('NONLOCAL_TARGET');
  const response = await fetch(origin + path, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    redirect: 'error',
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
      : AbortSignal.timeout(5000),
    headers: {
      Origin: origin,
      ...(actor && { Cookie: actor.cookie, 'X-CSRF-Token': actor.csrfToken }),
      ...(body !== undefined && { 'Content-Type': 'application/json' }),
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  }).catch(() => {
    throw new CapacityRequestError('NETWORK_OR_TIMEOUT');
  });
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > 2 * 1024 * 1024) {
      await response.body?.cancel().catch(() => {});
      throw new CapacityRequestError('RESPONSE_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    throw new CapacityRequestError('INVALID_JSON', response.status);
  }
  const failure = apiErrorSchema.safeParse(json);
  if (!response.ok || failure.success)
    throw new CapacityRequestError(
      failure.success ? failure.data.error.code : 'HTTP_' + response.status,
      response.status,
    );
  return { json, response };
}
export async function socketConnect(origin: string, actor: Actor) {
  const target = new URL(origin);
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1')
    throw new CapacityRequestError('NONLOCAL_TARGET');
  const socket = io(origin, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false,
    autoConnect: false,
    extraHeaders: { Origin: origin, Cookie: actor.cookie },
    auth: {
      csrfToken: actor.csrfToken,
      textPersistentSubscription: true,
      textAttachments: true,
      textSenderNames: true,
      meetingChatReceipts: 2,
    },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.disconnect();
        reject(new CapacityRequestError('CONNECT_TIMEOUT'));
      }, 5000);
      socket.once('connect', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('connect_error', (error: Error & { data?: { code?: string } }) => {
        clearTimeout(timer);
        reject(new CapacityRequestError(error.data?.code ?? 'CONNECT_ERROR'));
      });
      socket.connect();
    });
    return socket;
  } catch (error) {
    socket.disconnect();
    throw error;
  }
}
export async function command(socket: Socket, event: string, input: unknown) {
  let result: unknown;
  try {
    result = await socket.timeout(5000).emitWithAck(event, input);
  } catch {
    throw new CapacityRequestError('ACK_TIMEOUT');
  }
  const failure = apiErrorSchema.safeParse(result);
  if (failure.success) throw new CapacityRequestError(failure.data.error.code);
  if (typeof object(result).requestId !== 'string' || object(result).data === undefined)
    throw new CapacityRequestError('INVALID_ACK');
  return result;
}
export async function measured<T>(
  metrics: Measurements,
  operation: string,
  work: () => Promise<T>,
  start = performance.now(),
) {
  try {
    const value = await work();
    metrics.record(operation, performance.now() - start, 'ok');
    return value;
  } catch (error) {
    metrics.record(
      operation,
      performance.now() - start,
      'error',
      errorCode(error),
      error instanceof CapacityRequestError ? error.status : 0,
    );
    return undefined;
  }
}
export class Deliveries {
  private readonly waiting = new Map<
    string,
    {
      remaining: Set<number>;
      seen: Set<number>;
      started: number;
      operation: string;
      timer: NodeJS.Timeout;
      resolve(): void;
    }
  >();
  private readonly completed = new Map<string, Set<number>>();
  private readonly catchupOnly = new Map<string, Set<number>>();
  private readonly early = new Set<string>();
  missingEvents = 0;
  duplicateEvents = 0;
  forbiddenEvents = 0;
  malformedEvents = 0;
  constructor(
    private readonly metrics: Measurements,
    private readonly max = 6000,
  ) {}
  expect(id: string, operation: string, recipients: number[], start: number) {
    if (this.waiting.size >= 256 || this.completed.size >= this.max)
      throw new CapacityRequestError('TRACKING_BOUND');
    let resolve!: () => void;
    const done = new Promise<void>((yes) => {
      resolve = yes;
    });
    const timer = setTimeout(() => this.finish(id), 5000);
    this.waiting.set(id, {
      remaining: new Set(recipients),
      seen: new Set(),
      started: start,
      operation,
      timer,
      resolve,
    });
    if (!recipients.length) this.finish(id);
    return done;
  }
  receive(id: string, actor: number, allowed: boolean) {
    if (!allowed) {
      this.forbiddenEvents++;
      return;
    }
    if (this.catchupOnly.get(id)?.delete(actor)) return;
    const pending = this.waiting.get(id);
    if (!pending) {
      const seen = this.completed.get(id);
      if (seen?.has(actor)) this.duplicateEvents++;
      else if (this.early.size < this.max) this.early.add(id);
      return;
    }
    if (pending.seen.has(actor)) {
      this.duplicateEvents++;
      return;
    }
    pending.seen.add(actor);
    if (!pending.remaining.delete(actor)) return; // Sender may receive its own fanout.
    this.metrics.record(pending.operation, performance.now() - pending.started, 'ok');
    if (!pending.remaining.size) this.finish(id);
  }
  // A valid catch-up page can deliver a missed live event. Already observed
  // messages must not become duplicate events or extra latency samples.
  reconcile(id: string, actor: number, allowed: boolean, renewedLease = false) {
    if (!allowed) {
      this.forbiddenEvents++;
      return false;
    }
    if (!this.waiting.get(id)?.remaining.has(actor)) {
      // A renewed TEXT lease may replay a row already seen on the old lease.
      // Permit exactly its first live copy after history, never a second copy.
      if (
        renewedLease &&
        (this.waiting.get(id)?.seen.has(actor) || this.completed.get(id)?.has(actor))
      ) {
        const replay = this.catchupOnly.get(id) ?? new Set<number>();
        replay.add(actor);
        this.catchupOnly.set(id, replay);
      }
      return false;
    }
    this.receive(id, actor, true);
    const recovered = this.catchupOnly.get(id) ?? new Set<number>();
    recovered.add(actor);
    this.catchupOnly.set(id, recovered);
    return true;
  }
  private finish(id: string) {
    const pending = this.waiting.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.missingEvents += pending.remaining.size;
    for (let index = 0; index < pending.remaining.size; index++)
      this.metrics.record(
        pending.operation,
        performance.now() - pending.started,
        'error',
        'DELIVERY_TIMEOUT',
      );
    this.completed.set(id, pending.seen);
    this.waiting.delete(id);
    pending.resolve();
  }
  close() {
    for (const id of this.waiting.keys()) this.finish(id);
  }
}
export function envelope(payload: unknown) {
  return { requestId: randomUUID(), payload };
}

export function ackData<T>(value: { data: T } | { error: unknown }): T {
  if ('data' in value) return value.data;
  throw new CapacityRequestError('INVALID_ACK');
}
