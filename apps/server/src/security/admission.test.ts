import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { Router } from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import {
  apiErrorSchema,
  recordingCommandSchema,
  screenReleaseInputSchema,
} from '@colearnia/contracts';
import { createApp } from '../app.js';
import { loadConfig } from '../config/env.js';
import { createLoginAttemptLimit } from '../auth/login-attempts.js';
import {
  createHttpAdmission,
  createSocketAdmission,
  defaultSecurityLimits,
  socketClientIp,
} from './admission.js';
const writableSocket = () => ({
  connected: true,
  conn: { transport: { writable: true }, close: vi.fn() },
});

import { secureHttpServer } from './http-server.js';
import { logger } from '../lib/logger.js';

it('records authentication outcomes with the original mounted prefix and safe metadata only', async () => {
  const info = vi.spyOn(logger, 'info');
  const auth = Router();
  auth.post('/login', (_req, res) => res.sendStatus(204));
  const app = createApp(
    loadConfig({ NODE_ENV: 'test' }),
    () => ({ name: 'CoLearnia', database: 'disconnected', media: 'disabled', ready: false }),
    auth,
  );
  await request(app)
    .post('/api/v1/auth/login?token=synthetic-private')
    .send({ password: 'synthetic-private' });
  expect(info).toHaveBeenCalledWith(
    expect.objectContaining({ category: 'authentication', status: 204 }),
    'Security HTTP outcome',
  );
  expect(JSON.stringify(info.mock.calls)).not.toContain('synthetic-private');
});

it('limits before JSON parsing, with Retry-After, no-store and recovery/read/upload/Range isolation', async () => {
  const routes = Router();
  routes.use((_req, res) => res.sendStatus(204));
  const app = createApp(
    loadConfig({
      NODE_ENV: 'test',
      SECURITY_LIMITS_JSON: JSON.stringify({
        http: { write: 1, read: 1, upload: 1, download: 6, recovery: 4 },
      }),
    }),
    () => ({ name: 'CoLearnia', database: 'disconnected', media: 'disabled', ready: false }),
    routes,
    routes,
    undefined,
    routes,
  );
  expect((await request(app).post('/api/v1/workspaces')).status).toBe(204);
  const blocked = await request(app)
    .post('/api/v1/workspaces')
    .set('Content-Type', 'application/json')
    .send('{bad');
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  expect(blocked.headers['cache-control']).toBe('no-store');
  expect(apiErrorSchema.parse(blocked.body).error.code).toBe('RATE_LIMITED');
  expect((await request(app).get('/API/v1/workspaces/')).status).toBe(204);
  expect((await request(app).get('/api/v1/workspaces')).status).toBe(429);
  expect((await request(app).put('/api/v1/channels/a/uploads/b')).status).toBe(204);
  expect((await request(app).put('/api/v1/channels/a/uploads/c')).status).toBe(429);
  for (let i = 0; i < 6; i++)
    expect(
      (await request(app).get('/api/v1/channels/a/files/b/content').set('Range', 'bytes=0-5'))
        .status,
    ).toBe(204);
  expect((await request(app).post('/api/v1/auth/logout')).status).toBe(204);
  expect(
    (await request(app).delete('/api/v1/workspaces/a/channels/b/access-grants/c')).status,
  ).toBe(204);
  expect((await request(app).get('/api/v1/workspaces/a/access-operations/b')).status).toBe(204);
  // Invitation receipt reconciliation survives an exhausted history bucket.
  expect((await request(app).get('/api/v1/workspaces/a/invitations/operations/b')).status).toBe(
    204,
  );
  expect((await request(app).post('/api/v1/auth/logout')).status).toBe(429);
  expect((await request(app).get('/health/live')).status).toBe(200);
});

it('does not trust X-Forwarded-For on a direct app port', async () => {
  const routes = Router();
  routes.use((_req, res) => res.sendStatus(204));
  const app = createApp(
    loadConfig({ SECURITY_LIMITS_JSON: JSON.stringify({ http: { read: 1 } }) }),
    () => ({ name: 'CoLearnia', database: 'disconnected', media: 'disabled', ready: false }),
    undefined,
    routes,
  );
  expect(
    (await request(app).get('/api/v1/workspaces').set('X-Forwarded-For', '192.0.2.1')).status,
  ).toBe(204);
  expect(
    (await request(app).get('/api/v1/workspaces').set('X-Forwarded-For', '192.0.2.2')).status,
  ).toBe(429);
});

