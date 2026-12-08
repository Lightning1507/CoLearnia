import { sameSessionScope } from '@colearnia/contracts';
import type {
  AuthenticatedContext,
  LiveContext,
  SessionCleanupRequest,
} from '@colearnia/contracts';
import type { MessagingRevocationTarget } from '../messaging/ports.js';
import { UploadError } from './upload-error.js';

type Runtime = Extract<MessagingRevocationTarget, { kind: 'RUNTIME' }>;
export type RuntimeDownload = Pick<Runtime, 'sessionId' | 'epoch' | 'scope'> &
  Pick<LiveContext, 'participantId' | 'callGeneration' | 'audienceEpoch' | 'policyRevision'> & {
    requiresHostRole?: true;
  };
type Scope = {
  actor: AuthenticatedContext;
  workspaceId: string;
  channelId: string | null;
  recipientId?: string;
  runtime?: RuntimeDownload | undefined;
};

function matches(
  { actor, workspaceId, channelId, runtime, recipientId }: Scope,
  target: MessagingRevocationTarget,
): boolean {
  switch (target.kind) {
    case 'AUTH_SESSION':
      return actor.userId === target.userId && actor.authSessionId === target.authSessionId;
    case 'USER':
      return actor.userId === target.userId;
    case 'WORKSPACE':
    case 'CHANNEL':
      return (
        workspaceId === target.workspaceId &&
        (target.kind === 'WORKSPACE' || channelId === target.channelId) &&
        (target.userId === null ||
          actor.userId === target.userId ||
          (target.kind === 'WORKSPACE' && recipientId === target.userId))
      );
    case 'RUNTIME':
      return (
        runtime !== undefined &&
        runtime.sessionId === target.sessionId &&
        runtime.epoch === target.epoch &&
        sameSessionScope(runtime.scope, target.scope) &&
        runtime.policyRevision <= target.throughPolicyRevision &&
        (target.userId === null || actor.userId === target.userId)
      );
  }
}

export function matchesSessionResource(
  { runtime }: Pick<Scope, 'runtime'>,
  request: SessionCleanupRequest,
) {
  if (!runtime || runtime.sessionId !== request.sessionId || runtime.epoch !== request.epoch)
    return false;

  const { target, reason } = request;
  if (target.type === 'SCOPE') if (reason === 'SESSION_ENDED') return true;
  if (target.type === 'SCOPE')
    return (
      (reason === 'SESSION_ENDED' ||
        (reason === 'SCOPE_CLOSED' && target.scope.type === 'GROUP')) &&
      sameSessionScope(runtime.scope, target.scope)
    );

  if (
    !('callGeneration' in request) ||
    runtime.participantId !== target.participantId ||
    runtime.callGeneration !== request.callGeneration
  )
    return false;

  switch (target.type) {
    case 'PARTICIPANT':
      return true;
    case 'PARTICIPANT_SCOPE':
      return (
        runtime.audienceEpoch === target.audienceEpoch &&
        sameSessionScope(runtime.scope, target.scope)
      );
    case 'HOST_ROLE':
      return runtime.requiresHostRole === true && runtime.policyRevision <= target.policyRevision;
  }
}

export function createDownloadRegistry(processLimit: number, workspaceLimit: number) {
  const active = new Set<Scope & { controller: AbortController; done: Promise<void> }>();
  let stopped = false;
  function drain(select: (slot: Scope) => boolean) {
    // Capture exact slots before waiting. Completion cannot touch newer streams.
    const captured = [...active].filter(select);
    for (const slot of captured) slot.controller.abort(new UploadError('NOT_FOUND'));
    return Promise.all(captured.map((slot) => slot.done)).then(() => undefined);
  }
  return {
    register(scope: Scope) {
      if (stopped) throw new UploadError('DEPENDENCY_UNAVAILABLE');
      if (
        active.size >= processLimit ||
        [...active].filter((slot) => slot.workspaceId === scope.workspaceId).length >=
          workspaceLimit
      )
        throw new UploadError('SERVER_BUSY');
      const controller = new AbortController();
      let complete!: () => void;
      const done = new Promise<void>((resolve) => {
        complete = resolve;
      });
      const slot = {
        ...scope,
        ...(scope.runtime && { runtime: { ...scope.runtime, scope: { ...scope.runtime.scope } } }),
        controller,
        done,
      };
      active.add(slot);
      return {
        signal: controller.signal,
        release() {
          active.delete(slot);
          complete();
        },
      };
    },
    fence: (target: MessagingRevocationTarget) => drain((slot) => matches(slot, target)),
    closeSessionResources: (request: SessionCleanupRequest) =>
      drain((slot) => matchesSessionResource(slot, request)),
    stop() {
      stopped = true;
      return drain(() => true);
    },
  };
}
