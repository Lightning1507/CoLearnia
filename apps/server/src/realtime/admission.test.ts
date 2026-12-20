import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { io as client, Manager } from 'socket.io-client';
import type { Socket } from 'socket.io-client';
import { expect, it, vi } from 'vitest';
import { apiErrorSchema } from '@colearnia/contracts';
import { createRealtime } from './server.js';
import { loadConfig } from '../config/env.js';
import { createCsrf, csrfCookie } from '../auth/csrf.js';
import { authCookie } from '../auth/session-credentials.js';
import { SessionReadUnavailableError } from '../auth/read-session.js';
import type { createSessionReader } from '../auth/read-session.js';

const waitConnect = (socket: Socket) =>
  new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
  });
const waitError = (socket: Socket) =>
  new Promise<Error & { data?: { code?: string } }>((resolve) =>
    socket.once('connect_error', resolve),
  );

it('mounts authenticated per-user limits and packet ACKs while leaving recovery and reconnect usable', async () => {
  const secret = 'synthetic-only-session-secret-at-least-32-characters',
    token = 'synthetic-token',
    origin = 'http://127.0.0.1:5173';
  const csrf = createCsrf(secret).issue(token),
    userId = '000000000000000000000001';
  const read = vi.fn(async () => ({
    context: {
      userId,
      authSessionId: '000000000000000000000002',
      expiresAt: new Date(Date.now() + 60000).toISOString(),
    },
    user: { id: userId, email: 'synthetic@example.test', displayName: 'Synthetic' },
  }));
  const http = createServer();
  const io = createRealtime(
    http,
    loadConfig({
      NODE_ENV: 'test',
      APP_ORIGIN: origin,
      SESSION_SECRET: secret,
      SECURITY_LIMITS_JSON: JSON.stringify({
        socket: { connectionsPerUser: 1, commandsPerMinute: 1 },
      }),
    }),
    read as unknown as ReturnType<typeof createSessionReader>,
  );
  // Exercise the same socket.use admission path before any domain handler.
  const handler = vi.fn();
  io.on('connection', (socket) => {
    socket.on('dm.unsubscribe', async (data, ack) => {
      handler();
      ack?.({ requestId: (data as { requestId: string }).requestId, data: null });
    });
    socket.on('dm.send', async (data, ack) => {
      handler();
      ack?.({ requestId: (data as { requestId: string }).requestId, data: null });
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const port = (http.address() as { port: number }).port,
    sockets: Socket[] = [];
  const make = (foreign = false) => {
    const s = client(`http://127.0.0.1:${port}`, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      autoConnect: false,
      extraHeaders: {
        Origin: foreign ? 'https://foreign.example.test' : origin,
        Cookie: `${authCookie}=${token}; ${csrfCookie}=${csrf.cookie}`,
      },
      auth: { csrfToken: csrf.token },
    });
    sockets.push(s);
    return s;
  };
  try {
    const wrong = make(true),
      wrongError = waitError(wrong);
    wrong.connect();
    await wrongError;
    expect(read).not.toHaveBeenCalled();
    const one = make(),
      first = waitConnect(one);
    one.connect();
    await first;
    const two = make(),
      rejected = waitError(two);
    two.connect();
    expect((await rejected).data?.code).toBe('RATE_LIMITED');
    const requestId = randomUUID();
    expect((await one.timeout(2000).emitWithAck('dm.send', { requestId })).data).toBeNull();
    const blocked = await one.timeout(2000).emitWithAck('dm.send', { requestId });
    expect(apiErrorSchema.parse(blocked).error.code).toBe('RATE_LIMITED');
    expect((await one.timeout(2000).emitWithAck('dm.unsubscribe', { requestId })).data).toBeNull();
    expect(handler).toHaveBeenCalledTimes(2);
    one.disconnect();
    await vi.waitFor(() => expect(io.sockets.sockets.size).toBe(0));
    const three = make(),
      reconnected = waitConnect(three);
    three.connect();
    await reconnected;
    expect(three.connected).toBe(true);
  } finally {
    for (const s of sockets) s.disconnect();
    await new Promise<void>((done) => io.close(() => done()));
  }
});

const syntheticOrigin = 'http://127.0.0.1:5173';
const syntheticSecret = 'synthetic-only-session-secret-at-least-32-characters';
const syntheticToken = 'x'.repeat(43);
const syntheticSession = () => ({
  context: {
    userId: '000000000000000000000001',
    authSessionId: '000000000000000000000002',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  },
  user: {
    id: '000000000000000000000001',
    email: 'synthetic@example.test',
    displayName: 'Synthetic',
    avatarUrl: null,
  },
});
async function fixture(
  read: ReturnType<typeof createSessionReader>,
  limits: Record<string, number> = {},
) {
  const http = createServer();
  const io = createRealtime(
    http,
    loadConfig({
      NODE_ENV: 'test',
      APP_ORIGIN: syntheticOrigin,
      SESSION_SECRET: syntheticSecret,
      SECURITY_LIMITS_JSON: JSON.stringify({ socket: limits }),
    }),
    read,
  );
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  const csrf = createCsrf(syntheticSecret).issue(syntheticToken);
  const options = {
    transports: ['websocket'],
    reconnection: false,
    autoConnect: false,
    forceNew: true,
    extraHeaders: {
      Origin: syntheticOrigin,
      Cookie: `${authCookie}=${syntheticToken}; ${csrfCookie}=${csrf.cookie}`,
    },
    auth: { csrfToken: csrf.token },
  };
  return { io, url, options, close: () => new Promise<void>((done) => io.close(() => done())) };
}

it('blocks repeated namespace CONNECT on one Engine.IO transport before a second session lookup', async () => {
  const read = vi.fn(async () => null);
  const f = await fixture(read, { handshakesPerIp: 1, handshakesTotalPerMinute: 1 });
  const manager = new Manager(f.url, f.options);
  const engines = vi.fn();
  f.io.engine.on('connection', engines);
  try {
    await new Promise<void>((resolve, reject) =>
      manager.open((error) => (error ? reject(error) : resolve())),
    );
    const engine = manager.engine;
    const closed = new Promise<void>((resolve) => engine.once('close', () => resolve()));
    let errors = 0;
    engine.on('data', (raw: string) => {
      if (String(raw).startsWith('4')) {
        errors++;
        engine.write('0{}');
      }
    });
    engine.write('0{}');
    await closed;
    expect(engines).toHaveBeenCalledTimes(1);
    expect(errors).toBeGreaterThanOrEqual(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    manager.engine?.close();
    await f.close();
  }
});

it('holds pending-auth capacity through transport close until the lookup settles, then recovers', async () => {
  let settle!: () => void;
  const read = vi.fn(
    () =>
      new Promise<ReturnType<typeof syntheticSession>>((resolve) => {
        settle = () => resolve(syntheticSession());
      }),
  );
  const f = await fixture(read, { pendingAuthPerIp: 1, pendingAuthTotal: 1 });
  const sockets: Socket[] = [];
  const make = () => {
    const s = client(f.url, f.options);
    sockets.push(s);
    return s;
  };
  try {
    const one = make();
    one.connect();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    const closed = new Promise<void>((resolve) => one.io.engine.once('close', () => resolve()));
    one.io.engine.close();
    await closed;
    const two = make();
    two.connect();
    await vi.waitFor(() => expect(two.io.engine.readyState).toBe('closed'));
    expect(read).toHaveBeenCalledTimes(1);
    // Resolve the original work: a stale result cannot authenticate the closed socket.
    read.mockImplementation(async () => syntheticSession());
    settle();
    await vi.waitFor(() => expect(f.io.sockets.sockets.size).toBe(0));
    const three = make(),
      connected = waitConnect(three);
    three.connect();
    await connected;
    expect(read).toHaveBeenCalledTimes(2);
    expect(one.connected).toBe(false);
  } finally {
    settle?.();
    for (const s of sockets) s.disconnect();
    await f.close();
  }
});

it('disconnects a backpressured client without buffering rate-limit ACKs or running the handler', async () => {
  const f = await fixture(async () => syntheticSession(), { commandsPerMinute: 1 });
  let serverSocket: import('socket.io').Socket | undefined;
  const handler = vi.fn();
  f.io.on('connection', (socket) => {
    serverSocket = socket;
    socket.on('dm.send', async (_input, ack) => {
      handler();
      ack?.({ ok: true });
    });
  });
  const socket = client(f.url, f.options);
  try {
    const connected = waitConnect(socket);
    socket.connect();
    await connected;
    await socket.timeout(2000).emitWithAck('dm.send', { requestId: randomUUID() });
    await vi.waitFor(() => expect(serverSocket?.conn.transport.writable).toBe(true));
    const active = serverSocket!;
    const buffered = (active.conn as unknown as { writeBuffer: unknown[] }).writeBuffer.length;
    active.conn.transport.writable = false;
    const closed = new Promise<void>((resolve) => socket.once('disconnect', () => resolve()));
    const ack = vi.fn();
    for (let i = 0; i < 5; i++) socket.emit('dm.send', { requestId: randomUUID() }, ack);
    await closed;
    expect(active.connected).toBe(false);
    expect(
      (active.conn as unknown as { writeBuffer: unknown[] }).writeBuffer.length,
    ).toBeLessThanOrEqual(buffered);
    expect(ack).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
  } finally {
    if (serverSocket) serverSocket.conn.transport.writable = true;
    socket.disconnect();
    await f.close();
  }
});

it.each(['unavailable', 'missing', 'csrf'] as const)(
  'releases pending auth after %s rejection and permits retry on a fresh transport',
  async (failure) => {
    const read = vi.fn<ReturnType<typeof createSessionReader>>(async () => syntheticSession());
    if (failure === 'unavailable') read.mockRejectedValueOnce(new SessionReadUnavailableError());
    if (failure === 'missing') read.mockResolvedValueOnce(null);
    const f = await fixture(read, { pendingAuthPerIp: 1, pendingAuthTotal: 1 });
    const denied = client(f.url, {
      ...f.options,
      ...(failure === 'csrf' ? { auth: { csrfToken: 'invalid' } } : {}),
    });
    try {
      const error = waitError(denied);
      denied.connect();
      expect((await error).data?.code).toBe(
        failure === 'unavailable'
          ? 'DEPENDENCY_UNAVAILABLE'
          : failure === 'csrf'
            ? 'CSRF_INVALID'
            : 'AUTH_REQUIRED',
      );
      denied.auth = f.options.auth;
      const connected = waitConnect(denied);
      denied.connect();
      await connected;
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      denied.disconnect();
      await f.close();
    }
  },
);
