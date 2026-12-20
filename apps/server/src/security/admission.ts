import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { RequestHandler } from 'express';
import { requestIdSchema } from '@colearnia/contracts';
import { z } from 'zod';
import { createLoginAttemptLimit } from '../auth/login-attempts.js';

const perMinute = z.number().int().min(1).max(60_000);
export const securityLimitsSchema = z.strictObject({
  http: z
    .strictObject({
      bootstrap: perMinute.default(180),
      read: perMinute.default(900),
      write: perMinute.default(600),
      upload: perMinute.default(60),
      download: perMinute.default(1200),
      recovery: perMinute.default(240),
    })
    .default({ bootstrap: 180, read: 900, write: 600, upload: 60, download: 1200, recovery: 240 }),
  socket: z
    .strictObject({
      handshakesPerIp: perMinute.default(120),
      handshakesTotalPerMinute: perMinute.default(1200),
      pendingAuthPerIp: z.number().int().min(1).max(128).default(8),
      pendingAuthTotal: z.number().int().min(1).max(1024).default(64),
      connectionsPerUser: z.number().int().min(1).max(32).default(8),
      totalConnections: z.number().int().min(1).max(1024).default(256),
      commandsPerMinute: perMinute.default(6000),
      recoveryPerMinute: perMinute.default(600),
    })
    .default({
      handshakesPerIp: 120,
      handshakesTotalPerMinute: 1200,
      pendingAuthPerIp: 8,
      pendingAuthTotal: 64,
      connectionsPerUser: 8,
      totalConnections: 256,
      commandsPerMinute: 6000,
      recoveryPerMinute: 600,
    }),
});
export type SecurityLimits = z.infer<typeof securityLimitsSchema>;
export const defaultSecurityLimits: SecurityLimits = securityLimitsSchema.parse({});

// Separate buckets preserve capacity for authority changes and result reconciliation.
// This is an outer IP guard, not a replacement for authenticated domain budgets/ACL.
export function httpAdmissionClass(method: string, path: string): keyof SecurityLimits['http'] {
  if (
    method === 'DELETE' ||
    path === '/api/v1/auth/logout' ||
    /\/(?:member-operations|access-operations)\//.test(path) ||
    /\/invitations\/operations\//.test(path) ||
    /\/live-session\/ownership$/.test(path) ||
    (method === 'PATCH' && /\/members\/[^/]+$/.test(path))
  )
    return 'recovery';
  if (/^\/api\/v1\/auth\//.test(path)) return 'bootstrap';
  if (method === 'GET' || method === 'HEAD') {
    if (/\/(?:content|playback)$/.test(path)) return 'download';
    return 'read';
  }
  if (/\/(?:uploads|frames)(?:\/|$)/.test(path)) return 'upload';
  return 'write';
}

export function createHttpAdmission(
  limits = defaultSecurityLimits.http,
  now = () => performance.now(),
): RequestHandler {
  const buckets = Object.fromEntries(
    Object.entries(limits).map(([kind, limit]) => [kind, createLoginAttemptLimit(limit, now)]),
  ) as Record<keyof SecurityLimits['http'], ReturnType<typeof createLoginAttemptLimit>>;
  return (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/+$/, '');
    if (!path.startsWith('/api/') || req.method === 'OPTIONS') return next();
    const retryAfter = buckets[httpAdmissionClass(req.method, path)](req.ip ?? 'unknown');
    if (retryAfter === undefined) return next();
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Retry-After', retryAfter);
    res.status(429).json({
      requestId: res.locals.requestId,
      error: {
        code: 'RATE_LIMITED',
        message: 'Quá nhiều yêu cầu. Vui lòng thử lại sau.',
        retryAfterMs: retryAfter * 1000,
      },
    });
  };
}

const recoveryEvents = new Set([
  'session.leave',
  'session.end',
  'session.resume',
  'session.resync',
  'activity.leave',
  'host.help.leave',
  'discussion.leave',
  'discussion.close',
  'discussion.closeAll',
  'announcement.stop',
  'screen.release',
  'media.sources.resync',
  'media.producer.close',
  'media.consumer.close',
  'media.transport.close',
  'dm.unsubscribe',
  'conversation.unsubscribe',
]);

