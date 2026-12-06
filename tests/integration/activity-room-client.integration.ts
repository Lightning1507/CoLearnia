import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MainJoinError } from '../../apps/server/src/live/session-manager/main-join-registry.js';
import {
  closeDatabase,
  disposeFixtures,
  initializeDatabase,
  setup,
} from '../../apps/server/test/main-auth-media-harness.js';

beforeAll(initializeDatabase);
afterEach(disposeFixtures);
afterAll(closeDatabase);

it('revalidates a queued proof ACK after transient gate admission instead of disconnecting the call', async () => {
  const f = await setup({ productionRuntime: true });
  const socket = await f.connect(f.host, { sessionProjectionVersion: 2 });
  const joined = await f.join(f.host, socket);
  const context = {
    sessionId: joined.ticket.sessionId,
    epoch: joined.ticket.epoch,
    callGeneration: joined.result.callGeneration,
  };
  const eligibility = await socket.timeout(5000).emitWithAck('session.eligibility', {
    ...context,
    requestId: crypto.randomUUID(),
    payload: {},
  });
  const drain = f.holdMainDelivery(socket);
  const authority = vi.spyOn(f.registry, 'withContext');
  const pending = socket.timeout(1500).emitWithAck('media.httpContext.issue', {
    ...context,
    requestId: crypto.randomUUID(),
    expectedPolicyRevision: eligibility.data.result.policyRevision,
    payload: {},
  });
  try {
    await vi.waitFor(() => expect(authority).toHaveBeenCalled());
    await authority.mock.results[0]!.value;
    // Fault injection affects only delivery admission. Issue and the retry use
    // the real registry/authentication/authority/native runtime.
    authority.mockRejectedValueOnce(new MainJoinError('SERVER_BUSY'));
    drain();
    const ack = await pending;
    expect(ack.data.status).toBe('completed');
    expect(socket.connected).toBe(true);
  } finally {
    drain();
    authority.mockRestore();
  }
});
