import { z } from 'zod';
import { commandAckSchema } from './common.js';
import {
  sessionCommandEnvelopeSchema,
  sessionRoundIdSchema,
  sessionGroupIdSchema,
} from './session.js';

export const activityStartInputSchema = sessionCommandEnvelopeSchema({
  draftId: z.uuid(),
  draftRevision: z.number().int().positive(),
});
export const activityCancelInputSchema = sessionCommandEnvelopeSchema({
  roundId: sessionRoundIdSchema,
});
export const activityMembershipInputSchema = sessionCommandEnvelopeSchema({
  roundId: sessionRoundIdSchema,
  groupId: sessionGroupIdSchema,
});
export const activityRoundSchema = z.strictObject({
  roundId: sessionRoundIdSchema,
  deadline: z.iso.datetime(),
});
export const activityLifecycleAckSchema = commandAckSchema(
  z.strictObject({
    status: z.enum(['pending', 'completed']),
    result: z.strictObject({
      round: activityRoundSchema,
      serverTime: z.iso.datetime(),
      outcome: z.enum(['STARTING', 'STARTED', 'CANCELLING', 'CANCELLED', 'JOINED', 'LEFT']),
      policyRevision: z.number().int().nonnegative(),
      cleanupPending: z.boolean(),
    }),
  }),
);
export type ActivityLifecycleAck = z.infer<typeof activityLifecycleAckSchema>;
