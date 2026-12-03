import { z } from 'zod';
import { apiResponseSchema, requestIdSchema } from './common.js';
import { accessRevisionSchema, workspaceDocumentIdSchema } from './workspace.js';

// Canonical base64url for 32 bytes: the final character has two zero pad bits.
export const invitationTokenSchema = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/);
export const invitationCreateSchema = z.strictObject({ operationId: requestIdSchema });
export const invitationMutationSchema = invitationCreateSchema.extend({
  expectedRevision: accessRevisionSchema,
});
export const invitationActionSchema = z.enum(['CREATE', 'DISABLE', 'ROTATE']);
export const invitationStateSchema = z.discriminatedUnion('status', [
  z.strictObject({
    workspaceId: workspaceDocumentIdSchema,
    status: z.literal('absent'),
    revision: z.null(),
    token: z.null(),
  }),
  z.strictObject({
    workspaceId: workspaceDocumentIdSchema,
    status: z.literal('disabled'),
    revision: accessRevisionSchema,
    token: z.null(),
  }),
  z.strictObject({
    workspaceId: workspaceDocumentIdSchema,
    status: z.literal('enabled'),
    revision: accessRevisionSchema,
    token: invitationTokenSchema,
  }),
]);
export const invitationOperationSchema = z.strictObject({
  operationId: requestIdSchema,
  status: z.enum(['confirmed', 'unknown']),
  current: invitationStateSchema,
});
// Consumer SCRUM-101: POST body, never a token in an API URL.
export const invitationPreviewInputSchema = z.strictObject({ token: invitationTokenSchema });
export const invitationStateResponseSchema = apiResponseSchema(invitationStateSchema);
export const invitationOperationResponseSchema = apiResponseSchema(invitationOperationSchema);
export type InvitationState = z.infer<typeof invitationStateSchema>;
export type InvitationOperation = z.infer<typeof invitationOperationSchema>;
export type InvitationAction = z.infer<typeof invitationActionSchema>;
export type InvitationMutation = z.infer<typeof invitationMutationSchema>;

// SCRUM-101: actor-bound preview stamps are checked again at commit.
export const invitationMembershipStampSchema = z.strictObject({
  membershipId: workspaceDocumentIdSchema,
  incarnation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  revision: accessRevisionSchema,
});
export const invitationPreviewSchema = z.strictObject({
  workspaceId: workspaceDocumentIdSchema,
  workspaceName: z.string().min(1),
  invitationRevision: accessRevisionSchema,
  membership: invitationMembershipStampSchema
    .extend({ status: z.enum(['ACTIVE', 'REMOVED']) })
    .nullable(),
});
export const invitationAcceptSchema = invitationPreviewInputSchema.extend({
  operationId: requestIdSchema,
  workspaceId: workspaceDocumentIdSchema,
  expectedInvitationRevision: accessRevisionSchema,
  expectedActor: z.strictObject({ userId: workspaceDocumentIdSchema, expiresAt: z.iso.datetime() }),
  expectedMembership: invitationMembershipStampSchema.nullable(),
});
export const invitationAcceptStatusInputSchema = z.strictObject({
  operationId: requestIdSchema,
  workspaceId: workspaceDocumentIdSchema,
});
export const invitationAcceptResultSchema = z.strictObject({
  operationId: requestIdSchema,
  workspaceId: workspaceDocumentIdSchema,
  status: z.enum(['confirmed', 'unknown']),
  active: z.boolean(),
});
export const invitationPreviewResponseSchema = apiResponseSchema(invitationPreviewSchema);
export const invitationAcceptResponseSchema = apiResponseSchema(invitationAcceptResultSchema);
export type InvitationPreview = z.infer<typeof invitationPreviewSchema>;
export type InvitationAccept = z.infer<typeof invitationAcceptSchema>;
export type InvitationAcceptResult = z.infer<typeof invitationAcceptResultSchema>;
