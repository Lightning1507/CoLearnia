import { z } from 'zod';
import { commandAckSchema, requestIdSchema } from './common.js';
import { liveContextRequestSchema } from './session-context.js';
import { sessionScopeRefSchema } from './session.js';
import { textMessageSendBodySchema } from './text-messaging.js';
import { sessionParticipantIdSchema } from './session.js';
import { workspaceDocumentIdSchema } from './workspace.js';

const meetingChatContextSchema = liveContextRequestSchema.omit({ auth: true }).extend({
  requestId: requestIdSchema,
  expectedPolicyRevision: z.number().int().nonnegative(),
  audienceEpoch: z.number().int().nonnegative(),
  scope: sessionScopeRefSchema,
});

export const meetingChatHistoryInputSchema = meetingChatContextSchema.extend({
  before: workspaceDocumentIdSchema.optional(),
  limit: z.number().int().min(1).max(30).default(20),
});

export const meetingChatMessageSchema = z.strictObject({
  id: workspaceDocumentIdSchema,
  senderId: workspaceDocumentIdSchema,
  text: textMessageSendBodySchema.shape.text,
  createdAt: z.iso.datetime(),
});

export const meetingChatDestinationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('EVERYONE') }),
  z.strictObject({ type: z.literal('HOST'), participantId: sessionParticipantIdSchema }),
]);

export const meetingChatSendInputSchema = meetingChatContextSchema.extend({
  ...textMessageSendBodySchema.pick({ clientMessageId: true, text: true }).shape,
  destination: meetingChatDestinationSchema,
});

export const meetingChatSendAckSchema = commandAckSchema(
  z.strictObject({ message: meetingChatMessageSchema }),
);

export type MeetingChatSendInput = z.infer<typeof meetingChatSendInputSchema>;
export type MeetingChatMessage = z.infer<typeof meetingChatMessageSchema>;

export const meetingChatHistoryAckSchema = commandAckSchema(
  z.strictObject({
    messages: z.array(meetingChatMessageSchema),
    nextBefore: workspaceDocumentIdSchema.nullable(),
  }),
);

export type MeetingChatHistoryInput = z.infer<typeof meetingChatHistoryInputSchema>;
