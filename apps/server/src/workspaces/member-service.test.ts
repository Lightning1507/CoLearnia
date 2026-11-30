import { expect, it } from 'vitest';
import { createMemberCursor, memberFingerprint } from './member-service.js';
it('authenticates member cursor by actor, Workspace and incarnation and separates it from channel cursors', () => {
  const codec = createMemberCursor('test-secret');
  const after = '000000000000000000000001';
  const token = codec.encode('workspace:actor:membership:1', after);
  expect(codec.decode(token, 'workspace:actor:membership:1')).toBe(after);
  for (const scope of [
    'workspace:actor:membership:2',
    'other:actor:membership:1',
    'workspace:other:membership:1',
  ])
    expect(() => codec.decode(token, scope)).toThrow();
  for (const changed of [token + 'x', token + '.x', '', 'not-a-cursor'])
    expect(() => codec.decode(changed, 'workspace:actor:membership:1')).toThrow();
});
it('mutation fingerprint binds target, incarnation, revision and requested role', () => {
  const input = {
    operationId: '00000000-0000-4000-8000-000000000001',
    expectedMembershipId: '000000000000000000000001',
    expectedIncarnation: 1,
    expectedRevision: 0,
  };
  const original = memberFingerprint('a', 'b', input, 'ADMIN');
  for (const digest of [
    memberFingerprint('a', 'c', input, 'ADMIN'),
    memberFingerprint('a', 'b', { ...input, expectedIncarnation: 2 }, 'ADMIN'),
    memberFingerprint('a', 'b', { ...input, expectedRevision: 1 }, 'ADMIN'),
    memberFingerprint('a', 'b', input, 'MEMBER'),
    memberFingerprint('a', 'b', input),
  ])
    expect(digest).not.toBe(original);
});
