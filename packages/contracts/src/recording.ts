import { z } from 'zod';
import { requestIdSchema, commandAckSchema } from './common.js';
import { sessionIdSchema, sessionEpochSchema } from './session.js';

// Public control/status only. Scratch locators, native media and storage receipts stay server-side.
export const recordingCommandSchema = z
  .strictObject({
    requestId: requestIdSchema,
    sessionId: sessionIdSchema,
    epoch: sessionEpochSchema,
    callGeneration: z.number().int().positive(),
    expectedPolicyRevision: z.number().int().nonnegative(),
    action: z.enum(['START', 'STOP', 'CANCEL', 'STATUS', 'RESOLVE_START']),
    startRequestId: requestIdSchema.optional(),
    recordingId: z
      .string()
      .regex(/^[a-f0-9]{24}$/u)
      .optional(),
    attemptId: z.uuid().optional(),
    generation: z.number().int().positive().optional(),
  })
  .superRefine((value, context) => {
    if (value.action === 'RESOLVE_START' && !value.startRequestId)
      context.addIssue({ code: 'custom', message: 'Original Start request required' });
    if (
      (value.action === 'STOP' || value.action === 'CANCEL') &&
      (!value.recordingId || !value.attemptId || !value.generation)
    ) {
      context.addIssue({ code: 'custom', message: 'Recording identity required' });
    }
  });
export const recordingStatusSchema = z.strictObject({
  recordingId: z.string().regex(/^[a-f0-9]{24}$/u),
  attemptId: z.uuid(),
  generation: z.number().int().positive(),
  revision: z.number().int().nonnegative(),
  state: z.enum(['STARTING', 'RECORDING', 'STOPPING', 'PROCESSING', 'READY', 'FAILED']),
  captureStartedAt: z.iso.datetime().nullable(),
  captureDeadlineAt: z.iso.datetime().nullable(),
  inputStoppedAt: z.iso.datetime().nullable(),
  cleanupPending: z.boolean(),
});
export type RecordingCommand = z.infer<typeof recordingCommandSchema>;
export type RecordingStatus = z.infer<typeof recordingStatusSchema>;
export const recordingStartPendingSchema = z.strictObject({
  state: z.literal('START_UNCERTAIN'),
  sessionId: sessionIdSchema,
  epoch: sessionEpochSchema,
  startRequestId: requestIdSchema,
  cleanupPending: z.literal(true),
});
export type RecordingStartPending = z.infer<typeof recordingStartPendingSchema>;
export const recordingStartResolutionSchema = z
  .strictObject({
    state: z.literal('START_RESOLVED'),
    sessionId: sessionIdSchema,
    epoch: sessionEpochSchema,
    startRequestId: requestIdSchema,
    outcome: z.enum(['FOUND', 'FENCED', 'PENDING']),
    recording: recordingStatusSchema.nullable(),
  })
  .refine((value) => (value.outcome === 'FOUND') === (value.recording !== null));
export type RecordingStartResolution = z.infer<typeof recordingStartResolutionSchema>;
export const recordingCommandAckSchema = commandAckSchema(
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      serverTime: z.iso.datetime().optional(),
      result: z.union([recordingStatusSchema, recordingStartResolutionSchema]).nullable(),
    }),
    z.strictObject({
      status: z.literal('pending'),
      serverTime: z.iso.datetime().optional(),
      result: recordingStartPendingSchema,
    }),
  ]),
);
