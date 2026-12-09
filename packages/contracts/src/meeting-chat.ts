import { z } from 'zod';
import { attachmentBytes } from './file-upload.js';
import { commandAckSchema, requestIdSchema } from './common.js';
import { liveContextRequestSchema } from './session-context.js';
import { sessionScopeRefSchema } from './session.js';
import { textMessageSendBodySchema } from './text-messaging.js';
import { sessionParticipantIdSchema } from './session.js';
import { workspaceDocumentIdSchema } from './workspace.js';
import { mainBoardContextSchema } from './main-board.js';

export const meetingChatContextSchema = liveContextRequestSchema.omit({ auth: true }).extend({
  requestId: requestIdSchema,
  expectedPolicyRevision: z.number().int().nonnegative(),
  audienceEpoch: z.number().int().nonnegative(),
  scope: sessionScopeRefSchema,
});

export const meetingChatHistoryInputSchema = meetingChatContextSchema.extend({
  before: workspaceDocumentIdSchema.optional(),
  conversationId: workspaceDocumentIdSchema.optional(),
  limit: z.number().int().min(1).max(30).default(20),
});

export const meetingChatImageMimeSchema = z.enum(['image/jpeg', 'image/png', 'image/webp']);
export const meetingChatImageSchema = z.strictObject({
  fileId: workspaceDocumentIdSchema,
  mimeType: meetingChatImageMimeSchema,
  byteSize: z.number().int().positive().max(attachmentBytes),
});

export const meetingChatMessageSchema = z.strictObject({
  id: workspaceDocumentIdSchema,
  senderId: workspaceDocumentIdSchema,
  text: z.union([textMessageSendBodySchema.shape.text, z.literal('')]),
  image: meetingChatImageSchema.optional(),
  createdAt: z.iso.datetime(),
});

export const meetingChatDestinationSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('EVERYONE') }),
  z.strictObject({ type: z.literal('HOST'), participantId: sessionParticipantIdSchema }),
  z.strictObject({ type: z.literal('HOST_REPLY'), conversationId: workspaceDocumentIdSchema }),
]);

export const meetingBoardCaptureSchema = z.strictObject({
  board: mainBoardContextSchema,
  frameId: z.uuid().nullable(),
});

export const meetingChatSendInputSchema = meetingChatContextSchema
  .extend({
    clientMessageId: textMessageSendBodySchema.shape.clientMessageId,
    text: meetingChatMessageSchema.shape.text,
    imageId: workspaceDocumentIdSchema.optional(),
    boardCapture: meetingBoardCaptureSchema.optional(),
    destination: meetingChatDestinationSchema,
  })
  .refine((value) => Boolean(value.text || value.imageId))
  .refine((value) => !value.boardCapture || Boolean(value.imageId));

export const meetingChatFileContextSchema = meetingChatContextSchema
  .omit({ requestId: true })
  .extend({
    socketId: z.string().min(1).max(128),
    destination: meetingChatDestinationSchema.optional(),
    boardCapture: meetingBoardCaptureSchema.optional(),
  });
export type MeetingChatFileContext = z.infer<typeof meetingChatFileContextSchema>;

export const meetingChatSendAckSchema = commandAckSchema(
  z.strictObject({ message: meetingChatMessageSchema }),
);

export const meetingChatInboxInputSchema = meetingChatContextSchema
  .extend({
    before: workspaceDocumentIdSchema.optional(),
    conversationId: workspaceDocumentIdSchema.optional(),
  })
  .refine(({ before, conversationId }) => !before || !conversationId);

export const meetingChatInboxAckSchema = commandAckSchema(
  z.strictObject({
    conversations: z
      .array(
        z.strictObject({
          id: workspaceDocumentIdSchema,
          partnerId: workspaceDocumentIdSchema,
          partnerName: z.string().max(180),
          canReply: z.boolean(),
        }),
      )
      .max(20),
    nextBefore: workspaceDocumentIdSchema.nullable(),
  }),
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
