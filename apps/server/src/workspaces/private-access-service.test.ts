import { expect, it } from 'vitest';
import { privateAccessFingerprint } from './private-access-service.js';
it('PRIVATE operation fingerprints bind channel, target, action and all CAS stamps', () => {
  const input = {
    operationId: '00000000-0000-4000-8000-000000000001',
    expectedIncarnation: 1,
    expectedMembershipRevision: 0,
    expectedChannelRevision: 0,
  };
  const base = privateAccessFingerprint('a', 'b', 'c', 'ADD', input);
  for (const changed of [
    privateAccessFingerprint('x', 'b', 'c', 'ADD', input),
    privateAccessFingerprint('a', 'x', 'c', 'ADD', input),
    privateAccessFingerprint('a', 'b', 'x', 'ADD', input),
    privateAccessFingerprint('a', 'b', 'c', 'REMOVE', input),
    ...['expectedIncarnation', 'expectedMembershipRevision', 'expectedChannelRevision'].map((key) =>
      privateAccessFingerprint('a', 'b', 'c', 'ADD', { ...input, [key]: 2 }),
    ),
  ])
    expect(changed).not.toBe(base);
});

it('cleanup identity is domain-separated from client operation IDs', async () => {
  const { privateAccessRevocationId } = await import('./private-access-service.js');
  const { requestIdSchema } = await import('@colearnia/contracts');
  const id = '00000000-0000-4000-8000-000000000001';
  const value = privateAccessRevocationId(id);
  expect(requestIdSchema.safeParse(value).success).toBe(true);
  expect(value).not.toBe(id);
  expect(privateAccessRevocationId(id.toUpperCase())).toBe(value);
});
