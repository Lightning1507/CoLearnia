import { describe, expect, it } from 'vitest';
import {
  memberListQuerySchema,
  memberMutationSchema,
  memberRoleMutationSchema,
  memberOperationSchema,
} from './workspace-members.js';
const input = {
  operationId: '00000000-0000-4000-8000-000000000001',
  expectedMembershipId: '000000000000000000000001',
  expectedIncarnation: 1,
  expectedRevision: 0,
};
describe('workspace membership contracts', () => {
  it('rejects client actor, OWNER assignment, unbounded pages and missing incarnation', () => {
    expect(memberRoleMutationSchema.safeParse({ ...input, role: 'OWNER' }).success).toBe(false);
    expect(
      memberMutationSchema.safeParse({ ...input, actorId: '000000000000000000000002' }).success,
    ).toBe(false);
    expect(
      memberMutationSchema.safeParse({ ...input, expectedIncarnation: undefined }).success,
    ).toBe(false);
    for (const limit of [0, 51, -1, 'all'])
      expect(memberListQuerySchema.safeParse({ limit }).success).toBe(false);
    expect(memberListQuerySchema.parse({}).limit).toBe(20);
    expect(memberRoleMutationSchema.parse({ ...input, role: 'ADMIN' }).role).toBe('ADMIN');
  });
  it('keeps completed and cleanupPending separate', () => {
    expect(
      memberOperationSchema.parse({
        operationId: input.operationId,
        workspaceId: input.expectedMembershipId,
        userId: input.expectedMembershipId,
        membershipId: input.expectedMembershipId,
        incarnation: 1,
        action: 'REMOVE',
        status: 'completed',
        permissionRevoked: true,
        pendingInvalidated: true,
        cleanupPending: true,
      }).status,
    ).toBe('completed');
  });
});
