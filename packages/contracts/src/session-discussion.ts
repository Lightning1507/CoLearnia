import { z } from 'zod';
import { commandAckSchema } from './common.js';
import {
  sessionCommandEnvelopeSchema,
  sessionGroupIdSchema,
  sessionParticipantIdSchema,
  sessionScopeRefSchema,
} from './session.js';

const policyRevisionSchema = z.number().int().nonnegative();
// Count Unicode code points so supplementary characters do not consume two slots.
const trimmedTextSchema = (maxLength: number) =>
  z
    .string()
    .trim()
    .refine((value) => {
      const length = Array.from(value).length;
      return length >= 1 && length <= maxLength;
    }, `Must contain between 1 and ${maxLength} characters`);

export const discussionCreateInputSchema = sessionCommandEnvelopeSchema({
  name: trimmedTextSchema(80),
  purpose: trimmedTextSchema(500),
  rosterParticipantIds: z
    .array(sessionParticipantIdSchema)
    .min(1)
    .refine(
      (ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length,
      'Roster participant IDs must be unique',
    ),
});

// Shared by join, leave and close; actor and authorization come from the server.
export const discussionGroupInputSchema = sessionCommandEnvelopeSchema({
  groupId: sessionGroupIdSchema,
});
export const discussionCloseAllInputSchema = sessionCommandEnvelopeSchema({});

export const discussionCommandAckSchema = commandAckSchema(
  z.strictObject({
    status: z.enum(['completed', 'pending']),
    result: z.strictObject({
      groupId: sessionGroupIdSchema.nullable(),
      policyRevision: policyRevisionSchema,
      cleanupPending: z.boolean(),
    }),
  }),
);

// A read still targets a specific live connection, without a mutation revision fence.
export const sessionEligibilityInputSchema = sessionCommandEnvelopeSchema({}).omit({
  expectedPolicyRevision: true,
});
export const sessionEligibilityAckSchema = commandAckSchema(
  z.strictObject({
    status: z.literal('completed'),
    result: z.strictObject({
      policyRevision: policyRevisionSchema,
      participants: z.array(
        z.strictObject({
          participantId: sessionParticipantIdSchema,
          displayName: z.string().min(1),
          role: z.enum(['HOST', 'MEMBER']),
          scope: sessionScopeRefSchema,
          connected: z.boolean(),
        }),
      ),
    }),
  }),
);

export type DiscussionCreateInput = z.infer<typeof discussionCreateInputSchema>;
export type DiscussionGroupInput = z.infer<typeof discussionGroupInputSchema>;
export type DiscussionCloseAllInput = z.infer<typeof discussionCloseAllInputSchema>;
export type DiscussionCommandAck = z.infer<typeof discussionCommandAckSchema>;
export type SessionEligibilityInput = z.infer<typeof sessionEligibilityInputSchema>;
export type SessionEligibilityAck = z.infer<typeof sessionEligibilityAckSchema>;
