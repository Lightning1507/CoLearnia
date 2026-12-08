import { z } from 'zod';
import { boardFrameContextSchema } from './board.js';
import { boardIntentSchema } from './board-intent.js';
import { sessionCommandEnvelopeSchema } from './session.js';
import { workspaceDocumentIdSchema } from './workspace.js';

// source-s2-m5-04. Explicit rollout limits; fixtures are not production defaults.
export const boardFrameConfigSchema = z.strictObject({
  maxBytes: z
    .number()
    .int()
    .min(1)
    .max(10 * 1024 * 1024),
  maxWidth: z.number().int().min(1).max(8192),
  maxHeight: z.number().int().min(1).max(8192),
  maxPixels: z.number().int().min(1).max(16_000_000),
  workspaceBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  processInFlight: z.number().int().min(1).max(4),
});
export const boardFrozenFrameSchema = z.strictObject({
  fileId: workspaceDocumentIdSchema,
  frameId: z.uuid(),
  intentId: z.uuid(),
  ownerParticipantId: boardIntentSchema.shape.owner.shape.participantId,
  width: z.number().int().positive().max(8192),
  height: z.number().int().positive().max(8192),
  mimeType: z.literal('image/png'),
});
export const boardFrameRequestSchema = sessionCommandEnvelopeSchema({
  board: boardFrameContextSchema,
}).extend({
  socketId: z.string().min(1).max(256),
  audienceEpoch: z.number().int().nonnegative(),
});
export const boardFramePrepareSchema = boardFrameRequestSchema.extend({
  intent: boardIntentSchema,
});
export const boardFrameCommitSchema = boardFrameRequestSchema.extend({
  fileId: workspaceDocumentIdSchema,
  intentId: z.uuid(),
  baseVersion: z.number().int().nonnegative(),
});
export const boardFrameResumeSchema = boardFrameRequestSchema.extend({
  frameId: z.uuid(),
  baseVersion: z.number().int().nonnegative(),
});
export type BoardFrozenFrame = z.infer<typeof boardFrozenFrameSchema>;
export type BoardFrameConfig = z.infer<typeof boardFrameConfigSchema>;
export type BoardFrameRequest = z.infer<typeof boardFrameRequestSchema>;
export type BoardFramePrepare = z.infer<typeof boardFramePrepareSchema>;
export type BoardFrameCommit = z.infer<typeof boardFrameCommitSchema>;
export type BoardFrameResume = z.infer<typeof boardFrameResumeSchema>;
