import { z } from 'zod';
import { apiResponseSchema } from './common.js';
import { workspaceDocumentIdSchema } from './workspace.js';

const directConversationSchema = z.strictObject({
  id: workspaceDocumentIdSchema,
  workspaceId: workspaceDocumentIdSchema,
  recipientId: workspaceDocumentIdSchema,
});

export const directConversationOpenInputSchema = z.strictObject({
  recipientId: workspaceDocumentIdSchema,
});
export const directConversationOpenResponseSchema = apiResponseSchema(directConversationSchema);
export const directConversationListQuerySchema = z.strictObject({
  before: workspaceDocumentIdSchema.optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$/)
    .transform(Number)
    .pipe(z.number().int().max(50))
    .default(20),
});
export const directConversationListResponseSchema = apiResponseSchema(
  z.strictObject({
    conversations: z.array(directConversationSchema).max(50),
    nextBefore: workspaceDocumentIdSchema.nullable(),
  }),
);

export type DirectConversationListQuery = z.output<typeof directConversationListQuerySchema>;