it('bounds new IP counters without evicting existing ones and releases the fixed window', () => {
  let time = 0;
  const allow = createLoginAttemptLimit(2, () => time);
  for (let i = 0; i < 4096; i++) expect(allow(String(i))).toBeUndefined();
  expect(allow('overflow')).toBe(60);
  expect(allow('0')).toBeUndefined();
  expect(allow('0')).toBe(60);
  time = 60_000;
  expect(allow('overflow')).toBeUndefined();
});

it('allows five users behind one IP and keeps leave/resume independent of commands', () => {
  const f = createSocketAdmission({ ...defaultSecurityLimits.socket, commandsPerMinute: 1 });
  for (let i = 0; i < 5; i++) {
    expect(f.handshake('192.0.2.1')).toBeUndefined();
    expect(f.reserve('user' + i)).toBeTypeOf('function');
  }
  const requestId = randomUUID(),
    ack = vi.fn();
  expect(f.packet('user0', ['message.send', { requestId }, ack], writableSocket())).toBe(true);
  expect(f.packet('user0', ['message.send', { requestId }, ack], writableSocket())).toBe(false);
  expect(apiErrorSchema.parse(ack.mock.calls[0]![0]).requestId).toBe(requestId);
  for (const event of [
    'session.leave',
    'session.end',
    'session.resume',
    'session.resync',
    'media.producer.close',
    'discussion.close',
  ])
    expect(f.packet('user0', [event, { requestId }, ack], writableSocket())).toBe(true);
  expect(f.packet('user1', ['message.send', { requestId }, ack], writableSocket())).toBe(true);
});

it('caps sockets per account/process, releases once and preserves handshake limits across users', () => {
  const f = createSocketAdmission({
    ...defaultSecurityLimits.socket,
    connectionsPerUser: 1,
    totalConnections: 2,
    handshakesPerIp: 2,
    handshakesTotalPerMinute: 3,
  });
  const close = f.reserve('one')!;
  expect(f.reserve('one')).toBeUndefined();
  expect(f.reserve('two')).toBeTypeOf('function');
  expect(f.reserve('three')).toBeUndefined();
  close();
  close();
  expect(f.reserve('three')).toBeTypeOf('function');
  expect(f.reserve('four')).toBeUndefined();
  expect(f.handshake('a')).toBeUndefined();
  expect(f.handshake('a')).toBeUndefined();
  expect(f.handshake('a')).toBe(60);
  expect(f.handshake('b')).toBeUndefined();
  expect(f.handshake('c')).toBe(60);
});

it('only reads a single proxy-overwritten IP when explicitly trusted', () => {
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '192.0.2.2' },
  } as unknown as IncomingMessage;
  expect(socketClientIp(req, false)).toBe('127.0.0.1');
  expect(socketClientIp(req, true)).toBe('192.0.2.2');
  req.headers['x-forwarded-for'] = '192.0.2.2, 192.0.2.3';
  expect(socketClientIp(req, true)).toBeUndefined();
});

it('resets HTTP windows and sets explicit HTTP deadlines without an idle media socket timeout', () => {
  const server = secureHttpServer(createServer());
  expect(server.headersTimeout).toBe(15000);
  expect(server.requestTimeout).toBe(120000);
  expect(server.keepAliveTimeout).toBe(5000);
  expect(server.timeout).toBe(0);
  let time = 0;
  const middleware = createHttpAdmission({ ...defaultSecurityLimits.http, read: 1 }, () => time);
  const next = vi.fn(),
    json = vi.fn(),
    res = {
      locals: { requestId: randomUUID() },
      setHeader: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json,
    };
  const req = { path: '/api/v1/x', method: 'GET', ip: 'same' };
  middleware(req as never, res as never, next);
  middleware(req as never, res as never, next);
  expect(next).toHaveBeenCalledTimes(1);
  expect(json).toHaveBeenCalledTimes(1);
  time = 60000;
  middleware(req as never, res as never, next);
  expect(next).toHaveBeenCalledTimes(2);
});

