import type { AuthenticatedContext } from '@colearnia/contracts';
import {
  textMessageCreatedEventSchema,
  textThreadReplyCountUpdatedEventSchema,
  directMessageCreatedEventSchema,
  directInvalidatedEventSchema,
  textConversationInvalidatedEventSchema,
} from '@colearnia/contracts';
import type { Server as HttpServer } from 'node:http';
import { Server } from 'socket.io';
import { createCsrf, csrfCookie, readCookie } from '../auth/csrf.js';
import { SessionReadUnavailableError } from '../auth/read-session.js';
import type { createSessionReader } from '../auth/read-session.js';
import { authCookie } from '../auth/session-credentials.js';
import type { AppConfig } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { createSocketAdmission, socketClientIp } from '../security/admission.js';
import { textMessageForClient } from '../messaging/text-transport.js';

import type {
  createTextSocketSend,
  createTextSocketSync,
  TextSocketEvents,
} from '../messaging/text-transport.js';
import type { createDirectSocket } from '../messaging/direct-chat.js';
import type { createSessionConnections } from './session-connections.js';

type SocketData = { auth: AuthenticatedContext };
type ConnectErrorCode =
  'AUTH_REQUIRED' | 'CSRF_INVALID' | 'DEPENDENCY_UNAVAILABLE' | 'RATE_LIMITED';

function connectError(code: ConnectErrorCode) {
  return Object.assign(new Error(code), { data: { code } });
}

