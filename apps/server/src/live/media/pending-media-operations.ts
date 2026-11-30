import { sameSessionScope } from '@colearnia/contracts';
import type { LiveContext, SessionCleanupRequest } from '@colearnia/contracts';

export function matchesMediaCleanup(context: LiveContext, request: SessionCleanupRequest): boolean {
  if (context.sessionId !== request.sessionId || context.epoch !== request.epoch) return false;
  const { target } = request;
  // Generic media is allowed for MAIN members too. Role-specific consumers
  // must handle HOST_ROLE themselves; do not close an independent MAIN share.
  if (target.type === 'HOST_ROLE') return false;
  if (target.type === 'SCOPE') return sameSessionScope(context.scope, target.scope);
  if (
    context.participantId !== target.participantId ||
    !('callGeneration' in request) ||
    context.callGeneration !== request.callGeneration
  )
    return false;
  return (
    target.type === 'PARTICIPANT' ||
    (context.audienceEpoch === target.audienceEpoch &&
      sameSessionScope(context.scope, target.scope))
  );
}

// Track and invalidate under the authority gate. Settling native work removes its own entry.
export function createPendingMediaOperations() {
  const operations = new Set<{ bindings: readonly LiveContext[]; cancel(): void }>();

  return {
    track(bindings: readonly LiveContext[], cancel: () => void) {
      const operation = { bindings, cancel };
      operations.add(operation);
      return () => {
        operations.delete(operation);
      };
    },
    invalidate(request: SessionCleanupRequest) {
      let cleanupPending = false;
      for (const operation of operations) {
        if (!operation.bindings.some((binding) => matchesMediaCleanup(binding, request))) continue;
        operation.cancel();
        if (operations.has(operation)) cleanupPending = true;
      }
      return cleanupPending;
    },
    invalidateHostRole(request: SessionCleanupRequest) {
      if (request.target.type !== 'HOST_ROLE' || !('callGeneration' in request)) return false;
      const target = request.target;
      let pending = false;
      for (const operation of operations) {
        if ((operation.bindings[0]?.policyRevision ?? Infinity) > target.policyRevision) continue;
        if (
          !operation.bindings.some(
            (context) =>
              context.sessionId === request.sessionId &&
              context.epoch === request.epoch &&
              context.participantId === target.participantId &&
              context.callGeneration === request.callGeneration &&
              context.policyRevision <= target.policyRevision,
          )
        )
          continue;
        operation.cancel();
        if (operations.has(operation)) pending = true;
      }
      return pending;
    },
  };
}