it('reserves bounded namespace authentication before work, with one attempt per transport', () => {
  let time = 0;
  const f = createSocketAdmission(
    {
      ...defaultSecurityLimits.socket,
      pendingAuthPerIp: 1,
      pendingAuthTotal: 2,
      handshakesPerIp: 10,
      handshakesTotalPerMinute: 10,
    },
    () => time,
  );
  const transport = {};
  const release = f.beginAuth('a', transport)!;
  expect(release).toBeTypeOf('function');
  expect(f.beginAuth('a', transport)).toBeUndefined();
  expect(f.beginAuth('a', {})).toBeUndefined();
  const other = f.beginAuth('b', {})!;
  expect(other).toBeTypeOf('function');
  expect(f.beginAuth('c', {})).toBeUndefined();
  release();
  release();
  expect(f.beginAuth('a', transport)).toBeUndefined();
  expect(f.beginAuth('a', {})).toBeTypeOf('function');
  other();
  time = 60000;
  expect(f.beginAuth('b', {})).toBeTypeOf('function');
});

it('keeps namespace authentication rate counters independent of handshake admission', () => {
  let time = 0;
  const f = createSocketAdmission(
    { ...defaultSecurityLimits.socket, handshakesPerIp: 1, handshakesTotalPerMinute: 2 },
    () => time,
  );
  expect(f.handshake('a')).toBeUndefined();
  f.beginAuth('a', {})!();
  expect(f.beginAuth('a', {})).toBeUndefined();
  f.beginAuth('b', {})!();
  expect(f.beginAuth('c', {})).toBeUndefined();
  time = 60000;
  expect(f.beginAuth('a', {})).toBeTypeOf('function');
});

it('admits valid screen release and recording STOP/CANCEL after ordinary quota, but bounds cleanup too', () => {
  const f = createSocketAdmission({
    ...defaultSecurityLimits.socket,
    commandsPerMinute: 1,
    recoveryPerMinute: 3,
  });
  const socket = writableSocket(),
    ack = vi.fn();
  const envelope = {
    requestId: randomUUID(),
    sessionId: '000000000000000000000001',
    epoch: randomUUID(),
    callGeneration: 1,
    expectedPolicyRevision: 0,
  };
  expect(f.packet('user', ['message.send', { requestId: randomUUID() }], socket)).toBe(true);
  // Same event name must not allow START to borrow cleanup capacity.
  expect(
    f.packet(
      'user',
      ['recording.command', recordingCommandSchema.parse({ ...envelope, action: 'START' }), ack],
      socket,
    ),
  ).toBe(false);
  const release = screenReleaseInputSchema.parse({
    ...envelope,
    payload: { leaseId: randomUUID(), leaseGeneration: 1 },
  });
  expect(f.packet('user', ['screen.release', release, ack], socket)).toBe(true);
  for (const action of ['STOP', 'CANCEL']) {
    const input = recordingCommandSchema.parse({
      ...envelope,
      action,
      recordingId: '000000000000000000000002',
      attemptId: randomUUID(),
      generation: 1,
    });
    expect(f.packet('user', ['recording.command', input, ack], socket)).toBe(true);
  }
  expect(f.packet('user', ['screen.release', release, ack], socket)).toBe(false);
  expect(apiErrorSchema.parse(ack.mock.calls.at(-1)![0]).error.code).toBe('RATE_LIMITED');
});

it('never queues a rejection ACK on a disconnected or backpressured socket', () => {
  for (const state of ['disconnected', 'slow']) {
    const f = createSocketAdmission({ ...defaultSecurityLimits.socket, commandsPerMinute: 1 });
    const socket = writableSocket(),
      ack = vi.fn();
    f.packet('user', ['message.send'], socket);
    if (state === 'disconnected') socket.connected = false;
    else socket.conn.transport.writable = false;
    expect(f.packet('user', ['message.send', { requestId: randomUUID() }, ack], socket)).toBe(
      false,
    );
    expect(ack).not.toHaveBeenCalled();
    expect(socket.conn.close.mock.calls).toEqual(state === 'slow' ? [[true]] : []);
  }
});
