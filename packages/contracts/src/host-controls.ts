import { z } from 'zod';
import { commandAckSchema } from './common.js';
import {
  sessionCommandEnvelopeSchema,
  sessionGroupIdSchema,
  sessionParticipantIdSchema,
  sessionScopeRefSchema,
} from './session.js';

export const hostHelpEnterInputSchema = sessionCommandEnvelopeSchema({
  groupId: sessionGroupIdSchema,
});
export const hostHelpLeaveInputSchema = sessionCommandEnvelopeSchema({});
export const announcementStartInputSchema = sessionCommandEnvelopeSchema({});
export const announcementStopInputSchema = sessionCommandEnvelopeSchema({
  announcementId: z.uuid(),
});
export const announcementSchema = z.strictObject({
  announcementId: z.uuid(),
  participantId: sessionParticipantIdSchema,
  callGeneration: z.number().int().positive(),
  deadline: z.iso.datetime(),
});
export const hostControlsAckSchema = commandAckSchema(
  z
    .strictObject({
      status: z.enum(['pending', 'completed']),
      result: z.strictObject({
        policyRevision: z.number().int().nonnegative(),
        callGeneration: z.number().int().positive(),
        audienceEpoch: z.number().int().nonnegative(),
        scope: sessionScopeRefSchema.nullable(),
        cleanupPending: z.boolean(),
        microphone: z.enum(['preserve', 'pause']),
        announcement: announcementSchema.nullable(),
      }),
    })
    .refine(
      (value) =>
        value.status !== 'pending' || (value.result.scope === null && value.result.cleanupPending),
      {
        message: 'Pending help does not grant a destination scope',
      },
    ),
);
export const hostHelpNoticeSchema = z.strictObject({
  sessionId: z.string().regex(/^[a-f\d]{24}$/i),
  epoch: z.uuid(),
  groupId: sessionGroupIdSchema,
  participantId: sessionParticipantIdSchema,
  action: z.enum(['enter', 'leave']),
  policyRevision: z.number().int().nonnegative(),
});
export type HostControlsAck = z.infer<typeof hostControlsAckSchema>;
export type HostHelpNotice = z.infer<typeof hostHelpNoticeSchema>;
export type Announcement = z.infer<typeof announcementSchema>;
