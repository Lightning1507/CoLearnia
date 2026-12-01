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
