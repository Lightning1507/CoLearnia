import { z } from 'zod';
import { commandAckSchema, requestIdSchema } from './common.js';
import { liveContextRequestSchema } from './session-context.js';
import { sessionScopeRefSchema } from './session.js';
import { workspaceDocumentIdSchema } from './workspace.js';

export const meetingChatHistoryInputSchema = liveContextRequestSchema.omit({ auth: true }).extend({
  requestId: requestIdSchema,
  expectedPolicyRevision: z.number().int().nonnegative(),
  audienceEpoch: z.number().int().nonnegative(),
  scope: sessionScopeRefSchema,
  before: workspaceDocumentIdSchema.optional(),
  limit: z.number().int().min(1).max(30).default(20),
});

export const meetingChatHistoryAckSchema = commandAckSchema(
  z.strictObject({
    messages: z.array(
      z.strictObject({
        id: workspaceDocumentIdSchema,
        senderId: workspaceDocumentIdSchema,
        text: z.string().max(4000),
        createdAt: z.iso.datetime(),
      }),
    ),
    nextBefore: workspaceDocumentIdSchema.nullable(),
  }),
);

export type MeetingChatHistoryInput = z.infer<typeof meetingChatHistoryInputSchema>;
