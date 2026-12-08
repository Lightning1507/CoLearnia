import { randomUUID } from 'node:crypto';
import {
  boardIntentCommandSchema,
  boardIntentResolveSchema,
  requestIdSchema,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  BoardIntentAck,
  ResolveBoardIntent,
  MainBoardDelivery,
} from '@colearnia/contracts';
import type { createMainJoinRegistry } from '../session-manager/main-join-registry.js';
import type { createPausedReadySignaling } from '../media/paused-ready-signaling.js';
import type { createMainBoardRuntime } from './main-board-runtime.js';
import { resolveBoardSource } from './main-board-signaling.js';

type Socket = {
  id: string;
  connected: boolean;
  on(
    event: 'board.freeze.command',
    listener: (raw: unknown, ack?: (value: BoardIntentAck) => void) => void,
  ): unknown;
};

export function createFreezeIntentSignaling({
  registry,
  media,
  board,
  publish,
}: {
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'withContext'>;
  media: Pick<ReturnType<typeof createPausedReadySignaling>, 'visibleSources' | 'readOwnSources'>;
  board: ReturnType<typeof createMainBoardRuntime>;
  publish(socketId: string, auth: AuthenticatedContext, packet: MainBoardDelivery): void;
}) {
  let inFlight = 0;
  const resolve: ResolveBoardIntent = async (raw) => {
    const parsed = boardIntentResolveSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, errorCode: 'FORBIDDEN' };
    if (inFlight >= 16) return { ok: false, errorCode: 'SERVER_BUSY' };
    inFlight++;
    const input = parsed.data;
    try {
      return await registry.withContext(
        input.socketId,
        {
          sessionId: input.context.sessionId,
          epoch: input.context.epoch,
          callGeneration: input.owner.callGeneration,
        },
        (result, _, policy, share) => {
          if (!result.ok || !policy || !share)
            return { ok: false as const, errorCode: 'CONFLICT' as const };
          const context = result.context;
          if (
            context.auth.userId !== input.auth.userId ||
            context.auth.authSessionId !== input.auth.authSessionId
          )
            return { ok: false as const, errorCode: 'FORBIDDEN' as const };
          return board.resolveIntent(
            input,
            context,
            resolveBoardSource(media, context, policy, share).source,
          );
        },
      );
    } catch {
      return { ok: false, errorCode: 'DEPENDENCY_UNAVAILABLE' };
    } finally {
      inFlight--;
    }
  };
  return {
    resolve,
    attach(socket: Socket, readAuth: () => AuthenticatedContext | null, writable: () => boolean) {
      let pending = false;
      socket.on('board.freeze.command', (raw, ack) => {
        if (typeof ack !== 'function') return;
        const candidate =
          raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
        const requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
        const reject = (code: string) => {
          if (writable())
            ack({
              requestId,
              error: { code, message: 'Không thể giữ chỗ tạm dừng hình của nhóm.' },
            });
        };
        const auth = readAuth();
        if (!auth || !socket.connected) return reject('AUTH_REQUIRED');
        if (pending || inFlight >= 16) return reject('SERVER_BUSY');
        const decoded = boardIntentCommandSchema.safeParse(raw);
        if (!decoded.success) return reject('VALIDATION_ERROR');
        const input = decoded.data;
        pending = true;
        inFlight++;
        void registry
          .withContext(socket.id, input, (result, _, policy, share, peers) => {
            if (!result.ok) return reject(result.errorCode);
            if (!policy || !share) return reject('DEPENDENCY_UNAVAILABLE');
            const current = readAuth();
            if (
              !socket.connected ||
              current?.userId !== auth.userId ||
              current.authSessionId !== auth.authSessionId ||
              result.context.auth.userId !== auth.userId ||
              result.context.auth.authSessionId !== auth.authSessionId
            )
              return reject('AUTH_REQUIRED');
            const response = board.executeIntent(input, {
              context: result.context,
              phase: policy.session.phase,
              ...resolveBoardSource(media, result.context, policy, share),
            });
            if (writable()) ack(response.ack);
            if (response.event)
              for (const peer of peers?.() ?? []) {
                publish(peer.socketId, peer.context.auth, {
                  callGeneration: peer.context.callGeneration,
                  audienceEpoch: peer.context.audienceEpoch,
                  policyRevision: peer.context.policyRevision,
                  board: response.event,
                });
              }
          })
          .catch(() => reject('DEPENDENCY_UNAVAILABLE'))
          .finally(() => {
            pending = false;
            inFlight--;
          });
      });
    },
  };
}
