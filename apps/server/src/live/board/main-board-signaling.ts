import { randomUUID } from 'node:crypto';
import {
  mainBoardCommandSchema,
  mainBoardLimits,
  mainBoardSourceSchema,
  requestIdSchema,
  sameSessionScope,
} from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  MainBoardAck,
  MainBoardDelivery,
  LiveContext,
} from '@colearnia/contracts';
import type { SessionPolicyInput } from '../policy/session-policy.js';
import type { HeldShareLease } from '../session-manager/share-lease.js';
import { CoordinationError } from '../../lib/operation-coordinator.js';
import { MainJoinError } from '../session-manager/main-join-registry.js';
import type { createMainJoinRegistry } from '../session-manager/main-join-registry.js';
import type { createPausedReadySignaling } from '../media/paused-ready-signaling.js';
import { boardError } from './main-board-runtime.js';
import type { createMainBoardRuntime } from './main-board-runtime.js';

type BoardSocket = {
  id: string;
  connected: boolean;
  on(
    event: 'board.main.command',
    listener: (input: unknown, ack?: (output: MainBoardAck) => void) => void,
  ): unknown;
};

export function resolveBoardSource(
  media: Pick<ReturnType<typeof createPausedReadySignaling>, 'visibleSources' | 'readOwnSources'>,
  context: LiveContext,
  policy: SessionPolicyInput,
  share: HeldShareLease,
) {
  const scope =
    context.scope.type === 'GROUP' && context.scope.mode === 'ACTIVITY'
      ? context.scope
      : { type: 'MAIN' as const };
  const matches = (source: {
    sourceKind: string;
    publicationState: string;
    scope: import('@colearnia/contracts').SessionScopeRef;
  }) =>
    source.sourceKind === 'SCREEN' &&
    source.publicationState === 'PUBLISHING' &&
    sameSessionScope(source.scope, scope);
  const screen =
    media.visibleSources(policy, share).find(matches) ??
    media.readOwnSources(context, policy, share).ownProducers.find(({ source }) => matches(source))
      ?.source;
  return {
    source: screen
      ? mainBoardSourceSchema.parse({
          sourceId: screen.sourceId,
          sourceGeneration: screen.sourceGeneration,
          sourceRevision: screen.sourceRevision,
          scope: screen.scope,
        })
      : undefined,
    ...(screen && { sourceOwnerId: screen.ownerParticipantId }),
  };
}

export function createMainBoardSignaling({
  registry,
  media,
  board,
  publish,
  report,
}: {
  registry: Pick<ReturnType<typeof createMainJoinRegistry>, 'withContext'>;
  media: Pick<ReturnType<typeof createPausedReadySignaling>, 'visibleSources' | 'readOwnSources'>;
  board: ReturnType<typeof createMainBoardRuntime>;
  publish(socketId: string, auth: AuthenticatedContext, packet: MainBoardDelivery): void;
  report(code: string): void;
}) {
  const maxInFlight = 16;
  let inFlight = 0;
  let previews = 0;

  return {
    attach(
      socket: BoardSocket,
      readAuth: () => AuthenticatedContext | null,
      writable: () => boolean,
    ) {
      let pending = false;
      let previewAt = -Infinity;
      socket.on('board.main.command', (raw, ack) => {
        if (typeof ack !== 'function') return;
        const candidate =
          raw && typeof raw === 'object' && 'requestId' in raw ? raw.requestId : undefined;
        const requestId = requestIdSchema.safeParse(candidate).data ?? randomUUID();
        const reject = (code: string) => {
          if (writable()) ack(boardError(requestId, code));
        };
        const auth = readAuth();
        if (!auth || !socket.connected) return reject('AUTH_REQUIRED');
        if (!board.isEnabled()) return reject('DEPENDENCY_UNAVAILABLE');
        if (pending || inFlight >= maxInFlight) return reject('SERVER_BUSY');
        const parsed = mainBoardCommandSchema.safeParse(raw);
        if (!parsed.success) return reject('VALIDATION_ERROR');
        const input = parsed.data;
        const preview = input.kind === 'PREVIEW';
        if (preview) {
          const now = performance.now();
          if (previews >= 4 || now - previewAt < mainBoardLimits.previewIntervalMs)
            return reject('RATE_LIMITED');
          previewAt = now;
          previews++;
        }
        const { sessionId, epoch, callGeneration } = input;
        pending = true;
        inFlight++;
        void registry
          .withContext(
            socket.id,
            { sessionId, epoch, callGeneration },
            (resolved, _, policy, share, peers) => {
              if (!resolved.ok) return reject(resolved.errorCode);
              const { context } = resolved;
              const current = readAuth();
              if (
                !socket.connected ||
                current?.userId !== auth.userId ||
                current.authSessionId !== auth.authSessionId ||
                context.auth.userId !== auth.userId ||
                context.auth.authSessionId !== auth.authSessionId
              )
                return reject('AUTH_REQUIRED');
              if (!policy || !share || !peers) return reject('DEPENDENCY_UNAVAILABLE');
              const result = board.execute(input, {
                context,
                phase: policy.session.phase,
                ...resolveBoardSource(media, context, policy, share),
              });
              const event =
                result.event ?? (result.preview && { ...result.preview, kind: 'PREVIEW' as const });
              // Recipient authority and source are still fenced by the same synchronous gate.
              if (writable()) ack(result.ack);
              if (event) {
                for (const { socketId, context: viewer } of peers()) {
                  if (socketId === socket.id || !sameSessionScope(viewer.scope, context.scope))
                    continue;
                  try {
                    publish(socketId, viewer.auth, {
                      callGeneration: viewer.callGeneration,
                      audienceEpoch: viewer.audienceEpoch,
                      policyRevision: viewer.policyRevision,
                      board: event,
                    });
                  } catch {
                    report('DEPENDENCY_UNAVAILABLE');
                  }
                }
              }
            },
            preview ? 'BOARD_PREVIEW' : undefined,
          )
          .catch((error: unknown) =>
            reject(
              error instanceof MainJoinError
                ? error.code
                : error instanceof CoordinationError
                  ? 'SERVER_BUSY'
                  : 'DEPENDENCY_UNAVAILABLE',
            ),
          )
          .finally(() => {
            pending = false;
            inFlight--;
            if (preview) previews--;
          });
      });
    },
  };
}
