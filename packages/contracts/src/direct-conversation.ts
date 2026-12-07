import { z } from 'zod';
import { apiResponseSchema, commandAckSchema, requestIdSchema } from './common.js';
import { textHistoryMessageSchema, textMessageSendBodySchema } from './text-messaging.js';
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

export const directMessageScopeSchema = z.strictObject({
  workspaceId: workspaceDocumentIdSchema,
  conversationId: workspaceDocumentIdSchema,
});
export type DirectMessageScope = z.infer<typeof directMessageScopeSchema>;
const directBodyShape = {
  ...textMessageSendBodySchema.omit({ rootMessageId: true }).shape,
  text: z.union([textMessageSendBodySchema.shape.text, z.literal('')]),
};
const hasDirectContent = (input: { text: string; attachmentIds?: string[] | undefined }) =>
  input.text.length > 0 || Boolean(input.attachmentIds?.length);
export const directMessageSendBodySchema = z.strictObject(directBodyShape).refine(hasDirectContent);
export type DirectMessageSendBody = z.infer<typeof directMessageSendBodySchema>;
export const directMessageSendInputSchema = z.strictObject({
  requestId: requestIdSchema,
  payload: directMessageScopeSchema.extend(directBodyShape).refine(hasDirectContent),
});
export const directMessageSchema = z
  .strictObject({
    ...directMessageScopeSchema.shape,
    id: textHistoryMessageSchema.shape.id,
    senderId: textHistoryMessageSchema.shape.senderId,
    clientMessageId: textHistoryMessageSchema.shape.clientMessageId,
    text: directBodyShape.text,
    attachments: textHistoryMessageSchema.shape.attachments,
    createdAt: textHistoryMessageSchema.shape.createdAt,
    commitSeq: textHistoryMessageSchema.shape.commitSeq,
  })
  .required({ commitSeq: true });
export type DirectMessage = z.infer<typeof directMessageSchema>;
const directSendResult = z.strictObject({
  outcome: z.enum(['created', 'existing']),
  message: directMessageSchema,
});
export const directMessageSendResponseSchema = apiResponseSchema(directSendResult);
export const directMessageSendAckSchema = commandAckSchema(directSendResult);

const directPageLimit = directConversationListQuerySchema.shape.limit;
const sequence = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/)
  .transform(Number)
  .pipe(z.number().nonnegative().int());
export const directHistoryQuerySchema = z.union([
  z.strictObject({
    mode: z.literal('history').default('history'),
    before: workspaceDocumentIdSchema.optional(),
    limit: directPageLimit,
  }),
  z.strictObject({
    mode: z.literal('catch-up'),
    after: sequence,
    through: sequence.optional(),
    limit: directPageLimit,
  }),
]);
export type DirectHistoryQuery = z.output<typeof directHistoryQuerySchema>;
export const directHistoryResponseSchema = apiResponseSchema(
  z.discriminatedUnion('mode', [
    z.strictObject({
      mode: z.literal('history'),
      messages: z.array(directMessageSchema),
      nextBefore: workspaceDocumentIdSchema.nullable(),
    }),
    z.strictObject({
      mode: z.literal('catch-up'),
      messages: z.array(directMessageSchema),
      through: z.number().int().nonnegative(),
      nextAfter: z.number().int().nonnegative().nullable(),
    }),
  ]),
);
export const directSubscribeInputSchema = z.strictObject({
  requestId: requestIdSchema,
  payload: directMessageScopeSchema,
});
export const directSubscribeAckSchema = commandAckSchema(
  directMessageScopeSchema.extend({
    subscriptionId: z.uuid(),
    through: z.number().int().nonnegative(),
  }),
);
export const directUnsubscribeInputSchema = z.strictObject({
  requestId: requestIdSchema,
  payload: z.strictObject({ subscriptionId: z.uuid() }),
});
export const directUnsubscribeAckSchema = commandAckSchema(z.null());
export const directMessageCreatedEventSchema = z.strictObject({
  subscriptionId: z.uuid(),
  message: directMessageSchema,
});
export const directInvalidatedEventSchema = z.strictObject({
  subscriptionId: z.uuid(),
  reason: z.enum(['ACCESS_REVOKED', 'RESYNC_REQUIRED']),
});
