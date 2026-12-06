import { randomUUID } from 'node:crypto';
import type { SessionCleanupRequest } from '@colearnia/contracts';
import { expect, it } from 'vitest';
import { createDownloadRegistry } from './download-registry.js';

it('cancels the requested runtime scope and leaves other scopes and newer revisions active', async () => {
  const registry = createDownloadRegistry(4, 4);
  const actor = { userId: 'u', authSessionId: 'a', expiresAt: new Date().toISOString() };
  const base = { actor, workspaceId: 'w', channelId: 'c' };
  const runtime = {
    sessionId: 's',
    epoch: 'e',
    scope: { type: 'GROUP', groupId: 'one' },
    participantId: 'p',
    callGeneration: 1,
    audienceEpoch: 1,
  } as const;
  const first = registry.register({ ...base, runtime: { ...runtime, policyRevision: 1 } });
  const other = registry.register({
    ...base,
    runtime: { ...runtime, scope: { type: 'GROUP', groupId: 'two' }, policyRevision: 1 },
  });
  const target = { kind: 'RUNTIME', ...runtime, userId: null, throughPolicyRevision: 1 } as const;
  const drain = registry.fence(target);
  expect(first.signal.aborted).toBe(true);
  expect(other.signal.aborted).toBe(false);
  const newer = registry.register({ ...base, runtime: { ...runtime, policyRevision: 2 } });
  first.release();
  await drain;
  await registry.fence(target);
  expect(newer.signal.aborted).toBe(false);
  other.release();
  newer.release();
  await registry.stop();
});

it('drains only the captured audience, including when a participant enters the same group again', async () => {
  const registry = createDownloadRegistry(8, 8);
  const actor = { userId: 'u', authSessionId: 'a', expiresAt: new Date().toISOString() };
  const base = { actor, workspaceId: 'w', channelId: 'c' };
  const runtime = {
    sessionId: 's',
    epoch: randomUUID(),
    scope: { type: 'GROUP', groupId: randomUUID() },
    participantId: 'p',
    callGeneration: 1,
    audienceEpoch: 2,
    policyRevision: 3,
  } as const;
  const first = registry.register({ ...base, runtime });
  const other = registry.register({ ...base, runtime: { ...runtime, participantId: 'other' } });
  const text = registry.register(base);
  const request: SessionCleanupRequest = {
    operationId: randomUUID(),
    transitionToken: randomUUID(),
    sessionId: runtime.sessionId,
    epoch: runtime.epoch,
    reason: 'SCOPE_CHANGED',
    callGeneration: runtime.callGeneration,
    target: {
      type: 'PARTICIPANT_SCOPE',
      participantId: runtime.participantId,
      audienceEpoch: runtime.audienceEpoch,
      scope: runtime.scope,
    },
  };
  const drain = registry.closeSessionResources(request);
  const current = registry.register({
    ...base,
    runtime: { ...runtime, audienceEpoch: runtime.audienceEpoch + 1 },
  });
  expect(first.signal.aborted).toBe(true);
  expect([other, text, current].map(({ signal }) => signal.aborted)).toEqual([false, false, false]);
  first.release();
  await drain;
  await registry.closeSessionResources(request);
  expect(current.signal.aborted).toBe(false);

  const closedScope = registry.closeSessionResources({
    operationId: randomUUID(),
    transitionToken: randomUUID(),
    sessionId: runtime.sessionId,
    epoch: runtime.epoch,
    reason: 'SCOPE_CLOSED',
    target: { type: 'SCOPE', scope: runtime.scope },
  });
  expect([other, text, current].map(({ signal }) => signal.aborted)).toEqual([true, false, true]);
  for (const resource of [other, text, current]) resource.release();
  await closedScope;
});

it('removes only host-authorized reads at or below the role cutoff', async () => {
  const registry = createDownloadRegistry(4, 4);
  const actor = { userId: 'u', authSessionId: 'a', expiresAt: new Date().toISOString() };
  const base = { actor, workspaceId: 'w', channelId: 'c' };
  const runtime = {
    sessionId: 's',
    epoch: randomUUID(),
    scope: { type: 'MAIN' },
    participantId: 'p',
    callGeneration: 1,
    audienceEpoch: 1,
    policyRevision: 2,
  } as const;
  const host = registry.register({ ...base, runtime: { ...runtime, requiresHostRole: true } });
  const member = registry.register({ ...base, runtime });
  const restoredHost = registry.register({
    ...base,
    runtime: { ...runtime, requiresHostRole: true, policyRevision: 3 },
  });
  const done = registry.closeSessionResources({
    operationId: randomUUID(),
    transitionToken: randomUUID(),
    sessionId: runtime.sessionId,
    epoch: runtime.epoch,
    reason: 'HOST_CHANGED',
    callGeneration: runtime.callGeneration,
    target: { type: 'HOST_ROLE', participantId: runtime.participantId, policyRevision: 2 },
  });
  expect([host, member, restoredHost].map(({ signal }) => signal.aborted)).toEqual([
    true,
    false,
    false,
  ]);
  for (const resource of [host, member, restoredHost]) resource.release();
  await done;
});