export function createRealtime(
  httpServer: HttpServer,
  config: AppConfig,
  readSession: ReturnType<typeof createSessionReader>,
  connections?: ReturnType<typeof createSessionConnections>,
  checkCurrent?: (auth: AuthenticatedContext) => boolean,
  textSend?: ReturnType<typeof createTextSocketSend>,
  textSync?: ReturnType<typeof createTextSocketSync>,
  direct?: ReturnType<typeof createDirectSocket>,
) {
  type DirectSocket = ReturnType<ReturnType<typeof createDirectSocket>>;
  type Incoming = TextSocketEvents & {
    'dm.send': DirectSocket['send'];
    'dm.subscribe': DirectSocket['subscribe'];
    'dm.unsubscribe': DirectSocket['unsubscribe'];
  };
  type Outgoing = {
    'thread.reply-count.updated': (
      payload: ReturnType<typeof textThreadReplyCountUpdatedEventSchema.parse>,
    ) => void;
    'dm.message.created': (
      payload: ReturnType<typeof directMessageCreatedEventSchema.parse>,
    ) => void;
    'dm.invalidated': (payload: ReturnType<typeof directInvalidatedEventSchema.parse>) => void;
    'message.created': (payload: ReturnType<typeof textMessageCreatedEventSchema.parse>) => void;
    'conversation.invalidated': (
      payload: ReturnType<typeof textConversationInvalidatedEventSchema.parse>,
    ) => void;
  };
  const admission = createSocketAdmission(config.SECURITY_LIMITS_JSON?.socket);
  const io = new Server<Incoming, Outgoing, never, SocketData>(httpServer, {
    transports: ['websocket'],
    cors: { origin: config.APP_ORIGIN, credentials: true },
    allowRequest: (request, callback) => {
      const ip = socketClientIp(request, config.AUTH_TRUST_PROXY);
      callback(
        null,
        request.headers.origin === config.APP_ORIGIN &&
          ip !== undefined &&
          admission.handshake(ip) === undefined,
      );
    },
    connectTimeout: 10_000,
    maxHttpBufferSize: 32 * 1024,
    // connectionStateRecovery deliberately not enabled for private session data.
  });

  const csrf = config.SESSION_SECRET ? createCsrf(config.SESSION_SECRET) : undefined;
  io.use(async (socket, next) => {
    if (!csrf) return next(connectError('AUTH_REQUIRED'));

    const ip = socketClientIp(socket.request, config.AUTH_TRUST_PROXY);
    const releaseAuth = ip === undefined ? undefined : admission.beginAuth(ip, socket.conn);
    if (!releaseAuth) {
      next(connectError('RATE_LIMITED'));
      socket.conn.close();
      return;
    }
    const cookies = socket.request.headers.cookie;
    const authToken = readCookie(cookies, authCookie);
    let session;
    try {
      session = await readSession(authToken);
    } catch (error) {
      if (!(error instanceof SessionReadUnavailableError)) {
        logger.error('Unexpected error while checking a Socket.IO session');
      }
      return next(connectError('DEPENDENCY_UNAVAILABLE'));
    } finally {
      // Closing/timing out a transport does not cancel an in-flight DB lookup.
      // Keep its permit until the lookup settles, preventing close/retry churn.
      releaseAuth();
    }
    if (!session || Date.parse(session.context.expiresAt) <= Date.now()) {
      return next(connectError('AUTH_REQUIRED'));
    }

    const csrfToken: unknown = socket.handshake.auth?.csrfToken;
    if (
      typeof csrfToken !== 'string' ||
      !csrf.validate(readCookie(cookies, csrfCookie), csrfToken, authToken)
    ) {
      return next(connectError('CSRF_INVALID'));
    }

    // Recheck after the asynchronous session lookup; a closed handshake must not
    // retain a slot. Slots cover authenticated sockets in every namespace state.
    if (socket.conn.readyState !== 'open') return next(connectError('AUTH_REQUIRED'));
    const release = admission.reserve(session.context.userId);
    if (!release) return next(connectError('RATE_LIMITED'));
    socket.conn.once('close', release);
    socket.once('disconnect', release);
    socket.use((packet, accept) => {
      if (admission.packet(session.context.userId, packet, socket)) accept();
    });
    socket.data.auth = session.context;
    next();
  });

  if (connections || textSend || textSync || direct) {
    io.on('connection', (socket) => {
      const auth = socket.data.auth;
      if (Date.parse(auth.expiresAt) <= Date.now() || checkCurrent?.(auth) === false) {
        socket.disconnect(true);
        return;
      }
      const untrack = connections?.track(auth, () => socket.disconnect(true));
      if (untrack) socket.once('disconnect', untrack);
      const includeSenderNames = socket.handshake.auth?.textSenderNames === true;
      const includeAttachments = socket.handshake.auth?.textAttachments === true;
      if (direct) {
        const commands = direct(auth, socket.id, (event, payload) => {
          if (!socket.connected || !socket.conn.transport.writable) {
            socket.disconnect(true);
            return false;
          }
          if (event === 'dm.message.created')
            socket.volatile.emit(event, directMessageCreatedEventSchema.parse(payload));
          else socket.volatile.emit(event, directInvalidatedEventSchema.parse(payload));
          return true;
        });
        function boundedAck(reply?: (value: unknown) => void) {
          if (typeof reply !== 'function') return undefined;
          return (value: unknown) => {
            if (!socket.connected) return;
            if (!socket.conn.transport.writable) {
              socket.disconnect(true);
              return;
            }
            reply(value);
          };
        }
        socket.on('dm.send', (input, reply) => commands.send(input, boundedAck(reply)));
        socket.on('dm.subscribe', (input, reply) => commands.subscribe(input, boundedAck(reply)));
        socket.on('dm.unsubscribe', (input, reply) =>
          commands.unsubscribe(input, boundedAck(reply)),
        );
        socket.once('disconnect', commands.close);
      }
      if (textSend)
        socket.on('message.send', textSend(auth, includeSenderNames, includeAttachments));
      if (textSync) {
        const sync = textSync(
          auth,
          socket.id,
          (event, payload) => {
            // Never accumulate private events in Socket.IO's disconnected/slow-client buffer.
            if (!socket.connected || !socket.conn.transport.writable) {
              socket.disconnect(true);
              return false;
            }
            if (event === 'message.created') {
              const parsed = textMessageCreatedEventSchema.parse(payload);
              socket.volatile.emit(event, {
                ...parsed,
                message: textMessageForClient(
                  parsed.message,
                  includeSenderNames,
                  includeAttachments,
                ),
              });
            } else if (event === 'thread.reply-count.updated') {
              socket.volatile.emit(event, textThreadReplyCountUpdatedEventSchema.parse(payload));
            } else {
              socket.volatile.emit(event, textConversationInvalidatedEventSchema.parse(payload));
            }
            return true;
          },
          socket.handshake.auth?.textPersistentSubscription === true,
        );
        let awaitingAck = false;
        let cancelDrain: (() => void) | undefined;
        socket.once('disconnect', () => {
          cancelDrain?.();
          sync.close();
        });
        socket.on('conversation.subscribe', (input, reply) => {
          if (typeof reply !== 'function') return;
          // At most one pending subscribe ACK per socket; no private engine buffers.
          if (awaitingAck) {
            socket.disconnect(true);
            return;
          }
          awaitingAck = true;
          void sync
            .subscribe(input, (result) => {
              if (!socket.connected) return;
              if (socket.conn.transport.writable) {
                awaitingAck = false;
                reply(result);
                return;
              }
              const waitMs = config.MESSAGING_BUDGET_JSON?.handlers.subscription?.executionMs;
              if (!waitMs) {
                socket.disconnect(true);
                return;
              }
              const finish = () => {
                cancelDrain?.();
                awaitingAck = false;
                if (socket.connected) reply(result);
              };
              const deadline = setTimeout(
                () => socket.disconnect(true),
                Math.min(waitMs, 2_147_483_647),
              ).unref();
              cancelDrain = () => {
                clearTimeout(deadline);
                socket.conn.transport.off('drain', finish);
                cancelDrain = undefined;
              };
              socket.conn.transport.once('drain', finish);
            })
            .catch(() => socket.disconnect(true));
        });
        socket.on('conversation.unsubscribe', (input, reply) => {
          if (!socket.conn.transport.writable) {
            socket.disconnect(true);
            return;
          }
          sync.unsubscribe(input, reply);
        });
      }
    });
  }
  return io;
}
