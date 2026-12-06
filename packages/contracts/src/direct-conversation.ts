import { z } from 'zod';
import { apiResponseSchema } from './common.js';
import { workspaceDocumentIdSchema } from './workspace.js';

export const directConversationOpenInputSchema = z.strictObject({
  recipientId: workspaceDocumentIdSchema,
});
export const directConversationOpenResponseSchema = apiResponseSchema(
  z.strictObject({
    id: workspaceDocumentIdSchema,
    workspaceId: workspaceDocumentIdSchema,
    recipientId: workspaceDocumentIdSchema,
  }),
);
