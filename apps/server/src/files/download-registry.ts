import { isDeepStrictEqual } from 'node:util';
import type { AuthenticatedContext } from '@colearnia/contracts';
import type { MessagingRevocationTarget } from '../messaging/ports.js';
import { UploadError } from './upload-error.js';

type Runtime = Extract<MessagingRevocationTarget, { kind: 'RUNTIME' }>;
type Scope = {
  actor: AuthenticatedContext;
  workspaceId: string;
  channelId: string;
  runtime?: Pick<Runtime, 'sessionId' | 'epoch' | 'scope'> & { policyRevision: number };
};

function matches(
  { actor, workspaceId, channelId, runtime }: Scope,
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
        (target.userId === null || actor.userId === target.userId)
      );
    case 'RUNTIME':
      return (
        runtime !== undefined &&
        runtime.sessionId === target.sessionId &&
        runtime.epoch === target.epoch &&
        isDeepStrictEqual(runtime.scope, target.scope) &&
        runtime.policyRevision <= target.throughPolicyRevision &&
        (target.userId === null || actor.userId === target.userId)
      );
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
      const slot = { ...scope, controller, done };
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
    stop() {
      stopped = true;
      return drain(() => true);
    },
  };
}
