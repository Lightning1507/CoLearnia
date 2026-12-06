import { z } from 'zod';
import { apiResponseSchema, requestIdSchema } from './common.js';
import {
  accessRevisionSchema,
  membershipIncarnationSchema,
  workspaceDocumentIdSchema,
} from './workspace.js';
import { memberListQuerySchema } from './workspace-members.js';

export const privateAccessQuerySchema = memberListQuerySchema;
export const privateAccessMutationSchema = z.strictObject({
  operationId: requestIdSchema,
  expectedIncarnation: membershipIncarnationSchema,
  expectedMembershipRevision: accessRevisionSchema,
  expectedChannelRevision: accessRevisionSchema,
});
export const privateAccessOperationSchema = z.strictObject({
  operationId: requestIdSchema,
  workspaceId: workspaceDocumentIdSchema,
  channelId: workspaceDocumentIdSchema,
  membershipId: workspaceDocumentIdSchema,
  incarnation: membershipIncarnationSchema,
  action: z.enum(['ADD', 'REMOVE']),
  status: z.enum(['pending', 'completed']),
  permissionRevoked: z.boolean(),
  pendingInvalidated: z.boolean(),
  cleanupPending: z.boolean(),
});
export const privateAccessPageSchema = z.strictObject({
  channelRevision: accessRevisionSchema,
  items: z
    .array(
      z.strictObject({
        membershipId: workspaceDocumentIdSchema,
        userId: workspaceDocumentIdSchema,
        incarnation: membershipIncarnationSchema,
        membershipRevision: accessRevisionSchema,
        displayName: z.string().min(1),
        state: z.enum(['GRANTED', 'REVOKING', 'REVOKED', 'STALE']),
      }),
    )
    .max(50),
  nextCursor: z.string().nullable(),
});
export const privateAccessPageResponseSchema = apiResponseSchema(privateAccessPageSchema);
export const privateAccessOperationResponseSchema = apiResponseSchema(privateAccessOperationSchema);
export type PrivateAccessMutation = z.infer<typeof privateAccessMutationSchema>;
export type PrivateAccessOperation = z.infer<typeof privateAccessOperationSchema>;
export type PrivateAccessPage = z.infer<typeof privateAccessPageSchema>;
