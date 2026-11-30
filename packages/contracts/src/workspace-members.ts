import { z } from 'zod';
import { apiResponseSchema, requestIdSchema } from './common.js';
import {
  accessRevisionSchema,
  membershipIncarnationSchema,
  workspaceDocumentIdSchema,
  workspaceRoleSchema,
} from './workspace.js';

export const memberListQuerySchema = z.strictObject({
  after: z.string().min(1).max(2048).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export const memberSummarySchema = z.strictObject({
  userId: workspaceDocumentIdSchema,
  membershipId: workspaceDocumentIdSchema,
  incarnation: membershipIncarnationSchema,
  revision: accessRevisionSchema,
  displayName: z.string().min(1),
  role: workspaceRoleSchema,
  canChangeRole: z.boolean(),
  canRemove: z.boolean(),
});
export const memberPageSchema = z.strictObject({
  items: z.array(memberSummarySchema).max(50),
  nextCursor: z.string().nullable(),
});
export const memberMutationSchema = z.strictObject({
  operationId: requestIdSchema,
  expectedMembershipId: workspaceDocumentIdSchema,
  expectedIncarnation: membershipIncarnationSchema,
  expectedRevision: accessRevisionSchema,
});
export const memberRoleMutationSchema = memberMutationSchema.extend({
  role: z.enum(['ADMIN', 'MEMBER']),
});
export const memberOperationSchema = z.strictObject({
  operationId: requestIdSchema,
  workspaceId: workspaceDocumentIdSchema,
  userId: workspaceDocumentIdSchema,
  membershipId: workspaceDocumentIdSchema,
  incarnation: membershipIncarnationSchema,
  action: z.enum(['ROLE', 'REMOVE']),
  status: z.enum(['pending', 'completed']),
  permissionRevoked: z.boolean(),
  pendingInvalidated: z.boolean(),
  cleanupPending: z.boolean(),
});
export const memberPageResponseSchema = apiResponseSchema(memberPageSchema);
export const memberOperationResponseSchema = apiResponseSchema(memberOperationSchema);
export type MemberSummary = z.infer<typeof memberSummarySchema>;
export type MemberMutation = z.infer<typeof memberMutationSchema>;
export type MemberRoleMutation = z.infer<typeof memberRoleMutationSchema>;
export type MemberOperation = z.infer<typeof memberOperationSchema>;
