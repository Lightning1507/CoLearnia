import { expect, it } from 'vitest';
import { createDownloadRegistry } from './download-registry.js';

it('cancels the requested runtime scope and leaves other scopes and newer revisions active', async () => {
  const registry = createDownloadRegistry(4, 4);
  const actor = { userId: 'u', authSessionId: 'a', expiresAt: new Date().toISOString() };
  const base = { actor, workspaceId: 'w', channelId: 'c' };
  const runtime = { sessionId: 's', epoch: 'e', scope: { type: 'GROUP', groupId: 'one' } } as const;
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
