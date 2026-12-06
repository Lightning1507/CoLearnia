import { expect, it } from 'vitest';
import {
  privateAccessMutationSchema,
  privateAccessOperationSchema,
} from './private-channel-access.js';
const id = '000000000000000000000001';
it('PRIVATE mutation rejects client authority and unsafe stamps', () => {
  const input = {
    operationId: '00000000-0000-4000-8000-000000000001',
    expectedIncarnation: 1,
    expectedMembershipRevision: 0,
    expectedChannelRevision: 0,
  };
  expect(privateAccessMutationSchema.parse(input)).toEqual(input);
  for (const extra of [
    { userId: id },
    { role: 'OWNER' },
    { expectedIncarnation: 0 },
    { expectedChannelRevision: -1 },
    { expectedMembershipRevision: 0.5 },
  ])
    expect(privateAccessMutationSchema.safeParse({ ...input, ...extra }).success).toBe(false);
});
it('completed revocation may still have residual cleanup', () => {
  expect(
    privateAccessOperationSchema.parse({
      operationId: '00000000-0000-4000-8000-000000000001',
      workspaceId: id,
      channelId: id,
      membershipId: id,
      incarnation: 1,
      action: 'REMOVE',
      status: 'completed',
      permissionRevoked: true,
      pendingInvalidated: true,
      cleanupPending: true,
    }).status,
  ).toBe('completed');
});