type PacketSocket = {
  connected: boolean;
  conn: { transport: { writable: boolean }; close(discard: boolean): unknown };
};

function isRecoveryPacket(event: string, input: unknown): boolean {
  if (recoveryEvents.has(event)) return true;
  // START shares this event name but must never consume the reserved stop budget.
  return (
    event === 'recording.command' &&
    input !== null &&
    typeof input === 'object' &&
    'action' in input &&
    (input.action === 'STOP' || input.action === 'CANCEL')
  );
}

export function createSocketAdmission(
  limits = defaultSecurityLimits.socket,
  now = () => performance.now(),
) {
  const handshakesByIp = createLoginAttemptLimit(limits.handshakesPerIp, now);
  const allHandshakes = createLoginAttemptLimit(limits.handshakesTotalPerMinute, now);
  // Namespace CONNECT can be retried on one Engine.IO connection. These counters
  // are independent of the transport handshake counters and run before DB access.
  const authByIp = createLoginAttemptLimit(limits.handshakesPerIp, now);
  const allAuth = createLoginAttemptLimit(limits.handshakesTotalPerMinute, now);
  const attemptedConnections = new WeakSet<object>();
  const pendingByIp = new Map<string, number>();
  let pendingAuth = 0;
  const commands = createLoginAttemptLimit(limits.commandsPerMinute, now);
  const recovery = createLoginAttemptLimit(limits.recoveryPerMinute, now);
  const users = new Map<string, number>();
  let total = 0;
  return {
    handshake(ip: string) {
      return handshakesByIp(ip) ?? allHandshakes('process');
    },
    beginAuth(ip: string, connection: object): (() => void) | undefined {
      if (attemptedConnections.has(connection)) return undefined;
      attemptedConnections.add(connection);
      if (authByIp(ip) !== undefined || allAuth('process') !== undefined) return undefined;
      const count = pendingByIp.get(ip) ?? 0;
      if (count >= limits.pendingAuthPerIp || pendingAuth >= limits.pendingAuthTotal)
        return undefined;
      pendingAuth++;
      pendingByIp.set(ip, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        pendingAuth--;
        const remaining = (pendingByIp.get(ip) ?? 1) - 1;
        if (remaining) pendingByIp.set(ip, remaining);
        else pendingByIp.delete(ip);
      };
    },
    reserve(userId: string): (() => void) | undefined {
      const count = users.get(userId) ?? 0;
      if (total >= limits.totalConnections || count >= limits.connectionsPerUser) return undefined;
      total++;
      users.set(userId, count + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total--;
        const remaining = (users.get(userId) ?? 1) - 1;
        if (remaining) users.set(userId, remaining);
        else users.delete(userId);
      };
    },
    packet(userId: string, packet: unknown[], socket: PacketSocket): boolean {
      const event = typeof packet[0] === 'string' ? packet[0] : '';
      const retryAfter = (isRecoveryPacket(event, packet[1]) ? recovery : commands)(userId);
      if (retryAfter === undefined) return true;
      // Rejection ACKs must obey the same slow-client fence as domain replies.
      if (!socket.connected) return false;
      if (!socket.conn.transport.writable) {
        socket.conn.close(true);
        return false;
      }
      const ack: unknown = packet.at(-1);
      const raw = packet[1];
      const candidate =
        raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
      if (typeof ack === 'function')
        ack({
          requestId: requestIdSchema.safeParse(candidate).data ?? randomUUID(),
          error: {
            code: 'RATE_LIMITED',
            message: 'Quá nhiều lệnh. Vui lòng thử lại sau.',
            retryAfterMs: retryAfter * 1000,
          },
        });
      return false;
    },
  };
}

export function socketClientIp(request: IncomingMessage, trustProxy: boolean): string | undefined {
  if (!trustProxy) return request.socket.remoteAddress;
  // Nginx overwrites this header with $remote_addr; app port must stay private.
  const forwarded = request.headers['x-forwarded-for'];
  return typeof forwarded === 'string' && isIP(forwarded) ? forwarded : undefined;
}
